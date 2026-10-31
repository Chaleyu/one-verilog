import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { constants } from "node:fs";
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
const executable = process.env.VERILATOR_EXECUTABLE;

async function exists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

function requiredExecutable() {
  assert.ok(
    executable,
    "VERILATOR_EXECUTABLE must name the fixed Verilator executable.",
  );
  assert.equal(
    path.isAbsolute(executable),
    true,
    "VERILATOR_EXECUTABLE must be an absolute path.",
  );
  return executable;
}

async function executableAvailable(filePath) {
  try {
    await access(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function runtimeEnvironment() {
  const verilatorRoot = process.env.VERILATOR_ROOT;
  const perl5lib = process.env.PERL5LIB;
  return {
    ...process.env,
    ...(verilatorRoot ? { VERILATOR_ROOT: verilatorRoot } : {}),
    ...(perl5lib ? { PERL5LIB: perl5lib } : {}),
  };
}

async function contentHash(filePath) {
  return createHash("sha256").update(await readFile(filePath)).digest("hex");
}

function manager() {
  const binary = requiredExecutable();
  const verilatorRoot = process.env.VERILATOR_ROOT;
  const perl5lib = process.env.PERL5LIB;
  return new ValidationManager({
    backends: {
      verilator: {
        enabled: true,
        executable: binary,
        timeoutMs: 30_000,
        ...(verilatorRoot || perl5lib
          ? {
              environment: {
                ...(verilatorRoot ? { VERILATOR_ROOT: verilatorRoot } : {}),
                ...(perl5lib ? { PERL5LIB: perl5lib } : {}),
              },
            }
          : {}),
      },
    },
    maxConcurrency: 1,
  });
}

function assertOwnedWorkDirectory(result) {
  assert.equal(result.workDirectoryRemoved, true);
  assert.ok(result.workDirectory);
  assert.equal(
    result.invocations.every((invocation) =>
      path.resolve(invocation.cwd) === path.resolve(result.workDirectory)),
    true,
  );
}

test("real Verilator runtime reports the fixed version", (t) => {
  if (process.platform !== "linux") {
    t.skip("The isolated Verilator 5.052 runtime is Linux-only.");
    return;
  }
  const binary = requiredExecutable();
  const version = execFileSync(binary, ["--version"], {
    encoding: "utf8",
    env: runtimeEnvironment(),
    timeout: 30_000,
  });
  assert.match(version, /\bVerilator 5\.052\b/u);
});

test("real Verilator lints the ordered include and define plan", async (t) => {
  if (process.platform !== "linux") {
    t.skip("The isolated Verilator 5.052 runtime is Linux-only.");
    return;
  }
  const binary = requiredExecutable();
  assert.equal(
    await executableAvailable(binary),
    true,
    `VERILATOR_EXECUTABLE is not executable: ${binary}`,
  );

  const fixtureRoot = path.join(
    repositoryRoot,
    "test",
    "validation",
    "fixtures",
    "iverilog_include",
  );
  const dependency = path.join(fixtureRoot, "dep.v");
  const include = path.join(fixtureRoot, "defs.vh");
  const target = path.join(fixtureRoot, "top.v");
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
      contentHash: await contentHash(target),
      dirty: false,
      fileHashes: [
        { path: dependency, contentHash: await contentHash(dependency) },
        { path: include, contentHash: await contentHash(include) },
      ],
    },
  }, ["verilator"]);
  const result = batch.results[0];

  assert.equal(result.status, "completed", JSON.stringify(result));
  assert.equal(result.failure, undefined);
  assert.equal(result.diagnostics.length, 0);
  assert.equal(result.invocations.length, 1);
  assert.equal(path.resolve(result.invocations[0].executable), binary);
  assert.deepEqual(result.invocations[0].args, [
    "--lint-only",
    `-I${fixtureRoot}`,
    "-DVALIDATION_ENABLED=1",
    dependency,
    target,
  ]);
  assertOwnedWorkDirectory(result);
  assert.equal(await exists(result.workDirectory), false);
});

test("real Verilator diagnostics retain the original source location", async (t) => {
  if (process.platform !== "linux") {
    t.skip("The isolated Verilator 5.052 runtime is Linux-only.");
    return;
  }
  const binary = requiredExecutable();
  assert.equal(
    await executableAvailable(binary),
    true,
    `VERILATOR_EXECUTABLE is not executable: ${binary}`,
  );

  const target = path.join(
    repositoryRoot,
    "test",
    "validation",
    "fixtures",
    "invalid.v",
  );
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
      contentHash: await contentHash(target),
      dirty: false,
    },
  }, ["verilator"]);
  const result = batch.results[0];

  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.equal(result.failure?.code, "exit");
  assert.notEqual(result.exitCode, 0);
  assertOwnedWorkDirectory(result);
  assert.equal(await exists(result.workDirectory), false);

  const diagnostic = result.diagnostics.find((item) =>
    item.source === "verilator"
    && path.resolve(item.path) === path.resolve(target));
  assert.ok(diagnostic, JSON.stringify(result.diagnostics));
  assert.equal(diagnostic.line, 4);
  assert.equal(diagnostic.column, 10);
});
