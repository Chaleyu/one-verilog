import assert from "node:assert/strict";
import { test } from "node:test";
import { parseNavigationSource } from "../../dist/navigation/NavigationIndex.js";
import { planAddPort } from "../../dist/refactor/AddPortPlanner.js";

function source(text) {
  return parseNavigationSource("file:///p/design.sv", text, "systemverilog");
}

test("adds an ANSI port before the closing parenthesis", () => {
  const parsed = source("module top(input logic clk);\nendmodule\n");
  const plan = planAddPort({ source: parsed, portText: "output logic ready" });
  assert.equal(plan.ok, true);
  assert.equal(plan.preview.declarationName, "top");
  assert.equal(plan.preview.edit.newText, ",\n  output logic ready");
  const edited = parsed.text.slice(0, plan.preview.edit.start)
    + plan.preview.edit.newText
    + parsed.text.slice(plan.preview.edit.end);
  assert.match(edited, /input logic clk,\n  output logic ready\)/u);
});

test("adds the first port to an empty header without a leading comma", () => {
  const parsed = source("module top();\nendmodule\n");
  const plan = planAddPort({ source: parsed, portText: "input logic clk" });
  assert.equal(plan.ok, true);
  assert.equal(plan.preview.edit.newText, "input logic clk");
});

test("refuses non-ANSI, missing, ambiguous and VHDL targets", () => {
  const nonAnsi = source("module top(a, b);\ninput a;\nendmodule\n");
  assert.equal(planAddPort({ source: nonAnsi, portText: "input logic c" }).ok, false);
  const duplicate = source("module a(); endmodule\nmodule a(); endmodule\n");
  assert.equal(planAddPort({ source: duplicate, portText: "input logic c" }).ok, false);
  const missing = source("module a(); endmodule\n");
  assert.equal(planAddPort({ source: missing, declarationName: "b", portText: "input logic c" }).ok, false);
  const vhdl = parseNavigationSource("file:///p/a.vhd", "entity a is port (clk: in bit); end entity;", "vhdl");
  assert.equal(planAddPort({ source: vhdl, portText: "ready: in bit" }).ok, false);
});

test("refuses an empty port and missing port list", () => {
  const parsed = source("module top;\nendmodule\n");
  assert.equal(planAddPort({ source: parsed, portText: " " }).ok, false);
  assert.equal(planAddPort({ source: parsed, portText: "input logic c" }).ok, false);
});
