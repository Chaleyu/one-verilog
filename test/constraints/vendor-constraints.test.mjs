import assert from "node:assert/strict";
import { test } from "node:test";

import {
  generateVendorConstraints,
} from "../../dist/constraints/VendorConstraints.js";

function commandLines(result) {
  return result.text
    .split("\n")
    .filter((line) => line !== "" && !line.startsWith("#") && !line.startsWith("//"));
}

function codes(result) {
  return result.diagnostics.map((diagnostic) => [
    diagnostic.code,
    diagnostic.portIndex,
  ]);
}

test("xilinx XDC emits deterministic pins, IO standards, and clocks", () => {
  const result = generateVendorConstraints({
    vendor: "xilinx",
    top: "top",
    ports: [
      {
        name: "clk",
        direction: "input",
        pin: "W5",
        iostandard: "LVCMOS33",
        clock: { name: "sys_clk", periodNs: 10 },
      },
      {
        name: "led[0]",
        direction: "output",
        pin: "U5",
        iostandard: "LVCMOS18",
      },
    ],
  });

  assert.equal(result.format, "xdc");
  assert.deepEqual(result.diagnostics, []);
  assert.equal(
    result.text,
    [
      "# one-verilog Xilinx XDC constraint preview; not validated with vendor tools.",
      "# Format: xdc.",
      "# Bus members are emitted exactly as supplied (for example data[0]); whole-bus wildcards are not expanded.",
      "# Top: top",
      "# Supported subset: PACKAGE_PIN and IOSTANDARD via set_property, plus create_clock on input ports.",
      "# Emission order follows input port order; omitted constraints are reported as diagnostics.",
      "",
      "set_property PACKAGE_PIN W5 [get_ports {clk}]",
      "set_property IOSTANDARD LVCMOS33 [get_ports {clk}]",
      "create_clock -name sys_clk -period 10.000 [get_ports {clk}]",
      "set_property PACKAGE_PIN U5 [get_ports {led[0]}]",
      "set_property IOSTANDARD LVCMOS18 [get_ports {led[0]}]",
      "",
    ].join("\n"),
  );
});

test("altera/Quartus emits a QSF section plus an SDC clock section", () => {
  const result = generateVendorConstraints({
    vendor: "altera",
    top: "top",
    ports: [
      {
        name: "clk",
        direction: "input",
        pin: "PIN_A1",
        iostandard: "3.3-V LVTTL",
        clock: { name: "clk", periodNs: 20 },
      },
      {
        name: "led[0]",
        direction: "output",
        pin: "B2",
        iostandard: "3.3-V LVTTL",
      },
    ],
  });

  assert.equal(result.format, "qsf+sdc");
  assert.deepEqual(result.diagnostics, []);
  assert.ok(result.text.includes("# --- BEGIN QSF ---"));
  assert.ok(result.text.includes("# --- END QSF ---"));
  assert.ok(result.text.includes("# --- BEGIN SDC ---"));
  assert.ok(result.text.includes("# --- END SDC ---"));
  assert.deepEqual(commandLines(result), [
    "set_location_assignment PIN_A1 -to clk",
    "set_instance_assignment -name IO_STANDARD \"3.3-V LVTTL\" -to clk",
    "set_location_assignment PIN_B2 -to led[0]",
    "set_instance_assignment -name IO_STANDARD \"3.3-V LVTTL\" -to led[0]",
    "create_clock -name clk -period 20.000 [get_ports {clk}]",
  ]);
});

test("anlogic emits the conservative ADC pin subset and an SDC clock section", () => {
  const result = generateVendorConstraints({
    vendor: "anlogic",
    ports: [
      {
        name: "sys_clk",
        direction: "input",
        pin: "P54",
        iostandard: "LVCMOS33",
        clock: { name: "sys_clk", periodNs: 25 },
      },
      {
        name: "led[0]",
        direction: "output",
        pin: "P23",
        iostandard: "LVCMOS33",
      },
    ],
  });

  assert.equal(result.format, "adc+sdc");
  assert.deepEqual(result.diagnostics, []);
  assert.ok(result.text.includes("// --- BEGIN ADC ---"));
  assert.ok(result.text.includes("// --- END ADC ---"));
  assert.ok(result.text.includes("# --- BEGIN SDC ---"));
  assert.ok(result.text.includes("# --- END SDC ---"));
  assert.deepEqual(commandLines(result), [
    "set_pin_assignment {sys_clk} { LOCATION = P54; IOSTANDARD = LVCMOS33; }",
    "set_pin_assignment {led[0]} { LOCATION = P23; IOSTANDARD = LVCMOS33; }",
    "create_clock -name sys_clk -period 25.000 [get_ports {sys_clk}]",
  ]);
});

test("pango emits the conservative PDC pin subset and an SDC clock section", () => {
  const result = generateVendorConstraints({
    vendor: "pango",
    ports: [
      {
        name: "clk",
        direction: "input",
        pin: "K14",
        iostandard: "LVCMOS33",
        clock: { name: "clk", periodNs: 10 },
      },
    ],
  });

  assert.equal(result.format, "pdc+sdc");
  assert.deepEqual(result.diagnostics, []);
  assert.ok(result.text.includes("# --- BEGIN PDC ---"));
  assert.ok(result.text.includes("# --- BEGIN SDC ---"));
  assert.deepEqual(commandLines(result), [
    "set_pin_assignment {clk} { LOCATION = K14; IOSTANDARD = LVCMOS33; }",
    "create_clock -name clk -period 10.000 [get_ports {clk}]",
  ]);
});

test("microchip emits the conservative PDC set_io subset and an SDC clock section", () => {
  const result = generateVendorConstraints({
    vendor: "microchip",
    ports: [
      {
        name: "clk",
        direction: "input",
        pin: "H3",
        iostandard: "LVCMOS33",
        clock: { name: "clk", periodNs: 10 },
      },
      {
        name: "led[1]",
        direction: "output",
        pin: "F4",
        iostandard: "LVCMOS18",
      },
    ],
  });

  assert.equal(result.format, "pdc+sdc");
  assert.deepEqual(result.diagnostics, []);
  assert.ok(result.text.includes("# --- BEGIN PDC ---"));
  assert.ok(result.text.includes("# --- BEGIN SDC ---"));
  assert.deepEqual(commandLines(result), [
    "set_io clk -pinname H3 -iostd LVCMOS33",
    "set_io led[1] -pinname F4 -iostd LVCMOS18",
    "create_clock -name clk -period 10.000 [get_ports {clk}]",
  ]);
});

test("diagnostics preserve source port metadata for every supported failure", () => {
  const result = generateVendorConstraints({
    vendor: "xilinx",
    ports: [
      { name: "clk", direction: "input" },
      {
        name: "bad dir",
        direction: "bidirectional",
        pin: "P1",
        iostandard: "LVCMOS33",
      },
      {
        name: "outclk",
        direction: "output",
        pin: "P2",
        iostandard: "LVCMOS33",
        clock: { name: "c", periodNs: 5 },
      },
      { name: "clk", direction: "input", pin: "P3", iostandard: "LVCMOS33" },
      { name: "dup", direction: "input", pin: "p1", iostandard: "LVCMOS33" },
      {
        name: "zero",
        direction: "input",
        pin: "P4",
        iostandard: "LVCMOS33",
        clock: { name: "z", periodNs: 0 },
      },
      { name: "badpin", direction: "input", pin: "P 5", iostandard: "LVCMOS33" },
      { name: "badstd", direction: "input", pin: "P6", iostandard: "LV\"CMOS33" },
    ],
  });

  assert.deepEqual(codes(result), [
    ["missing-pin", 0],
    ["missing-iostandard", 0],
    ["unsupported-direction", 1],
    ["unsupported-clock", 2],
    ["duplicate-port", 3],
    ["duplicate-pin", 4],
    ["invalid-clock-period", 5],
    ["invalid-pin", 6],
    ["invalid-iostandard", 7],
  ]);

  const byCode = new Map(
    result.diagnostics.map((diagnostic) => [diagnostic.code, diagnostic]),
  );
  assert.equal(byCode.get("missing-pin").severity, "warning");
  assert.equal(byCode.get("missing-pin").port, "clk");
  assert.equal(byCode.get("missing-pin").field, "pin");
  assert.equal(byCode.get("missing-iostandard").field, "iostandard");
  assert.equal(byCode.get("unsupported-direction").severity, "warning");
  assert.equal(byCode.get("unsupported-direction").port, "bad dir");
  assert.equal(byCode.get("unsupported-clock").severity, "warning");
  assert.equal(byCode.get("duplicate-port").severity, "error");
  assert.match(byCode.get("duplicate-port").message, /index 0/u);
  assert.equal(byCode.get("duplicate-pin").severity, "error");
  assert.match(byCode.get("duplicate-pin").message, /from port "bad dir"/u);
  assert.equal(byCode.get("invalid-clock-period").severity, "error");
  assert.equal(byCode.get("invalid-pin").severity, "error");
  assert.equal(byCode.get("invalid-iostandard").severity, "error");

  const commands = commandLines(result);
  assert.ok(!commands.some((line) => line.includes("P3")), "duplicate port is ignored");
  assert.ok(!commands.some((line) => line.includes("-pinname P1")), "no microchip syntax");
  assert.ok(!commands.some((line) => line.includes("set_property PACKAGE_PIN p1")), "duplicate pin is omitted");
  assert.ok(!commands.some((line) => line.includes("create_clock")), "unsupported clocks are omitted");
});

test("xdc escapes Tcl-special port names and clock names", () => {
  const result = generateVendorConstraints({
    vendor: "xilinx",
    ports: [
      { name: "data[0]", direction: "input", pin: "A1", iostandard: "LVCMOS33" },
      { name: "a b", direction: "input", pin: "A2", iostandard: "LVCMOS33" },
      { name: "a}b", direction: "input", pin: "A3", iostandard: "LVCMOS33" },
      {
        name: "clk",
        direction: "input",
        pin: "A4",
        iostandard: "LVCMOS33",
        clock: { name: "sys clk", periodNs: 6.25 },
      },
      {
        name: "clk2",
        direction: "input",
        pin: "A5",
        iostandard: "LVCMOS33",
        clock: { name: "$clk", periodNs: 10 },
      },
    ],
  });

  assert.equal(result.diagnostics.length, 0);
  assert.ok(result.text.includes("set_property PACKAGE_PIN A1 [get_ports {data[0]}]"));
  assert.ok(result.text.includes("set_property PACKAGE_PIN A2 [get_ports {a b}]"));
  assert.ok(result.text.includes("set_property PACKAGE_PIN A3 [get_ports \"a}b\"]"));
  assert.ok(
    result.text.includes(
      "create_clock -name \"sys clk\" -period 6.25 [get_ports {clk}]",
    ),
  );
  assert.ok(
    result.text.includes(
      'create_clock -name "\\$clk" -period 10.000 [get_ports {clk2}]',
    ),
  );
});

test("altera escapes quoted QSF words and normalizes pin prefixes", () => {
  const result = generateVendorConstraints({
    vendor: "altera",
    ports: [
      {
        name: "data[0]",
        direction: "input",
        pin: "A1",
        iostandard: "3.3-V LVTTL",
      },
      {
        name: "a b",
        direction: "input",
        pin: "PIN_B2",
        iostandard: "3.3-V LVTTL",
      },
    ],
  });

  assert.equal(result.diagnostics.length, 0);
  assert.deepEqual(commandLines(result), [
    "set_location_assignment PIN_A1 -to data[0]",
    "set_instance_assignment -name IO_STANDARD \"3.3-V LVTTL\" -to data[0]",
    "set_location_assignment PIN_B2 -to \"a b\"",
    "set_instance_assignment -name IO_STANDARD \"3.3-V LVTTL\" -to \"a b\"",
  ]);
});

test("ADC/PDC formats brace names and keep their documented subsets", () => {
  const anlogic = generateVendorConstraints({
    vendor: "anlogic",
    ports: [
      { name: "a b", direction: "input", pin: "P1", iostandard: "LVCMOS33" },
    ],
  });
  assert.ok(
    anlogic.text.includes(
      "set_pin_assignment {a b} { LOCATION = P1; IOSTANDARD = LVCMOS33; }",
    ),
  );

  const pango = generateVendorConstraints({
    vendor: "pango",
    ports: [
      { name: "a}b", direction: "input", pin: "K1", iostandard: "LVCMOS33" },
    ],
  });
  assert.ok(
    pango.text.includes(
      "set_pin_assignment \"a}b\" { LOCATION = K1; IOSTANDARD = LVCMOS33; }",
    ),
  );

  const microchip = generateVendorConstraints({
    vendor: "microchip",
    ports: [
      {
        name: "a b",
        direction: "input",
        pin: "H3",
        iostandard: "3.3-V LVTTL",
      },
    ],
  });
  assert.ok(
    microchip.text.includes(
      "set_io \"a b\" -pinname H3 -iostd \"3.3-V LVTTL\"",
    ),
  );

  const tooComplex = generateVendorConstraints({
    vendor: "anlogic",
    ports: [
      {
        name: "clk",
        direction: "input",
        pin: "P1",
        iostandard: "3.3-V LVTTL",
      },
    ],
  });
  assert.deepEqual(codes(tooComplex), [["invalid-iostandard", 0]]);
  assert.ok(!tooComplex.text.includes("IOSTANDARD ="));
});

test("clock diagnostics cover empty names and non-input directions", () => {
  const emptyName = generateVendorConstraints({
    vendor: "microchip",
    ports: [
      {
        name: "clk",
        direction: "input",
        pin: "H3",
        iostandard: "LVCMOS33",
        clock: { name: "   ", periodNs: 10 },
      },
    ],
  });
  assert.deepEqual(codes(emptyName), [["invalid-clock-name", 0]]);
  assert.equal(emptyName.diagnostics[0].severity, "warning");
  assert.ok(
    emptyName.text.includes(
      "create_clock -name clk -period 10.000 [get_ports {clk}]",
    ),
  );

  const controlName = generateVendorConstraints({
    vendor: "pango",
    ports: [
      {
        name: "clk",
        direction: "input",
        pin: "K14",
        iostandard: "LVCMOS33",
        clock: { name: "a\nb", periodNs: 10 },
      },
    ],
  });
  assert.deepEqual(codes(controlName), [["invalid-clock-name", 0]]);
  assert.equal(controlName.diagnostics[0].severity, "error");
  assert.ok(!commandLines(controlName).some((line) => line.startsWith("create_clock")));

  const outputClock = generateVendorConstraints({
    vendor: "altera",
    ports: [
      {
        name: "o_clk",
        direction: "output",
        pin: "A1",
        iostandard: "3.3-V LVTTL",
        clock: { name: "o_clk", periodNs: 10 },
      },
    ],
  });
  assert.deepEqual(codes(outputClock), [["unsupported-clock", 0]]);
  assert.ok(!commandLines(outputClock).some((line) => line.startsWith("create_clock")));
});

test("all five vendors map to a stable format and emit clocks in SDC", () => {
  const expectedFormats = {
    xilinx: "xdc",
    altera: "qsf+sdc",
    anlogic: "adc+sdc",
    pango: "pdc+sdc",
    microchip: "pdc+sdc",
  };
  for (const [vendor, format] of Object.entries(expectedFormats)) {
    const result = generateVendorConstraints({
      vendor,
      ports: [
        {
          name: "clk",
          direction: "input",
          pin: "A1",
          iostandard: vendor === "altera" ? "3.3-V LVTTL" : "LVCMOS33",
          clock: { name: "clk", periodNs: 10 },
        },
      ],
    });
    assert.equal(result.format, format);
    assert.ok(
      result.text.includes(
        "create_clock -name clk -period 10.000 [get_ports {clk}]",
      ),
    );
  }
});

test("output is byte-identical across runs and follows input port order", () => {
  const forward = [
    { name: "a", direction: "input", pin: "A1", iostandard: "LVCMOS33" },
    { name: "b", direction: "input", pin: "A2", iostandard: "LVCMOS33" },
  ];
  const input = { vendor: "xilinx", design: "demo", ports: forward };
  assert.deepEqual(
    generateVendorConstraints(input),
    generateVendorConstraints(input),
  );

  const reversed = generateVendorConstraints({
    vendor: "xilinx",
    design: "demo",
    ports: [...forward].reverse(),
  });
  const pins = commandLines(reversed)
    .filter((line) => line.startsWith("set_property PACKAGE_PIN"))
    .map((line) => line.split(" ")[2]);
  assert.deepEqual(pins, ["A2", "A1"]);
  assert.ok(reversed.text.endsWith("\n"));
  assert.equal(reversed.text.includes("\r"), false);
});

test("empty ports produce headers only; malformed input is diagnosed", () => {
  const empty = generateVendorConstraints({ vendor: "pango", ports: [] });
  assert.equal(empty.diagnostics.length, 0);
  assert.equal(empty.format, "pdc+sdc");
  assert.equal(commandLines(empty).length, 0);
  assert.ok(empty.text.includes("# --- BEGIN PDC ---"));
  assert.ok(empty.text.endsWith("\n"));

  const unsupported = generateVendorConstraints(
    /** @type {any} */ ({ vendor: "intel", ports: [] }),
  );
  assert.equal(unsupported.format, "unknown");
  assert.equal(unsupported.text, "");
  assert.deepEqual(unsupported.diagnostics.map((entry) => entry.code), [
    "unsupported-vendor",
  ]);
  assert.equal(unsupported.diagnostics[0].severity, "error");

  const invalidPorts = generateVendorConstraints(
    /** @type {any} */ ({ vendor: "xilinx", ports: null }),
  );
  assert.deepEqual(invalidPorts.diagnostics.map((entry) => entry.code), [
    "invalid-input",
  ]);
  assert.equal(commandLines(invalidPorts).length, 0);
});

test("partial physical assignments are emitted with a missing-attribute warning", () => {
  const xdc = generateVendorConstraints({
    vendor: "xilinx",
    ports: [{ name: "clk", direction: "input", pin: "A1" }],
  });
  assert.deepEqual(codes(xdc), [["missing-iostandard", 0]]);
  assert.ok(xdc.text.includes("set_property PACKAGE_PIN A1 [get_ports {clk}]"));
  assert.equal(commandLines(xdc).some((line) => line.includes("IOSTANDARD")), false);

  const adc = generateVendorConstraints({
    vendor: "anlogic",
    ports: [
      { name: "clk", direction: "input", iostandard: "LVCMOS33" },
    ],
  });
  assert.deepEqual(codes(adc), [["missing-pin", 0]]);
  assert.ok(
    adc.text.includes(
      "set_pin_assignment {clk} { IOSTANDARD = LVCMOS33; }",
    ),
  );
});

test("design and top metadata are single-line comments", () => {
  const result = generateVendorConstraints({
    vendor: "anlogic",
    design: "demo\n// injected",
    top: "top\tone",
    ports: [],
  });
  assert.ok(result.text.includes("// Design: demo // injected"));
  assert.ok(result.text.includes("// Top: top one"));
  assert.equal(result.text.includes("\n// injected"), false);
});
