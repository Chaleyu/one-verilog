import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { parseNavigationSource, resolveNavigationSymbol } from "../dist/navigation/NavigationIndex.js";

const sampleCount = 30;
const declarationCount = 5_000;
const p95BudgetMs = 100;
const measurements = [];
for (const language of ["systemverilog", "vhdl"]) {
  const declarations = Array.from({ length: declarationCount }, (_, index) => language === "vhdl"
    ? `signal value${index}: integer;` : `logic value${index};`).join("\n");
  const text = language === "vhdl"
    ? `entity top is end entity; architecture rtl of top is\n${declarations}\nbegin value0 <= value4999; end architecture;`
    : `module top;\n${declarations}\nassign value0 = value4999; endmodule`;
  const run = () => {
    const started = performance.now();
    const source = parseNavigationSource("file:///performance/top", text, language);
    const target = resolveNavigationSymbol(source, text.lastIndexOf("value4999"), [source]);
    assert.equal(target.length, 1);
    assert.equal(target[0].symbol.start, text.indexOf("value4999"));
    return performance.now() - started;
  };
  for (let warmup = 0; warmup < 3; warmup++) run();
  const samples = Array.from({ length: sampleCount }, run);
  const sorted = [...samples].sort((left, right) => left - right);
  measurements.push({ language, declarationCount, bytes: Buffer.byteLength(text), samples,
    p95Ms: sorted[Math.ceil(sampleCount * 0.95) - 1] });
}
const report = { sampleCount, p95BudgetMs, node: process.version, platform: process.platform, measurements };
mkdirSync(".research", { recursive: true });
writeFileSync(".research/navigation-performance.json", JSON.stringify(report, null, 2) + "\n");
for (const measurement of measurements) {
  console.log(`${measurement.language}: ${sampleCount} samples, P95 ${measurement.p95Ms.toFixed(3)} ms / ${p95BudgetMs} ms`);
  assert.ok(measurement.p95Ms <= p95BudgetMs, `${measurement.language} exceeded the fixed navigation budget`);
}
