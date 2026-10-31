import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  parseJwave,
  suggestJwaveCorrections,
} from "../../../dist/waveform/model/index.js";

const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../..",
);
const waveformRenderSource = path.join(
  repositoryRoot,
  ".research",
  "upstream",
  "waveform-render",
  "waveform-render-vscode-HEAD",
  "src",
  "waveformExtension.ts",
);
const waveRenderSvaFixture = path.join(
  repositoryRoot,
  ".research",
  "upstream",
  "waverender-sva",
  "WaveRenderSVA-HEAD",
  "tests",
  "pat",
  "comprehensive_test.json",
);

test("accepts the real WaveRenderSVA comprehensive JSON fixture", async () => {
  const [source, parsedJson] = await Promise.all([
    readFile(waveRenderSvaFixture, "utf8"),
    readFile(waveRenderSvaFixture, "utf8").then((text) => JSON.parse(text)),
  ]);
  const result = parseJwave(source);
  assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
  assert.equal(result.document.kind, "timing");
  assert.equal(result.document.signal.length, parsedJson.signal.length);
  assert.equal(result.document.edge.length, parsedJson.edge.length);
  assert.equal(result.document.head.text, parsedJson.head.text);
  assert.equal(result.document.foot.text, parsedJson.foot.text);
  assert.equal(result.document.config.hscale, 2);
  assert.ok(result.document.edge.some((edge) =>
    edge.segments.length > 1));
});

test("reads the real waveform-render default as a rejected JS object fixture", async () => {
  const source = await readFile(waveformRenderSource, "utf8");
  const match = /export const DEFAULT_WAVEFORM_CONTENT = `([\s\S]*?)`;/
    .exec(source);
  assert.ok(match, "upstream default waveform fixture not found");
  const fixture = match[1];
  assert.match(fixture, /\bsignal\s*:/);
  assert.doesNotMatch(fixture, /["']signal["']\s*:/);

  const result = parseJwave(fixture);
  assert.equal(result.ok, false);
  assert.ok(result.diagnostics.some((item) =>
    item.code === "json-syntax"));
  const correction = suggestJwaveCorrections(fixture);
  assert.equal(correction.changed, false);
  assert.equal(correction.correctedText, fixture);
});
