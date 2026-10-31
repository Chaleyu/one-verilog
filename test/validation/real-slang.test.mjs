import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { access, readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  createValidationPlan,
  ValidationManager,
} from "../../dist/validation/index.js";

const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const executable = process.env.SLANG_EXECUTABLE
  || path.join(
    repositoryRoot,
    ".research",
    "tools",
    "slang",
    "v12.0",
    "linux-x86_64",
    "slang",
  );

async function exists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

function manager() {
  return new ValidationManager({
    backends: {
      slang: {
        enabled: true,
        executable,
        timeoutMs: 30_000,
      },
    },
    maxConcurrency: 1,
  });
}

function assertWorkDirectoryRemoved(result) {
  assert.equal(result.workDirectoryRemoved, true);
  assert.ok(result.workDirectory);
  assert.equal(
    result.invocations.every((invocation) =>
      path.resolve(invocation.cwd) === path.resolve(result.workDirectory)),
    true,
  );
}

test("real Slang compiles the ordered include and define plan", async (t) => {
  if (process.platform !== "linux") {
    t.skip("The fixed Slang v12.0 artifact is Linux x86_64.");
    return;
  }
  assert.equal(
    await exists(executable),
    true,
    `Slang v12.0 is unavailable at ${executable}.`,
  );

  const fixtureRoot = path.join(
    repositoryRoot,
    "test",
    "validation",
    "fixtures",
    "iverilog_include",
  );
  const dependency = path.join(fixtureRoot, "dep.v");
  const target = path.join(fixtureRoot, "top.v");
  const targetBytes = await readFile(target);
  const validation = manager();
  t.after(() => validation.dispose());

  const batch = await validation.validate({
    plan: createValidationPlan({
      root: fixtureRoot,
      orderedFiles: [
        { path: dependency, language: "verilog" },
        { path: target, language: "verilog" },
      ],
      targetPath: target,
      includeDirectories: [fixtureRoot],
      defines: ["VALIDATION_ENABLED=1"],
    }),
    requestVersion: 1,
    savedSnapshot: {
      documentVersion: 1,
      contentHash: createHash("sha256").update(targetBytes).digest("hex"),
      dirty: false,
    },
  }, ["slang"]);
  const result = batch.results[0];

  assert.equal(result.status, "completed", JSON.stringify(result));
  assert.equal(result.failure, undefined);
  assert.equal(result.diagnostics.length, 0);
  assert.equal(result.invocations.length, 1);
  assert.equal(path.resolve(result.invocations[0].executable), executable);
  assert.deepEqual(result.invocations[0].args, [
    "-I",
    fixtureRoot,
    "-D",
    "VALIDATION_ENABLED=1",
    dependency,
    target,
  ]);
  assertWorkDirectoryRemoved(result);
  assert.equal(await exists(result.workDirectory), false);
});

test("real Slang diagnostics retain the original source location", async (t) => {
  if (process.platform !== "linux") {
    t.skip("The fixed Slang v12.0 artifact is Linux x86_64.");
    return;
  }
  assert.equal(
    await exists(executable),
    true,
    `Slang v12.0 is unavailable at ${executable}.`,
  );

  const target = path.join(
    repositoryRoot,
    "test",
    "validation",
    "fixtures",
    "invalid.v",
  );
  const source = await readFile(target);
  const validation = manager();
  t.after(() => validation.dispose());

  const batch = await validation.validate({
    plan: createValidationPlan({
      root: repositoryRoot,
      orderedFiles: [{ path: target, language: "verilog" }],
      targetPath: target,
    }),
    requestVersion: 1,
    savedSnapshot: {
      documentVersion: 1,
      contentHash: createHash("sha256").update(source).digest("hex"),
      dirty: false,
    },
  }, ["slang"]);
  const result = batch.results[0];

  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.equal(result.failure?.code, "exit");
  assert.notEqual(result.exitCode, 0);
  assertWorkDirectoryRemoved(result);
  assert.equal(await exists(result.workDirectory), false);
  const locationDiagnostic = result.diagnostics.find((diagnostic) =>
    diagnostic.source === "slang"
    && path.resolve(diagnostic.path) === path.resolve(target));
  assert.ok(locationDiagnostic, JSON.stringify(result.diagnostics));
  assert.equal(locationDiagnostic.line, 4);
  assert.equal(locationDiagnostic.column, 10);
});
