import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import test from "node:test";

import {
  STATIC_RULE_CODES,
  checkStaticRules,
} from "../../dist/validation/StaticRules.js";

const RULE = STATIC_RULE_CODES;

function check(text, language = "systemverilog") {
  return checkStaticRules(text, language);
}

function diagnosticsWith(result, code) {
  return result.diagnostics.filter((diagnostic) => diagnostic.code === code);
}

function skipCodes(result) {
  return [...new Set(result.skipped.map((skip) => skip.code))];
}

function expectDiagnostic(text, code, language = "systemverilog") {
  const result = check(text, language);
  const matches = diagnosticsWith(result, code);
  assert.ok(
    matches.length > 0,
    `expected ${code}, got ${result.diagnostics.map((diagnostic) => diagnostic.code).join(", ") || "no diagnostics"}`,
  );
  return { result, diagnostic: matches[0] };
}

test("tokenizer excludes comments, strings and preprocessor text from rules", () => {
  const result = check(`
module top(input a, output y);
  // assign ghost = a;
  /* wire ghost; */
  initial $display("assign ghost = a;");
  assign y = a;
endmodule
`);
  assert.deepEqual(result.diagnostics, []);
});

test("SCR001 reports undeclared nets on continuous assignment targets", () => {
  const { diagnostic } = expectDiagnostic(`
module top(input a, output y);
  assign implicit_sig = a;
  assign y = implicit_sig;
endmodule
`, RULE.implicitNet);
  assert.equal(diagnostic.severity, "warning");
  assert.equal(diagnostic.line, 3);
  assert.equal(diagnostic.column, 10);
  assert.match(diagnostic.message, /implicit net 'implicit_sig'/u);
});

test("SCR001 also reports undeclared nets read by continuous assignments", () => {
  const { diagnostic } = expectDiagnostic(`
module top(input a, output y);
  assign y = missing & a;
endmodule
`, RULE.implicitNet);
  assert.match(diagnostic.message, /implicit net 'missing' is read/u);
});

test("typedef/enum labels are not misreported as implicit nets", () => {
  const withTypedef = check(`
module top(input a, output y);
  typedef enum logic [1:0] { IDLE, RUN } state_t;
  assign y = (a == IDLE);
endmodule
`);
  assert.deepEqual(withTypedef.diagnostics, []);
  assert.ok(skipCodes(withTypedef).includes("SCR-SKIP-IMPLICIT-READ"));

  const withInlineEnum = check(`
module top(input a, output y);
  enum logic [1:0] { IDLE, RUN } state;
  assign y = (a == IDLE);
endmodule
`);
  assert.deepEqual(withInlineEnum.diagnostics, []);
  assert.ok(skipCodes(withInlineEnum).includes("SCR-SKIP-IMPLICIT-READ"));
});

test("SCR002 reports statically comparable assignment width mismatches", () => {
  const result = check(`
module top(input [7:0] a, output [7:0] y);
  wire [3:0] nibble;
  assign nibble = a;
  assign y = nibble;
endmodule
`);
  const mismatches = diagnosticsWith(result, RULE.widthMismatch);
  assert.equal(mismatches.length, 2);
  assert.deepEqual(mismatches.map((diagnostic) => diagnostic.line), [4, 5]);
});

test("SCR003 reports mixed continuous and procedural drivers", () => {
  const result = check(`
module top(input a, output y);
  wire w;
  assign w = a;
  always @(*) w = ~a;
  assign y = w;
endmodule
`);
  assert.equal(diagnosticsWith(result, RULE.multipleDrivers).length, 1);
  assert.equal(diagnosticsWith(result, RULE.duplicateContinuousAssignment).length, 0);
});

test("SCR004 reports blocking assignments in edge-triggered blocks", () => {
  const { diagnostic } = expectDiagnostic(`
module top(input clk, input d, output reg q);
  always_ff @(posedge clk) begin
    q = d;
  end
endmodule
`, RULE.blockingInSequential);
  assert.match(diagnostic.message, /blocking assignment/u);
});

test("SCR005 reports latch inference in combinational blocks", () => {
  const { diagnostic } = expectDiagnostic(`
module top(input en, input d, output reg q);
  always_comb begin
    if (en) q = d;
  end
endmodule
`, RULE.latchInference);
  assert.match(diagnostic.message, /latch inferred/u);
});

test("SCR006 reports duplicate declarations in one module scope", () => {
  const { diagnostic } = expectDiagnostic(`
module top(input a, output y);
  wire a;
  assign y = a;
endmodule
`, RULE.duplicateDeclaration);
  assert.equal(diagnostic.severity, "error");
  assert.match(diagnostic.message, /first declared on line 2/u);
});

test("SCR007 reports duplicate continuous assignments", () => {
  const { result } = expectDiagnostic(`
module top(input a, output y);
  wire w;
  assign w = a;
  assign w = ~a;
  assign y = w;
endmodule
`, RULE.duplicateContinuousAssignment);
  assert.equal(diagnosticsWith(result, RULE.multipleDrivers).length, 0);
});

test("SCR008 reports signals assigned by multiple always blocks", () => {
  const { diagnostic } = expectDiagnostic(`
module top(input clk, input d, output reg q);
  always_ff @(posedge clk) q <= d;
  always_ff @(posedge clk) q <= ~d;
endmodule
`, RULE.duplicateAlwaysAssignment);
  assert.match(diagnostic.message, /multiple always blocks/u);
});

test("SCR009 reports case statements without a default branch", () => {
  const { result } = expectDiagnostic(`
module top(input [1:0] sel, input a, output reg y);
  always_comb begin
    case (sel)
      2'd0: y = a;
      2'd1: y = ~a;
    endcase
  end
endmodule
`, RULE.caseWithoutDefault);
  assert.equal(diagnosticsWith(result, RULE.latchInference).length, 1);
});

test("SCR009 does not report case statements with a default branch", () => {
  const result = check(`
module top(input [1:0] sel, input a, output reg y);
  always_comb begin
    case (sel)
      2'd0: y = a;
      2'd1: y = ~a;
      default: y = 1'b0;
    endcase
  end
endmodule
`);
  assert.equal(diagnosticsWith(result, RULE.caseWithoutDefault).length, 0);
  assert.equal(diagnosticsWith(result, RULE.latchInference).length, 0);
});

test("SCR010 reports incomplete explicit sensitivity lists", () => {
  const { diagnostic } = expectDiagnostic(`
module top(input a, input b, output reg y);
  always @(a) begin
    y = a & b;
  end
endmodule
`, RULE.incompleteSensitivity);
  assert.match(diagnostic.message, /missing: b/u);
});

test("SCR010 accepts @* and complete explicit lists", () => {
  for (const text of [`
module top(input a, input b, output reg y);
  always @(*) y = a & b;
endmodule
`, `
module top(input a, input b, output reg y);
  always @(a or b) y = a & b;
endmodule
`]) {
    const result = check(text);
    assert.equal(diagnosticsWith(result, RULE.incompleteSensitivity).length, 0);
  }
});

test("SCR011 reports input ports that are never read", () => {
  const { diagnostic } = expectDiagnostic(`
module top(input a, input b, output y);
  assign y = a;
endmodule
`, RULE.unusedInputPort);
  assert.match(diagnostic.message, /input port 'b' is never read/u);
});

test("SCR012 reports outputs with no driver and partial coverage", () => {
  const never = expectDiagnostic(`
module top(input a, output y, output z);
  assign y = a;
endmodule
`, RULE.undrivenOutput).diagnostic;
  assert.match(never.message, /never driven/u);

  const partial = expectDiagnostic(`
module top(input [3:0] a, output [7:0] y);
  assign y[7:4] = a;
endmodule
`, RULE.undrivenOutput).diagnostic;
  assert.match(partial.message, /bit\(s\) 0-3/u);
});

test("SCR013 distinguishes multi-bit constant width mismatches", () => {
  const result = check(`
module top(output [7:0] y);
  assign y = 4'hf;
endmodule
`);
  assert.equal(diagnosticsWith(result, RULE.constantWidthMismatch).length, 1);
  assert.equal(diagnosticsWith(result, RULE.widthMismatch).length, 0);
});

test("SCR014 reports mixed blocking and nonblocking assignments", () => {
  const result = check(`
module top(input clk, input d, output reg q, output reg r);
  always_ff @(posedge clk) begin
    q <= d;
    r = d;
  end
endmodule
`);
  assert.equal(diagnosticsWith(result, RULE.mixedAssignments).length, 1);
  assert.equal(diagnosticsWith(result, RULE.blockingInSequential).length, 1);
});

test("SCR015 reports assignments to input ports", () => {
  const { diagnostic } = expectDiagnostic(`
module top(input a, output y);
  assign a = 1'b0;
  assign y = a;
endmodule
`, RULE.assignToInput);
  assert.equal(diagnostic.severity, "error");
});

test("SCR016 reports nonblocking assignments in combinational logic", () => {
  const { diagnostic } = expectDiagnostic(`
module top(input a, output reg y);
  always_comb y <= a;
endmodule
`, RULE.nonblockingInCombinational);
  assert.match(diagnostic.message, /nonblocking assignment/u);
});

test("SCR017 reports self assignments", () => {
  const { diagnostic } = expectDiagnostic(`
module top(input a, output reg y);
  always_comb begin
    y = y;
    y = a;
  end
endmodule
`, RULE.selfAssignment);
  assert.match(diagnostic.message, /self-assignment/u);
});

test("SCR018 reports multi-bit bitwise operands used as conditions", () => {
  const { diagnostic } = expectDiagnostic(`
module top(input [7:0] a, input [7:0] b, output reg y);
  always_comb begin
    if (a & b) y = 1'b1; else y = 1'b0;
  end
endmodule
`, RULE.bitwiseCondition);
  assert.match(diagnostic.message, /bitwise operator/u);
});

test("SCR019 reports always blocks without assignments", () => {
  const { diagnostic } = expectDiagnostic(`
module top(input a, output y);
  assign y = a;
  always_comb begin
  end
endmodule
`, RULE.emptyAlways);
  assert.match(diagnostic.message, /does not assign/u);
});

test("SCR020 reports comparable instance port width mismatches", () => {
  const { diagnostic } = expectDiagnostic(`
module child(input [7:0] a, output [7:0] y);
  assign y = a;
endmodule
module top(input [3:0] nibble, output [7:0] y);
  child u_child(.a(nibble), .y(y));
endmodule
`, RULE.portWidthMismatch);
  assert.match(diagnostic.message, /child\.a/u);
});

test("SCR021 reports always_ff without usable event control", () => {
  const result = check(`
module top(input clk, input d, output reg q);
  always_ff begin
    q <= d;
  end
endmodule
`);
  assert.equal(diagnosticsWith(result, RULE.alwaysFfWithoutEvent).length, 1);
});

test("SCR022 reports assignments that drive parameters", () => {
  const { diagnostic } = expectDiagnostic(`
module top(output y);
  parameter W = 8;
  assign W = 1'b0;
  assign y = 1'b0;
endmodule
`, RULE.assignToParameter);
  assert.equal(diagnostic.severity, "error");
});

test("SCR023 reports continuous assignment to a reg output", () => {
  const { diagnostic } = expectDiagnostic(`
module top(input a, output reg q);
  assign q = a;
endmodule
`, RULE.continuousAssignToReg);
  assert.equal(diagnostic.severity, "error");
});

test("clean parameterized ANSI module produces no diagnostics", () => {
  const result = check(`
module clean #(parameter WIDTH = 8) (
  input logic clk,
  input logic rst_n,
  input logic [WIDTH-1:0] din,
  output logic [WIDTH-1:0] dout
);
  logic [WIDTH-1:0] next;
  always_ff @(posedge clk or negedge rst_n) begin
    if (!rst_n) dout <= '0;
    else dout <= next;
  end
  always_comb begin
    next = din;
  end
endmodule
`);
  assert.deepEqual(result.diagnostics, []);
});

test("clean non-ANSI module and partial non-overlapping drivers produce no diagnostics", () => {
  const result = check(`
module top(a, b, y);
  input [7:0] a, b;
  output [7:0] y;
  assign y[7:4] = a[7:4];
  assign y[3:0] = b[3:0];
endmodule
`, "verilog");
  assert.deepEqual(result.diagnostics, []);
});

test("macros, generate and interface regions are skipped with explicit codes", () => {
  const macro = check(`
\`define WIDTH 8
module top(input [\`WIDTH-1:0] a, output [\`WIDTH-1:0] y);
  assign y = a;
endmodule
`);
  assert.deepEqual(macro.diagnostics, []);
  assert.ok(skipCodes(macro).includes("SCR-SKIP-MACRO-DEFINITION"));
  assert.ok(skipCodes(macro).includes("SCR-SKIP-MACRO-USE"));

  const generated = check(`
module top(input a, output y);
  generate
    if (1) begin : g
      assign y = a;
    end
  endgenerate
endmodule
`);
  assert.deepEqual(generated.diagnostics, []);
  assert.ok(skipCodes(generated).includes("SCR-SKIP-GENERATE"));

  const withInterface = check(`
interface bus_if;
  logic a;
endinterface
module top(input a, output y);
  assign y = a;
endmodule
`);
  assert.deepEqual(withInterface.diagnostics, []);
  assert.ok(skipCodes(withInterface).includes("SCR-SKIP-INTERFACE"));
});

test("external module instances are skipped instead of guessed", () => {
  const result = check(`
module top(input a, output y);
  external u_ext(.a(a), .y(y));
endmodule
`);
  assert.deepEqual(result.diagnostics, []);
  assert.ok(skipCodes(result).includes("SCR-SKIP-EXTERNAL-MODULE"));
  assert.ok(skipCodes(result).includes("SCR-SKIP-UNDRIVEN-OUTPUT"));
});

test("unsupported languages return an explicit skip and no diagnostics", () => {
  const result = checkStaticRules("entity x is end;", "vhdl");
  assert.deepEqual(result.diagnostics, []);
  assert.deepEqual(skipCodes(result), ["SCR-SKIP-LANGUAGE"]);
});

test("repeated calls are deterministic and elapsedMs is opt-in", () => {
  const text = `
module top(input a, output y);
  wire w;
  assign w = a;
  assign y = w;
endmodule
`;
  const first = check(text);
  const second = check(text);
  assert.deepEqual(first, second);
  assert.equal("elapsedMs" in first, false);

  const measured = checkStaticRules(text, "systemverilog", { includeElapsedMs: true });
  assert.equal(typeof measured.elapsedMs, "number");
  assert.ok(measured.elapsedMs >= 0);
  assert.deepEqual(measured.diagnostics, first.diagnostics);
  assert.deepEqual(measured.skipped, first.skipped);
});

test("10k-line / 1.6k-declaration corpus stays inside the documented budget", (t) => {
  const corpus = buildPerformanceCorpus();
  assert.ok(corpus.lines >= 10_000, `expected >= 10000 lines, got ${corpus.lines}`);
  assert.ok(corpus.declarations >= 1_000, `expected >= 1000 declarations, got ${corpus.declarations}`);

  // Warm up the JIT and then measure five independent runs.
  for (let index = 0; index < 2; index += 1) {
    assert.equal(check(corpus.text).diagnostics.length, 0);
  }
  const samples = [];
  for (let index = 0; index < 5; index += 1) {
    const startedAt = performance.now();
    const result = check(corpus.text);
    samples.push(performance.now() - startedAt);
    assert.equal(result.diagnostics.length, 0);
    assert.equal(result.skipped.length, 0);
  }
  samples.sort((first, second) => first - second);
  const median = samples[2];
  // This is deliberately much larger than the observed ~10-20 ms on the
  // development host: it catches accidental quadratic behavior without making
  // the test flaky on slower machines. The actual value is always reported.
  const budgetMs = 500;
  t.diagnostic(
    `static rules: ${corpus.lines} lines / ${corpus.declarations} declarations, `
      + `median ${median.toFixed(2)} ms (samples ${samples.map((sample) => sample.toFixed(2)).join(", ")})`,
  );
  assert.ok(
    median < budgetMs,
    `median ${median.toFixed(2)} ms exceeds documented budget ${budgetMs} ms`,
  );
});

function buildPerformanceCorpus() {
  const lineBudget = 10_000;
  const declarations = 1_600;
  const chunks = ["module perf(input [31:0] a, output reg [31:0] y);"];
  for (let index = 0; index < declarations; index += 1) {
    chunks.push(index % 2 === 0
      ? `  wire [31:0] w${index};`
      : `  logic [31:0] q${index};`);
  }
  for (let index = 0; index < declarations; index += 2) {
    chunks.push(`  assign w${index} = a;`);
  }
  for (let index = 1; index < declarations; index += 2) {
    chunks.push(`  always_comb q${index} = a;`);
  }
  chunks.push("  always_comb y = a;");
  chunks.push("endmodule");
  while (chunks.length < lineBudget) chunks.push(`  // padding ${chunks.length}`);
  const text = `${chunks.join("\n")}\n`;
  return {
    text,
    lines: text.split("\n").length - 1,
    declarations,
  };
}
