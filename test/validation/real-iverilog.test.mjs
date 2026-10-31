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
const executable = process.env.IVERILOG_EXECUTABLE || "/usr/sbin/iverilog";

async function exists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function makeRequest() {
  const fixtureRoot = path.join(
    repositoryRoot,
    "test",
    "validation",
    "fixtures",
    "iverilog_include",
  );
  const dep = path.join(fixtureRoot, "dep.v");
  const target = path.join(fixtureRoot, "top.v");
  const bytes = await readFile(target);
  return {
    plan: createValidationPlan({
      root: fixtureRoot,
      orderedFiles: [
        { path: dep, language: "verilog" },
        { path: target, language: "verilog" },
      ],
      targetPath: target,
      includeDirectories: [fixtureRoot],
      defines: ["VALIDATION_ENABLED=1"],
    }),
    requestVersion: 1,
    savedSnapshot: {
      documentVersion: 1,
      contentHash: createHash("sha256").update(bytes).digest("hex"),
      dirty: false,
    },
  };
}

test("real Icarus Verilog compiles the ordered include/define plan in WSL", async (t) => {
  if (!await exists(executable)) {
    t.skip(`iverilog is unavailable at ${executable}`);
    return;
  }
  const manager = new ValidationManager({
    backends: {
      iverilog: {
        enabled: true,
        executable,
        timeoutMs: 10_000,
      },
    },
    maxConcurrency: 1,
  });
  t.after(() => manager.dispose());

  const request = await makeRequest();
  const batch = await manager.validate(request, ["iverilog"]);
  const result = batch.results[0];
  assert.equal(result.status, "completed");
  assert.equal(result.failure, undefined);
  assert.equal(result.diagnostics.length, 0);
  assert.equal(result.workDirectoryRemoved, true);
  assert.deepEqual(
    result.invocations[0].args.slice(0, 7),
    [
      "-t",
      "null",
      "-g2005",
      "-I",
      request.plan.includeDirectories[0],
      "-D",
      "VALIDATION_ENABLED=1",
    ],
  );
  assert.match(result.invocations[0].args.at(-2), /dep\.v$/);
  assert.match(result.invocations[0].args.at(-1), /top\.v$/);
});

test("real Icarus Verilog diagnostics are parsed with the source tool and location", async (t) => {
  if (!await exists(executable)) {
    t.skip(`iverilog is unavailable at ${executable}`);
    return;
  }
  const target = path.join(
    repositoryRoot,
    "test",
    "validation",
    "fixtures",
    "invalid.v",
  );
  const source = await readFile(target);
  const manager = new ValidationManager({
    backends: {
      iverilog: {
        enabled: true,
        executable,
        timeoutMs: 10_000,
      },
    },
    maxConcurrency: 1,
  });
  t.after(() => manager.dispose());

  const batch = await manager.validate({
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
  }, ["iverilog"]);
  const result = batch.results[0];
  assert.equal(result.status, "failed");
  assert.equal(result.exitCode, 2);
  assert.match(result.stderr, /Syntax error in left side/);
  assert.equal(result.diagnostics.length, 2);
  assert.ok(result.diagnostics.every(
    (diagnostic) =>
      diagnostic.source === "iverilog"
      && diagnostic.path === target
      && diagnostic.line === 4
      && diagnostic.column === 1,
  ));
});
