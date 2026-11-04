import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  createSpiWaveformExample,
  flexibleBoundsSuggestion,
  generateHostSva,
} from "../../dist/sva-host/index.js";
import {
  parseJwave,
  toSvaWaveInput,
} from "../../dist/waveform/model/index.js";

const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

async function handoff(name) {
  const source = await readFile(
    path.join(repositoryRoot, "test", "sva-host", "fixtures", name),
    "utf8",
  );
  const parsed = parseJwave(source);
  assert.equal(parsed.ok, true, JSON.stringify(parsed.diagnostics));
  const result = toSvaWaveInput(parsed.document);
  assert.equal(result.supported, true, JSON.stringify(result.diagnostics));
  return result.handoff;
}

test("generates a non-empty SVA artifact from a real JWave handoff", async () => {
  const generated = generateHostSva({
    handoff: await handoff("normal.jwave"),
    sampling: {
      clockSignal: "clk",
      clockEdge: "posedge",
      period: 1,
      phase: 0,
    },
    reset: { signal: "rst_n", active: "low" },
    moduleName: "normal_checks",
    wrapInModule: true,
    signalDeclarations: [
      { name: "req", width: 1 },
      { name: "ack", width: 1 },
      { name: "clk", width: 1 },
      { name: "rst_n", width: 1 },
    ],
    omitAdoptedClockResetMetadata: true,
  });
  assert.equal(generated.result.ok, true, JSON.stringify(generated.result.diagnostics));
  assert.ok(generated.result.artifact.code.includes("module normal_checks"));
  assert.ok(generated.result.artifact.statistics.generatedProperties > 0);
  assert.ok(generated.result.artifact.sourceMappings.length > 0);
});

test("adds only caller-confirmed flexible bounds", async () => {
  const input = await handoff("flexible.jwave");
  assert.deepEqual(flexibleBoundsSuggestion(input), {
    minCycles: 0,
    maxCycles: 2,
  });
  const bounded = generateHostSva({
    handoff: input,
    sampling: {
      clockSignal: "clk",
      clockEdge: "posedge",
      period: 1,
      phase: 0,
    },
    flexibleBounds: { minCycles: 0, maxCycles: 1 },
  });
  assert.equal(bounded.result.ok, true, JSON.stringify(bounded.result.diagnostics));
  assert.match(bounded.result.artifact.code, /##\[0:1\]/u);

  const missing = generateHostSva({
    handoff: input,
    sampling: {
      clockSignal: "clk",
      clockEdge: "posedge",
      period: 1,
      phase: 0,
    },
  });
  assert.equal(missing.result.ok, false);
  assert.ok(missing.result.diagnostics.some((item) =>
    item.code === "invalid-flexible-bounds"
    && item.source?.pointer));
});

test("SPI example is strict renderable JSON and explicitly non-executable", () => {
  const source = createSpiWaveformExample();
  assert.equal(JSON.parse(source).$schema, undefined,
    "Saved .jwave examples use the extension's bundled JSON schema association");
  const parsed = parseJwave(source);
  assert.equal(parsed.ok, true, JSON.stringify(parsed.diagnostics));
  assert.equal(parsed.document.kind, "timing");
  assert.ok(parsed.document.signal.length >= 5);
  assert.match(source, /not a complete protocol checker/i);
});
