import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

import {
  buildValidationCommands,
  createValidationPlan,
  ValidationManager,
} from "../../dist/validation/index.js";

const execFileAsync = promisify(execFile);
const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const ghdlExecutable = path.resolve(
  process.env.GHDL_EXECUTABLE
    || path.join(
      repositoryRoot,
      ".research",
      "tools",
      "ghdl-6.0.0-mingw64",
      "bin",
      "ghdl.exe",
    ),
);
const ghdlArchive = path.join(
  repositoryRoot,
  ".research",
  "tools",
  "ghdl-mcode-6.0.0-mingw64.zip",
);
const expectedArchiveSha256 =
  "c1562b2a4767e34d33159b536b5e36a8a38ebdb6e7672aa9969a4f4ac2cadffe";
const tempPrefix = "one-verilog-real-ghdl-";

function digest(value) {
  return createHash("sha256").update(value).digest("hex");
}

function samePath(left, right) {
  const normalizedLeft = path.resolve(left);
  const normalizedRight = path.resolve(right);
  return process.platform === "win32"
    ? normalizedLeft.toLowerCase() === normalizedRight.toLowerCase()
    : normalizedLeft === normalizedRight;
}

async function exists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function createOwnedTempRoot(t, label) {
  const root = await mkdtemp(path.join(tmpdir(), `${tempPrefix}${label}-`));
  t.after(async () => {
    const resolvedRoot = path.resolve(root);
    const resolvedTemp = path.resolve(tmpdir());
    const relative = path.relative(resolvedTemp, resolvedRoot);
    assert.ok(
      relative !== ""
        && relative !== ".."
        && !relative.startsWith(`..${path.sep}`)
        && !path.isAbsolute(relative),
      `Refusing to clean a temporary directory outside ${resolvedTemp}: ${resolvedRoot}`,
    );
    assert.ok(
      path.basename(resolvedRoot).startsWith(tempPrefix),
      `Refusing to clean an unexpected temporary directory: ${resolvedRoot}`,
    );
    await rm(resolvedRoot, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    });
  });
  return root;
}

function ghdlConfiguration() {
  return {
    enabled: true,
    executable: ghdlExecutable,
    timeoutMs: 30_000,
    maxOutputBytes: 4 * 1024 * 1024,
  };
}

function createManager(t) {
  const manager = new ValidationManager({
    backends: {
      ghdl: ghdlConfiguration(),
    },
    maxConcurrency: 1,
  });
  t.after(() => manager.dispose());
  return manager;
}

async function makeRequest(planInput) {
  const plan = createValidationPlan(planInput);
  const targetBytes = await readFile(plan.targetPath);
  const fileHashes = [];
  for (const file of plan.orderedFiles) {
    if (samePath(file.path, plan.targetPath)) continue;
    fileHashes.push({
      path: file.path,
      contentHash: digest(await readFile(file.path)),
    });
  }
  return {
    plan,
    requestVersion: 1,
    savedSnapshot: {
      documentVersion: 1,
      contentHash: digest(targetBytes),
      dirty: false,
      fileHashes,
    },
    dirtyPolicy: "skip",
  };
}

function commandWorkLibrary(args) {
  return args.find((argument) => argument.startsWith("--work="))
    ?.slice("--work=".length);
}

function invocationWorkDirectory(args) {
  return args.find((argument) => argument.startsWith("--workdir="))
    ?.slice("--workdir=".length);
}

function assertManagerUsedBuilder(result, request) {
  const commands = buildValidationCommands(
    "ghdl",
    request.plan,
    ghdlConfiguration(),
    result.workDirectory,
  );
  assert.equal(result.invocations.length, commands.length);
  assert.deepEqual(
    result.invocations.map((invocation) => invocation.args),
    commands.map((validationCommand) => validationCommand.args),
  );
  for (const invocation of result.invocations) {
    assert.ok(samePath(invocation.executable, ghdlExecutable));
    assert.ok(samePath(invocation.cwd, result.workDirectory));
  }
}

function assertTransientWorkDirectory(result) {
  assert.ok(result.workDirectory);
  assert.match(
    path.basename(result.workDirectory),
    /^one-verilog-validation-/,
  );
  assert.ok(
    samePath(path.dirname(result.workDirectory), tmpdir()),
    `Validation work directory is not a direct child of the OS temp root: ${result.workDirectory}`,
  );
  assert.equal(result.workDirectoryRemoved, true);
}

test("real GHDL 6.0.0 version probe uses an isolated temporary cwd", async (t) => {
  if (!await exists(ghdlExecutable)) {
    t.skip(`GHDL is unavailable at ${ghdlExecutable}`);
    return;
  }
  const tempRoot = await createOwnedTempRoot(t, "version-");
  const versionResult = await execFileAsync(ghdlExecutable, ["--version"], {
    cwd: tempRoot,
    encoding: "utf8",
    timeout: 10_000,
    windowsHide: true,
  });
  assert.match(
    `${versionResult.stdout}${versionResult.stderr}`,
    /GHDL 6\.0\.0 .*mcode/s,
  );
  t.diagnostic(versionResult.stdout.split(/\r?\n/, 1)[0]);
  assert.equal(await exists(tempRoot), true);
});

test("real GHDL handover archive hash is exact when the archive is available", async (t) => {
  if (!await exists(ghdlArchive)) {
    t.skip(`GHDL handover archive is unavailable at ${ghdlArchive}`);
    return;
  }
  assert.equal(digest(await readFile(ghdlArchive)), expectedArchiveSha256);
});

test("real GHDL compiles two named VHDL libraries in authoritative dependency order", async (t) => {
  if (!await exists(ghdlExecutable)) {
    t.skip(`GHDL is unavailable at ${ghdlExecutable}`);
    return;
  }
  const tempRoot = await createOwnedTempRoot(t, "libraries-");
  const project = path.join(tempRoot, "workspace with spaces");
  const packageDirectory = path.join(project, "src", "pkg");
  const rtlDirectory = path.join(project, "src", "rtl");
  await mkdir(packageDirectory, { recursive: true });
  await mkdir(rtlDirectory, { recursive: true });

  const packageFile = path.join(packageDirectory, "math_pkg.vhd");
  const targetFile = path.join(rtlDirectory, "rtl_top.vhd");
  await writeFile(packageFile, [
    "library ieee;",
    "use ieee.std_logic_1164.all;",
    "",
    "package math_pkg is",
    "  function invert(value : std_logic) return std_logic;",
    "end package math_pkg;",
    "",
    "package body math_pkg is",
    "  function invert(value : std_logic) return std_logic is",
    "  begin",
    "    return not value;",
    "  end function;",
    "end package body math_pkg;",
    "",
  ].join("\n"), "utf8");
  await writeFile(targetFile, [
    "library ieee;",
    "use ieee.std_logic_1164.all;",
    "library pkg;",
    "use pkg.math_pkg.all;",
    "",
    "entity rtl_top is",
    "  port (i : in std_logic; o : out std_logic);",
    "end entity rtl_top;",
    "",
    "architecture rtl of rtl_top is",
    "begin",
    "  o <= invert(i);",
    "end architecture rtl;",
    "",
  ].join("\n"), "utf8");

  const request = await makeRequest({
    root: project,
    orderedFiles: [
      { path: packageFile, language: "vhdl" },
      { path: targetFile, language: "vhdl" },
    ],
    libraries: [
      {
        name: "pkg",
        dependencies: [],
        files: [packageFile],
      },
      {
        name: "rtl",
        dependencies: ["pkg"],
        files: [targetFile],
      },
    ],
    targetPath: targetFile,
  });
  const manager = createManager(t);
  const batch = await manager.validate(request, ["ghdl"]);
  const result = batch.results[0];

  assert.equal(result.status, "completed");
  assert.equal(result.failure, undefined);
  assert.equal(result.exitCode, 0);
  assert.equal(result.diagnostics.length, 0);
  assert.equal(result.invocations.length, 2);
  assert.deepEqual(
    result.invocations.map((invocation) =>
      commandWorkLibrary(invocation.args)),
    ["pkg", "rtl"],
  );
  const ghdlWorkDirectory = path.resolve(result.workDirectory, "ghdl");
  assert.ok(result.invocations.every((invocation) =>
    invocationWorkDirectory(invocation.args) === ghdlWorkDirectory));
  assert.ok(result.invocations.every((invocation) =>
    invocation.args.includes(`-P${ghdlWorkDirectory}`)));
  assert.ok(samePath(result.invocations[0].args.at(-1), packageFile));
  assert.ok(samePath(result.invocations[1].args.at(-1), targetFile));
  assert.deepEqual(
    result.commandOutputs.map((output) => output.exitCode),
    [0, 0],
  );
  assertManagerUsedBuilder(result, request);
  assertTransientWorkDirectory(result);
  assert.equal(await exists(result.workDirectory), false);
});

test("real GHDL parses a syntax error against the original VHDL source location", async (t) => {
  if (!await exists(ghdlExecutable)) {
    t.skip(`GHDL is unavailable at ${ghdlExecutable}`);
    return;
  }
  const tempRoot = await createOwnedTempRoot(t, "syntax-");
  const project = path.join(tempRoot, "project");
  const sourceDirectory = path.join(project, "rtl");
  await mkdir(sourceDirectory, { recursive: true });
  const targetFile = path.join(sourceDirectory, "broken.vhd");
  await writeFile(targetFile, [
    "entity broken is",
    "end entity broken;",
    "",
    "architecture rtl of broken is",
    "begin",
    "  broken_signal <= ",
    "end architecture rtl;",
    "",
  ].join("\n"), "utf8");

  const request = await makeRequest({
    root: project,
    orderedFiles: [{ path: targetFile, language: "vhdl" }],
    targetPath: targetFile,
  });
  const manager = createManager(t);
  const batch = await manager.validate(request, ["ghdl"]);
  const result = batch.results[0];

  assert.equal(result.status, "failed");
  assert.equal(result.failure?.code, "exit");
  assert.equal(result.exitCode, 1);
  assert.match(result.stderr, /primary expression expected/);
  assert.equal(result.invocations.length, 1);
  assert.equal(result.commandOutputs[0].exitCode, 1);
  const syntaxDiagnostic = result.diagnostics.find((diagnostic) =>
    diagnostic.source === "ghdl"
    && samePath(diagnostic.path, targetFile)
    && diagnostic.line === 7
    && diagnostic.column === 1
    && diagnostic.severity === "error");
  assert.ok(
    syntaxDiagnostic,
    `Expected a GHDL diagnostic for ${targetFile}:7:1; received ${JSON.stringify(result.diagnostics)}`,
  );
  assert.equal(syntaxDiagnostic.code, null);
  assertManagerUsedBuilder(result, request);
  assertTransientWorkDirectory(result);
  assert.equal(await exists(result.workDirectory), false);
});

test("GHDL 6.0.0 Unicode-path cf limitation remains an explicit non-pass boundary", async (t) => {
  if (!await exists(ghdlExecutable)) {
    t.skip(`GHDL is unavailable at ${ghdlExecutable}`);
    return;
  }
  const tempRoot = await createOwnedTempRoot(t, "unicode-boundary-");
  const project = path.join(tempRoot, "工程 中文");
  const packageDirectory = path.join(project, "源码", "pkg");
  const rtlDirectory = path.join(project, "源码", "rtl");
  await mkdir(packageDirectory, { recursive: true });
  await mkdir(rtlDirectory, { recursive: true });

  const packageFile = path.join(packageDirectory, "数学包.vhd");
  const targetFile = path.join(rtlDirectory, "顶层.vhd");
  await writeFile(packageFile, [
    "package math_pkg is",
    "  function invert(value : boolean) return boolean;",
    "end package math_pkg;",
    "",
    "package body math_pkg is",
    "  function invert(value : boolean) return boolean is",
    "  begin",
    "    return not value;",
    "  end function;",
    "end package body math_pkg;",
    "",
  ].join("\n"), "utf8");
  await writeFile(targetFile, [
    "library pkg;",
    "use pkg.math_pkg.all;",
    "entity rtl_top is",
    "  port (i : in boolean; o : out boolean);",
    "end entity rtl_top;",
    "architecture rtl of rtl_top is",
    "begin",
    "  o <= invert(i);",
    "end architecture rtl;",
    "",
  ].join("\n"), "utf8");

  const request = await makeRequest({
    root: project,
    orderedFiles: [
      { path: packageFile, language: "vhdl" },
      { path: targetFile, language: "vhdl" },
    ],
    libraries: [
      {
        name: "pkg",
        dependencies: [],
        files: [packageFile],
      },
      {
        name: "rtl",
        dependencies: ["pkg"],
        files: [targetFile],
      },
    ],
    targetPath: targetFile,
  });
  const manager = createManager(t);
  const batch = await manager.validate(request, ["ghdl"]);
  const result = batch.results[0];

  assert.equal(result.status, "failed");
  assert.equal(result.failure?.code, "exit");
  assert.equal(result.exitCode, 1);
  assert.equal(result.invocations.length, 2);
  assert.deepEqual(
    result.commandOutputs.map((output) => output.exitCode),
    [0, 1],
  );
  assert.match(result.stderr, /pkg-obj08\.cf:\d+:\d+:error: invalid character/);
  assert.match(result.stderr, /entity "rtl_top" was not analysed/);
  const sourceDiagnostic = result.diagnostics.find((diagnostic) =>
    diagnostic.source === "ghdl"
    && samePath(diagnostic.path, targetFile)
    && diagnostic.line === 6
    && diagnostic.column === 21);
  assert.ok(
    sourceDiagnostic,
    `Expected the upstream failure to still identify ${targetFile}:6:21; received ${JSON.stringify(result.diagnostics)}`,
  );
  assertManagerUsedBuilder(result, request);
  assertTransientWorkDirectory(result);
  assert.equal(await exists(result.workDirectory), false);
  t.diagnostic(
    "Known upstream boundary: GHDL 6.0.0 Windows mcode cannot parse its own pkg-obj08.cf when source paths contain Unicode. This test asserts a clear failure and is not counted as a successful Unicode validator run.",
  );
});
