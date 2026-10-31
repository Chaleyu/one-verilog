import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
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
import { fileURLToPath } from "node:url";

import {
  createValidationPlan,
  ValidationManager,
} from "../../dist/validation/index.js";

const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const vivadoBin = "D:\\Xilinx\\2026.1\\Vivado\\bin";
const xvlogBat = process.env.VIVADO_XVLOG
  || path.join(vivadoBin, "xvlog.bat");
const xvhdlBat = process.env.VIVADO_XVHDL
  || path.join(vivadoBin, "xvhdl.bat");
const xvlog2021Bat =
  "D:\\Xilinx\\Vivado\\2021.2\\bin\\xvlog.bat";
const xvlogNative = path.join(
  path.dirname(xvlogBat),
  "unwrapped",
  "win64.o",
  "xvlog.exe",
);

async function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

async function requestFor(relativePath, language, version = 1) {
  const absolutePath = path.join(repositoryRoot, relativePath);
  const saved = await readFile(absolutePath);
  return {
    plan: createValidationPlan({
      root: repositoryRoot,
      orderedFiles: [{ path: absolutePath, language }],
      targetPath: absolutePath,
    }),
    requestVersion: version,
    savedSnapshot: {
      documentVersion: version,
      contentHash: await sha256(saved),
      dirty: false,
    },
  };
}

async function exists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

test("real Vivado 2026.1 xvlog runs through the Windows batch contract", async (t) => {
  if (!await exists(xvlogBat)) {
    t.skip(`Vivado xvlog.bat is unavailable at ${xvlogBat}`);
    return;
  }
  const manager = new ValidationManager({
    backends: {
      xvlog: {
        enabled: true,
        executable: /\.bat$/i.test(xvlogBat)
          ? path.join(path.dirname(xvlogBat), "xvlog")
          : xvlogBat,
        timeoutMs: 30_000,
      },
    },
    maxConcurrency: 1,
  });
  t.after(() => manager.dispose());

  const batch = await manager.validate(
    await requestFor("test/fixtures/acceptance/sample.v", "verilog"),
    ["xvlog"],
  );
  const result = batch.results[0];
  assert.equal(result.status, "completed");
  assert.match(result.stdout, /Vivado Simulator|VRFC 10-311|acceptance_counter/);
  assert.equal(result.stderr, "");
  assert.equal(result.failure, undefined);
  assert.equal(result.diagnostics.length, 0);
  assert.equal(result.workDirectoryRemoved, true);
  assert.ok(result.workDirectory);
  assert.equal(await exists(result.workDirectory), false);
  assert.ok(result.workDirectory !== repositoryRoot);
  assert.match(result.invocations[0].executable, /cmd\.exe$/i);
  assert.match(result.invocations[0].batchScript, /xvlog\.bat$/i);
  assert.ok(result.invocations[0].forwardedArgs.includes("--nolog"));
});

test("real Vivado xvlog rejects help/version validation args without spawning", async (t) => {
  if (!await exists(xvlogBat)) {
    t.skip(`Vivado xvlog.bat is unavailable at ${xvlogBat}`);
    return;
  }
  for (const flag of ["-help", "--help", "-version", "--version"]) {
    const manager = new ValidationManager({
      backends: {
        xvlog: {
          enabled: true,
          executable: xvlogBat,
          args: [flag],
          timeoutMs: 30_000,
        },
      },
      maxConcurrency: 1,
    });
    try {
      const batch = await manager.validate(
        await requestFor("test/fixtures/acceptance/sample.v", "verilog"),
        ["xvlog"],
      );
      const result = batch.results[0];
      assert.equal(result.status, "failed", `${flag}: ${JSON.stringify(result)}`);
      assert.equal(result.failure?.code, "invalid-arguments");
      assert.match(result.failure?.message, /help\/version mode/u);
      assert.equal(result.invocations.length, 0);
      assert.equal(result.commandOutputs.length, 0);
      assert.equal(result.workDirectoryRemoved, true);
      assert.equal(await exists(result.workDirectory), false);
    } finally {
      manager.dispose();
    }
  }
});

test("the same batch/argv contract runs the additional Vivado 2021.2 install", async (t) => {
  if (!await exists(xvlog2021Bat)) {
    t.skip(`Vivado 2021.2 xvlog.bat is unavailable at ${xvlog2021Bat}`);
    return;
  }
  const manager = new ValidationManager({
    backends: {
      xvlog: {
        enabled: true,
        executable: xvlog2021Bat,
        timeoutMs: 30_000,
      },
    },
    maxConcurrency: 1,
  });
  t.after(() => manager.dispose());

  const batch = await manager.validate(
    await requestFor("test/fixtures/acceptance/sample.v", "verilog"),
    ["xvlog"],
  );
  const result = batch.results[0];
  assert.equal(result.status, "completed");
  assert.match(result.stdout, /acceptance_counter/);
  assert.equal(result.workDirectoryRemoved, true);
  assert.equal(await exists(path.join(repositoryRoot, "xvlog.pb")), false);
});

test("real Vivado xvlog diagnostics retain both streams and parse VRFC locations", async (t) => {
  if (!await exists(xvlogBat)) {
    t.skip(`Vivado xvlog.bat is unavailable at ${xvlogBat}`);
    return;
  }
  const manager = new ValidationManager({
    backends: {
      xvlog: {
        enabled: true,
        executable: xvlogBat,
        timeoutMs: 30_000,
      },
    },
    maxConcurrency: 1,
  });
  t.after(() => manager.dispose());

  const batch = await manager.validate(
    await requestFor("test/validation/fixtures/invalid.v", "verilog"),
    ["xvlog"],
  );
  const result = batch.results[0];
  assert.equal(result.status, "failed");
  assert.equal(result.failure.code, "exit");
  assert.equal(result.exitCode, 1);
  assert.match(result.stdout, /syntax error near '='/);
  const syntax = result.diagnostics.find(
    (diagnostic) => diagnostic.code === "VRFC 10-4982",
  );
  assert.ok(syntax);
  assert.equal(syntax.source, "xvlog");
  assert.equal(syntax.path, path.join(
    repositoryRoot,
    "test",
    "validation",
    "fixtures",
    "invalid.v",
  ));
  assert.equal(syntax.line, 4);
  assert.equal(syntax.column, 1);
  assert.equal(result.workDirectoryRemoved, true);
});

test("real Vivado xvlog preserves metacharacters through safe batch argv forwarding", async (t) => {
  if (!await exists(xvlogBat)) {
    t.skip(`Vivado xvlog.bat is unavailable at ${xvlogBat}`);
    return;
  }
  const manager = new ValidationManager({
    backends: {
      xvlog: {
        enabled: true,
        executable: xvlogBat,
        timeoutMs: 30_000,
      },
    },
    maxConcurrency: 1,
  });
  t.after(() => manager.dispose());

  const batch = await manager.validate(
    await requestFor(
      "test/validation/fixtures/path & spaces (metachar).v",
      "verilog",
    ),
    ["xvlog"],
  );
  const result = batch.results[0];
  assert.equal(result.status, "completed");
  assert.match(result.stdout, /metachar_path/);
  assert.ok(result.invocations[0].forwardedArgs.some(
    (argument) =>
      argument.includes("path & spaces (metachar)"),
  ));
});

test("real Vivado xvlog consumes the unified include and define plan", async (t) => {
  if (!await exists(xvlogBat)) {
    t.skip(`Vivado xvlog.bat is unavailable at ${xvlogBat}`);
    return;
  }
  const fixtureRoot = path.join(
    repositoryRoot,
    "test",
    "validation",
    "fixtures",
    "iverilog_include",
  );
  const dependency = path.join(fixtureRoot, "dep.v");
  const target = path.join(fixtureRoot, "top.v");
  const request = {
    plan: createValidationPlan({
      root: fixtureRoot,
      orderedFiles: [
        { path: dependency, language: "verilog" },
        { path: target, language: "verilog" },
      ],
      targetPath: target,
      includeDirectories: [fixtureRoot],
      defines: ["VALIDATION_ENABLED=1"],
    }),
    requestVersion: 1,
    savedSnapshot: {
      documentVersion: 1,
      contentHash: await sha256(await readFile(target)),
      dirty: false,
    },
  };
  const manager = new ValidationManager({
    backends: {
      xvlog: {
        enabled: true,
        executable: xvlogBat,
        timeoutMs: 30_000,
      },
    },
    maxConcurrency: 1,
  });
  t.after(() => manager.dispose());

  const batch = await manager.validate(request, ["xvlog"]);
  const result = batch.results[0];
  assert.equal(result.status, "completed");
  assert.match(result.stdout, /validation_dep/);
  assert.match(result.stdout, /validation_top/);
  assert.deepEqual(
    result.invocations[0].forwardedArgs.slice(0, 6),
    [
      "--nolog",
      "-i",
      fixtureRoot,
      "-d",
      "VALIDATION_ENABLED=1",
      dependency,
    ],
  );
  assert.equal(result.invocations[0].forwardedArgs.at(-1), target);
});

test("real Vivado xvlog compiles 500 ordered sources through an owned response file", async (t) => {
  if (!await exists(xvlogBat)) {
    t.skip(`Vivado xvlog.bat is unavailable at ${xvlogBat}`);
    return;
  }
  const root = await mkdtemp(path.join(tmpdir(), "validation-xvlog-500-"));
  const rtl = path.join(root, "ordered sources");
  const includeDirectory = path.join(root, "include files");
  await mkdir(rtl, { recursive: true });
  await mkdir(includeDirectory, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(
    path.join(includeDirectory, "defs.svh"),
    "`define XVLOG_RESPONSE_VALUE 7\n",
    "utf8",
  );
  const files = [];
  for (let index = 0; index < 500; index += 1) {
    const file = path.join(rtl, `piece_${String(index).padStart(4, "0")}.sv`);
    await writeFile(file, index === 0
      ? "`include \"defs.svh\"\nmodule piece_0000; localparam int VALUE = `XVLOG_RESPONSE_VALUE + `FEATURE; endmodule\n"
      : `module piece_${String(index).padStart(4, "0")}; endmodule\n`,
    "utf8");
    files.push(file);
  }
  const target = files[0];
  const manager = new ValidationManager({
    backends: {
      xvlog: {
        enabled: true,
        executable: xvlogBat,
        timeoutMs: 60_000,
      },
    },
    maxConcurrency: 1,
  });
  t.after(() => manager.dispose());
  const batch = await manager.validate({
    plan: createValidationPlan({
      root,
      orderedFiles: files.map((file) => ({
        path: file,
        language: "systemverilog",
      })),
      targetPath: target,
      includeDirectories: [includeDirectory],
      defines: ["FEATURE=2"],
    }),
    requestVersion: 1,
    savedSnapshot: {
      documentVersion: 1,
      contentHash: await sha256(await readFile(target)),
      dirty: false,
    },
  }, ["xvlog"]);
  const result = batch.results[0];
  assert.equal(result.status, "completed", JSON.stringify(result));
  assert.equal(result.invocations.length, 1);
  assert.deepEqual(result.invocations[0].forwardedArgs.slice(0, 8), [
    "--nolog",
    "-sv",
    "-i",
    includeDirectory,
    "-d",
    "FEATURE=2",
    "-f",
    "xvlog-files.f",
  ]);
  assert.ok(
    result.invocations[0].args.join(" ").length < 8_191,
    "xvlog launcher command must stay below the Windows cmd limit",
  );
  assert.ok(result.stdout.indexOf("piece_0000") < result.stdout.indexOf("piece_0499"));
  assert.equal(result.workDirectoryRemoved, true);
  assert.equal(await exists(result.workDirectory), false);
});

test("real Vivado xvlog response-file diagnostics retain original source locations", async (t) => {
  if (!await exists(xvlogBat)) {
    t.skip(`Vivado xvlog.bat is unavailable at ${xvlogBat}`);
    return;
  }
  const root = await mkdtemp(path.join(tmpdir(), "validation-xvlog-response-diagnostic-"));
  const rtl = path.join(root, "rtl");
  await mkdir(rtl, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));
  const files = [];
  for (let index = 0; index < 300; index += 1) {
    const file = path.join(rtl, `piece_${String(index).padStart(4, "0")}.sv`);
    await writeFile(file, index === 299
      ? "module broken;\n  assign value = ;\nendmodule\n"
      : `module piece_${String(index).padStart(4, "0")}; endmodule\n`,
    "utf8");
    files.push(file);
  }
  const target = files.at(-1);
  const manager = new ValidationManager({
    backends: {
      xvlog: {
        enabled: true,
        executable: xvlogBat,
        timeoutMs: 60_000,
      },
    },
    maxConcurrency: 1,
  });
  t.after(() => manager.dispose());
  const batch = await manager.validate({
    plan: createValidationPlan({
      root,
      orderedFiles: files.map((file) => ({
        path: file,
        language: "systemverilog",
      })),
      targetPath: target,
    }),
    requestVersion: 1,
    savedSnapshot: {
      documentVersion: 1,
      contentHash: await sha256(await readFile(target)),
      dirty: false,
    },
  }, ["xvlog"]);
  const result = batch.results[0];
  assert.equal(result.status, "failed");
  assert.equal(result.invocations[0].forwardedArgs.includes("-f"), true);
  assert.ok(result.diagnostics.some((diagnostic) =>
    diagnostic.source === "xvlog"
    && path.resolve(diagnostic.path) === path.resolve(target)
    && diagnostic.line === 2
    && diagnostic.severity === "error"));
  assert.equal(result.workDirectoryRemoved, true);
});

test("native xvlog proves split invocations change compilation-unit macro semantics", async (t) => {
  if (!await exists(xvlogNative)) {
    t.skip(`Native xvlog is unavailable at ${xvlogNative}`);
    return;
  }
  const vivadoRoot = path.resolve(path.dirname(xvlogBat), "..");
  const mingwBins = readdirSync(path.join(vivadoRoot, "tps", "mingw"), {
    withFileTypes: true,
  })
    .filter((entry) => entry.isDirectory())
    .map((entry) =>
      path.join(vivadoRoot, "tps", "mingw", entry.name, "win64.o", "nt", "bin"))
    .filter(existsSync);
  const environment = {
    ...process.env,
    Path: [
      path.join(vivadoRoot, "lib", "win64.o"),
      path.join(vivadoRoot, "bin"),
      path.join(vivadoRoot, "tps", "win64"),
      ...mingwBins,
      process.env.Path,
    ].filter(Boolean).join(";"),
    XILINX: vivadoRoot,
    XILINX_VIVADO: vivadoRoot,
    RDI_APPROOT: vivadoRoot,
    RDI_BINROOT: path.join(vivadoRoot, "bin"),
    RDI_DATADIR: path.join(vivadoRoot, "data"),
  };
  const root = await mkdtemp(path.join(tmpdir(), "validation-xvlog-semantics-"));
  const rtl = path.join(root, "rtl");
  await mkdir(rtl, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));
  const files = [];
  for (let index = 0; index < 500; index += 1) {
    const relative = `rtl/piece_${String(index).padStart(4, "0")}.sv`;
    const source = index === 0
      ? "`define SHARED_VALUE 7\npackage macro_pkg; localparam int P = `SHARED_VALUE; endpackage\n"
      : index === 499
        ? "module macro_consumer; import macro_pkg::*; localparam int V = `SHARED_VALUE + `FEATURE; localparam int PACKAGE_VALUE = macro_pkg::P; endmodule\n"
        : `module piece_${String(index).padStart(4, "0")}; endmodule\n`;
    await writeFile(path.join(root, relative), source, "utf8");
    files.push(relative);
  }
  const run = (chunk) => spawnSync(xvlogNative, [
    "--nolog",
    "-sv",
    "-d",
    "FEATURE=2",
    ...chunk,
  ], {
    cwd: root,
    encoding: "utf8",
    env: environment,
    timeout: 60_000,
    windowsHide: true,
  });

  const single = run(files);
  assert.equal(single.status, 0, single.stdout);
  assert.match(single.stdout, /macro_consumer/);
  await rm(path.join(root, "xsim.dir"), { recursive: true, force: true });
  await rm(path.join(root, "xvlog.pb"), { force: true });
  const first = run(files.slice(0, 250));
  const second = run(files.slice(250));
  assert.equal(first.status, 0, first.stdout);
  assert.notEqual(second.status, 0);
  assert.match(second.stdout, /use of undefined macro 'SHARED_VALUE'/u);
  assert.doesNotMatch(second.stdout, /macro_pkg.*(?:not found|unknown)/iu);
});

test("real Vivado 2026.1 xvhdl compiles a VHDL source in an isolated cwd", async (t) => {
  if (!await exists(xvhdlBat)) {
    t.skip(`Vivado xvhdl.bat is unavailable at ${xvhdlBat}`);
    return;
  }
  const manager = new ValidationManager({
    backends: {
      xvhdl: {
        enabled: true,
        executable: path.dirname(xvhdlBat),
        timeoutMs: 30_000,
      },
    },
    maxConcurrency: 1,
  });
  t.after(() => manager.dispose());

  const batch = await manager.validate(
    await requestFor("test/fixtures/acceptance/sample.vhd", "vhdl"),
    ["xvhdl"],
  );
  const result = batch.results[0];
  assert.equal(result.status, "completed");
  assert.match(result.stdout, /acceptance_register|VRFC 10-3107/);
  assert.equal(result.diagnostics.length, 0);
  assert.equal(result.workDirectoryRemoved, true);
  assert.ok(result.workDirectory);
  assert.equal(await exists(result.workDirectory), false);
  assert.ok(result.invocations[0].forwardedArgs.includes("--2008"));
});

test("real Vivado xvhdl preserves and locates VHDL syntax diagnostics", async (t) => {
  if (!await exists(xvhdlBat)) {
    t.skip(`Vivado xvhdl.bat is unavailable at ${xvhdlBat}`);
    return;
  }
  const manager = new ValidationManager({
    backends: {
      xvhdl: {
        enabled: true,
        executable: xvhdlBat,
        timeoutMs: 30_000,
      },
    },
    maxConcurrency: 1,
  });
  t.after(() => manager.dispose());

  const batch = await manager.validate(
    await requestFor("test/validation/fixtures/invalid.vhd", "vhdl"),
    ["xvhdl"],
  );
  const result = batch.results[0];
  assert.equal(result.status, "failed");
  assert.equal(result.exitCode, 1);
  assert.match(result.stdout, /syntax error near 'end'/);
  assert.equal(result.diagnostics.length, 1);
  assert.equal(result.diagnostics[0].source, "xvhdl");
  assert.equal(result.diagnostics[0].line, 11);
  assert.equal(result.diagnostics[0].severity, "error");
  assert.equal(result.diagnostics[0].code, "VRFC 10-4982");
});
