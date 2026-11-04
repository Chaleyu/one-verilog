import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveHoverResult } from "../../dist/navigation/HoverResult.js";

test("empty native hover forms allow source documentation to be returned", async () => {
  const source = { contents: [{ value: "input logic clk" }] };
  for (const native of [undefined, null, { contents: [] }, { contents: [""] },
    { contents: [{ value: " \n\t" }] }, { contents: [{ language: "verilog", value: "" }] }]) {
    let calls = 0;
    const result = await resolveHoverResult(native, false, async () => { calls++; return source; });
    assert.equal(result, source);
    assert.equal(calls, 1);
  }
});

test("native documentation and its range are preserved without a second lookup", async () => {
  for (const contents of [["module child"], [{ value: "**clk**" }],
    [{ language: "verilog", value: "input clk" }], [{ value: "" }, { value: "signal" }]]) {
    const native = { contents, range: { start: { line: 1, character: 2 }, end: { line: 1, character: 5 } } };
    assert.equal(await resolveHoverResult(native, false, () => assert.fail("unexpected fallback")), native);
  }
});

test("cancellation after native lookup suppresses results and fallback work", async () => {
  for (const native of [undefined, { contents: [] }, { contents: [{ value: "native" }] }]) {
    assert.equal(await resolveHoverResult(native, true, () => assert.fail("cancelled fallback")), undefined);
  }
});

test("an unknown source remains absent when both providers have no documentation", async () => {
  assert.equal(await resolveHoverResult({ contents: [] }, false, () => undefined), undefined);
});
