import assert from "node:assert/strict";
import {
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  assertCompleteSamples,
  assertOutputPathAvailable,
  writeJson,
} from "../../scripts/benchmark-performance.mjs";

const testDirectory = path.dirname(fileURLToPath(import.meta.url));
const repositoryRoot = path.resolve(testDirectory, "..", "..");
const attempts = [
  "windows-native-2026-10-31-attempt-1.json",
  "windows-native-2026-10-31.json",
];

async function readAttempt(fileName) {
  const filePath = path.join(
    repositoryRoot,
    "test",
    "performance",
    "fixtures",
    fileName,
  );
  return {
    filePath,
    result: JSON.parse(await readFile(filePath, "utf8")),
  };
}

test("retains complete failed attempt artifacts without dropping samples", async () => {
  for (const fileName of attempts) {
    const { result } = await readAttempt(fileName);
    assert.equal(result.status, "failed");
    assert.equal(result.benchmarks.length, 5);
    for (const benchmark of result.benchmarks) {
      assert.equal(benchmark.warmup.samples.length, 3);
      assert.equal(benchmark.measured.samples.length, 30);
      assertCompleteSamples(benchmark.warmup.samples);
      assertCompleteSamples(benchmark.measured.samples);
    }
  }
});

test("pins the committed formal-run sample and threshold failures", async () => {
  const { result } = await readAttempt("windows-native-2026-10-31.json");
  const benchmarks = new Map(
    result.benchmarks.map((benchmark) => [benchmark.id, benchmark]),
  );

  assert.equal(benchmarks.get("verible-format-1k").gate.passed, true);
  assert.equal(benchmarks.get("vhdl-worker-format-1k").gate.passed, true);

  for (const id of ["verible-format-10k", "vhdl-worker-format-10k"]) {
    const benchmark = benchmarks.get(id);
    assert.equal(benchmark.gate.allSamplesValid, true);
    assert.equal(benchmark.gate.p95BelowBudget, false);
    assert.equal(benchmark.gate.passed, false);
    assert.ok(benchmark.measured.summary.p95Ms >= benchmark.gate.budgetMs);
  }

  const index = benchmarks.get("project-index-500-files-100k");
  assert.equal(index.gate.allSamplesValid, false);
  assert.equal(index.gate.p95BelowBudget, false);
  assert.ok(index.measured.samples.every((sample) => sample.status === "failure"));
  assert.match(
    index.measured.samples[0].error.message,
    /Indexer dropped project files\.[\s\S]*500 !== undefined/,
  );
});

test("refuses to overwrite committed result artifacts", async () => {
  const { filePath } = await readAttempt(attempts[1]);
  await assert.rejects(
    assertOutputPathAvailable(filePath),
    /Refusing to overwrite existing result artifact/,
  );
});

test("two concurrent writers cannot overwrite the same output", async (t) => {
  const directory = await mkdtemp(
    path.join(tmpdir(), "one-verilog-output-race-"),
  );
  t.after(() => rm(directory, { recursive: true, force: true }));
  const outputPath = path.join(directory, "result.json");
  const payloads = [
    { writer: "first", samples: [1, 2, 3] },
    { writer: "second", samples: [4, 5, 6] },
  ];

  const settled = await Promise.allSettled(
    payloads.map((payload) => writeJson(outputPath, payload)),
  );
  const fulfilled = settled.filter((result) => result.status === "fulfilled");
  const rejected = settled.filter((result) => result.status === "rejected");
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].reason.code, "EEXIST");

  const target = JSON.parse(await readFile(outputPath, "utf8"));
  assert.ok(payloads.some((payload) => (
    target.writer === payload.writer
    && JSON.stringify(target.samples) === JSON.stringify(payload.samples)
  )));
  assert.deepEqual(
    (await readdir(directory)).filter((name) => name.endsWith(".tmp")),
    [],
  );
});

test("does not replace a target created after its temporary file is ready", async (t) => {
  const directory = await mkdtemp(
    path.join(tmpdir(), "one-verilog-output-late-target-"),
  );
  t.after(() => rm(directory, { recursive: true, force: true }));
  const outputPath = path.join(directory, "result.json");
  const existing = "{\"writer\":\"external\"}\n";

  await assert.rejects(
    writeJson(outputPath, { writer: "benchmark" }, {
      beforeCommit: async ({ temporaryPath }) => {
        assert.match(path.basename(temporaryPath), /\.tmp$/);
        await writeFile(outputPath, existing, "utf8");
      },
    }),
    (error) => error?.code === "EEXIST",
  );

  assert.equal(await readFile(outputPath, "utf8"), existing);
  assert.deepEqual(
    (await readdir(directory)).filter((name) => name.endsWith(".tmp")),
    [],
  );
});
