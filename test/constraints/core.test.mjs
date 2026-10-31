import assert from "node:assert/strict";
import { test } from "node:test";

import {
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
  const result = convert(source, ["clk", "data", "led"]);
  assert.equal(result.report.status, "complete");
  assert.equal(result.report.partialCount, 0);
  assert.equal(result.report.manualCount, 0);
  assert.equal(result.xdc, [
    'set_property PACKAGE_PIN "A1" [get_ports "clk"]',
    'set_property IOSTANDARD "LVCMOS33" [get_ports "clk"]',
    'set_property PULLUP "true" [get_ports "clk"]',
    'create_clock -name "TS_clk" -period "13.33" -waveform [list 0 "6.665"] [get_nets "clk"]',
    'set_input_delay -clock [get_clocks "TS_clk"] "5" [get_ports "data"]',
    'set_property IOSTANDARD "LVCMOS33" [get_ports "data"]',
    'set_output_delay -clock [get_clocks "TS_clk"] "6" [get_ports "led"]',
    'set_property PACKAGE_PIN "B2" [get_ports "led"]',
    'set_property DRIVE "8" [get_ports "led"]',
    'set_property SLEW "FAST" [get_ports "led"]',
    'set_property PULLDOWN "true" [get_ports "led"]',
    "",
  ].join("\n"));
});

test("never invents an IOSTANDARD and preserves statement order", () => {
  const source = [
    "NET \"z\" LOC = \"C3\";",
    "NET \"a\" LOC = \"D4\";",
  ].join("\n");
  const result = convert(source, ["z", "a"]);
  assert.equal(result.report.status, "complete");
  assert.equal(result.xdc.includes("IOSTANDARD"), false);
  assert.deepEqual(
    result.report.items.map((item) => item.span.start.line),
    [1, 2],
  );
  assert.ok(result.xdc.indexOf("C3") < result.xdc.indexOf("D4"));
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
  const result = convert(source, ["led"]);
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
  const result = convert(source, ["led"]);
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
  ].join("\n"), ["clk_a", "clk_b"]);
  assert.equal(duplicate.xdc, "");
  assert.equal(duplicate.report.status, "manual");
  assert.match(duplicate.report.items[2].reason, /exact known top-port TNM_NET/);

  const wildcard = convert([
    "NET \"clk*\" TNM_NET = \"clk\";",
    "TIMESPEC \"TS\" = PERIOD \"clk\" 10 ns HIGH 6 ns;",
  ].join("\n"));
  assert.equal(wildcard.xdc, "");
  assert.equal(wildcard.report.status, "manual");

  const generatedClock = convert([
    "NET \"clk_generated\" TNM_NET = \"generated_group\";",
    "TIMESPEC \"TS_generated\" = PERIOD \"generated_group\" 8 ns HIGH 50 %;",
  ].join("\n"), ["board_clk"]);
  assert.equal(generatedClock.xdc, "");
  assert.equal(generatedClock.report.status, "manual");
  assert.match(generatedClock.report.items[1].reason, /known top-port TNM_NET/);

  const duplicatePeriods = convert([
    "NET \"clk\" TNM_NET = \"clk_group\";",
    "TIMESPEC \"TS_bad\" = PERIOD \"clk_group\" 10 ns;",
    "TIMESPEC \"TS_good\" = PERIOD \"clk_group\" 10 ns HIGH 50 %;",
  ].join("\n"), ["clk"]);
  assert.equal(duplicatePeriods.xdc, "");
  assert.equal(duplicatePeriods.report.status, "manual");
});

test("supports period units and duty as time without rounding to coarse text", () => {
  const source = [
    "NET \"clk\" TNM_NET = \"clk_group\";",
    "TIMESPEC \"TS\" = PERIOD \"clk_group\" 13330 ps HIGH 3.5 ns;",
  ].join("\n");
  const result = convert(source, ["clk"]);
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
  const result = convert(source, ["data_i", "clk"]);
  assert.equal(result.report.status, "partial");
  assert.equal(result.xdc.includes("set_input_delay"), false);
  assert.match(result.report.items[0].reason, /previously declared/);
  assert.match(result.xdc, /create_clock/);
});

test("quotes every Tcl value and never executes source script fragments", () => {
  const source = [
    "NET \"clk\" IOSTANDARD = \"LVCMOS33\\\"]; puts HACKED; #\" | TNM_NET = \"clk_group\";",
    "TIMESPEC \"TS\\\"]; puts HACKED; #\" = PERIOD \"clk_group\" 10 ns HIGH 50 %;",
    "NET \"data\" OFFSET = IN 2 ns BEFORE \"clk_group\";",
  ].join("\n");
  const result = convert(source, ["clk", "data"]);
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
