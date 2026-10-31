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
const vivadoBin = "D:\\Xilinx\\2026.1\\Vivado\\bin";
const xvlogBat = process.env.VIVADO_XVLOG
  || path.join(vivadoBin, "xvlog.bat");
const xvhdlBat = process.env.VIVADO_XVHDL
  || path.join(vivadoBin, "xvhdl.bat");
const xvlog2021Bat =
  "D:\\Xilinx\\Vivado\\2021.2\\bin\\xvlog.bat";

async function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

async function requestFor(relativePath, language, version = 1) {
  const absolutePath = path.join(repositoryRoot, relativePath);
  const saved = await readFile(absolutePath);
  return {
    plan: createValidationPlan({
      root: repositoryRoot,
      orderedFiles: [{ path: absolutePath, language }],
      targetPath: absolutePath,
    }),
    requestVersion: version,
    savedSnapshot: {
      documentVersion: version,
      contentHash: await sha256(saved),
      dirty: false,
    },
  };
}

async function exists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

test("real Vivado 2026.1 xvlog runs through the Windows batch contract", async (t) => {
  if (!await exists(xvlogBat)) {
    t.skip(`Vivado xvlog.bat is unavailable at ${xvlogBat}`);
    return;
  }
  const manager = new ValidationManager({
    backends: {
      xvlog: {
        enabled: true,
        executable: /\.bat$/i.test(xvlogBat)
          ? path.join(path.dirname(xvlogBat), "xvlog")
          : xvlogBat,
        timeoutMs: 30_000,
      },
    },
    maxConcurrency: 1,
  });
  t.after(() => manager.dispose());

  const batch = await manager.validate(
    await requestFor("test/fixtures/acceptance/sample.v", "verilog"),
    ["xvlog"],
  );
  const result = batch.results[0];
  assert.equal(result.status, "completed");
  assert.match(result.stdout, /Vivado Simulator|VRFC 10-311|acceptance_counter/);
  assert.equal(result.stderr, "");
  assert.equal(result.failure, undefined);
  assert.equal(result.diagnostics.length, 0);
  assert.equal(result.workDirectoryRemoved, true);
  assert.ok(result.workDirectory);
  assert.equal(await exists(result.workDirectory), false);
  assert.ok(result.workDirectory !== repositoryRoot);
  assert.match(result.invocations[0].executable, /cmd\.exe$/i);
  assert.match(result.invocations[0].batchScript, /xvlog\.bat$/i);
  assert.ok(result.invocations[0].forwardedArgs.includes("--nolog"));
});

test("the same batch/argv contract runs the additional Vivado 2021.2 install", async (t) => {
  if (!await exists(xvlog2021Bat)) {
    t.skip(`Vivado 2021.2 xvlog.bat is unavailable at ${xvlog2021Bat}`);
    return;
  }
  const manager = new ValidationManager({
    backends: {
      xvlog: {
        enabled: true,
        executable: xvlog2021Bat,
        timeoutMs: 30_000,
      },
    },
    maxConcurrency: 1,
  });
  t.after(() => manager.dispose());

  const batch = await manager.validate(
    await requestFor("test/fixtures/acceptance/sample.v", "verilog"),
    ["xvlog"],
  );
  const result = batch.results[0];
  assert.equal(result.status, "completed");
  assert.match(result.stdout, /acceptance_counter/);
  assert.equal(result.workDirectoryRemoved, true);
  assert.equal(await exists(path.join(repositoryRoot, "xvlog.pb")), false);
});

test("real Vivado xvlog diagnostics retain both streams and parse VRFC locations", async (t) => {
  if (!await exists(xvlogBat)) {
    t.skip(`Vivado xvlog.bat is unavailable at ${xvlogBat}`);
    return;
  }
  const manager = new ValidationManager({
    backends: {
      xvlog: {
        enabled: true,
        executable: xvlogBat,
        timeoutMs: 30_000,
      },
    },
    maxConcurrency: 1,
  });
  t.after(() => manager.dispose());

  const batch = await manager.validate(
    await requestFor("test/validation/fixtures/invalid.v", "verilog"),
    ["xvlog"],
  );
  const result = batch.results[0];
  assert.equal(result.status, "failed");
  assert.equal(result.failure.code, "exit");
  assert.equal(result.exitCode, 1);
  assert.match(result.stdout, /syntax error near '='/);
  const syntax = result.diagnostics.find(
    (diagnostic) => diagnostic.code === "VRFC 10-4982",
  );
  assert.ok(syntax);
  assert.equal(syntax.source, "xvlog");
  assert.equal(syntax.path, path.join(
    repositoryRoot,
    "test",
    "validation",
    "fixtures",
    "invalid.v",
  ));
  assert.equal(syntax.line, 4);
  assert.equal(syntax.column, 1);
  assert.equal(result.workDirectoryRemoved, true);
});

test("real Vivado xvlog preserves metacharacters through safe batch argv forwarding", async (t) => {
  if (!await exists(xvlogBat)) {
    t.skip(`Vivado xvlog.bat is unavailable at ${xvlogBat}`);
    return;
  }
  const manager = new ValidationManager({
    backends: {
      xvlog: {
        enabled: true,
        executable: xvlogBat,
        timeoutMs: 30_000,
      },
    },
    maxConcurrency: 1,
  });
  t.after(() => manager.dispose());

  const batch = await manager.validate(
    await requestFor(
      "test/validation/fixtures/path & spaces (metachar).v",
      "verilog",
    ),
    ["xvlog"],
  );
  const result = batch.results[0];
  assert.equal(result.status, "completed");
  assert.match(result.stdout, /metachar_path/);
  assert.ok(result.invocations[0].forwardedArgs.some(
    (argument) =>
      argument.includes("path & spaces (metachar)"),
  ));
});

test("real Vivado xvlog consumes the unified include and define plan", async (t) => {
  if (!await exists(xvlogBat)) {
    t.skip(`Vivado xvlog.bat is unavailable at ${xvlogBat}`);
    return;
  }
  const fixtureRoot = path.join(
    repositoryRoot,
    "test",
    "validation",
    "fixtures",
    "iverilog_include",
  );
  const dependency = path.join(fixtureRoot, "dep.v");
  const target = path.join(fixtureRoot, "top.v");
  const request = {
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
      contentHash: await sha256(await readFile(target)),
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
    },
    maxConcurrency: 1,
  });
  t.after(() => manager.dispose());

  const batch = await manager.validate(request, ["xvlog"]);
  const result = batch.results[0];
  assert.equal(result.status, "completed");
  assert.match(result.stdout, /validation_dep/);
  assert.match(result.stdout, /validation_top/);
  assert.deepEqual(
    result.invocations[0].forwardedArgs.slice(0, 6),
    [
      "--nolog",
      "-i",
      fixtureRoot,
      "-d",
      "VALIDATION_ENABLED=1",
      dependency,
    ],
  );
  assert.equal(result.invocations[0].forwardedArgs.at(-1), target);
});

test("real Vivado 2026.1 xvhdl compiles a VHDL source in an isolated cwd", async (t) => {
  if (!await exists(xvhdlBat)) {
    t.skip(`Vivado xvhdl.bat is unavailable at ${xvhdlBat}`);
    return;
  }
  const manager = new ValidationManager({
    backends: {
      xvhdl: {
        enabled: true,
        executable: path.dirname(xvhdlBat),
        timeoutMs: 30_000,
      },
    },
    maxConcurrency: 1,
  });
  t.after(() => manager.dispose());

  const batch = await manager.validate(
    await requestFor("test/fixtures/acceptance/sample.vhd", "vhdl"),
    ["xvhdl"],
  );
  const result = batch.results[0];
  assert.equal(result.status, "completed");
  assert.match(result.stdout, /acceptance_register|VRFC 10-3107/);
  assert.equal(result.diagnostics.length, 0);
  assert.equal(result.workDirectoryRemoved, true);
  assert.ok(result.workDirectory);
  assert.equal(await exists(result.workDirectory), false);
  assert.ok(result.invocations[0].forwardedArgs.includes("--2008"));
});

test("real Vivado xvhdl preserves and locates VHDL syntax diagnostics", async (t) => {
  if (!await exists(xvhdlBat)) {
    t.skip(`Vivado xvhdl.bat is unavailable at ${xvhdlBat}`);
    return;
  }
  const manager = new ValidationManager({
    backends: {
      xvhdl: {
        enabled: true,
        executable: xvhdlBat,
        timeoutMs: 30_000,
      },
    },
    maxConcurrency: 1,
  });
  t.after(() => manager.dispose());

  const batch = await manager.validate(
    await requestFor("test/validation/fixtures/invalid.vhd", "vhdl"),
    ["xvhdl"],
  );
  const result = batch.results[0];
  assert.equal(result.status, "failed");
  assert.equal(result.exitCode, 1);
  assert.match(result.stdout, /syntax error near 'end'/);
  assert.equal(result.diagnostics.length, 1);
  assert.equal(result.diagnostics[0].source, "xvhdl");
  assert.equal(result.diagnostics[0].line, 11);
  assert.equal(result.diagnostics[0].severity, "error");
  assert.equal(result.diagnostics[0].code, "VRFC 10-4982");
});
