import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";

import {
  buildValidationInvocation,
  buildValidationCommands,
  createValidationPlan,
  enabledValidationBackendIds,
  VALIDATION_BACKENDS,
  ValidationArgumentError,
} from "../../dist/validation/index.js";

const root = path.resolve("test", "validation", "fixtures", "project with spaces");
const files = {
  top: path.join(root, "rtl", "top.sv"),
  dep: path.join(root, "rtl", "dep.v"),
  vhdl: path.join(root, "rtl", "top.vhd"),
};
const include = path.join(root, "include");

const verilogPlan = createValidationPlan({
  root,
  orderedFiles: [
    { path: files.dep, language: "verilog" },
    { path: files.top, language: "systemverilog" },
  ],
  targetPath: files.top,
  includeDirectories: [include],
  defines: ["FEATURE=1", "NO_TIMING"],
});
const workDirectory = path.join(root, "..", "temporary work");

function commandArgs(
  backendId,
  configuration = { enabled: true },
  platform = process.platform,
) {
  const commands = buildValidationCommands(
    backendId,
    verilogPlan,
    configuration,
    workDirectory,
    platform,
  );
  assert.equal(commands.length, 1);
  return commands[0].args;
}

test("every requested compiler family is independently represented", () => {
  const ids = VALIDATION_BACKENDS.map((backend) => backend.id);
  for (const id of [
    "verible-syntax",
    "verible-lint",
    "xvlog",
    "vlog",
    "iverilog",
    "verilator",
    "slang",
    "xvhdl",
    "vcom",
    "ghdl",
  ]) {
    assert.ok(ids.includes(id), `missing backend ${id}`);
  }
  assert.equal(
    VALIDATION_BACKENDS.find((backend) => backend.id === "xvlog")
      ?.commercial,
    true,
  );
  assert.equal(
    VALIDATION_BACKENDS.find((backend) => backend.id === "vlog")
      ?.commercial,
    true,
  );
  assert.deepEqual(
    enabledValidationBackendIds({
      xvlog: { enabled: true },
      vlog: { enabled: false },
      slang: { enabled: true },
    }),
    ["xvlog", "slang"],
  );
});

test("Vivado xvlog contract preserves plan order and uses argv pairs", () => {
  assert.deepEqual(commandArgs("xvlog", { enabled: true }, "win32"), [
    "--nolog",
    "-sv",
    "-i",
    include,
    "-d",
    "FEATURE=1",
    "-d",
    "NO_TIMING",
    files.dep,
    files.top,
  ]);
});

test("xvlog long ASCII plans use an ordered work-directory response file", () => {
  const largeRoot = path.join(root, "large ascii");
  const largeFiles = Array.from(
    { length: 500 },
    (_, index) => path.join(largeRoot, `piece_${String(index).padStart(4, "0")}.sv`),
  );
  const plan = createValidationPlan({
    root,
    orderedFiles: largeFiles.map((file) => ({
      path: file,
      language: "systemverilog",
    })),
    targetPath: largeFiles[0],
    includeDirectories: [include],
    defines: ["FEATURE=1"],
  });
  const commands = buildValidationCommands(
    "xvlog",
    plan,
    { enabled: true },
    workDirectory,
    "win32",
  );
  assert.equal(commands.length, 1);
  assert.deepEqual(commands[0].args, [
    "--nolog",
    "-sv",
    "-i",
    include,
    "-d",
    "FEATURE=1",
    "-f",
    "xvlog-files.f",
  ]);
  assert.equal(
    commands[0].responseFile?.path,
    path.join(workDirectory, "xvlog-files.f"),
  );
  const responseLines = commands[0].responseFile?.content
    .trimEnd()
    .split(/\r?\n/u);
  assert.equal(responseLines?.length, 500);
  assert.equal(
    responseLines?.[0],
    `"${largeFiles[0].replaceAll("\\", "/")}"`,
  );
  assert.equal(
    responseLines?.at(-1),
    `"${largeFiles.at(-1).replaceAll("\\", "/")}"`,
  );
  const unsafePlan = createValidationPlan({
    root,
    orderedFiles: [
      ...largeFiles.slice(0, -1).map((file) => ({
        path: file,
        language: "systemverilog",
      })),
      {
        path: path.join(largeRoot, "unsafe\npath.sv"),
        language: "systemverilog",
      },
    ],
    targetPath: largeFiles[0],
  });
  assert.throws(
    () => buildValidationCommands(
      "xvlog",
      unsafePlan,
      { enabled: true },
      workDirectory,
      "win32",
    ),
    /cannot contain quotes or line breaks/u,
  );
});

test("xvlog refuses to split oversized Unicode plans into different compilation units", () => {
  const unicodeRoot = path.join(root, "large 中文");
  const unicodeFiles = Array.from(
    { length: 500 },
    (_, index) => path.join(unicodeRoot, `piece_${String(index).padStart(4, "0")}.sv`),
  );
  const plan = createValidationPlan({
    root,
    orderedFiles: unicodeFiles.map((file) => ({
      path: file,
      language: "systemverilog",
    })),
    targetPath: unicodeFiles[0],
    includeDirectories: [path.join(root, "include 中文")],
    defines: ["FEATURE=1"],
  });
  assert.throws(
    () => buildValidationCommands(
      "xvlog",
      plan,
      { enabled: true },
      workDirectory,
      "win32",
    ),
    /No validation process was started/u,
  );
  const linuxCommands = buildValidationCommands(
    "xvlog",
    plan,
    { enabled: true },
    workDirectory,
    "linux",
  );
  assert.equal(linuxCommands.length, 1);
  assert.equal(linuxCommands[0].responseFile, undefined);
  assert.deepEqual(
    linuxCommands[0].args.filter((argument) => argument.endsWith(".sv")),
    unicodeFiles,
  );
});

test("xvlog rejects oversized fixed options instead of emitting an unsafe launcher", () => {
  const plan = createValidationPlan({
    root,
    orderedFiles: [{ path: files.top, language: "systemverilog" }],
    targetPath: files.top,
  });
  assert.throws(
    () => buildValidationCommands(
      "xvlog",
      plan,
      {
        enabled: true,
        args: ["--uvm_version", "x".repeat(7_000)],
      },
      workDirectory,
      "win32",
    ),
    /fixed options exceed the safe Windows launcher budget/u,
  );
});

test("xvlog routes an oversized single ASCII path through -f and rejects an unsafe Unicode path", () => {
  const asciiPath = path.join(root, `${"a".repeat(6_500)}.sv`);
  const asciiPlan = createValidationPlan({
    root,
    orderedFiles: [{ path: asciiPath, language: "systemverilog" }],
    targetPath: asciiPath,
  });
  const commands = buildValidationCommands(
    "xvlog",
    asciiPlan,
    { enabled: true },
    workDirectory,
    "win32",
  );
  assert.equal(commands.length, 1);
  assert.deepEqual(commands[0].args, ["--nolog", "-sv", "-f", "xvlog-files.f"]);
  assert.equal(
    commands[0].responseFile?.content,
    `"${asciiPath.replaceAll("\\", "/")}"\r\n`,
  );

  const unicodePath = path.join(root, `${"文".repeat(7_000)}.sv`);
  const unicodePlan = createValidationPlan({
    root,
    orderedFiles: [{ path: unicodePath, language: "systemverilog" }],
    targetPath: unicodePath,
  });
  assert.throws(
    () => buildValidationCommands(
      "xvlog",
      unicodePlan,
      { enabled: true },
      workDirectory,
      "win32",
    ),
    /No validation process was started/u,
  );
});

test("Questa vlog contract uses an isolated physical work directory", () => {
  assert.deepEqual(commandArgs("vlog"), [
    "-nologo",
    "-work",
    "work",
    "-sv",
    `+incdir+${include}`,
    "+define+FEATURE=1",
    "+define+NO_TIMING",
    files.dep,
    files.top,
  ]);
  assert.notEqual(workDirectory, root);
});

test("Icarus, Verilator, and Slang contracts use the same ordered plan", () => {
  assert.deepEqual(commandArgs("iverilog"), [
    "-t",
    "null",
    "-g2012",
    "-I",
    include,
    "-D",
    "FEATURE=1",
    "-D",
    "NO_TIMING",
    files.dep,
    files.top,
  ]);
  assert.deepEqual(commandArgs("verilator"), [
    "-sv",
    "--lint-only",
    `-I${include}`,
    "-DFEATURE=1",
    "-DNO_TIMING",
    files.dep,
    files.top,
  ]);
  assert.deepEqual(commandArgs("slang"), [
    "-I",
    include,
    "-D",
    "FEATURE=1",
    "-D",
    "NO_TIMING",
    files.dep,
    files.top,
  ]);
});

test("custom argv cannot replace the unified source plan", () => {
  assert.throws(
    () => commandArgs("xvlog", {
      enabled: true,
      args: ["-f", "other.prj"],
    }),
    (error) => {
      assert.ok(error instanceof ValidationArgumentError);
      assert.match(error.message, /unified validation plan/);
      return true;
    },
  );
  assert.throws(
    () => commandArgs("vlog", {
      enabled: true,
      args: ["+define+LOCAL_ONLY"],
    }),
    ValidationArgumentError,
  );
});

test("help and version custom args cannot masquerade as compilation", () => {
  const verilogMetaFlags = {
    "xvlog": ["-help", "--help", "-version", "--version"],
    "verible-syntax": ["-help", "--help", "-version", "--version"],
    "verible-lint": ["-help", "--help", "-version", "--version"],
    "iverilog": ["-h", "-V"],
    "verilator": ["--help", "--version"],
    "slang": ["--help", "--version"],
    "vlog": ["-help", "-version"],
  };
  for (const [backendId, flags] of Object.entries(verilogMetaFlags)) {
    for (const flag of flags) {
      assert.throws(
        () => commandArgs(backendId, { enabled: true, args: [flag] }),
        /help\/version mode/u,
        `${backendId} accepted ${flag}`,
      );
    }
  }

  const vhdlPlan = createValidationPlan({
    root,
    orderedFiles: [{ path: files.vhdl, language: "vhdl" }],
    targetPath: files.vhdl,
  });
  const vhdlMetaFlags = {
    "xvhdl": ["-help", "--help", "-version", "--version"],
    "vcom": ["-help", "-version"],
    "ghdl": ["--help", "--version"],
  };
  for (const [backendId, flags] of Object.entries(vhdlMetaFlags)) {
    for (const flag of flags) {
      assert.throws(
        () => buildValidationCommands(
          backendId,
          vhdlPlan,
          { enabled: true, args: [flag] },
          workDirectory,
        ),
        /help\/version mode/u,
        `${backendId} accepted ${flag}`,
      );
    }
  }

  assert.doesNotThrow(
    () => commandArgs("xvlog", {
      enabled: true,
      args: ["--uvm_version", "1.2", "--relax"],
    }),
  );
});

test("Windows batch forwarding rejects values that cannot cross cmd safely", () => {
  const resolution = {
    batchScript: "C:\\Vivado\\bin\\xvlog.bat",
    launcher: {
      kind: "cmd-env-argv",
      executable: "C:\\Windows\\System32\\cmd.exe",
      argsBeforeScript: [],
      argsAfterScript: [],
    },
    searchedExecutables: ["C:\\Vivado\\bin\\xvlog.bat"],
  };
  assert.throws(
    () => buildValidationInvocation(
      resolution,
      ["--define", "PATH=%PATH%"],
      root,
    ),
    /percent sign/,
  );
  const safe = buildValidationInvocation(
    resolution,
    ["--include", "C:\\path & spaces (one)"],
    root,
  );
  assert.deepEqual(safe.forwardedArgs, [
    "--include",
    "C:\\path & spaces (one)",
  ]);
  assert.ok(!safe.args.join(" ").includes("path & spaces"));

  const wrapped = buildValidationInvocation({
    ...resolution,
    launcher: {
      kind: "custom",
      executable: "C:\\Tools\\safe-batch-launcher.exe",
      argsBeforeScript: ["--batch"],
      argsAfterScript: ["--"],
    },
  }, ["--define", "PATH=%PATH%"], root);
  assert.deepEqual(wrapped.args, [
    "--batch",
    "C:\\Vivado\\bin\\xvlog.bat",
    "--",
    "--define",
    "PATH=%PATH%",
  ]);
});

test("VHDL adapters compile explicit libraries in plan order", () => {
  const vhdlPlan = createValidationPlan({
    root,
    orderedFiles: [
      { path: path.join(root, "pkg.vhd"), language: "vhdl" },
      { path: files.vhdl, language: "vhdl" },
    ],
    targetPath: files.vhdl,
    libraries: [
      {
        name: "work",
        dependencies: [],
        files: [path.join(root, "pkg.vhd")],
      },
      {
        name: "rtl",
        dependencies: ["work"],
        files: [files.vhdl],
      },
    ],
  });
  const xvhdl = buildValidationCommands(
    "xvhdl",
    vhdlPlan,
    { enabled: true },
    workDirectory,
  );
  assert.deepEqual(xvhdl.map((commandItem) => commandItem.args), [
    ["--nolog", "--2008", "--work", "work", path.join(root, "pkg.vhd")],
    ["--nolog", "--2008", "--work", "rtl", files.vhdl],
  ]);
  const ghdl = buildValidationCommands(
    "ghdl",
    vhdlPlan,
    { enabled: true },
    workDirectory,
  );
  assert.equal(ghdl.length, 2);
  assert.ok(ghdl.every((item) =>
    item.args.includes(`--workdir=${path.join(workDirectory, "ghdl")}`)));
});
