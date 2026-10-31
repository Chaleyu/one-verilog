import assert from "node:assert/strict";
import { test } from "node:test";

import {
  generateVhdlEntityTestbench,
  generateVeribleModuleTestbench,
} from "../../dist/generation/index.js";

function verilogModule(overrides = {}) {
  return {
    name: "leaf",
    parameters: [],
    ports: [],
    unresolved: [],
    ...overrides,
  };
}

function vhdlEntity(overrides = {}) {
  return {
    name: "Child",
    generics: [],
    ports: [],
    ...overrides,
  };
}

test("creates an editable SV testbench preserving parameter types and dimensions", () => {
  const generated = generateVeribleModuleTestbench(
    verilogModule({
      parameters: [
        {
          name: "WIDTH",
          kind: "parameter",
          typeText: "int",
          packedDimensions: [],
          unpackedDimensions: [],
          defaultValue: { text: "8" },
        },
        {
          name: "COPY",
          kind: "parameter",
          typeText: "int",
          packedDimensions: [],
          unpackedDimensions: [{ text: "[2]" }],
          defaultValue: { text: "WIDTH" },
        },
      ],
      ports: [
        { name: "clk", direction: "input", typeText: "logic" },
        {
          name: "data_i",
          direction: "input",
          typeText: "logic [WIDTH-1:0]",
          unpackedDimensions: [{ text: "[2]" }],
        },
        {
          name: "data_o",
          direction: "output",
          typeText: "logic [WIDTH-1:0]",
        },
      ],
    }),
    "systemverilog",
    { parameterOverrides: { WIDTH: "16" } },
  );

  assert.equal(generated.ok, true, JSON.stringify(generated.diagnostics));
  assert.match(generated.content, /localparam int WIDTH = 16;/);
  assert.match(generated.content, /localparam int COPY\[2\] = WIDTH;/);
  assert.match(generated.content, /\.WIDTH\(WIDTH\),\n\s+\.COPY\(COPY\)/);
  assert.match(generated.content, /logic \[WIDTH-1:0\] data_i\[2\];/);
  assert.match(generated.content, /TODO: Add stimulus/);
  assert.doesNotMatch(generated.content, /always|initial|reset\s*=|#5/);
});

test("creates a VHDL testbench with constants and named maps", () => {
  const generated = generateVhdlEntityTestbench(
    vhdlEntity({
      name: "\\CPU Core\\",
      generics: [{
        name: "WIDTH",
        typeText: "positive",
        defaultValue: "8",
      }],
      ports: [
        {
          name: "\\data bus\\",
          direction: "in",
          typeText: "std_logic_vector(WIDTH - 1 downto 0)",
        },
      ],
    }),
  );

  assert.equal(generated.ok, true, JSON.stringify(generated.diagnostics));
  assert.match(generated.content, /entity \\CPU Core_tb\\ is/);
  assert.match(generated.content, /constant WIDTH : positive := 8;/);
  assert.match(generated.content, /signal \\data bus\\ : std_logic_vector/);
  assert.match(generated.content, /WIDTH => WIDTH/);
  assert.match(generated.content, /\\data bus\\ => \\data bus\\/);
});

test("refuses incomplete and unconstrained testbench interfaces", () => {
  const missingDirection = generateVeribleModuleTestbench(
    verilogModule({
      ports: [{ name: "a", typeText: "logic" }],
    }),
    "systemverilog",
  );
  assert.equal(missingDirection.ok, false);
  assert.ok(missingDirection.diagnostics.some((item) =>
    item.code === "incomplete-interface"));

  const unconstrained = generateVhdlEntityTestbench(
    vhdlEntity({
      ports: [{
        name: "data",
        direction: "in",
        typeText: "std_logic_vector",
      }],
    }),
  );
  assert.equal(unconstrained.ok, false);
  assert.ok(unconstrained.diagnostics.some((item) =>
    item.code === "incomplete-interface"
    && /unconstrained/i.test(item.message)));

  const modport = generateVeribleModuleTestbench(
    verilogModule({
      ports: [{
        name: "bus",
        direction: "inout",
        typeText: "bus_if.master",
      }],
    }),
    "systemverilog",
  );
  assert.equal(modport.ok, false);
  assert.ok(modport.diagnostics.some((item) =>
    item.code === "incomplete-interface"
    && /interface\/modport/i.test(item.message)));
});

test("refuses an interface parameter without a default or override", () => {
  const generated = generateVeribleModuleTestbench(
    verilogModule({
      parameters: [{
        name: "WIDTH",
        kind: "parameter",
        typeText: "int",
        packedDimensions: [],
        unpackedDimensions: [],
        defaultValue: undefined,
      }],
    }),
    "systemverilog",
  );
  assert.equal(generated.ok, false);
  assert.ok(generated.diagnostics.some((item) =>
    item.code === "missing-value" && item.member === "WIDTH"));
});

test("keeps escaped SV parameters at their defaults when named override is unsupported", () => {
  const module = verilogModule({
    parameters: [{
      name: "\\WIDTH-LIMIT",
      kind: "parameter",
      typeText: "int",
      packedDimensions: [],
      unpackedDimensions: [],
      defaultValue: { text: "8" },
    }],
    ports: [{
      name: "data",
      direction: "input",
      typeText: "logic [\\WIDTH-LIMIT - 1:0]",
    }],
  });
  const generated = generateVeribleModuleTestbench(
    module,
    "systemverilog",
  );
  assert.equal(generated.ok, true, JSON.stringify(generated.diagnostics));
  assert.match(generated.content, /localparam int \\WIDTH-LIMIT  = 8;/);
  assert.doesNotMatch(generated.content, /#\(/);

  const override = generateVeribleModuleTestbench(
    module,
    "systemverilog",
    { parameterOverrides: { "\\WIDTH-LIMIT": "16" } },
  );
  assert.equal(override.ok, false);
  assert.ok(override.diagnostics.some((item) =>
    item.code === "unsupported-type"));
});

test("rejects unsafe custom testbench names", () => {
  const invalidVerilog = generateVeribleModuleTestbench(
    verilogModule(),
    "systemverilog",
    { testbenchName: "bad name" },
  );
  assert.equal(invalidVerilog.ok, false);
  assert.ok(invalidVerilog.diagnostics.some((item) =>
    item.member === "testbenchName"));

  const invalidVhdl = generateVhdlEntityTestbench(
    vhdlEntity(),
    { architectureName: "bad\\name" },
  );
  assert.equal(invalidVhdl.ok, false);
  assert.ok(invalidVhdl.diagnostics.some((item) =>
    item.member === "architectureName"));
});
