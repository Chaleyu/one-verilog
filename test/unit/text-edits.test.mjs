import assert from "node:assert/strict";
import { test } from "node:test";

import {
  createMinimalReplacement,
  detectLineEnding,
  isolateSelectedLines,
  normalizeLineEndings,
  toInclusiveLineRange,
} from "../../dist/format/TextEdits.js";

test("detectLineEnding chooses the dominant line terminator", () => {
  assert.equal(detectLineEnding("a\r\nb\r\nc\n"), "\r\n");
  assert.equal(detectLineEnding("a\nb\nc\r\n"), "\n");
  assert.equal(detectLineEnding("a\rb\r"), "\r");
  assert.equal(detectLineEnding("single line"), "\n");
});

test("normalizeLineEndings replaces every newline form", () => {
  assert.equal(
    normalizeLineEndings("a\r\nb\rc\n", "\r\n"),
    "a\r\nb\r\nc\r\n",
  );
});

test("createMinimalReplacement keeps common prefix and suffix", () => {
  assert.deepEqual(
    createMinimalReplacement("prefix old suffix", "prefix new suffix"),
    {
      startOffset: 7,
      endOffset: 10,
      newText: "new",
    },
  );
  assert.equal(createMinimalReplacement("same", "same"), undefined);
});

test("selection ranges are 1-based inclusive only when converted", () => {
  assert.deepEqual(toInclusiveLineRange(2, 4, 5, 0), {
    startLine: 2,
    endLine: 4,
  });
  assert.deepEqual(toInclusiveLineRange(2, 4, 5, 1), {
    startLine: 2,
    endLine: 5,
  });
  assert.equal(toInclusiveLineRange(4, 0, 3, 0), undefined);
});

test("isolateSelectedLines preserves exact prefix and suffix", () => {
  assert.deepEqual(isolateSelectedLines("one\r\ntwo\r\nthree", {
    startLine: 1,
    endLine: 1,
  }), {
    prefix: "one\r\n",
    selected: "two\r\n",
    suffix: "three",
  });
});
