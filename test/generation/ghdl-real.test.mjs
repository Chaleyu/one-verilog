import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { generateSimulationTask } from "../../dist/generation/index.js";

function probeGHDL(t) {
  const executable = process.env.GHDL_EXECUTABLE ?? "ghdl";
  const probeRoot = mkdtempSync(join(tmpdir(), "one-verilog-ghdl-probe-"));
  const version = spawnSync(executable, ["--version"], {
    cwd: probeRoot,
    encoding: "utf8",
    timeout: 10_000,
  });
  rmSync(probeRoot, { recursive: true, force: true });
  if (version.error || version.status !== 0) {
    t.skip(`GHDL is unavailable: ${version.error?.message ?? version.stderr}`);
    return undefined;
  }
  return {
    executable,
    version: version.stdout.trim(),
  };
}

function writeNamedEntity(sourcePath) {
  mkdirSync(dirname(sourcePath), { recursive: true });
  writeFileSync(sourcePath, [
    "entity NamedTop is",
    "end entity;",
    "architecture rtl of NamedTop is",
    "begin",
    "end architecture;",
    "",
  ].join("\n"));
}

function generateNamedTopTask(root, workspacePath) {
  const generated = generateSimulationTask({
    language: "vhdl",
    top: "NamedTop",
    files: [workspacePath],
    sourceLibraries: {
      [workspacePath]: ["project_lib"],
    },
    topLibrary: "project_lib",
    cwd: root,
    stopTime: "1ns",
  });
  assert.equal(generated.ok, true, JSON.stringify(generated.diagnostics));
  return JSON.parse(generated.content).tasks;
}

function executeTask(executable, root, task) {
  const args = task.args.map((argument) =>
    argument.replaceAll("${workspaceFolder}", root));
  return spawnSync(executable, args, {
    cwd: root,
    encoding: "utf8",
    timeout: 30_000,
  });
}

test("real GHDL executes named-library analyze, elaborate, and run commands", (t) => {
  const probe = probeGHDL(t);
  if (probe === undefined) return;
  const root = mkdtempSync(join(tmpdir(), "one-verilog-ghdl-"));
  try {
    mkdirSync(join(root, "rtl"));
    const sourcePath = join(root, "rtl", "named library.vhd");
    writeNamedEntity(sourcePath);
    const workspacePath = "${workspaceFolder}/rtl/named library.vhd";
    const tasks = generateNamedTopTask(root, workspacePath);
    assert.deepEqual(tasks.map((task) => task.args[0]), ["-a", "-e", "-r"]);
    assert.deepEqual(tasks[0].args.slice(1, 3), [
      "--work=project_lib",
      workspacePath,
    ]);
    assert.deepEqual(tasks[1].args, [
      "-e",
      "--work=project_lib",
      "NamedTop",
    ]);
    assert.deepEqual(tasks[2].args, [
      "-r",
      "--work=project_lib",
      "NamedTop",
      "--stop-time=1ns",
    ]);

    for (const task of tasks) {
      const result = executeTask(probe.executable, root, task);
      assert.equal(
        result.status,
        0,
        `${task.label} failed:\n${result.stdout}\n${result.stderr}`,
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("GHDL v6.0 non-ASCII source-path limitation is recorded without changing task argv", (t) => {
  const probe = probeGHDL(t);
  if (probe === undefined) return;
  if (!probe.version.startsWith("GHDL 6.0.0 ")) {
    t.skip(`Pinned GHDL 6.0.0 limitation probe is not applicable to: ${probe.version.split("\n")[0]}`);
    return;
  }

  const root = mkdtempSync(join(tmpdir(), "one-verilog-ghdl-unicode-"));
  try {
    mkdirSync(join(root, "rtl"));
    const sourcePath = join(root, "rtl", "named library 中文.vhd");
    writeNamedEntity(sourcePath);
    const workspacePath = "${workspaceFolder}/rtl/named library 中文.vhd";
    const tasks = generateNamedTopTask(root, workspacePath);
    assert.equal(tasks[0].args[2], workspacePath);

    const analyze = executeTask(probe.executable, root, tasks[0]);
    assert.equal(
      analyze.status,
      0,
      `Analyze failed:\n${analyze.stdout}\n${analyze.stderr}`,
    );
    const elaborate = executeTask(probe.executable, root, tasks[1]);
    if (elaborate.status === 0) {
      const run = executeTask(probe.executable, root, tasks[2]);
      assert.equal(run.status, 0, `Run failed:\n${run.stdout}\n${run.stderr}`);
      return;
    }

    assert.match(
      elaborate.stderr,
      /invalid character not allowed, even in a string/u,
    );
    const run = executeTask(probe.executable, root, tasks[2]);
    assert.equal(run.status, elaborate.status);
    assert.match(run.stderr, /invalid character not allowed, even in a string/u);
    t.diagnostic(
      "GHDL 6.0.0 analyzes the UTF-8 source path, then rejects the "
      + "UTF-8 path stored in its own *-obj93.cf during elaborate/run. "
      + "The generated argv keeps the workspace template and is not the cause.",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
