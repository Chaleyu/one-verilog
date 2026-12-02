import assert from "node:assert/strict";
import { test } from "node:test";

import { formatSevenStage } from "../../dist/format/SevenStageFormatter.js";

const joinLines = (lines) => `${lines.join("\n")}\n`;

const stripWhitespace = (text) => text.replace(/\s+/gu, "");

const FULL_INPUT = joinLines([
  "module top(input wire clk, input wire rst_n, output reg [7:0] led);",
  "wire [3:0] state;",
  "reg [7:0] counter;",
  "parameter WIDTH=8;",
  "localparam DEPTH = 16;",
  "always @(posedge clk) begin",
  "if(!rst_n) begin",
  "counter<=8'd0;",
  "end else begin",
  "counter<=counter+8'd1;",
  "end",
  "end",
  "endmodule",
]);

const FULL_EXPECTED = joinLines([
  "module top (",
  "    input  wire       clk,",
  "    input  wire       rst_n,",
  "    output reg  [7:0] led",
  ");",
  "wire [3:0] state;",
  "reg  [7:0] counter;",
  "parameter  WIDTH = 8;",
  "localparam DEPTH = 16;",
  "always @(posedge clk) begin",
  "    if(!rst_n) begin",
  "        counter<=8'd0;",
  "    end else begin",
  "        counter<=counter+8'd1;",
  "    end",
  "end",
  "endmodule",
]);

const STAGE_NAMES = [
  "split-same-line-lists",
  "align-port-declarations",
  "align-signal-declarations",
  "align-parameter-declarations",
  "indent-blocks",
  "align-instance-mappings",
  "separate-top-level-blocks",
];

test("formats a complete module through the seven stages", () => {
  const result = formatSevenStage(FULL_INPUT);
  assert.equal(result.text, FULL_EXPECTED);
  assert.equal(result.changed, true);
  assert.deepEqual(result.diagnostics, []);
  assert.equal(stripWhitespace(result.text), stripWhitespace(FULL_INPUT));

  // The formatter is idempotent for already formatted input.
  assert.equal(formatSevenStage(result.text).text, FULL_EXPECTED);
});

test("reports all seven stages in pipeline order with change flags", () => {
  const result = formatSevenStage(FULL_INPUT);
  assert.deepEqual(
    result.stages.map((stage) => stage.stage),
    [1, 2, 3, 4, 5, 6, 7],
  );
  assert.deepEqual(
    result.stages.map((stage) => stage.name),
    STAGE_NAMES,
  );
  for (const stage of result.stages) {
    assert.equal(typeof stage.changed, "boolean");
    assert.ok(stage.edits >= 0);
  }
  assert.equal(result.stages[0].changed, true);
  assert.equal(result.stages[1].changed, true);
  assert.equal(result.stages[4].changed, true);
});

test("splits and aligns named instance parameter and port mappings", () => {
  const input = joinLines([
    "module top;",
    "blk_mem_gen_0 #(.WIDTH ( 8 ), .DEPTH(16)) u_mem(.clka(clk), .dina (data), .dout  ( q ));",
    "endmodule",
  ]);
  const result = formatSevenStage(input);
  assert.equal(
    result.text,
    joinLines([
      "module top;",
      "blk_mem_gen_0 #(",
      "    .WIDTH(8),",
      "    .DEPTH(16)",
      ") u_mem (",
      "    .clka(clk),",
      "    .dina(data),",
      "    .dout(q)",
      ");",
      "endmodule",
    ]),
  );
  assert.equal(stripWhitespace(result.text), stripWhitespace(input));
  assert.deepEqual(result.diagnostics, []);
});

test("aligns non-ANSI port, signal and parameter declarations", () => {
  const input = joinLines([
    "module top(a, b, c);",
    "input a;",
    "input wire [7:0] b;",
    "output reg c;",
    "wire [3:0] x;",
    "reg [7:0] y;",
    "parameter integer W = 8;",
    "localparam [3:0] D = 4;",
    "endmodule",
  ]);
  const result = formatSevenStage(input);
  assert.equal(
    result.text,
    joinLines([
      "module top (",
      "    a,",
      "    b,",
      "    c",
      ");",
      "input             a;",
      "input  wire [7:0] b;",
      "output reg        c;",
      "wire [3:0] x;",
      "reg  [7:0] y;",
      "parameter  integer W = 8;",
      "localparam [3:0]   D = 4;",
      "endmodule",
    ]),
  );
  assert.equal(stripWhitespace(result.text), stripWhitespace(input));
});

test("indents case, generate and always/initial blocks without touching literals", () => {
  const input = joinLines([
    "module fsm(input wire clk, output reg [1:0] state);",
    "always @(posedge clk) begin",
    "case (state)",
    "2'b00: begin",
    "state <= 2'b01;",
    "end",
    "default: begin",
    "state <= 2'b00;",
    "end",
    "endcase",
    "end",
    "endmodule",
    "module gen #(parameter WIDTH = 8) (input wire clk);",
    "generate",
    "genvar i;",
    "for (i=0; i<WIDTH; i=i+1) begin : g",
    "wire x;",
    "end",
    "endgenerate",
    "endmodule",
  ]);
  const result = formatSevenStage(input);
  assert.equal(
    result.text,
    joinLines([
      "module fsm (",
      "    input  wire       clk,",
      "    output reg  [1:0] state",
      ");",
      "always @(posedge clk) begin",
      "    case (state)",
      "        2'b00: begin",
      "            state <= 2'b01;",
      "        end",
      "        default: begin",
      "            state <= 2'b00;",
      "        end",
      "    endcase",
      "end",
      "endmodule",
      "",
      "module gen #(",
      "    parameter WIDTH = 8",
      ") (",
      "    input wire clk",
      ");",
      "generate",
      "    genvar i;",
      "    for (i=0; i<WIDTH; i=i+1) begin : g",
      "        wire x;",
      "    end",
      "endgenerate",
      "endmodule",
    ]),
  );
  assert.equal(stripWhitespace(result.text), stripWhitespace(input));
});

test("preserves comments, strings and block comments exactly", () => {
  const input = joinLines([
    "// header",
    "module cmt(input wire a, output reg b);",
    "wire [3:0] x; // signal",
    'string s = "a  b // c";',
    "/* block",
    "   comment */",
    "endmodule",
  ]);
  const result = formatSevenStage(input);
  assert.equal(
    result.text,
    joinLines([
      "// header",
      "module cmt (",
      "    input  wire a,",
      "    output reg  b",
      ");",
      "wire   [3:0] x; // signal",
      'string       s = "a  b // c";',
      "/* block",
      "   comment */",
      "endmodule",
    ]),
  );
  assert.ok(result.text.includes("// signal"));
  assert.ok(result.text.includes('"a  b // c"'));
  assert.ok(result.text.includes("/* block\n   comment */"));
  assert.equal(stripWhitespace(result.text), stripWhitespace(input));
});

test("leaves ambiguous headers unchanged and reports a stage-2 warning", () => {
  const input = joinLines([
    "module bad(input wire a, // comment",
    "output reg b);",
    "endmodule",
  ]);
  const result = formatSevenStage(input);
  assert.equal(
    result.text,
    joinLines([
      "module bad(input wire a, // comment",
      "    output reg b);",
      "endmodule",
    ]),
  );
  assert.equal(result.diagnostics.length, 1);
  assert.equal(result.diagnostics[0].stage, 2);
  assert.equal(result.diagnostics[0].severity, "warning");
  assert.match(result.diagnostics[0].message, /not reformatted/u);
  assert.equal(stripWhitespace(result.text), stripWhitespace(input));
});

test("leaves positional instance mappings and multi-assignment parameters unchanged", () => {
  const positional = joinLines([
    "module m;",
    "foo u (.a(x), y);",
    "endmodule",
  ]);
  const positionalResult = formatSevenStage(positional);
  assert.equal(positionalResult.text, positional);
  assert.ok(
    positionalResult.diagnostics.some(
      (diagnostic) =>
        diagnostic.stage === 6
        && diagnostic.severity === "warning"
        && /named parameter and port mappings/u.test(diagnostic.message),
    ),
  );

  const multiParameter = joinLines([
    "module m;",
    "parameter A = 1, B = 2;",
    "endmodule",
  ]);
  const parameterResult = formatSevenStage(multiParameter);
  assert.equal(parameterResult.text, multiParameter);
  assert.ok(
    parameterResult.diagnostics.some(
      (diagnostic) =>
        diagnostic.stage === 4
        && diagnostic.severity === "warning"
        && /multiple assignments/u.test(diagnostic.message),
    ),
  );
  assert.equal(
    stripWhitespace(parameterResult.text),
    stripWhitespace(multiParameter),
  );
});

test("preserves CRLF and final-newline presence", () => {
  const crlf =
    "module m(input wire a);\r\nwire b;\r\nendmodule\r\n";
  const crlfResult = formatSevenStage(crlf);
  assert.equal(
    crlfResult.text,
    "module m (\r\n    input wire a\r\n);\r\nwire b;\r\nendmodule\r\n",
  );
  assert.equal(crlfResult.text.includes("\n"), true);
  assert.equal(/(?<!\r)\n/u.test(crlfResult.text), false);

  const noFinalNewline = "module m(input wire a);\nendmodule";
  const noFinalResult = formatSevenStage(noFinalNewline);
  assert.equal(
    noFinalResult.text,
    "module m (\n    input wire a\n);\nendmodule",
  );
  assert.equal(noFinalResult.text.endsWith("\n"), false);
});

test("honours indentWidth and leaves empty input untouched", () => {
  const result = formatSevenStage(
    "module m(input wire a);\nwire b;\nendmodule",
    { indentWidth: 2 },
  );
  assert.equal(result.text, "module m (\n  input wire a\n);\nwire b;\nendmodule");

  const empty = formatSevenStage("  \n\n");
  assert.equal(empty.text, "  \n\n");
  assert.equal(empty.changed, false);
  assert.deepEqual(
    empty.stages.map((stage) => stage.changed),
    [false, false, false, false, false, false, false],
  );
});

test("collapses empty port lists and formats parameter-only headers", () => {
  assert.equal(
    formatSevenStage("module m();\nendmodule\n").text,
    joinLines(["module m ();", "endmodule"]),
  );
  assert.equal(
    formatSevenStage("module m #(parameter W=1)();\nendmodule\n").text,
    joinLines([
      "module m #(",
      "    parameter W = 1",
      ") ();",
      "endmodule",
    ]),
  );
  assert.equal(
    formatSevenStage("module m #(parameter W=1);\nendmodule\n").text,
    joinLines([
      "module m #(",
      "    parameter W = 1",
      ");",
      "endmodule",
    ]),
  );
});
