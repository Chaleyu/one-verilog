import assert from "node:assert/strict";
import { test } from "node:test";

import {
  classifyConstraintPortShape,
  constraintPortSignature,
  convertUcfToXdc,
  parseUcf,
  tclQuote,
} from "../../dist/constraints/index.js";

function convert(source, knownTopPorts = []) {
  return convertUcfToXdc(
    parseUcf(source, "file:///project/top.ucf"),
    { knownTopPorts, convertSimpleIoDelay: true },
  );
}

function port(name, direction) {
  return {
    name,
    direction,
    shape: { kind: "scalar" },
    dimensions: [],
  };
}

function vector(name, direction, left, right) {
  return {
    name,
    direction,
    shape: {
      kind: "vector",
      range: { left, right },
    },
    typeText: `logic [${String(left)}:${String(right)}]`,
    dimensions: [`[${String(left)}:${String(right)}]`],
  };
}

function ambiguous(name, direction, reason) {
  return {
    name,
    direction,
    shape: { kind: "ambiguous", reason },
    dimensions: [],
  };
}

test("parses comments, quoted punctuation, UTF-16 locations, and pipes", () => {
  const source = [
    "/* leading ; NET \"ignored\" */",
    "# line comment | =",
    "# emoji marker 😀",
    "NET \"clk#A\" TNM_NET = \"clock group\" |",
    "  IOSTANDARD = LVCMOS33 |",
    "  PULLDOWN;",
    "TIMESPEC \"TS clk\" = PERIOD \"clock group\" 10 ns HIGH 50 %;",
  ].join("\r\n");
  const document = parseUcf(source, "file:///project/top.ucf");
  assert.equal(document.issues.length, 0);
  assert.equal(document.statements.length, 2);
  const net = document.statements[0];
  assert.equal(net.kind, "net");
  assert.equal(net.net.value, "clk#A");
  assert.deepEqual(
    net.attributes.map((attribute) => [
      attribute.normalizedName,
      attribute.valueText,
    ]),
    [
      ["TNM_NET", "clock group"],
      ["IOSTANDARD", "LVCMOS33"],
      ["PULLDOWN", ""],
    ],
  );
  assert.equal(net.span.start.line, 4);
  assert.equal(net.span.start.column, 1);
  assert.equal(document.statements[1].span.start.line, 7);
});

test("converts deterministic port properties, period clock, and simple IO timing", () => {
  const source = [
    "NET \"clk\" LOC = \"A1\" | IOSTANDARD = LVCMOS33 | PULLUP | TNM_NET = \"clk_group\";",
    "TIMESPEC \"TS_clk\" = PERIOD \"clk_group\" 13.33 ns HIGH 50 %;",
    "NET \"data\" OFFSET = IN 5 ns BEFORE \"clk_group\" | IOSTANDARD = LVCMOS33;",
    "NET \"led\" OFFSET = OUT 6 ns AFTER \"clk_group\" | LOC = \"B2\" | DRIVE = 8 | SLEW = FAST | PULLDOWN;",
  ].join("\n");
  const result = convert(source, [
    port("clk", "input"),
    port("data", "input"),
    port("led", "output"),
  ]);
  assert.equal(result.report.status, "complete");
  assert.equal(result.report.partialCount, 0);
  assert.equal(result.report.manualCount, 0);
  assert.equal(result.xdc, [
    'set_property -dict {PACKAGE_PIN A1 IOSTANDARD LVCMOS33 PULLUP true} [get_ports {clk}]',
    'create_clock -name "TS_clk" -period "13.33" -waveform [list 0 "6.665"] [get_ports "clk"]',
    'set_input_delay -clock [get_clocks "TS_clk"] -max "8.33" [get_ports "data"]',
    'set_property IOSTANDARD "LVCMOS33" [get_ports "data"]',
    'set_output_delay -clock [get_clocks "TS_clk"] -max "7.33" [get_ports "led"]',
    'set_property -dict {PACKAGE_PIN B2 DRIVE 8 SLEW FAST PULLDOWN true} [get_ports {led}]',
    "",
  ].join("\n"));
});

test("groups only compatible properties and excludes conflicts or unsupported mappings", () => {
  const result = convert(
    'NET "clk" LOC = "A1" | IOSTANDARD = LVCMOS33 | UNKNOWN_PROP = keep_me | LOC = "B2";',
    [port("clk", "input")],
  );

  assert.equal(result.report.status, "partial");
  assert.equal(
    result.xdc,
    'set_property -dict {PACKAGE_PIN A1 IOSTANDARD LVCMOS33} [get_ports {clk}]\n',
  );
  assert.doesNotMatch(result.xdc, /B2|keep_me/u);
  assert.equal(result.report.items[0].conflicts[0].kind, "property-reuse");
  assert.match(result.report.items[0].reason, /UNKNOWN_PROP/u);
});

test("uses a quoted Tcl list when a grouped property cannot be brace-quoted", () => {
  const result = convert(
    'NET "clk" LOC = "A1" | IOSTANDARD = "LVCMOS33 } [exec bad";',
    [port("clk", "input")],
  );

  assert.equal(result.report.status, "complete");
  assert.equal(
    result.xdc,
    'set_property -dict [list PACKAGE_PIN A1 IOSTANDARD "LVCMOS33 } \\[exec bad"] [get_ports {clk}]\n',
  );
});

test("never invents an IOSTANDARD and preserves statement order", () => {
  const source = [
    "NET \"z\" LOC = \"C3\";",
    "NET \"a\" LOC = \"D4\";",
  ].join("\n");
  const result = convert(source, [
    port("z", "output"),
    port("a", "output"),
  ]);
  assert.equal(result.report.status, "complete");
  assert.equal(result.xdc.includes("IOSTANDARD"), false);
  assert.deepEqual(
    result.report.items.map((item) => item.span.start.line),
    [1, 2],
  );
  assert.ok(result.xdc.indexOf("C3") < result.xdc.indexOf("D4"));
});

test("classifies only known scalar and literal vector port shapes", () => {
  assert.deepEqual(
    classifyConstraintPortShape("systemverilog", {
      typeText: "logic [3:0]",
      packedDimensions: [{ text: "[3:0]", expressions: ["3", "0"] }],
      unpackedDimensions: [],
    }),
    { kind: "vector", range: { left: 3, right: 0 } },
  );
  assert.equal(
    classifyConstraintPortShape("systemverilog", {
      typeText: "integer",
      packedDimensions: [],
      unpackedDimensions: [],
    }).kind,
    "ambiguous",
  );
  assert.equal(
    classifyConstraintPortShape("systemverilog", {
      typeText: "pkg::word_t",
      packedDimensions: [],
      unpackedDimensions: [],
    }).kind,
    "ambiguous",
  );
  assert.equal(
    classifyConstraintPortShape("systemverilog", {
      typeText: "\\logic\\",
      packedDimensions: [],
      unpackedDimensions: [],
    }).kind,
    "ambiguous",
  );
  assert.equal(
    classifyConstraintPortShape("systemverilog", {
      typeText: "pkg::logic",
      packedDimensions: [],
      unpackedDimensions: [],
    }).kind,
    "ambiguous",
  );
  for (const customType of ["LOGIC", "Logic", "WIRE", "Wire"]) {
    assert.equal(
      classifyConstraintPortShape("systemverilog", {
        typeText: customType,
        packedDimensions: [],
        unpackedDimensions: [],
      }).kind,
      "ambiguous",
      `${customType} must remain an unknown SystemVerilog typedef`,
    );
  }
  assert.equal(
    classifyConstraintPortShape("systemverilog", {
      typeText: "logic [3:0][1:0]",
      packedDimensions: [{ text: "[3:0]", expressions: ["3", "0"] }],
      unpackedDimensions: [],
    }).kind,
    "ambiguous",
  );
  assert.deepEqual(
    classifyConstraintPortShape("verilog", {
      hasDeclaredDirection: true,
      packedDimensions: [],
      unpackedDimensions: [],
    }),
    { kind: "scalar" },
  );
  assert.equal(
    classifyConstraintPortShape("systemverilog", {
      packedDimensions: [],
      unpackedDimensions: [],
    }).kind,
    "ambiguous",
  );
  assert.equal(
    classifyConstraintPortShape("systemverilog", {
      typeText: "logic [WIDTH-1:0]",
      packedDimensions: [{
        text: "[WIDTH-1:0]",
        expressions: ["WIDTH-1", "0"],
      }],
      unpackedDimensions: [],
    }).kind,
    "ambiguous",
  );
  assert.deepEqual(
    classifyConstraintPortShape("vhdl", {
      typeText: "std_logic",
      packedDimensions: [],
      unpackedDimensions: [],
    }),
    { kind: "scalar" },
  );
  assert.deepEqual(
    classifyConstraintPortShape("vhdl", {
      typeText: "std_logic_vector(3 downto 0)",
      packedDimensions: [],
      unpackedDimensions: [],
    }),
    { kind: "vector", range: { left: 3, right: 0 } },
  );
  assert.equal(
    classifyConstraintPortShape("vhdl", {
      typeText: "std_logic_vector(0 downto 3)",
      packedDimensions: [],
      unpackedDimensions: [],
    }).kind,
    "ambiguous",
  );
  assert.equal(
    classifyConstraintPortShape("vhdl", {
      typeText: "std_logic_vector(3 to 0)",
      packedDimensions: [],
      unpackedDimensions: [],
    }).kind,
    "ambiguous",
  );
  assert.equal(
    classifyConstraintPortShape("vhdl", {
      typeText: "integer",
      packedDimensions: [],
      unpackedDimensions: [],
    }).kind,
    "ambiguous",
  );
  assert.equal(
    classifyConstraintPortShape("vhdl", {
      typeText: "bus_record",
      packedDimensions: [],
      unpackedDimensions: [],
    }).kind,
    "ambiguous",
  );

  const narrow = [vector("bus", "output", 3, 0)];
  const widened = [vector("bus", "output", 7, 0)];
  assert.notEqual(
    constraintPortSignature(narrow),
    constraintPortSignature(widened),
  );
  assert.notEqual(
    constraintPortSignature(narrow),
    constraintPortSignature([{
      ...narrow[0],
      typeText: "logic [3:0] signed",
    }]),
  );
});

test("converts literal bus bits and whole-vector non-LOC properties", () => {
  const result = convert([
    "NET \"led[0]\" LOC = \"A1\";",
    "NET \"led<1>\" LOC = \"B2\";",
    "NET \"led\" LOC = \"C3\";",
    "NET \"led\" IOSTANDARD = LVCMOS18 | DRIVE = 8 | SLEW = FAST | PULLUP;",
  ].join("\n"), [vector("led", "output", 3, 0)]);

  assert.equal(result.report.status, "partial");
  assert.equal(result.report.items[0].disposition, "converted");
  assert.equal(result.report.items[1].disposition, "converted");
  assert.equal(result.report.items[2].disposition, "manual");
  assert.equal(result.report.items[3].disposition, "converted");
  assert.match(
    result.xdc,
    /set_property PACKAGE_PIN "A1" \[get_ports "led\\\[0\\\]"\]/u,
  );
  assert.match(
    result.xdc,
    /set_property PACKAGE_PIN "B2" \[get_ports "led\\\[1\\\]"\]/u,
  );
  assert.doesNotMatch(result.xdc, /PACKAGE_PIN "C3"/u);
  assert.match(
    result.xdc,
    /set_property -dict \{IOSTANDARD LVCMOS18 DRIVE 8 SLEW FAST PULLUP true\} \[get_ports \{led\}\]/u,
  );
  assert.match(result.report.items[2].reason, /whole vector cannot receive one pin/u);
});

test("keeps invalid, parameterized, and unresolved bus shapes manual", () => {
  const result = convert([
    "NET \"bus[4]\" LOC = \"A1\";",
    "NET \"bus[-1]\" LOC = \"A2\";",
    "NET \"bus[WIDTH-1]\" LOC = \"A3\";",
    "NET \"paramBus[0]\" LOC = \"A4\";",
    "NET \"recordBus\" LOC = \"A5\";",
    "NET \"scalar[0]\" LOC = \"A6\";",
  ].join("\n"), [
    vector("bus", "output", 3, 0),
    ambiguous("paramBus", "output", "Packed range uses a parameter."),
    ambiguous("recordBus", "output", "Record type is not a bit vector."),
    port("scalar", "output"),
  ]);

  assert.equal(result.report.status, "manual");
  assert.equal(result.report.manualCount, 6);
  assert.equal(result.xdc, "");
  assert.match(result.report.items[0].reason, /outside the declared literal range/u);
  assert.match(
    result.report.items[1].reason,
    /non-negative literal bit selector/u,
  );
  assert.match(result.report.items[3].reason, /unresolved port shape/u);
  assert.match(result.report.items[5].reason, /bit from a scalar/u);
});

test("uses canonical literal-bit identity for conflicts and provenance", () => {
  const result = convert([
    "NET \"bus<0>\" LOC = \"A1\";",
    "NET \"bus[0]\" LOC = \"B2\";",
    "NET \"bus<1>\" PULLUP;",
    "NET \"bus[1]\" PULLDOWN;",
    "NET \"other\" LOC = \"A1\";",
  ].join("\n"), [
    vector("bus", "output", 3, 0),
    port("other", "output"),
  ]);

  assert.equal(result.report.status, "partial");
  assert.equal(result.report.items[1].conflicts[0].kind, "property-reuse");
  assert.equal(result.report.items[3].conflicts[0].kind, "pull-mode");
  assert.equal(result.report.items[4].conflicts[0].kind, "pin-reuse");
  assert.match(result.report.items[1].conflicts[0].otherRaw, /bus<0>/u);
  assert.match(result.report.items[3].conflicts[0].otherRaw, /bus<1>/u);
  assert.match(result.reportMarkdown, /NET "bus<0>"/u);
  assert.equal(result.xdc.includes('get_ports "bus\\[0\\]"'), true);
  assert.equal(result.xdc.includes('get_ports "bus\\[1\\]"'), true);
  assert.equal(result.xdc.includes('get_ports "other"'), false);
});

test("detects whole-vector and bit property overlap in both directions", () => {
  const wholeThenBit = convert([
    "NET \"bus\" IOSTANDARD = LVCMOS18;",
    "NET \"bus<0>\" IOSTANDARD = LVCMOS33;",
  ].join("\n"), [vector("bus", "output", 3, 0)]);
  assert.equal(wholeThenBit.report.status, "partial");
  assert.equal(wholeThenBit.report.items[1].disposition, "manual");
  assert.equal(
    wholeThenBit.report.items[1].conflicts[0].kind,
    "property-reuse",
  );
  assert.match(wholeThenBit.report.items[1].conflicts[0].otherRaw, /NET "bus"/u);
  assert.equal(wholeThenBit.xdc.includes("LVCMOS33"), false);

  const bitThenWhole = convert([
    "NET \"bus<1>\" PULLUP;",
    "NET \"bus\" PULLDOWN;",
  ].join("\n"), [vector("bus", "output", 3, 0)]);
  assert.equal(bitThenWhole.report.status, "partial");
  assert.equal(bitThenWhole.report.items[1].disposition, "manual");
  assert.equal(bitThenWhole.report.items[1].conflicts[0].kind, "pull-mode");
  assert.match(bitThenWhole.report.items[1].conflicts[0].otherRaw, /bus<1>/u);
  assert.equal(bitThenWhole.xdc.includes("PULLDOWN"), false);
});

test("reports every manual and partially converted statement without dropping source", () => {
  const source = [
    "NET \"led\" LOC = \"A1\" | UNKNOWN_PROP = keep_me;",
    "NET \"internal_net\" IOSTANDARD = LVCMOS33;",
    "NET \"top/*\" LOC = \"B2\";",
    "TIMESPEC \"TS_complex\" = FROM \"PAD:pad\" TO \"FFS:ff\" 4 ns;",
    "TIMESPEC \"TS_no_duty\" = PERIOD \"clk_group\" 10 ns;",
    "NET \"clk\" TNM_NET = \"clk_group\";",
    "TIMEGRP \"g1\" = FFS;",
    "TIMESPEC \"TS_tig\" = FROM \"FFS:ff1\" TO \"FFS:ff2\" TIG;",
  ].join("\n");
  const result = convert(source, [port("led", "output")]);
  assert.equal(result.report.status, "partial");
  assert.equal(result.report.manualCount, 7);
  assert.equal(result.report.partialCount, 1);
  assert.match(result.xdc, /PACKAGE_PIN "A1"/);
  assert.equal(result.xdc.includes("keep_me"), false);
  for (const item of result.report.items) {
    assert.ok(item.raw.length > 0);
    if (item.disposition !== "converted") {
      assert.ok(item.reason);
    }
  }
  assert.match(result.reportMarkdown, /UNKNOWN_PROP = keep_me/);
  assert.match(result.reportMarkdown, /FROM \"PAD:pad\" TO \"FFS:ff\"/);
});

test("detects duplicate property conflicts and does not emit later overrides", () => {
  const source = [
    "NET \"led\" LOC = \"A1\";",
    "NET \"led\" LOC = \"B2\";",
  ].join("\n");
  const result = convert(source, [port("led", "output")]);
  assert.equal(result.report.status, "partial");
  assert.equal(result.report.items[0].disposition, "converted");
  assert.equal(result.report.items[1].disposition, "manual");
  assert.match(result.report.items[1].reason, /conflicts|repeats/);
  assert.equal(result.xdc.includes("B2"), false);
});

test("requires a unique exact TNM_NET and fully specified primary period", () => {
  const duplicate = convert([
    "NET \"clk_a\" TNM_NET = \"clk\";",
    "NET \"clk_b\" TNM_NET = \"clk\";",
    "TIMESPEC \"TS\" = PERIOD \"clk\" 10 ns HIGH 50 %;",
  ].join("\n"), [
    port("clk_a", "input"),
    port("clk_b", "input"),
  ]);
  assert.equal(duplicate.xdc, "");
  assert.equal(duplicate.report.status, "manual");
  assert.match(duplicate.report.items[2].reason, /exact known input-top-port TNM_NET/);

  const wildcard = convert([
    "NET \"clk*\" TNM_NET = \"clk\";",
    "TIMESPEC \"TS\" = PERIOD \"clk\" 10 ns HIGH 6 ns;",
  ].join("\n"));
  assert.equal(wildcard.xdc, "");
  assert.equal(wildcard.report.status, "manual");

  const generatedClock = convert([
    "NET \"clk_generated\" TNM_NET = \"generated_group\";",
    "TIMESPEC \"TS_generated\" = PERIOD \"generated_group\" 8 ns HIGH 50 %;",
  ].join("\n"), [port("board_clk", "input")]);
  assert.equal(generatedClock.xdc, "");
  assert.equal(generatedClock.report.status, "manual");
  assert.match(
    generatedClock.report.items[1].reason,
    /direction unlisted.*only an input top port/,
  );

  const duplicatePeriods = convert([
    "NET \"clk\" TNM_NET = \"clk_group\";",
    "TIMESPEC \"TS_bad\" = PERIOD \"clk_group\" 10 ns;",
    "TIMESPEC \"TS_good\" = PERIOD \"clk_group\" 10 ns HIGH 50 %;",
  ].join("\n"), [port("clk", "input")]);
  assert.equal(duplicatePeriods.xdc, "");
  assert.equal(duplicatePeriods.report.status, "manual");
});

test("supports period units and duty as time without rounding to coarse text", () => {
  const source = [
    "NET \"clk\" TNM_NET = \"clk_group\";",
    "TIMESPEC \"TS\" = PERIOD \"clk_group\" 13330 ps HIGH 3.5 ns;",
  ].join("\n");
  const result = convert(source, [port("clk", "input")]);
  assert.equal(result.report.status, "complete");
  assert.match(result.xdc, /-period "13.33"/);
  assert.match(result.xdc, /\[list 0 "3.5"\]/);
});

test("does not emit IO delay before its referenced clock in source order", () => {
  const source = [
    "NET \"data_i\" OFFSET = IN 2 ns BEFORE \"clk_group\";",
    "NET \"clk\" TNM_NET = \"clk_group\";",
    "TIMESPEC \"TS_clk\" = PERIOD \"clk_group\" 10 ns HIGH 50 %;",
  ].join("\n");
  const result = convert(source, [
    port("data_i", "input"),
    port("clk", "input"),
  ]);
  assert.equal(result.report.status, "partial");
  assert.equal(result.xdc.includes("set_input_delay"), false);
  assert.match(result.report.items[0].reason, /previously declared/);
  assert.match(result.xdc, /create_clock/);
});

test("uses official period-relative OFFSET values with max-only constraints", () => {
  const result = convert([
    "NET \"clk_in\" TNM_NET = \"input_group\";",
    "TIMESPEC \"TS_input\" = PERIOD \"input_group\" 10 ns HIGH 50 %;",
    "NET \"data_i\" OFFSET = IN 8 ns BEFORE \"input_group\";",
    "NET \"clk_out\" TNM_NET = \"output_group\";",
    "TIMESPEC \"TS_output\" = PERIOD \"output_group\" 20 ns HIGH 50 %;",
    "NET \"data_o\" OFFSET = OUT 12 ns AFTER \"output_group\";",
  ].join("\n"), [
    port("clk_in", "input"),
    port("data_i", "input"),
    port("clk_out", "input"),
    port("data_o", "output"),
  ]);

  assert.equal(result.report.status, "complete");
  assert.match(
    result.xdc,
    /set_input_delay -clock \[get_clocks "TS_input"\] -max "2" \[get_ports "data_i"\]/u,
  );
  assert.match(
    result.xdc,
    /set_output_delay -clock \[get_clocks "TS_output"\] -max "8" \[get_ports "data_o"\]/u,
  );
  assert.doesNotMatch(result.xdc, /\s-min\s/u);
  assert.doesNotMatch(result.xdc, /get_nets "clk_(?:in|out)"/u);
});

test("preserves legal negative period-relative delays and LOW clock fall edge", () => {
  const result = convert([
    "NET \"clk_low\" TNM_NET = \"low_group\";",
    "TIMESPEC \"TS_low\" = PERIOD \"low_group\" 10 ns LOW 40 %;",
    "NET \"data_i\" OFFSET = IN 12 ns BEFORE \"low_group\";",
  ].join("\n"), [
    port("clk_low", "input"),
    port("data_i", "input"),
  ]);

  assert.equal(result.report.status, "complete");
  assert.match(
    result.xdc,
    /create_clock -name "TS_low" -period "10" -waveform \[list "4" "10"\] \[get_ports "clk_low"\]/u,
  );
  assert.match(
    result.xdc,
    /set_input_delay -clock \[get_clocks "TS_low"\] -max -clock_fall "-2" \[get_ports "data_i"\]/u,
  );
  assert.doesNotMatch(result.xdc, /"2"/u);
});

test("keeps VALID and explicit timing edges manual until fully modeled", () => {
  const source = [
    "NET \"clk\" TNM_NET = \"clk_group\";",
    "TIMESPEC \"TS_clk\" = PERIOD \"clk_group\" 10 ns HIGH 50 %;",
    "NET \"valid_i\" OFFSET = IN 1 ns VALID 2 ns BEFORE \"clk_group\";",
    "NET \"falling_i\" OFFSET = IN 8 ns BEFORE \"clk_group\" FALLING;",
    "NET \"rising_i\" OFFSET = IN 8 ns BEFORE \"clk_group\" RISING;",
    "NET \"ddr_i\" OFFSET = IN 8 ns BEFORE \"clk_group\" DDR;",
  ].join("\n");
  const result = convert(source, [
    port("clk", "input"),
    port("valid_i", "input"),
    port("falling_i", "input"),
    port("rising_i", "input"),
    port("ddr_i", "input"),
  ]);
  assert.equal(result.report.status, "partial");
  assert.equal(result.report.items[2].disposition, "manual");
  assert.equal(result.report.items[3].disposition, "manual");
  assert.equal(result.report.items[4].disposition, "manual");
  assert.equal(result.report.items[5].disposition, "manual");
  assert.doesNotMatch(result.xdc, /set_input_delay/u);
});

test("requires explicit matching port directions for clocks and IO timing", () => {
  const clock = [
    "NET \"clk\" TNM_NET = \"clk_group\";",
    "TIMESPEC \"TS_clk\" = PERIOD \"clk_group\" 10 ns HIGH 50 %;",
  ].join("\n");
  for (const direction of ["output", "inout", "unknown"]) {
    const result = convert(clock, [port("clk", direction)]);
    assert.equal(result.xdc, "");
    assert.equal(result.report.status, "manual");
    assert.match(result.report.items[1].reason, /only an input top port/);
  }

  for (const direction of ["output", "inout", "unknown"]) {
    const offset = convert([
      clock,
      "NET \"data_o\" OFFSET = IN 5 ns BEFORE \"clk_group\";",
    ].join("\n"), [
      port("clk", "input"),
      port("data_o", direction),
    ]);
    assert.equal(offset.report.status, "partial");
    assert.equal(offset.xdc.includes("set_input_delay"), false);
    assert.match(
      offset.report.items[2].reason,
      new RegExp(`requires a known input top port; received ${direction}`),
    );
  }

  assert.throws(
    () => convert(clock, ["clk"]),
    /name, direction, typed shape, and dimensions array/,
  );
});

test("reports pin reuse and mutually exclusive pull modes with conflict provenance", () => {
  const pinReuse = convert([
    "NET \"a\" LOC = \"A1\";",
    "NET \"b\" LOC = \"A1\";",
  ].join("\n"), [
    port("a", "input"),
    port("b", "output"),
  ]);
  assert.equal(pinReuse.report.status, "partial");
  assert.equal(pinReuse.report.items[1].disposition, "manual");
  assert.equal(pinReuse.report.items[1].conflicts[0].kind, "pin-reuse");
  assert.equal(pinReuse.report.items[1].conflicts[0].otherStatementIndex, 0);
  assert.match(pinReuse.report.items[1].conflicts[0].otherRaw, /NET "a"/);
  assert.match(pinReuse.reportMarkdown, /Previous source:[\s\S]*NET "a" LOC = "A1"/);
  assert.equal(pinReuse.xdc.includes('[get_ports "b"]'), false);

  const pull = convert(
    "NET \"led\" PULLUP | PULLDOWN;",
    [port("led", "output")],
  );
  assert.equal(pull.report.status, "partial");
  assert.equal(pull.report.items[0].conflicts[0].kind, "pull-mode");
  assert.match(pull.report.items[0].reason, /cannot be true while PULLUP is true/);
  assert.equal(pull.xdc.includes("PULLDOWN"), false);
});

test("quotes every Tcl value and never executes source script fragments", () => {
  const source = [
    "NET \"clk\" IOSTANDARD = \"LVCMOS33\\\"]; puts HACKED; #\" | TNM_NET = \"clk_group\";",
    "TIMESPEC \"TS\\\"]; puts HACKED; #\" = PERIOD \"clk_group\" 10 ns HIGH 50 %;",
    "NET \"data\" OFFSET = IN 2 ns BEFORE \"clk_group\";",
  ].join("\n");
  const result = convert(source, [
    port("clk", "input"),
    port("data", "input"),
  ]);
  assert.equal(result.report.status, "complete");
  assert.equal(result.xdc.includes('"]; puts'), false);
  assert.match(result.xdc, /\\"\\]\\; puts HACKED/);
  assert.match(result.xdc, /create_clock -name "TS\\"\\]\\; puts HACKED/);
  assert.equal(tclQuote("[exec {bad}]$value"), '"\\[exec {bad}\\]\\$value"');
});

test("parser failures cannot produce a complete report", () => {
  const document = parseUcf("NET \"unterminated", "file:///bad.ucf");
  const result = convertUcfToXdc(document, { knownTopPorts: [] });
  assert.equal(result.report.status, "failed");
  assert.ok(document.issues.some((issue) => issue.code === "quote"));
  assert.equal(result.reportMarkdown.includes("Status: **FAILED**"), true);
});
