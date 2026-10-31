import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { generateSimulationTask } from "../../dist/generation/index.js";

test("real GHDL executes named-library analyze, elaborate, and run commands", (t) => {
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
    return;
  }

  const root = mkdtempSync(join(tmpdir(), "one-verilog-ghdl-"));
  try {
    mkdirSync(join(root, "rtl"));
    const sourcePath = join(root, "rtl", "named library 中文.vhd");
    writeFileSync(sourcePath, [
      "entity NamedTop is",
      "end entity;",
      "architecture rtl of NamedTop is",
      "begin",
      "end architecture;",
      "",
    ].join("\n"));
    const workspacePath = "${workspaceFolder}/rtl/named library 中文.vhd";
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
    const tasks = JSON.parse(generated.content).tasks;
    assert.deepEqual(tasks.map((task) => task.args[0]), ["-a", "-e", "-r"]);
    assert.deepEqual(tasks[0].args.slice(1, 3), [
      "--work=project_lib",
      sourcePath,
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
      const args = task.args.map((argument) =>
        argument.replaceAll("${workspaceFolder}", root));
      const result = spawnSync(executable, args, {
        cwd: root,
        encoding: "utf8",
        timeout: 30_000,
      });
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
