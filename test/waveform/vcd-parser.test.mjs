import assert from "node:assert/strict";
import { test } from "node:test";

import {
  DEFAULT_VCD_LIMITS,
  parseVcd,
  resolveVcdLimits,
} from "../../dist/waveform/vcd/VcdParser.js";

function diagnosticCodes(result) {
  return result.diagnostics.map((diagnostic) => diagnostic.code);
}

function changeTexts(changes) {
  return changes.map((change) => change.value.text);
}

function changeTimes(changes) {
  return changes.map((change) => change.time);
}

const HEADER_FIXTURE = `$date
  Tue Nov 18 2026
$end
$version
  one-verilog fixture 1.0
$end
$timescale 1ns $end
$comment
  generated for tests
$end
$scope module top $end
$var wire 1 ! clk $end
$scope module u_core $end
$var wire 8 " data [7:0] $end
$var reg 4 # state $end
$upscope $end
$upscope $end
$enddefinitions $end`;

const CHANGE_FIXTURE = `$timescale 1ns $end
$scope module top $end
$var wire 1 ! clk $end
$var wire 8 " data [7:0] $end
$var real 1 % temp $end
$upscope $end
$enddefinitions $end
$dumpvars
0!
b0 "
r0.0 %
$end
#5
1!
#10
0!
b1010 "
#15
1!
b10x1 "
r1.5 %
#20
x!
#30
z!`;

test("parses header metadata, scopes, and hierarchical signal declarations", () => {
  const result = parseVcd(HEADER_FIXTURE);
  assert.equal(result.ok, true);
  assert.deepEqual(diagnosticCodes(result), []);

  const document = result.document;
  assert.equal(document.header.date, "Tue Nov 18 2026");
  assert.equal(document.header.version, "one-verilog fixture 1.0");
  assert.deepEqual(document.header.timescale, {
    magnitude: 1,
    unit: "ns",
    text: "1ns",
  });
  assert.deepEqual(document.header.comments, ["generated for tests"]);
  assert.equal(document.truncated, false);

  const signals = document.signals();
  assert.equal(signals.length, 3);
  assert.deepEqual(signals.map((signal) => signal.name), [
    "top.clk",
    "top.u_core.data",
    "top.u_core.state",
  ]);
  assert.deepEqual(signals.map((signal) => signal.index), [0, 1, 2]);
  assert.deepEqual(signals.map((signal) => signal.id), ["!", '"', "#"]);
  assert.deepEqual(signals.map((signal) => signal.width), [1, 8, 4]);
  assert.deepEqual(signals.map((signal) => signal.type), ["wire", "wire", "reg"]);
  assert.deepEqual(signals.map((signal) => signal.range), [undefined, "[7:0]", undefined]);
  assert.deepEqual(signals[1].path, ["top", "u_core", "data"]);
  assert.deepEqual(signals[1].scope, ["top", "u_core"]);
  assert.deepEqual(signals[1].reference, "data");

  assert.equal(document.findSignal("!").index, 0);
  assert.equal(document.findSignal("top.u_core.data").index, 1);
  assert.equal(document.findSignal("top.missing"), undefined);
  assert.deepEqual(document.times(), []);
  assert.deepEqual(document.changes("top.clk"), []);
});

test("parses scalar, vector, real, x, and z value changes across timestamps", () => {
  const result = parseVcd(CHANGE_FIXTURE);
  assert.equal(result.ok, true);
  assert.deepEqual(diagnosticCodes(result), []);
  const document = result.document;

  assert.deepEqual(document.times(), [0, 5, 10, 15, 20, 30]);

  const clk = document.findSignal("top.clk");
  const clkChanges = document.changes(clk);
  assert.deepEqual(changeTimes(clkChanges), [0, 5, 10, 15, 20, 30]);
  assert.deepEqual(changeTexts(clkChanges), ["0", "1", "0", "1", "x", "z"]);
  assert.deepEqual(clkChanges.map((change) => change.value.kind), [
    "scalar", "scalar", "scalar", "scalar", "scalar", "scalar",
  ]);
  assert.deepEqual(clkChanges.map((change) => change.value.numeric), [
    0, 1, 0, 1, undefined, undefined,
  ]);
  assert.deepEqual(clkChanges.map((change) => change.signalIndex), [
    0, 0, 0, 0, 0, 0,
  ]);

  assert.equal(document.valueAt("top.clk", -1), undefined);
  assert.equal(document.valueAt("top.clk", 0).text, "0");
  assert.equal(document.valueAt("top.clk", 4).text, "0");
  assert.equal(document.valueAt("top.clk", 5).text, "1");
  assert.equal(document.valueAt("top.clk", 29).text, "x");
  assert.equal(document.valueAt("top.clk", 30).text, "z");
  assert.equal(document.valueAt("top.clk", 10_000).text, "z");
  assert.equal(document.lastChangeAtOrBefore("top.clk", 15).time, 15);

  const data = document.findSignal("top.data");
  const dataChanges = document.changes(data);
  assert.deepEqual(changeTimes(dataChanges), [0, 10, 15]);
  assert.deepEqual(changeTexts(dataChanges), ["0", "1010", "10x1"]);
  assert.deepEqual(dataChanges.map((change) => change.value.kind), [
    "vector", "vector", "vector",
  ]);
  assert.deepEqual(dataChanges.map((change) => change.value.numeric), [0, 10, undefined]);
  assert.equal(document.valueAt("top.data", 14).numeric, 10);

  const temp = document.findSignal("top.temp");
  const tempChanges = document.changes(temp);
  assert.deepEqual(changeTimes(tempChanges), [0, 15]);
  assert.deepEqual(tempChanges.map((change) => change.value.kind), ["real", "real"]);
  assert.deepEqual(tempChanges.map((change) => change.value.numeric), [0, 1.5]);

  // Queries are pure: repeated calls return the same cached array.
  assert.equal(document.changes(clk), clkChanges);
  assert.deepEqual(document.changes("does-not-exist"), []);
  assert.equal(document.valueAt("does-not-exist", 0), undefined);

  for (const signal of document.signals()) {
    const times = changeTimes(document.changes(signal));
    assert.deepEqual(times, [...times].sort((left, right) => left - right));
  }
});

test("shares changes between $var declarations that reuse an identifier", () => {
  const source = `$timescale 10ps $end
$scope module top $end
$var wire 1 ! clk $end
$var wire 1 ! clk_alias $end
$upscope $end
$enddefinitions $end
#0
0!
#10
1!`;
  const result = parseVcd(source);
  assert.equal(result.ok, true);
  const document = result.document;
  assert.equal(document.signals().length, 2);
  assert.equal(document.findSignal("top.clk_alias").id, "!");

  const primary = document.changes("top.clk");
  const alias = document.changes("top.clk_alias");
  assert.deepEqual(changeTimes(primary), [0, 10]);
  assert.deepEqual(changeTexts(alias), ["0", "1"]);
  assert.deepEqual(primary.map((change) => change.signalIndex), [0, 0]);
  assert.deepEqual(alias.map((change) => change.signalIndex), [1, 1]);
  assert.notEqual(primary, alias);
});

test("sorts out-of-order timestamps deterministically and reports an error", () => {
  const source = `$timescale 1ns $end
$scope module top $end
$var wire 1 ! clk $end
$upscope $end
$enddefinitions $end
#10
1!
#5
0!`;
  const result = parseVcd(source);
  assert.equal(result.ok, false);
  assert.ok(diagnosticCodes(result).includes("time-order"));
  const document = result.document;
  assert.ok(document);
  assert.deepEqual(document.times(), [5, 10]);
  assert.deepEqual(changeTimes(document.changes("top.clk")), [5, 10]);
  assert.deepEqual(changeTexts(document.changes("top.clk")), ["0", "1"]);
});

test("rejects a malformed $var declaration but keeps recovered signals", () => {
  const source = `$timescale 1ns $end
$scope module top $end
$var wire 1 ! clk $end
$var wire ! bad $end
$upscope $end
$enddefinitions $end
#0
0!`;
  const result = parseVcd(source);
  assert.equal(result.ok, false);
  assert.ok(diagnosticCodes(result).includes("malformed-var"));
  const malformed = result.diagnostics.find(
    (diagnostic) => diagnostic.code === "malformed-var",
  );
  assert.equal(malformed.severity, "error");
  assert.equal(malformed.line, 4);
  assert.equal(malformed.column, 1);
  const document = result.document;
  assert.ok(document);
  assert.deepEqual(document.signals().map((signal) => signal.name), ["top.clk"]);
  assert.deepEqual(changeTexts(document.changes("top.clk")), ["0"]);
});

test("rejects an invalid $timescale with a structured diagnostic", () => {
  const source = `$timescale 3ns $end
$scope module top $end
$var wire 1 ! clk $end
$upscope $end
$enddefinitions $end`;
  const result = parseVcd(source);
  assert.equal(result.ok, false);
  assert.ok(diagnosticCodes(result).includes("invalid-timescale"));
  assert.ok(result.document);
  assert.equal(result.document.header.timescale, undefined);
});

test("reports malformed scopes and unmatched $upscope", () => {
  const source = `$timescale 1ns $end
$scope module $end
$upscope $end
$upscope $end
$enddefinitions $end`;
  const result = parseVcd(source);
  assert.equal(result.ok, false);
  const codes = diagnosticCodes(result);
  assert.ok(codes.includes("malformed-scope"));
  assert.ok(codes.includes("scope-underflow"));
  assert.ok(result.document);
});

test("warns about unknown commands instead of rejecting the document", () => {
  const source = `$timescale 1ns $end
$experimental body tokens $end
$scope module top $end
$var wire 1 ! clk $end
$upscope $end
$enddefinitions $end
#0
0!`;
  const result = parseVcd(source);
  assert.equal(result.ok, true);
  const warning = result.diagnostics.find(
    (diagnostic) => diagnostic.code === "unknown-command",
  );
  assert.equal(warning.severity, "warning");
  assert.deepEqual(changeTexts(result.document.changes("top.clk")), ["0"]);
});

test("rejects a header truncated before $enddefinitions", () => {
  const source = `$timescale 1ns $end
$scope module top $end
$var wire 1 ! clk $end`;
  const result = parseVcd(source);
  assert.equal(result.ok, false);
  assert.ok(diagnosticCodes(result).includes("missing-enddefinitions"));
  assert.equal(result.document, undefined);
});

test("rejects an unterminated header command", () => {
  const source = `$timescale 1ns $end
$scope module top $end
$comment unterminated`;
  const result = parseVcd(source);
  assert.equal(result.ok, false);
  assert.ok(diagnosticCodes(result).includes("unterminated-command"));
  assert.equal(result.document, undefined);
});

test("rejects a truncated final value change but keeps earlier changes", () => {
  const source = `$timescale 1ns $end
$scope module top $end
$var wire 8 ! data [7:0] $end
$upscope $end
$enddefinitions $end
#0
b0 !
#5
b1010`;
  const result = parseVcd(source);
  assert.equal(result.ok, false);
  assert.ok(diagnosticCodes(result).includes("truncated-change"));
  const document = result.document;
  assert.ok(document);
  assert.deepEqual(changeTimes(document.changes("top.data")), [0]);
  assert.deepEqual(changeTexts(document.changes("top.data")), ["0"]);
});

test("reports invalid values and undeclared identifiers", () => {
  const source = `$timescale 1ns $end
$scope module top $end
$var wire 8 ! data [7:0] $end
$var wire 1 " clk $end
$upscope $end
$enddefinitions $end
#0
0?
b102 !
1"`;
  const result = parseVcd(source);
  assert.equal(result.ok, false);
  const codes = diagnosticCodes(result);
  assert.ok(codes.includes("unknown-identifier"));
  assert.ok(codes.includes("invalid-value"));
  const document = result.document;
  assert.ok(document);
  assert.deepEqual(changeTexts(document.changes("top.clk")), ["1"]);
  assert.deepEqual(document.changes("top.data"), []);
});

test("skips unsupported string values with a warning", () => {
  const source = `$timescale 1ns $end
$scope module top $end
$var wire 1 ! clk $end
$var wire 8 " data [7:0] $end
$upscope $end
$enddefinitions $end
#0
shello !
b1 "`;
  const result = parseVcd(source);
  assert.equal(result.ok, true);
  const warning = result.diagnostics.find(
    (diagnostic) => diagnostic.code === "unsupported-value",
  );
  assert.equal(warning.severity, "warning");
  assert.deepEqual(result.document.changes("top.clk"), []);
  assert.deepEqual(changeTexts(result.document.changes("top.data")), ["1"]);
});

test("caps declared signals and sets the truncated flag", () => {
  const source = `$timescale 1ns $end
$scope module top $end
$var wire 1 ! a $end
$var wire 1 " b $end
$var wire 1 # c $end
$upscope $end
$enddefinitions $end
#0
0!
1"
0#`;
  const result = parseVcd(source, { limits: { maxSignals: 2 } });
  assert.equal(result.ok, true);
  assert.equal(result.document.truncated, true);
  assert.deepEqual(result.document.signals().map((signal) => signal.id), ["!", '"']);
  assert.deepEqual(diagnosticCodes(result), ["signal-limit"]);
  assert.deepEqual(changeTexts(result.document.changes("top.b")), ["1"]);
  assert.deepEqual(result.document.changes("top.c"), []);
});

test("caps value changes and sets the truncated flag", () => {
  const source = `$timescale 1ns $end
$scope module top $end
$var wire 1 ! clk $end
$upscope $end
$enddefinitions $end
#0
0!
#5
1!
#10
0!
#15
1!
#20
0!`;
  const result = parseVcd(source, { limits: { maxChanges: 2 } });
  assert.equal(result.ok, true);
  assert.equal(result.document.truncated, true);
  assert.deepEqual(diagnosticCodes(result), ["change-limit"]);
  assert.equal(result.document.changes("top.clk").length, 2);
  assert.deepEqual(changeTimes(result.document.changes("top.clk")), [0, 5]);
  assert.deepEqual(result.document.times(), [0, 5, 10, 15, 20]);
});

test("caps timestamps and sets the truncated flag", () => {
  const source = `$timescale 1ns $end
$scope module top $end
$var wire 1 ! clk $end
$upscope $end
$enddefinitions $end
#0
0!
#5
1!
#10
0!
#15
1!`;
  const result = parseVcd(source, { limits: { maxTimeSteps: 2 } });
  assert.equal(result.ok, true);
  assert.equal(result.document.truncated, true);
  assert.deepEqual(diagnosticCodes(result), ["time-limit"]);
  assert.deepEqual(result.document.times(), [0, 5]);
  assert.equal(result.document.changes("top.clk").length, 4);
});

test("caps diagnostics and reports the suppression", () => {
  const source = `$timescale 1ns $end
$scope module top $end
$var wire ! first $end
$var wire ! second $end
$upscope $end
$enddefinitions $end`;
  const result = parseVcd(source, { limits: { maxDiagnostics: 1 } });
  assert.equal(result.ok, false);
  assert.equal(result.diagnostics.length, 2);
  assert.equal(result.diagnostics[0].code, "malformed-var");
  assert.equal(result.diagnostics[1].code, "diagnostic-limit");
});

test("accepts UTF-8 BOM and a header without signals", () => {
  const bomResult = parseVcd("\uFEFF$timescale 1ns $end\n$enddefinitions $end");
  assert.equal(bomResult.ok, true);
  assert.equal(bomResult.document.header.timescale.text, "1ns");

  const emptyResult = parseVcd("$timescale 1ns $end\n$enddefinitions $end");
  assert.equal(emptyResult.ok, true);
  assert.deepEqual(emptyResult.document.signals(), []);
  assert.deepEqual(diagnosticCodes(emptyResult), ["empty-document"]);
});

test("rejects non-string sources", () => {
  const result = parseVcd(null);
  assert.equal(result.ok, false);
  assert.deepEqual(diagnosticCodes(result), ["invalid-source"]);
});

test("resolves limits by lowering defaults only", () => {
  const lowered = resolveVcdLimits({ limits: { maxSignals: 2 } });
  assert.equal(lowered.maxSignals, 2);
  assert.equal(lowered.maxChanges, DEFAULT_VCD_LIMITS.maxChanges);

  const raised = resolveVcdLimits({
    limits: {
      maxSignals: DEFAULT_VCD_LIMITS.maxSignals * 2,
      maxChanges: Number.NaN,
      maxDiagnostics: -5,
    },
  });
  assert.equal(raised.maxSignals, DEFAULT_VCD_LIMITS.maxSignals);
  assert.equal(raised.maxChanges, DEFAULT_VCD_LIMITS.maxChanges);
  assert.equal(raised.maxDiagnostics, DEFAULT_VCD_LIMITS.maxDiagnostics);
});
