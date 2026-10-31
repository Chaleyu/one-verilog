import assert from "node:assert/strict";
import { test } from "node:test";

import {
  JWAVE_BUILTIN_FORMAT_COMMAND,
  isJwaveFileName,
  parseJwave,
  parseJwaveWithCorrections,
  suggestJwaveCorrections,
} from "../../../dist/waveform/model/index.js";

test("recognizes only the .jwave suffix", () => {
  assert.equal(isJwaveFileName("timing.jwave"), true);
  assert.equal(isJwaveFileName("TIMING.JWAVE"), true);
  assert.equal(isJwaveFileName("timing.wave.json"), false);
  assert.equal(isJwaveFileName("timing.json5"), false);
  assert.equal(isJwaveFileName("jwave"), false);
  assert.equal(
    JWAVE_BUILTIN_FORMAT_COMMAND,
    "vscode.executeFormatDocumentProvider",
  );
});

test("uses strict JSON and never accepts JavaScript or JSON5 forms", () => {
  for (const source of [
    '{ signal: [] }',
    "{'signal': []}",
    '{"signal": [],}',
    '{"signal": [] /* comment */}',
    '{"signal": [() => 1]}',
    '{signal: []}',
  ]) {
    const result = parseJwave(source);
    assert.equal(result.ok, false, source);
    assert.ok(result.diagnostics.some((item) =>
      item.code === "json-syntax" && item.pointer === ""));
  }
});

test("syntax diagnostics carry a root JSON Pointer even when Node omits offsets", () => {
  const source = [
    "{",
    '  "signal": [',
    '    {"name": "clk", "wave": }',
    "  ]",
    "}",
  ].join("\n");
  const result = parseJwave(source);
  assert.equal(result.ok, false);
  const syntax = result.diagnostics.find((item) =>
    item.code === "json-syntax");
  assert.ok(syntax);
  assert.equal(syntax.pointer, "");
  assert.match(syntax.message, /Strict JSON parse failed/);
  if (syntax.span) {
    assert.ok(syntax.span.start <= source.indexOf("}"));
    assert.equal(typeof syntax.span.startLine, "number");
    assert.equal(typeof syntax.span.startColumn, "number");
  }
});

test("offers only deterministic BOM, trailing-comma, and closing-delimiter edits", () => {
  const source = "\uFEFF{\"signal\":[{\"name\":\"clk\",\"wave\":\"p..\"},]}";
  const suggestion = suggestJwaveCorrections(source);
  assert.equal(suggestion.changed, true);
  assert.deepEqual(
    suggestion.edits.map((edit) => edit.kind),
    ["remove-bom", "remove-trailing-comma"],
  );
  assert.equal(suggestion.correctedText, '{"signal":[{"name":"clk","wave":"p.."}]}');
  assert.equal(parseJwave(suggestion.correctedText).ok, true);

  const clipped = '{"signal":[{"name":"clk","wave":"p.."}';
  const completed = parseJwaveWithCorrections(clipped);
  assert.equal(completed.correction.changed, true);
  assert.deepEqual(
    completed.correction.edits.map((edit) => edit.kind),
    ["append-closing-delimiter"],
  );
  assert.equal(completed.result.ok, true);
  assert.equal(
    completed.correction.correctedText,
    '{"signal":[{"name":"clk","wave":"p.."}]}',
  );
});

test("does not guess missing values, missing commas, quotes, or indentation", () => {
  for (const source of [
    '{"signal":[',
    '{"signal": [},',
    '{"signal" "value":[]}',
    '{"signal":["unterminated]}',
    '{"signal": tru',
    '{ signal: [] }',
  ]) {
    const suggestion = suggestJwaveCorrections(source);
    assert.equal(suggestion.changed, false, source);
    assert.equal(suggestion.correctedText, source);
  }

  const alreadyJson = '{"signal":[]}';
  const suggestion = suggestJwaveCorrections(alreadyJson);
  assert.equal(suggestion.changed, false);
  assert.equal(suggestion.correctedText, alreadyJson);
});
