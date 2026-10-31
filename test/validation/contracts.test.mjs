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

function commandArgs(backendId, configuration = { enabled: true }) {
  const commands = buildValidationCommands(
    backendId,
    verilogPlan,
    configuration,
    workDirectory,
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
  assert.deepEqual(commandArgs("xvlog"), [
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
