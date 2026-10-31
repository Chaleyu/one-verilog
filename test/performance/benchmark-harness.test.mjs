import assert from "node:assert/strict";
import test from "node:test";

import {
  MINIMUM_SAMPLES,
  INCREMENTAL_INDEX_BUDGET_MS,
  assertCompleteSamples,
  buildVerilogFormatCorpus,
  buildIncrementalProjectFileContents,
  buildVerilogProjectFileContents,
  buildVhdlFormatCorpus,
  countLines,
  evaluateBenchmarkGate,
  hashText,
  parseArguments,
  percentile,
  summarizeSamples,
  validateIncrementalSnapshot,
  validateIndexResult,
} from "../../scripts/benchmark-performance.mjs";

test("builds deterministic valid-size formatter corpora without touching user RTL", () => {
  for (const lineCount of [1_000, 10_000]) {
    const verilog = buildVerilogFormatCorpus(lineCount);
    assert.equal(countLines(verilog), lineCount);
    assert.match(verilog, new RegExp(`\\bmodule perf_${String(lineCount)}\\b`));
    assert.match(verilog, /\bendmodule\n$/);
    assert.equal(buildVerilogFormatCorpus(lineCount), verilog);

    const vhdl = buildVhdlFormatCorpus(lineCount);
    assert.equal(countLines(vhdl), lineCount);
    assert.match(vhdl, new RegExp(`\\bentity perf_${String(lineCount)} is\\b`));
    assert.match(vhdl, /\bend architecture rtl;\n$/);
    assert.equal(buildVhdlFormatCorpus(lineCount), vhdl);
  }

  const projectFile = buildVerilogProjectFileContents(17);
  assert.equal(countLines(projectFile), 200);
  assert.match(projectFile, /\bmodule project_module_0017\b/);
});

test("builds and validates a real ProjectManager incremental change protocol", () => {
  const changed = buildIncrementalProjectFileContents(17, 4);
  assert.equal(countLines(changed.contents), 200);
  assert.match(changed.contents, /\bmodule project_module_0017_rev_4\(/);
  assert.equal(changed.originalName, "project_module_0017");
  assert.equal(changed.revisedName, "project_module_0017_rev_4");

  const declarations = Array.from(
    { length: 500 },
    (_, index) => ({
      name: index === 17
        ? changed.revisedName
        : `project_module_${String(index).padStart(4, "0")}`,
    }),
  );
  const snapshot = {
    status: "ready",
    generation: 3,
    sources: new Array(500),
    declarations,
    diagnostics: [],
  };
  const evidence = validateIncrementalSnapshot(snapshot, {
    previousGeneration: 2,
    expectedSources: 500,
    expectedDeclarations: 500,
    originalName: changed.originalName,
    revisedName: changed.revisedName,
  });
  assert.equal(evidence.generation, 3);
  assert.equal(evidence.sources, 500);
  assert.equal(evidence.declarations, 500);
  assert.equal(INCREMENTAL_INDEX_BUDGET_MS, 1_000);

  assert.throws(
    () => validateIncrementalSnapshot({
      ...snapshot,
      declarations: declarations.map((declaration, index) => (
        index === 17 ? { name: changed.originalName } : declaration
      )),
    }, {
      previousGeneration: 2,
      expectedSources: 500,
      expectedDeclarations: 500,
      originalName: changed.originalName,
      revisedName: changed.revisedName,
    }),
    /missing project_module_0017_rev_4/,
  );
});

test("requires at least thirty measured samples and a separate warm-up", () => {
  assert.equal(parseArguments([]).samples, MINIMUM_SAMPLES);
  assert.throws(
    () => parseArguments(["--samples", "29"]),
    /at least 30/,
  );
  assert.throws(
    () => parseArguments(["--warmups", "0"]),
    /positive integer/,
  );
});

test("uses deterministic nearest-rank percentiles", () => {
  const values = Array.from({ length: 30 }, (_, index) => index + 1);
  assert.equal(percentile(values, 0.5), 15);
  assert.equal(percentile(values, 0.95), 29);
  assert.equal(percentile([3.14159], 0.95), 3.142);
  assert.equal(percentile([], 0.95), null);
});

test("summary retains failed and timed-out samples in all-attempt latency", () => {
  const samples = Array.from({ length: MINIMUM_SAMPLES }, (_, index) => ({
    index,
    status: index === 27
      ? "failure"
      : index === 29
        ? "timeout"
        : "success",
    durationMs: index === 27 ? 900 : index === 29 ? 1_200 : index + 1,
  }));

  const summary = summarizeSamples(samples);
  assert.equal(summary.attempted, 30);
  assert.equal(summary.succeeded, 28);
  assert.equal(summary.failed, 1);
  assert.equal(summary.timedOut, 1);
  assert.equal(summary.p95Ms, 900);
  assert.equal(summary.maxMs, 1_200);
  assert.equal(summary.successfulOnly.p95Ms, 27);
});

test("gate reports sample failures and P95 budget overruns separately", () => {
  const samples = Array.from({ length: 30 }, (_, index) => ({
    index,
    status: index === 29 ? "timeout" : "success",
    durationMs: index === 29 ? 1_200 : index + 1,
  }));
  const measured = summarizeSamples(samples);
  const warmup = summarizeSamples(samples.slice(0, 3));
  const gate = evaluateBenchmarkGate({
    warmup,
    measured,
    expectedWarmups: 3,
    expectedSamples: 30,
    budgetMs: 20,
  });

  assert.equal(gate.allSamplesValid, false);
  assert.equal(gate.p95BelowBudget, false);
  assert.equal(gate.passed, false);
  assert.ok(gate.failureReasons.some((reason) => /timeout/.test(reason)));
  assert.ok(gate.failureReasons.some((reason) => /P95/.test(reason)));
});

test("index validation compares against the numeric corpus file count", () => {
  const corpus = {
    files: 2,
    lines: 400,
    bytes: 12_000,
  };
  const result = {
    files: [
      {
        filePath: "D:/tmp/design_a.v",
        language: "verilog",
        declarations: [{ name: "design_a" }],
      },
      {
        filePath: "D:/tmp/design_b.v",
        language: "verilog",
        declarations: [{ name: "design_b" }],
      },
    ],
    diagnostics: [],
    truncated: false,
  };

  const evidence = validateIndexResult(result, corpus);
  assert.equal(evidence.resultFiles, 2);
  assert.equal(evidence.resultDeclarations, 2);
  assert.throws(
    () => validateIndexResult({ ...result, files: result.files.slice(0, 1) }, corpus),
    /dropped project files \(1 != 2\)/,
  );
});

test("detects dropped or duplicated samples", () => {
  const samples = Array.from({ length: 30 }, (_, index) => ({
    index,
    status: "success",
    durationMs: index + 1,
  }));
  assert.doesNotThrow(() => assertCompleteSamples(samples));
  assert.throws(
    () => assertCompleteSamples(samples.filter((sample) => sample.index !== 14)),
    /contiguous index order/,
  );
  assert.throws(
    () => assertCompleteSamples([...samples, samples[0]]),
    /unique/,
  );
});

test("corpus hashes are stable across content representations", () => {
  const source = buildVerilogFormatCorpus(1_000);
  assert.match(hashText(source), /^[0-9a-f]{64}$/);
  assert.equal(hashText(source), hashText(Buffer.from(source, "utf8")));
});
