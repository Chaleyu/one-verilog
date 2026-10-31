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
const xvlogBat = process.env.VIVADO_XVLOG
  || "D:\\Xilinx\\2026.1\\Vivado\\bin\\xvlog.bat";
const veribleSyntax = process.env.VERIBLE_SYNTAX
  || path.join(
    repositoryRoot,
    ".research",
    "tools",
    "verible",
    "verible-v0.0-4298-g085eef05-win64",
    "verible-verilog-syntax.exe",
  );
const veribleLint = process.env.VERIBLE_LINT
  || path.join(path.dirname(veribleSyntax), "verible-verilog-lint.exe");

async function exists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

test("real xvlog and explicitly enabled Verible syntax overlap without replacing results", async (t) => {
  if (!await exists(xvlogBat) || !await exists(veribleSyntax)) {
    t.skip("This real concurrency test requires Vivado xvlog and Verible syntax.");
    return;
  }
  const top = path.join(
    repositoryRoot,
    "test",
    "fixtures",
    "lsp",
    "sv",
    "top.sv",
  );
  const child = path.join(
    repositoryRoot,
    "test",
    "fixtures",
    "lsp",
    "sv",
    "child.sv",
  );
  const source = await readFile(top);
  const request = {
    plan: createValidationPlan({
      root: repositoryRoot,
      orderedFiles: [
        { path: top, language: "systemverilog" },
        { path: child, language: "systemverilog" },
      ],
      targetPath: top,
    }),
    requestVersion: 1,
    savedSnapshot: {
      documentVersion: 1,
      contentHash: createHash("sha256").update(source).digest("hex"),
      dirty: false,
    },
  };
  const manager = new ValidationManager({
    backends: {
      xvlog: {
        enabled: true,
        executable: xvlogBat,
        timeoutMs: 30_000,
      },
      "verible-syntax": {
        enabled: true,
        executable: veribleSyntax,
        timeoutMs: 10_000,
      },
    },
    maxConcurrency: 2,
  });
  t.after(() => manager.dispose());

  const batch = await manager.validate(request, [
    "xvlog",
    "verible-syntax",
  ]);
  const vivado = batch.results.find((result) => result.backendId === "xvlog");
  const verible = batch.results.find(
    (result) => result.backendId === "verible-syntax",
  );
  assert.equal(vivado.status, "completed");
  assert.equal(verible.status, "completed");
  assert.notEqual(vivado.stdout, verible.stdout);
  assert.ok(vivado.startedAt < verible.completedAt);
  assert.ok(verible.startedAt < vivado.completedAt);
  assert.ok(vivado.workDirectory !== verible.workDirectory);
  assert.equal(vivado.workDirectoryRemoved, true);
  assert.equal(verible.workDirectoryRemoved, true);
});

test("real Verible syntax and lint both parse diagnostics under their own source names", async (t) => {
  if (!await exists(veribleSyntax) || !await exists(veribleLint)) {
    t.skip("This real test requires both Verible syntax and lint executables.");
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
  const request = {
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
  };
  const manager = new ValidationManager({
    backends: {
      "verible-syntax": {
        enabled: true,
        executable: veribleSyntax,
        timeoutMs: 10_000,
      },
      "verible-lint": {
        enabled: true,
        executable: veribleLint,
        timeoutMs: 10_000,
      },
    },
    maxConcurrency: 2,
  });
  t.after(() => manager.dispose());

  const batch = await manager.validate(request, [
    "verible-syntax",
    "verible-lint",
  ]);
  assert.deepEqual(
    batch.results.map((result) => result.status),
    ["failed", "failed"],
  );
  for (const result of batch.results) {
    assert.equal(result.diagnostics.length, 1);
    assert.equal(result.diagnostics[0].source, result.backendId);
    assert.equal(result.diagnostics[0].line, 4);
    assert.equal(result.diagnostics[0].column, 10);
    assert.equal(result.diagnostics[0].severity, "error");
    assert.ok(result.stdout.includes("syntax error at token"));
  }
});
