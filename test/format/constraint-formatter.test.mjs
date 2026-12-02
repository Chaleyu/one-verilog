import assert from "node:assert/strict";
import { test } from "node:test";

import { formatConstraintText } from "../../dist/format/ConstraintFormatter.js";

const joinLines = (lines) => `${lines.join("\n")}\n`;

const stripWhitespace = (text) => text.replace(/\s+/gu, "");

test("aligns an XDC set_property -dict list block and preserves comments", () => {
  const input = joinLines([
    "# Pin constraints",
    "set_property -dict [list \\",
    "CONFIG.PRIMITIVE {MMCM} \\",
    "CONFIG.CLKOUT1_USED {true} \\",
    "CONFIG.CLKOUT1_REQUESTED_OUT_FREQ {100.000} \\",
    "] [get_ports clk]",
    "",
    "set_property PACKAGE_PIN Y4 [get_ports {led[0]}]",
  ]);
  const result = formatConstraintText(input, { kind: "xdc" });
  assert.equal(result.kind, "xdc");
  assert.equal(result.changed, true);
  assert.deepEqual(result.diagnostics, []);
  assert.equal(
    result.text,
    joinLines([
      "# Pin constraints",
      "set_property -dict [list \\",
      "    CONFIG.PRIMITIVE                  {MMCM} \\",
      "    CONFIG.CLKOUT1_USED               {true} \\",
      "    CONFIG.CLKOUT1_REQUESTED_OUT_FREQ {100.000} \\",
      "] [get_ports clk]",
      "",
      "set_property PACKAGE_PIN Y4 [get_ports {led[0]}]",
    ]),
  );
  assert.equal(stripWhitespace(result.text), stripWhitespace(input));
  assert.equal(formatConstraintText(result.text, { kind: "xdc" }).text, result.text);
});

test("aligns a multi-line -dict brace block", () => {
  const input = joinLines([
    "set_property -dict {",
    "CONFIG.FOO {1}",
    "CONFIG.LONGER {2}",
    "} [get_ports x]",
  ]);
  const result = formatConstraintText(input, { kind: "xdc" });
  assert.equal(
    result.text,
    joinLines([
      "set_property -dict {",
      "    CONFIG.FOO    {1}",
      "    CONFIG.LONGER {2}",
      "} [get_ports x]",
    ]),
  );
  assert.equal(stripWhitespace(result.text), stripWhitespace(input));
});

test("indents nested Tcl braces and keeps quoted strings intact", () => {
  const input = joinLines([
    "# top",
    "if { $a } {",
    "set x 1",
    "if { $y } {",
    'puts "hello { world"',
    "}",
    "}",
  ]);
  const result = formatConstraintText(input, { kind: "tcl" });
  assert.equal(
    result.text,
    joinLines([
      "# top",
      "if { $a } {",
      "    set x 1",
      "    if { $y } {",
      '        puts "hello { world"',
      "    }",
      "}",
    ]),
  );
  assert.ok(result.text.includes('"hello { world"'));
  assert.equal(stripWhitespace(result.text), stripWhitespace(input));
  assert.deepEqual(result.diagnostics, []);
});

test("aligns backslash continuations, including inside a block", () => {
  const input = joinLines([
    "if { $a } {",
    "create_clock -period 10.0 \\",
    "-name clk \\",
    "[get_ports clk]",
    "}",
  ]);
  const result = formatConstraintText(input, { kind: "sdc" });
  assert.equal(
    result.text,
    joinLines([
      "if { $a } {",
      "    create_clock -period 10.0 \\",
      "                 -name clk \\",
      "                 [get_ports clk]",
      "}",
    ]),
  );
  assert.equal(stripWhitespace(result.text), stripWhitespace(input));
  assert.equal(formatConstraintText(result.text, { kind: "sdc" }).text, result.text);
});

test("normalises blank lines but preserves comment text and trailing spaces", () => {
  const input = joinLines([
    "# one",
    "",
    "",
    "set a 1",
    "",
    "",
    "set b 2",
  ]);
  const result = formatConstraintText(input, { kind: "xdc" });
  assert.equal(
    result.text,
    joinLines(["# one", "", "set a 1", "", "set b 2"]),
  );

  const commentInput = joinLines([
    "#   odd   spacing   ",
    "if { $x } {",
    "# inner   ",
    "set y 1",
    "}",
  ]);
  const commentResult = formatConstraintText(commentInput, { kind: "xdc" });
  assert.equal(
    commentResult.text,
    joinLines([
      "#   odd   spacing   ",
      "if { $x } {",
      "    # inner   ",
      "    set y 1",
      "}",
    ]),
  );
  assert.equal(commentResult.text.split("\n")[0], "#   odd   spacing   ");
  assert.equal(stripWhitespace(commentResult.text), stripWhitespace(commentInput));
});

test("blankLineLimit: 0 removes blank lines entirely", () => {
  const input = joinLines(["set a 1", "", "", "set b 2"]);
  const result = formatConstraintText(input, { kind: "tcl", blankLineLimit: 0 });
  assert.equal(result.text, joinLines(["set a 1", "set b 2"]));
});

test("reports malformed brackets and braces without removing tokens", () => {
  const malformed = joinLines([
    "set_property -dict [list \\",
    "CONFIG.FOO {1} \\",
    "] [get_ports x",
    "if { $a } {",
  ]);
  const result = formatConstraintText(malformed, { kind: "tcl" });
  assert.ok(
    result.diagnostics.some(
      (diagnostic) =>
        diagnostic.severity === "error"
        && diagnostic.line === 3
        && /Unclosed '\['/u.test(diagnostic.message),
    ),
  );
  assert.ok(
    result.diagnostics.some(
      (diagnostic) =>
        diagnostic.severity === "error"
        && diagnostic.line === 4
        && /Unclosed '\{'/u.test(diagnostic.message),
    ),
  );
  assert.equal(stripWhitespace(result.text), stripWhitespace(malformed));

  const unmatched = joinLines(["set a 1", "}", "set b 2"]);
  const unmatchedResult = formatConstraintText(unmatched, { kind: "tcl" });
  assert.equal(unmatchedResult.text, unmatched);
  assert.ok(
    unmatchedResult.diagnostics.some(
      (diagnostic) =>
        diagnostic.severity === "warning"
        && diagnostic.line === 2
        && /Unmatched '\}'/u.test(diagnostic.message),
    ),
  );
});

test("preserves CRLF, final-newline presence and empty input", () => {
  const crlf = "# comment\r\nset a 1\r\n";
  const crlfResult = formatConstraintText(crlf, { kind: "xdc" });
  assert.equal(crlfResult.text, crlf);
  assert.equal(crlfResult.changed, false);
  assert.equal(/(?<!\r)\n/u.test(crlfResult.text), false);

  const noFinalNewline = "# c\nset a 1";
  assert.equal(
    formatConstraintText(noFinalNewline, { kind: "sdc" }).text,
    noFinalNewline,
  );

  const empty = "   \n\n";
  const emptyResult = formatConstraintText(empty, { kind: "tcl" });
  assert.equal(emptyResult.text, empty);
  assert.equal(emptyResult.changed, false);
});

test("does not rewrite single-line -dict blocks or inline trailing comments", () => {
  const input = joinLines([
    "set_property -dict { CONFIG.A 1 CONFIG.B 2 } [get_ports x] # tail",
  ]);
  const result = formatConstraintText(input, { kind: "xdc" });
  assert.equal(result.text, input);
  assert.equal(result.changed, false);
  assert.equal(stripWhitespace(result.text), stripWhitespace(input));
});
