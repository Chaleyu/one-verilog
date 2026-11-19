import assert from "node:assert/strict";
import { test } from "node:test";

import { generateSimulationTask } from "../../dist/generation/index.js";

test("generates separate compile and run tasks without auto-run settings", () => {
  const generated = generateSimulationTask({
    language: "systemverilog",
    top: "top",
    files: ["${workspaceFolder}/rtl/top.sv"],
    includeDirectories: ["${workspaceFolder}/include"],
    defines: ["FEATURE=1", "TRACE"],
  });
  assert.equal(generated.ok, true, JSON.stringify(generated.diagnostics));
  const template = JSON.parse(generated.content);
  assert.equal(template.version, "2.0.0");
  assert.deepEqual(
    template.tasks.map((task) => task.label),
    ["Compile top", "Simulate top"],
  );
  assert.deepEqual(template.tasks[1].dependsOn, "Compile top");
  assert.equal(template.tasks[1].command, "vvp");
  assert.deepEqual(template.tasks[0].args.slice(0, 7), [
    "-g2012",
    "-I${workspaceFolder}/include",
    "-DFEATURE=1",
    "-DTRACE",
    "-s",
    "top",
    "-o",
  ]);
  assert.equal(
    template.tasks[0].args[7],
    "${workspaceFolder}/simulation-top.vvp",
  );
  assert.equal(template.tasks[0].args.includes("${workspaceFolder}/build/simulation.vvp"), false);
  assert.deepEqual(template.tasks[1].args, ["${workspaceFolder}/simulation-top.vvp"]);
  assert.ok(template.tasks.every((task) => task.runOptions === undefined));
});

test("generates a standard GHDL analyze, elaborate, and run chain", () => {
  const generated = generateSimulationTask({
    language: "vhdl",
    top: "Top",
    files: ["rtl/top.vhd", "tb/top_tb.vhd"],
    stopTime: "10us",
  });
  assert.equal(generated.ok, true, JSON.stringify(generated.diagnostics));
  const template = JSON.parse(generated.content);
  assert.deepEqual(
    template.tasks.map((task) => task.label),
    ["Analyze Top", "Elaborate Top", "Simulate Top"],
  );
  assert.deepEqual(template.tasks[1].dependsOn, "Analyze Top");
  assert.deepEqual(template.tasks[2].dependsOn, "Elaborate Top");
  assert.deepEqual(template.tasks[2].args.slice(-2), ["Top", "--stop-time=10us"]);
  assert.ok(template.tasks.every((task) => task.runOptions === undefined));
});

test("maps VHDL sources to native GHDL libraries in indexed order", () => {
  const generated = generateSimulationTask({
    language: "vhdl",
    top: "Top",
    files: [
      "${workspaceFolder}/rtl/work_a.vhd",
      "${workspaceFolder}/lib/one.vhd",
      "${workspaceFolder}/lib/two.vhd",
      "${workspaceFolder}/rtl/work_b.vhd",
    ],
    sourceLibraries: {
      "${workspaceFolder}/rtl/work_a.vhd": [],
      "${workspaceFolder}/lib/one.vhd": ["project_lib"],
      "${workspaceFolder}/lib/two.vhd": ["project_lib"],
      "${workspaceFolder}/rtl/work_b.vhd": ["work"],
    },
    topLibrary: "project_lib",
  });
  assert.equal(generated.ok, true, JSON.stringify(generated.diagnostics));
  const template = JSON.parse(generated.content);
  assert.deepEqual(template.tasks.map((task) => task.label), [
    "Analyze Top 1: work",
    "Analyze Top 2: project_lib",
    "Analyze Top 3: work",
    "Elaborate Top",
    "Simulate Top",
  ]);
  assert.deepEqual(template.tasks[0].args, [
    "-a",
    "${workspaceFolder}/rtl/work_a.vhd",
  ]);
  assert.deepEqual(template.tasks[1].args, [
    "-a",
    "--work=project_lib",
    "${workspaceFolder}/lib/one.vhd",
    "${workspaceFolder}/lib/two.vhd",
  ]);
  assert.equal(template.tasks[1].dependsOn, "Analyze Top 1: work");
  assert.equal(template.tasks[3].dependsOn, "Analyze Top 3: work");
  assert.deepEqual(template.tasks[3].args, ["-e", "--work=project_lib", "Top"]);
  assert.deepEqual(template.tasks[4].args.slice(0, 3), [
    "-r",
    "--work=project_lib",
    "Top",
  ]);
});

test("rejects ambiguous VHDL library ownership instead of guessing", () => {
  const generated = generateSimulationTask({
    language: "vhdl",
    top: "Top",
    files: ["rtl/top.vhd"],
    sourceLibraries: {
      "rtl/top.vhd": ["one", "two"],
    },
  });
  assert.equal(generated.ok, false);
  assert.ok(generated.diagnostics.some((item) =>
    item.code === "incomplete-compilation-context"));
});

test("supports a custom simulator without executing it", () => {
  const generated = generateSimulationTask({
    language: "verilog",
    top: "top",
    files: ["rtl/top.v"],
    command: "custom-sim",
    args: ["--top", "top", "rtl/top.v"],
  });
  assert.equal(generated.ok, true, JSON.stringify(generated.diagnostics));
  const template = JSON.parse(generated.content);
  assert.equal(template.tasks.length, 1);
  assert.equal(template.tasks[0].command, "custom-sim");
  assert.deepEqual(template.tasks[0].args, ["--top", "top", "rtl/top.v"]);
});

test("requires sources and a top instead of emitting a runnable-looking template", () => {
  const generated = generateSimulationTask({
    language: "vhdl",
    top: " ",
    files: [],
  });
  assert.equal(generated.ok, false);
  assert.ok(generated.diagnostics.some((item) => item.member === "top"));
  assert.ok(generated.diagnostics.some((item) => item.member === "files"));
});

test("generates a Vivado xvlog/xelab/xsim chain and refuses VHDL", () => {
  const generated = generateSimulationTask({
    language: "systemverilog",
    toolchain: "vivado",
    top: "top",
    files: ["${workspaceFolder}/rtl/top.sv"],
    includeDirectories: ["${workspaceFolder}/include"],
    defines: ["FEATURE=1"],
  });
  assert.equal(generated.ok, true, JSON.stringify(generated.diagnostics));
  const template = JSON.parse(generated.content);
  assert.deepEqual(template.tasks.map((task) => task.command), ["xvlog", "xelab", "xsim"]);
  assert.deepEqual(template.tasks[0].args.slice(0, 5), [
    "--sv",
    "-i",
    "${workspaceFolder}/include",
    "-d",
    "FEATURE=1",
  ]);
  assert.deepEqual(template.tasks[1].args, ["-debug", "typical", "-s", "top_sim", "top"]);
  assert.deepEqual(template.tasks[1].dependsOn, "Compile top (xvlog)");
  assert.deepEqual(template.tasks[2].args, ["top_sim", "-runall"]);
  const vhdl = generateSimulationTask({
    language: "vhdl",
    toolchain: "vivado",
    top: "Top",
    files: ["rtl/top.vhd"],
  });
  assert.equal(vhdl.ok, true);
  assert.deepEqual(
    JSON.parse(vhdl.content).tasks.map((task) => task.command),
    ["xvhdl", "xelab", "xsim"],
  );
});

test("uses explicit Icarus and GHDL executable paths", () => {
  const verilog = generateSimulationTask({
    language: "verilog",
    top: "top",
    files: ["top.v"],
    toolPaths: { iverilog: "/opt/iverilog", vvp: "/opt/vvp" },
  });
  assert.equal(verilog.ok, true);
  const verilogTasks = JSON.parse(verilog.content).tasks;
  assert.deepEqual(verilogTasks.map((task) => task.command), ["/opt/iverilog", "/opt/vvp"]);
  const vhdl = generateSimulationTask({
    language: "vhdl",
    top: "Top",
    files: ["top.vhd"],
    toolPaths: { ghdl: "/opt/ghdl" },
  });
  assert.equal(vhdl.ok, true);
  assert.ok(JSON.parse(vhdl.content).tasks.every((task) => task.command === "/opt/ghdl"));
});
