import assert from "node:assert/strict";
import { test } from "node:test";

import { parseNavigationSource } from "../../dist/navigation/NavigationIndex.js";
import {
  KEYWORD_PAIR_DEFINITIONS,
  findKeywordPair,
  keywordAt,
  keywordPairTypes,
  pairTypeFor,
} from "../../dist/navigation/KeywordPairs.js";

const parse = (text, uri = "file:///project/keywords.sv", language = "systemverilog") =>
  parseNavigationSource(uri, text, language);

test("module, begin, and case pairs match through nested blocks from both openers and closers", () => {
  const text = [
    "module top;",
    "  initial begin",
    "    case (sel)",
    "      0: begin end",
    "    endcase",
    "  end",
    "endmodule",
  ].join("\n");
  const source = parse(text);
  const moduleOffset = text.indexOf("module");
  const endmoduleOffset = text.lastIndexOf("endmodule");
  const outerBegin = text.indexOf("begin");
  const caseOffset = text.indexOf("case");
  const innerBegin = text.indexOf("begin end");
  const innerEnd = text.indexOf("begin end") + "begin ".length;
  const endcaseOffset = text.indexOf("endcase");
  const outerEnd = text.lastIndexOf("\n  end\n") + "\n  ".length;

  const modulePair = findKeywordPair(source, moduleOffset);
  assert.equal(modulePair.opener.keyword, "module");
  assert.equal(modulePair.opener.offset, moduleOffset);
  assert.equal(modulePair.closer.keyword, "endmodule");
  assert.equal(modulePair.closer.offset, endmoduleOffset);
  assert.equal(modulePair.closer.line, 6);
  assert.equal(modulePair.closer.column, 0);
  assert.equal(modulePair.keyword, "module");
  assert.equal(modulePair.pairType, "module-endmodule");
  assert.equal(modulePair.label, "module ... endmodule");

  const fromCloser = findKeywordPair(source, endmoduleOffset);
  assert.equal(fromCloser.opener.offset, moduleOffset);
  assert.equal(fromCloser.closer.offset, endmoduleOffset);
  assert.equal(fromCloser.keyword, "endmodule");

  const outerPair = findKeywordPair(source, outerBegin);
  assert.equal(outerPair.opener.offset, outerBegin);
  assert.equal(outerPair.closer.offset, outerEnd);
  assert.equal(outerPair.closer.line, 5);
  assert.equal(outerPair.closer.column, 2);
  assert.equal(outerPair.keyword, "begin");

  const innerPair = findKeywordPair(source, innerBegin);
  assert.equal(innerPair.closer.offset, innerEnd);
  assert.equal(innerPair.closer.line, 3);

  const casePair = findKeywordPair(source, caseOffset);
  assert.equal(casePair.closer.offset, endcaseOffset);
  assert.equal(casePair.closer.line, 4);
  assert.equal(casePair.closer.column, 4);

  const fromCaseCloser = findKeywordPair(source, endcaseOffset);
  assert.equal(fromCaseCloser.opener.offset, caseOffset);
  assert.equal(fromCaseCloser.closer.offset, endcaseOffset);
});

test("keywordAt reports the keyword role, pair metadata, and zero-based position", () => {
  const text = "module top;\n  initial begin end\nendmodule\n";
  const source = parse(text);
  const beginOffset = text.indexOf("begin");
  const result = keywordAt(source, beginOffset);
  assert.equal(result.keyword, "begin");
  assert.equal(result.role, "opener");
  assert.equal(result.pairType, "begin-end");
  assert.equal(result.label, "begin ... end");
  assert.equal(result.offset, beginOffset);
  assert.equal(result.endOffset, beginOffset + "begin".length);
  assert.equal(result.line, 1);
  assert.equal(result.column, 10);

  // Editor cursors often sit just after the word; the preceding keyword still wins.
  assert.equal(keywordAt(source, beginOffset + "begin".length)?.keyword, "begin");
  assert.equal(keywordAt(source, text.indexOf("end"))?.role, "closer");
  assert.equal(keywordAt(source, text.indexOf("top")), undefined);
  assert.equal(keywordAt(source, text.indexOf("initial")), undefined);
});

test("comments, strings, and escaped numbers never create keyword pairs", () => {
  const text = [
    "module top;",
    "  initial begin // end",
    '    $display("end");',
    "    /* begin */",
    "  end",
    "endmodule",
  ].join("\n");
  const source = parse(text);
  const beginOffset = text.indexOf("begin");
  const realEnd = text.indexOf("  end\n") + "  ".length;

  const pair = findKeywordPair(source, beginOffset);
  assert.equal(pair.closer.offset, realEnd);
  assert.equal(pair.closer.keyword, "end");

  const commentEnd = text.indexOf("// end") + "// ".length;
  assert.equal(keywordAt(source, commentEnd), undefined);
  assert.equal(findKeywordPair(source, commentEnd), undefined);

  const stringEnd = text.indexOf('"end"') + 1;
  assert.equal(keywordAt(source, stringEnd), undefined);
  assert.equal(findKeywordPair(source, stringEnd), undefined);

  const commentBegin = text.indexOf("/* begin */") + "/* ".length;
  assert.equal(keywordAt(source, commentBegin), undefined);
  assert.equal(findKeywordPair(source, commentBegin), undefined);

  assert.equal(findKeywordPair(source, text.lastIndexOf("endmodule")).closer.offset, text.lastIndexOf("endmodule"));
});

test("mismatched, crossed, and unbalanced keywords resolve to undefined", () => {
  const mismatched = parse("module top; initial begin endcase endmodule");
  assert.equal(findKeywordPair(mismatched, mismatched.text.indexOf("begin")), undefined);
  assert.equal(findKeywordPair(mismatched, mismatched.text.indexOf("endcase")), undefined);

  const crossed = parse("module top; initial begin case (x) end endcase endmodule");
  assert.equal(findKeywordPair(crossed, crossed.text.indexOf("begin")), undefined);
  assert.equal(findKeywordPair(crossed, crossed.text.indexOf("case")), undefined);
  assert.equal(findKeywordPair(crossed, crossed.text.indexOf("endcase")), undefined);

  const unclosed = parse("module top; initial begin endmodule");
  assert.equal(findKeywordPair(unclosed, unclosed.text.indexOf("begin")), undefined);
  assert.equal(findKeywordPair(unclosed, unclosed.text.indexOf("endmodule")), undefined);

  const unmatchedCloser = parse("module top; initial end endmodule");
  assert.equal(findKeywordPair(unmatchedCloser, unmatchedCloser.text.indexOf("end")), undefined);

  assert.equal(findKeywordPair(parse("module top;"), 0), undefined);
});

test("nested pairs of the same kind match their own opener and closer", () => {
  const text = "module m; initial begin begin end end endmodule";
  const source = parse(text);
  const outerBegin = text.indexOf("begin");
  const innerBegin = text.indexOf("begin", outerBegin + 1);
  const outerEnd = text.lastIndexOf(" end endmodule") + 1;
  const innerEnd = text.indexOf("end", innerBegin);

  assert.equal(findKeywordPair(source, outerBegin).closer.offset, outerEnd);
  assert.equal(findKeywordPair(source, innerBegin).closer.offset, innerEnd);
  assert.equal(findKeywordPair(source, outerEnd).opener.offset, outerBegin);
  assert.equal(findKeywordPair(source, innerEnd).opener.offset, innerBegin);
});

test("pairTypeFor exposes all 17 pair labels and the case/fork aliases", () => {
  assert.equal(KEYWORD_PAIR_DEFINITIONS.length, 17);
  assert.deepEqual(new Set(keywordPairTypes()).size, 17);
  assert.deepEqual(KEYWORD_PAIR_DEFINITIONS.map((pair) => pair.type), keywordPairTypes());

  assert.deepEqual(pairTypeFor("begin"), {
    type: "begin-end",
    opener: "begin",
    closer: "end",
    label: "begin ... end",
  });
  assert.equal(pairTypeFor("end").type, "begin-end");
  assert.equal(pairTypeFor("casez").type, "case-endcase");
  assert.equal(pairTypeFor("casex").type, "case-endcase");
  assert.equal(pairTypeFor("join_none").type, "fork-join");
  assert.equal(pairTypeFor("join_any").type, "fork-join");
  assert.equal(pairTypeFor("endmodule").type, "module-endmodule");
  assert.equal(pairTypeFor("logic"), undefined);
  assert.equal(pairTypeFor("randomize"), undefined);
});

test("casez, casex, join_any, and join_none participate in matching through aliases", () => {
  const casez = parse("module m; always_comb begin casez (sel) 1: begin end endcase end endmodule");
  assert.equal(findKeywordPair(casez, casez.text.indexOf("casez")).closer.keyword, "endcase");

  const casex = parse("module m; always_comb begin casex (sel) 1: begin end endcase end endmodule");
  assert.equal(findKeywordPair(casex, casex.text.indexOf("casex")).closer.keyword, "endcase");

  const forkJoin = parse("module m; initial fork begin end join_none endmodule");
  assert.equal(findKeywordPair(forkJoin, forkJoin.text.indexOf("fork")).closer.keyword, "join_none");
  assert.equal(findKeywordPair(forkJoin, forkJoin.text.indexOf("join_none")).opener.keyword, "fork");

  const forkJoinAny = parse("module m; initial fork begin end join_any endmodule");
  assert.equal(findKeywordPair(forkJoinAny, forkJoinAny.text.indexOf("fork")).closer.keyword, "join_any");
});

test("VHDL sources are not treated as Verilog keyword pairs", () => {
  const source = parse("entity e is begin end e;", "file:///project/e.vhd", "vhdl");
  assert.equal(keywordAt(source, source.text.indexOf("begin")), undefined);
  assert.equal(findKeywordPair(source, source.text.indexOf("begin")), undefined);
  assert.equal(pairTypeFor("begin").type, "begin-end");
});
