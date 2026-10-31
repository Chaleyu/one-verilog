import assert from "node:assert/strict";
import test from "node:test";

import {
  renderInstantiationSignals,
  renderInstantiationWithSignals,
} from "../../dist/generation/index.js";

function parameterizedTarget() {
  return {
    name: "parameterized_leaf",
    language: "systemverilog",
    kind: "module",
    parameters: [{
      name: "WIDTH",
      kind: "parameter",
      typeText: "int",
      dimensions: [],
      defaultValue: "4",
    }],
    ports: [{
      name: "data",
      direction: "input",
      typeText: "logic [WIDTH-1:0]",
      dimensions: [],
    }],
    unresolved: [],
  };
}

test("declares default and overridden parameter dependencies for companion signals", () => {
  const target = parameterizedTarget();
  const defaults = renderInstantiationSignals(target, {
    includeParameterDeclarations: true,
  });
  assert.equal(defaults.ok, true, JSON.stringify(defaults.diagnostics));
  assert.deepEqual(defaults.content.lines, [
    "  localparam int WIDTH = 4;",
    "  logic [WIDTH-1:0] data;",
  ]);

  const overridden = renderInstantiationSignals(target, {
    includeParameterDeclarations: true,
    parameterOverrides: { WIDTH: "16" },
  });
  assert.equal(overridden.ok, true, JSON.stringify(overridden.diagnostics));
  assert.deepEqual(overridden.content.lines, [
    "  localparam int WIDTH = 16;",
    "  logic [WIDTH-1:0] data;",
  ]);

  const parentDependency = renderInstantiationSignals(target, {
    includeParameterDeclarations: true,
    parameterOverrides: { WIDTH: "PARENT_WIDTH" },
  });
  assert.equal(
    parentDependency.ok,
    true,
    JSON.stringify(parentDependency.diagnostics),
  );
  assert.deepEqual(parentDependency.content.lines, [
    "  localparam int WIDTH = PARENT_WIDTH;",
    "  logic [WIDTH-1:0] data;",
  ]);
});

test("uses explicit simple port connections as signal names", () => {
  const target = parameterizedTarget();
  const rendered = renderInstantiationSignals(target, {
    includeParameterDeclarations: true,
    portConnections: { data: "parent_bus" },
  });
  assert.equal(rendered.ok, true, JSON.stringify(rendered.diagnostics));
  assert.deepEqual(rendered.content.lines, [
    "  localparam int WIDTH = 4;",
    "  logic [WIDTH-1:0] parent_bus;",
  ]);
  assert.equal(rendered.content.declarations[0].name, "parent_bus");
});

test("does not guess declarations for expression connections", () => {
  const rendered = renderInstantiationSignals(parameterizedTarget(), {
    includeParameterDeclarations: true,
    portConnections: { data: "parent_bus[WIDTH-1:0]" },
  });
  assert.equal(rendered.ok, true);
  assert.deepEqual(rendered.content.lines, []);
  assert.ok(rendered.diagnostics.some((diagnostic) =>
    diagnostic.code === "complex-connection"
    && diagnostic.severity === "warning"
    && diagnostic.member === "data"));
});

test("uses nets for Verilog output reg companion connections", () => {
  const target = {
    name: "reg_output",
    language: "verilog",
    kind: "module",
    parameters: [{
      name: "WIDTH",
      kind: "parameter",
      typeText: "integer",
      dimensions: [],
      defaultValue: "4",
    }],
    ports: [{
      name: "count",
      direction: "output",
      typeText: "reg [WIDTH-1:0]",
      dimensions: [],
    }],
    unresolved: [],
  };
  const rendered = renderInstantiationWithSignals(target, {});
  assert.equal(rendered.ok, true, JSON.stringify(rendered.diagnostics));
  assert.match(rendered.content, /^\s+localparam integer WIDTH = 4;/m);
  assert.match(rendered.content, /^\s+wire \[WIDTH-1:0\] count;/m);
  assert.doesNotMatch(rendered.content, /^\s+reg \[WIDTH-1:0\] count;/m);
});

test("rejects a missing signal type parameter without partial declarations", () => {
  const target = parameterizedTarget();
  target.parameters[0].defaultValue = undefined;
  const rendered = renderInstantiationSignals(target, {
    includeParameterDeclarations: true,
  });
  assert.equal(rendered.ok, false);
  assert.equal("content" in rendered, false);
  assert.ok(rendered.diagnostics.some((diagnostic) =>
    diagnostic.code === "missing-value"
    && diagnostic.member === "WIDTH"));
});

test("keeps VHDL declarations and entity instantiation in a local block", () => {
  const target = {
    name: "parameterized_entity",
    language: "vhdl",
    kind: "entity",
    parameters: [{
      name: "WIDTH",
      kind: "parameter",
      typeText: "natural",
      dimensions: [],
      defaultValue: "4",
    }],
    ports: [{
      name: "data",
      direction: "in",
      typeText: "std_logic_vector(WIDTH - 1 downto 0)",
      dimensions: [],
    }],
    unresolved: [],
  };
  const rendered = renderInstantiationWithSignals(target, {});
  assert.equal(rendered.ok, true, JSON.stringify(rendered.diagnostics));
  const lines = rendered.content.trimEnd().split("\n");
  assert.equal(lines[0], "  u_parameterized_entity_signals : block");
  assert.equal(lines[1], "    constant WIDTH : natural := 4;");
  assert.equal(
    lines[2],
    "    signal data : std_logic_vector(WIDTH - 1 downto 0);",
  );
  assert.equal(lines[3], "  begin");
  assert.match(lines[4], /u_parameterized_entity : entity work\.parameterized_entity/);
  assert.equal(lines.at(-1), "  end block u_parameterized_entity_signals;");

  const customInstance = renderInstantiationWithSignals(target, {
    instanceName: "data_path",
  });
  assert.equal(
    customInstance.ok,
    true,
    JSON.stringify(customInstance.diagnostics),
  );
  assert.match(customInstance.content, /^\s+data_path_signals : block/m);
  assert.match(customInstance.content, /^\s+end block data_path_signals;/m);
});
