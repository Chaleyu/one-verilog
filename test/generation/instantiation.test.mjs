import assert from "node:assert/strict";
import { test } from "node:test";

import {
  escapeVhdlIdentifier,
  escapeVerilogIdentifier,
  instantiateVhdlEntity,
  instantiateVeribleModule,
  renderInstantiationSignals,
  targetFromVeribleModule,
  targetFromVhdlEntity,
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

test("escapes Verilog keywords and VHDL extended identifiers", () => {
  assert.equal(escapeVerilogIdentifier("data_bus"), "data_bus");
  assert.equal(escapeVerilogIdentifier("input"), "\\input ");
  assert.equal(escapeVerilogIdentifier("data-bus"), "\\data-bus ");
  assert.equal(escapeVhdlIdentifier("data_bus"), "data_bus");
  assert.equal(escapeVhdlIdentifier("entity"), "\\entity\\");
  assert.equal(escapeVhdlIdentifier("\\CPU Core\\"), "\\CPU Core\\");
});

test("generates declaration-order named parameter and port associations", () => {
  const generated = instantiateVeribleModule(
    verilogModule({
      name: "child-core",
      parameters: [
        {
          name: "SECOND",
          kind: "parameter",
          typeText: "int",
          packedDimensions: [],
          unpackedDimensions: [],
          defaultValue: { text: "2" },
        },
        {
          name: "FIRST",
          kind: "parameter",
          typeText: "int",
          packedDimensions: [],
          unpackedDimensions: [],
          defaultValue: { text: "1" },
        },
      ],
      ports: [
        { name: "data-bus", direction: "input", typeText: "logic [3:0]" },
        { name: "input", direction: "output", typeText: "logic" },
      ],
    }),
    "systemverilog",
    {
      instanceName: "input",
      parameterOverrides: { FIRST: "8 + 1", SECOND: "WIDTH" },
      portConnections: { "data-bus": "source_data", input: "" },
    },
  );

  assert.equal(generated.ok, true, JSON.stringify(generated.diagnostics));
  assert.equal(
    generated.content,
    [
      "\\child-core #(",
      "  .SECOND(WIDTH),",
      "  .FIRST(8 + 1)",
      ") \\input (",
      "  .\\data-bus (source_data),",
      "  .\\input ()",
      ");",
      "",
    ].join("\n"),
  );
});

test("generates VHDL entity instantiation with original casing and escaping", () => {
  const generated = instantiateVhdlEntity(
    vhdlEntity({
      name: "\\CPU Core\\",
      generics: [{
        name: "WIDTH",
        typeText: "positive",
        defaultValue: "8",
      }],
      ports: [{
        name: "\\data bus\\",
        direction: "inout",
        typeText: "std_logic_vector(WIDTH - 1 downto 0)",
      }],
    }),
    {
      library: "cpu_lib",
      architecture: "rtl",
      parameterOverrides: { width: "16" },
      portConnections: { "\\data bus\\": "" },
    },
  );

  assert.equal(generated.ok, true, JSON.stringify(generated.diagnostics));
  assert.equal(
    generated.content,
    [
      "\\u_CPU Core\\ : entity cpu_lib.\\CPU Core\\(rtl)",
      "  generic map (",
      "    WIDTH => 16",
      "  )",
      "  port map (",
      "    \\data bus\\ => open",
      "  );",
      "",
    ].join("\n"),
  );
});

test("rejects unknown, missing, and unsafe associations without partial code", () => {
  const base = verilogModule({
    parameters: [{
      name: "WIDTH",
      kind: "parameter",
      typeText: "int",
      packedDimensions: [],
      unpackedDimensions: [],
      defaultValue: undefined,
    }],
    ports: [{ name: "clock", direction: "input", typeText: "logic" }],
  });

  const missing = instantiateVeribleModule(base, "systemverilog");
  assert.equal(missing.ok, true, "Instantiation alone may rely on unresolved target defaults.");

  const unknownParameter = instantiateVeribleModule(base, "systemverilog", {
    parameterOverrides: { DEPTH: "4" },
  });
  assert.equal(unknownParameter.ok, false);
  assert.ok(unknownParameter.diagnostics.some((item) =>
    item.code === "unknown-member"));

  const unknownPort = instantiateVeribleModule(base, "systemverilog", {
    portConnections: { reset: "rst_n" },
  });
  assert.equal(unknownPort.ok, false);
  assert.ok(unknownPort.diagnostics.some((item) =>
    item.code === "unknown-member"));

  const emptyName = instantiateVeribleModule(base, "systemverilog", {
    instanceName: "",
  });
  assert.equal(emptyName.ok, false);
  assert.ok(emptyName.diagnostics.some((item) =>
    /empty/i.test(item.message)));

  const whitespaceName = instantiateVeribleModule(base, "systemverilog", {
    instanceName: "bad name",
  });
  assert.equal(whitespaceName.ok, false);
  assert.ok(whitespaceName.diagnostics.some((item) =>
    /whitespace/i.test(item.message)));
});

test("refuses macro-derived interfaces instead of inventing missing ports", () => {
  const generated = instantiateVeribleModule(
    verilogModule({
      unresolved: [{
        code: "macro-call",
        message: "Port list produced by a macro is unresolved.",
      }],
    }),
    "systemverilog",
  );
  assert.equal(generated.ok, false);
  assert.ok(generated.diagnostics.some((item) =>
    item.code === "incomplete-interface"
    && /macro/i.test(item.message)));

  const complexPortList = instantiateVeribleModule(
    verilogModule({
      ports: [{
        name: "b",
        packedDimensions: [],
        unpackedDimensions: [],
      }],
      unresolved: [{
        code: "non-ansi-port-list-unresolved",
        message: "The expression .a(bus[0]) is unresolved.",
      }],
    }),
    "verilog",
  );
  assert.equal(complexPortList.ok, false);
  assert.equal("content" in complexPortList, false);
  assert.ok(complexPortList.diagnostics.some((item) =>
    item.code === "incomplete-interface"
    && /port-list/i.test(item.message)));

  const macroDefinition = instantiateVeribleModule(
    verilogModule({
      unresolved: [{
        code: "macro-definition",
        message: "A macro definition is unresolved.",
      }],
    }),
    "verilog",
  );
  assert.equal(macroDefinition.ok, false);
  assert.equal("content" in macroDefinition, false);
  assert.ok(macroDefinition.diagnostics.some((item) =>
    item.code === "incomplete-interface"));
});

test("allows simple non-ANSI formal names for instantiation but not signal declarations", () => {
  const module = verilogModule({
    name: "foo",
    ports: [{
      name: "a",
      packedDimensions: [],
      unpackedDimensions: [],
    }, {
      name: "b",
      packedDimensions: [],
      unpackedDimensions: [],
    }],
    unresolved: [{
      code: "non-ansi-header-port",
      message: "Port a has a body declaration.",
    }, {
      code: "non-ansi-header-port",
      message: "Port b has a body declaration.",
    }],
  });

  const instantiated = instantiateVeribleModule(module, "verilog");
  assert.equal(instantiated.ok, true, JSON.stringify(instantiated.diagnostics));
  assert.equal(
    instantiated.content,
    [
      "foo u_foo(",
      "  .a(a),",
      "  .b(b)",
      ");",
      "",
    ].join("\n"),
  );

  const signals = renderInstantiationSignals(
    targetFromVeribleModule(module, "verilog"),
  );
  assert.equal(signals.ok, false);
  assert.equal("content" in signals, false);
  assert.deepEqual(
    signals.diagnostics
      .filter((diagnostic) => diagnostic.code === "incomplete-interface")
      .map((diagnostic) => diagnostic.member),
    ["a", "a", "b", "b"],
  );
  assert.ok(signals.diagnostics.some((diagnostic) =>
    /direction/i.test(diagnostic.message)));
  assert.ok(signals.diagnostics.some((diagnostic) =>
    /type/i.test(diagnostic.message)));
});

test("reports a Verible limitation instead of emitting invalid escaped named parameters", () => {
  const generated = instantiateVeribleModule(
    verilogModule({
      parameters: [{
        name: "\\WIDTH-LIMIT",
        kind: "parameter",
        typeText: "int",
        packedDimensions: [],
        unpackedDimensions: [],
        defaultValue: { text: "8" },
      }],
    }),
    "systemverilog",
    { parameterOverrides: { "\\WIDTH-LIMIT": "16" } },
  );
  assert.equal(generated.ok, false);
  assert.ok(generated.diagnostics.some((item) =>
    item.code === "unsupported-type"
    && /Verible/.test(item.message)));
});

test("keeps VHDL basic names case-insensitive and extended names case-sensitive", () => {
  const entity = vhdlEntity({
    generics: [
      { name: "WIDTH", typeText: "positive", defaultValue: "8" },
      { name: "\\Width\\", typeText: "positive", defaultValue: "2" },
      { name: "\\width\\", typeText: "positive", defaultValue: "3" },
    ],
    ports: [
      { name: "\\Data\\", direction: "in", typeText: "bit" },
      { name: "\\data\\", direction: "in", typeText: "bit" },
    ],
  });
  const generated = instantiateVhdlEntity(entity, {
    parameterOverrides: {
      width: "16",
      "\\Width\\": "4",
      "\\width\\": "5",
    },
    portConnections: {
      "\\Data\\": "upper_data",
      "\\data\\": "lower_data",
    },
  });
  assert.equal(generated.ok, true, JSON.stringify(generated.diagnostics));
  assert.match(generated.content, /WIDTH => 16/);
  assert.match(generated.content, /\\Width\\ => 4/);
  assert.match(generated.content, /\\width\\ => 5/);

  const wrongExtendedCase = instantiateVhdlEntity(entity, {
    parameterOverrides: { "\\WIDTH\\": "9" },
  });
  assert.equal(wrongExtendedCase.ok, false);
  assert.ok(wrongExtendedCase.diagnostics.some((item) =>
    item.code === "unknown-member"));
});

test("renders ANSI SystemVerilog signals with dependent and unpacked dimensions", () => {
  const target = targetFromVeribleModule(verilogModule({
    name: "signal_leaf",
    ports: [
      {
        name: "data_i",
        direction: "input",
        typeText: "logic [WIDTH-1:0]",
        packedDimensions: [],
        unpackedDimensions: [{ text: "[2]" }],
      },
      {
        name: "payload_o",
        direction: "output",
        typeText: "pkg::payload_t",
        packedDimensions: [],
        unpackedDimensions: [],
      },
    ],
  }), "systemverilog");

  const rendered = renderInstantiationSignals(target);
  assert.equal(rendered.ok, true, JSON.stringify(rendered.diagnostics));
  assert.deepEqual(rendered.content.lines, [
    "  logic [WIDTH-1:0] data_i[2];",
    "  pkg::payload_t payload_o;",
  ]);
  assert.deepEqual(rendered.content.declarations, [
    {
      name: "data_i",
      language: "systemverilog",
      direction: "input",
      typeText: "logic [WIDTH-1:0]",
      dimensions: ["[2]"],
    },
    {
      name: "payload_o",
      language: "systemverilog",
      direction: "output",
      typeText: "pkg::payload_t",
      dimensions: [],
    },
  ]);
});

test("requires explicit per-port storage for legacy Verilog ranges", () => {
  const target = targetFromVeribleModule(verilogModule({
    name: "legacy_leaf",
    ports: [
      {
        name: "data_i",
        direction: "input",
        typeText: "[WIDTH-1:0]",
        packedDimensions: [],
        unpackedDimensions: [],
      },
      {
        name: "data_o",
        direction: "output",
        typeText: "[DEPTH-1:0]",
        packedDimensions: [],
        unpackedDimensions: [],
      },
    ],
  }), "verilog");

  const missing = renderInstantiationSignals(target);
  assert.equal(missing.ok, false);
  assert.equal("content" in missing, false);
  assert.deepEqual(
    missing.diagnostics
      .filter((diagnostic) => diagnostic.code === "incomplete-interface")
      .map((diagnostic) => diagnostic.member),
    ["data_i", "data_o"],
  );

  const rendered = renderInstantiationSignals(target, {
    verilogStorage: { data_i: "wire", data_o: "reg" },
  });
  assert.equal(rendered.ok, true, JSON.stringify(rendered.diagnostics));
  assert.deepEqual(rendered.content.lines, [
    "  wire [WIDTH-1:0] data_i;",
    "  reg [DEPTH-1:0] data_o;",
  ]);
});

test("preserves explicit Verilog storage and rejects redundant or invalid options", () => {
  const target = targetFromVeribleModule(verilogModule({
    name: "storage_leaf",
    ports: [
      {
        name: "wire_i",
        direction: "input",
        typeText: "wire [WIDTH-1:0]",
        packedDimensions: [],
        unpackedDimensions: [],
      },
      {
        name: "reg_o",
        direction: "output",
        typeText: "reg [WIDTH-1:0]",
        packedDimensions: [],
        unpackedDimensions: [],
      },
    ],
  }), "verilog");

  const preserved = renderInstantiationSignals(target);
  assert.equal(preserved.ok, true, JSON.stringify(preserved.diagnostics));
  assert.deepEqual(preserved.content.lines, [
    "  wire [WIDTH-1:0] wire_i;",
    "  reg [WIDTH-1:0] reg_o;",
  ]);

  const redundant = renderInstantiationSignals(target, {
    verilogStorage: { wire_i: "wire" },
  });
  assert.equal(redundant.ok, false);
  assert.ok(redundant.diagnostics.some((diagnostic) =>
    diagnostic.code === "invalid-option"
    && diagnostic.member === "wire_i"
    && /redundant/i.test(diagnostic.message)));

  const unknown = renderInstantiationSignals(target, {
    verilogStorage: { missing: "logic" },
  });
  assert.equal(unknown.ok, false);
  assert.ok(unknown.diagnostics.some((diagnostic) =>
    diagnostic.code === "invalid-option"
    && diagnostic.member === "missing"
    && /unknown port/i.test(diagnostic.message)));

  const invalidStorage = renderInstantiationSignals(target, {
    verilogStorage: { wire_i: "tri" },
  });
  assert.equal(invalidStorage.ok, false);
  assert.ok(invalidStorage.diagnostics.some((diagnostic) =>
    diagnostic.code === "invalid-option"
    && /wire, reg, or logic/i.test(diagnostic.message)));
});

test("renders VHDL companion signals through the shared declaration formatter", () => {
  const target = targetFromVhdlEntity(vhdlEntity({
    name: "signal_entity",
    ports: [{
      name: "Data_I",
      direction: "in",
      typeText: "std_logic_vector(WIDTH - 1 downto 0)",
    }, {
      name: "ready_o",
      direction: "out",
      typeText: "std_logic",
    }],
  }));

  const rendered = renderInstantiationSignals(target, { indent: "\t" });
  assert.equal(rendered.ok, true, JSON.stringify(rendered.diagnostics));
  assert.deepEqual(rendered.content.lines, [
    "\tsignal Data_I : std_logic_vector(WIDTH - 1 downto 0);",
    "\tsignal ready_o : std_logic;",
  ]);
  assert.deepEqual(
    rendered.content.declarations.map((declaration) => declaration.direction),
    ["in", "out"],
  );
});

test("rejects incomplete signal interfaces without aggregate partial output", () => {
  const nonAnsi = targetFromVeribleModule(verilogModule({
    name: "non_ansi",
    ports: [{
      name: "legacy_port",
      packedDimensions: [],
      unpackedDimensions: [],
    }],
    unresolved: [{
      code: "non-ansi-header-port",
      message: "The non-ANSI body declaration was not inferred.",
    }],
  }), "verilog");
  const missingInterface = renderInstantiationSignals(nonAnsi);
  assert.equal(missingInterface.ok, false);
  assert.equal("content" in missingInterface, false);
  assert.ok(missingInterface.diagnostics.some((diagnostic) =>
    diagnostic.code === "incomplete-interface"
    && /non-ANSI|direction|type/i.test(diagnostic.message)));

  const mixed = targetFromVeribleModule(verilogModule({
    name: "mixed_ports",
    ports: [{
      name: "ok_i",
      direction: "input",
      typeText: "logic",
      packedDimensions: [],
      unpackedDimensions: [],
    }, {
      name: "needs_storage_i",
      direction: "input",
      typeText: "[WIDTH-1:0]",
      packedDimensions: [],
      unpackedDimensions: [],
    }],
  }), "systemverilog");
  const partial = renderInstantiationSignals(mixed);
  assert.equal(partial.ok, false);
  assert.equal("content" in partial, false);
  assert.ok(partial.diagnostics.some((diagnostic) =>
    diagnostic.code === "incomplete-interface"
    && diagnostic.member === "needs_storage_i"));

  const wrongKind = renderInstantiationSignals({
    ...mixed,
    kind: "entity",
  });
  assert.equal(wrongKind.ok, false);
  assert.ok(wrongKind.diagnostics.some((diagnostic) =>
    diagnostic.code === "invalid-declaration"));

  const badIndent = renderInstantiationSignals(mixed, { indent: "\r\n  " });
  assert.equal(badIndent.ok, false);
  assert.ok(badIndent.diagnostics.some((diagnostic) =>
    diagnostic.code === "invalid-option"
    && /line ending/i.test(diagnostic.message)));
});

test("keeps default instantiation preview free of companion declarations", () => {
  const module = verilogModule({
    name: "preview_leaf",
    parameters: [{
      name: "WIDTH",
      kind: "parameter",
      typeText: "int",
      packedDimensions: [],
      unpackedDimensions: [],
      defaultValue: { text: "8" },
    }],
    ports: [{
      name: "data_i",
      direction: "input",
      typeText: "logic [WIDTH-1:0]",
      packedDimensions: [],
      unpackedDimensions: [{ text: "[2]" }],
    }],
  });
  const generated = instantiateVeribleModule(module, "systemverilog", {
    parameterOverrides: { WIDTH: "WIDTH_LOCAL" },
  });
  assert.equal(generated.ok, true, JSON.stringify(generated.diagnostics));
  assert.equal(
    generated.content,
    [
      "preview_leaf#(",
      "  .WIDTH(WIDTH_LOCAL)",
      ") u_preview_leaf(",
      "  .data_i(data_i)",
      ");",
      "",
    ].join("\n"),
  );
  assert.doesNotMatch(generated.content, /logic|\[WIDTH-1:0\] data_i\[2\]/);
});
