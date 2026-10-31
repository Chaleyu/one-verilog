import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  truncate,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { ToolRunError } from "../../dist/core/ToolRunner.js";
import {
  createValidationPlan,
  ValidationManager,
} from "../../dist/validation/index.js";

function digest(value) {
  return createHash("sha256").update(value).digest("hex");
}

function digestZeros(sizeBytes) {
  const hash = createHash("sha256");
  const chunk = Buffer.alloc(1024 * 1024);
  let remaining = sizeBytes;
  while (remaining > 0) {
    const length = Math.min(remaining, chunk.length);
    hash.update(chunk.subarray(0, length));
    remaining -= length;
  }
  return hash.digest("hex");
}

async function makeRequest(root, options = {}) {
  const target = path.join(root, "rtl", "top.sv");
  const source = "module top; endmodule\n";
  await writeFile(target, source);
  return {
    plan: createValidationPlan({
      root,
      orderedFiles: [{ path: target, language: "systemverilog" }],
      targetPath: target,
    }),
    requestVersion: options.requestVersion ?? 1,
    savedSnapshot: {
      documentVersion: options.documentVersion ?? 1,
      contentHash: options.contentHash ?? digest(source),
      dirty: options.dirty ?? false,
    },
    dirtyPolicy: options.dirtyPolicy,
  };
}

function configurations(ids, executable) {
  return Object.fromEntries(ids.map((id) => [
    id,
    {
      enabled: true,
      executable,
      timeoutMs: 5_000,
    },
  ]));
}

function isXvlog(args) {
  return args.includes("--nolog");
}

function isVlog(args) {
  return args.includes("-nologo");
}

class ImmediateRunner {
  active = 0;
  maximumActive = 0;
  calls = [];

  async run(options) {
    this.active += 1;
    this.maximumActive = Math.max(this.maximumActive, this.active);
    this.calls.push({
      executable: options.executable,
      args: [...options.args],
      cwd: options.cwd,
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 35));
      return {
        stdout: `${options.args.join(" ")}\n`,
        stderr: "",
        exitCode: 0,
      };
    } finally {
      this.active -= 1;
    }
  }
}

class ResponseFileRunner {
  calls = [];
  responseText;
  responsePath;

  async run(options) {
    const responseIndex = options.args.indexOf("-f");
    this.responsePath = responseIndex >= 0
      ? path.resolve(options.cwd, options.args[responseIndex + 1])
      : undefined;
    this.responseText = this.responsePath
      ? await readFile(this.responsePath, "utf8")
      : undefined;
    this.calls.push({
      executable: options.executable,
      args: [...options.args],
      cwd: options.cwd,
    });
    return { stdout: "compiled\n", stderr: "", exitCode: 0 };
  }
}

class ControlledRunner {
  calls = [];
  vlogCalls = 0;
  xvlogCalls = 0;

  run(options) {
    this.calls.push({
      executable: options.executable,
      args: [...options.args],
      cwd: options.cwd,
    });
    if (isVlog(options.args)) {
      this.vlogCalls += 1;
      const callNumber = this.vlogCalls;
      return new Promise((resolve, reject) => {
        const rejectAbort = () => reject(new ToolRunError(
          "aborted",
          "cancelled",
          { stdout: "partial-vlog", stderr: "failure-detail", exitCode: null },
        ));
        options.signal.addEventListener("abort", rejectAbort, { once: true });
        setTimeout(() => {
          options.signal.removeEventListener("abort", rejectAbort);
          resolve({
            stdout: `vlog-complete-${String(callNumber)}`,
            stderr: "",
            exitCode: 0,
          });
        }, 40);
      });
    }
    this.xvlogCalls += 1;
    if (this.xvlogCalls > 1) {
      return Promise.resolve({
        stdout: `xvlog-complete-${String(this.xvlogCalls)}`,
        stderr: "",
        exitCode: 0,
      });
    }
    return new Promise((resolve, reject) => {
      const rejectAbort = () => reject(new ToolRunError(
        "aborted",
        "cancelled",
        { stdout: "partial-xvlog", stderr: "cancelled-stderr", exitCode: null },
      ));
      const timer = setTimeout(() => {
        options.signal.removeEventListener("abort", rejectAbort);
        resolve({ stdout: "xvlog-complete", stderr: "", exitCode: 0 });
      }, 2_000);
      options.signal.addEventListener("abort", () => {
        clearTimeout(timer);
        rejectAbort();
      }, { once: true });
    });
  }
}

async function waitUntil(predicate, message) {
  const deadline = Date.now() + 2_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function waitUntilAsync(predicate, message) {
  const deadline = Date.now() + 5_000;
  while (!await predicate()) {
    if (Date.now() > deadline) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function exists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

function samePath(left, right) {
  const normalize = (value) => {
    const resolved = path.resolve(value);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  return normalize(left) === normalize(right);
}

test("global concurrency is bounded while independent backend results stay separate", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "validation-manager-"));
  await mkdir(path.join(root, "rtl"), { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));
  const runner = new ImmediateRunner();
  const ids = [
    "verible-syntax",
    "verible-lint",
    "xvlog",
    "vlog",
    "iverilog",
    "verilator",
    "slang",
  ];
  const manager = new ValidationManager({
    backends: configurations(ids, process.execPath),
    maxConcurrency: 2,
  }, {
    runner,
  });
  t.after(() => manager.dispose());

  const batch = await manager.validate(await makeRequest(root), ids);
  assert.equal(runner.maximumActive, 2);
  assert.equal(batch.results.length, ids.length);
  assert.deepEqual(
    batch.results.map((result) => result.backendId),
    ids,
  );
  assert.ok(batch.results.every((result) => result.status === "completed"));
  assert.ok(batch.results.every((result) => result.workDirectoryRemoved));
  for (const result of batch.results) {
    assert.ok(result.commandOutputs.length > 0);
    assert.match(result.stdout, new RegExp(
      result.backendId === "xvlog"
        ? "--nolog"
        : result.backendId === "vlog"
          ? "-nologo"
          : result.backendId === "verilator"
            ? "--lint-only"
            : "top",
    ));
    assert.equal(await exists(result.workDirectory), false);
  }
});

test("xvlog response files are written and removed only in the owned work directory", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "validation-response-"));
  await mkdir(path.join(root, "rtl"), { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));
  const files = Array.from(
    { length: 500 },
    (_, index) => path.join(root, "rtl", `piece_${String(index).padStart(4, "0")}.sv`),
  );
  const target = files[0];
  const source = "module top; endmodule\n";
  await writeFile(target, source);
  const runner = new ResponseFileRunner();
  const manager = new ValidationManager({
    backends: configurations(["xvlog"], process.execPath),
    maxConcurrency: 1,
  }, { platform: "win32", runner });
  t.after(() => manager.dispose());
  const batch = await manager.validate({
    plan: createValidationPlan({
      root,
      orderedFiles: files.map((file) => ({
        path: file,
        language: "systemverilog",
      })),
      targetPath: target,
      includeDirectories: [path.join(root, "include")],
      defines: ["FEATURE=1"],
    }),
    requestVersion: 1,
    savedSnapshot: {
      documentVersion: 1,
      contentHash: digest(source),
      dirty: false,
    },
  }, ["xvlog"]);

  assert.equal(batch.results[0].status, "completed");
  assert.equal(runner.calls.length, 1);
  assert.equal(runner.calls[0].args.includes("-f"), true);
  assert.ok(runner.responsePath);
  assert.equal(path.dirname(runner.responsePath), batch.results[0].workDirectory);
  assert.equal(runner.responseText.trimEnd().split(/\r?\n/u).length, 500);
  assert.equal(batch.results[0].workDirectoryRemoved, true);
  assert.equal(await exists(batch.results[0].workDirectory), false);
  assert.equal(await exists(runner.responsePath), false);
});

test("xvlog oversized Unicode plans fail before spawning instead of changing semantics", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "validation-unicode-response-"));
  const unicodeDirectory = path.join(root, "rtl 中文");
  await mkdir(unicodeDirectory, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));
  const files = Array.from(
    { length: 500 },
    (_, index) => path.join(unicodeDirectory, `piece_${String(index).padStart(4, "0")}.sv`),
  );
  const target = files[0];
  const source = "module top; endmodule\n";
  await writeFile(target, source);
  const runner = new ImmediateRunner();
  const manager = new ValidationManager({
    backends: configurations(["xvlog"], process.execPath),
    maxConcurrency: 1,
  }, { platform: "win32", runner });
  t.after(() => manager.dispose());
  const batch = await manager.validate({
    plan: createValidationPlan({
      root,
      orderedFiles: files.map((file) => ({
        path: file,
        language: "systemverilog",
      })),
      targetPath: target,
    }),
    requestVersion: 1,
    savedSnapshot: {
      documentVersion: 1,
      contentHash: digest(source),
      dirty: false,
    },
  }, ["xvlog"]);

  assert.equal(batch.results[0].status, "failed");
  assert.equal(batch.results[0].failure?.code, "invalid-arguments");
  assert.match(batch.results[0].failure?.message, /compilation units/u);
  assert.equal(runner.calls.length, 0);
  assert.equal(batch.results[0].workDirectoryRemoved, true);
});

test("cancelling one root/backend/version leaves another backend result intact", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "validation-cancel-"));
  await mkdir(path.join(root, "rtl"), { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));
  const runner = new ControlledRunner();
  const manager = new ValidationManager({
    backends: configurations(["xvlog", "vlog"], process.execPath),
    maxConcurrency: 2,
  }, {
    runner,
  });
  t.after(() => manager.dispose());

  const pending = manager.validate(
    await makeRequest(root),
    ["xvlog", "vlog"],
  );
  await waitUntil(
    () => runner.calls.some((call) => isXvlog(call.args))
      && runner.calls.some((call) => isVlog(call.args)),
    "both backend commands did not start",
  );
  assert.equal(manager.cancel(root, "xvlog", 1), true);
  const batch = await pending;
  const xvlog = batch.results.find((result) => result.backendId === "xvlog");
  const vlog = batch.results.find((result) => result.backendId === "vlog");
  assert.equal(xvlog.status, "cancelled");
  assert.equal(xvlog.stdout, "partial-xvlog");
  assert.equal(xvlog.stderr, "cancelled-stderr");
  assert.equal(vlog.status, "completed");
  assert.match(vlog.stdout, /vlog-complete-1/);
});

test("a newer request version cancels only its own backend generation", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "validation-version-"));
  await mkdir(path.join(root, "rtl"), { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));
  const runner = new ControlledRunner();
  const manager = new ValidationManager({
    backends: configurations(["xvlog"], process.execPath),
    maxConcurrency: 1,
  }, {
    runner,
  });
  t.after(() => manager.dispose());

  const first = manager.validate(
    await makeRequest(root, { requestVersion: 1 }),
    ["xvlog"],
  );
  await waitUntil(
    () => runner.calls.some((call) => isXvlog(call.args)),
    "first xvlog generation did not start",
  );
  const firstResultPromise = first.then((batch) => batch.results[0]);
  const second = manager.validate(
    await makeRequest(root, { requestVersion: 2 }),
    ["xvlog"],
  );
  const [oldResult, newBatch] = await Promise.all([firstResultPromise, second]);
  assert.equal(oldResult.status, "cancelled");
  assert.equal(newBatch.results[0].status, "completed");
  assert.equal(newBatch.results[0].requestVersion, 2);
});

test("the cancellation key includes the project root", async (t) => {
  const firstRoot = await mkdtemp(path.join(tmpdir(), "validation-root-a-"));
  const secondRoot = await mkdtemp(path.join(tmpdir(), "validation-root-b-"));
  await Promise.all([
    mkdir(path.join(firstRoot, "rtl"), { recursive: true }),
    mkdir(path.join(secondRoot, "rtl"), { recursive: true }),
  ]);
  t.after(() => Promise.all([
    rm(firstRoot, { recursive: true, force: true }),
    rm(secondRoot, { recursive: true, force: true }),
  ]));
  const runner = new ControlledRunner();
  const manager = new ValidationManager({
    backends: configurations(["xvlog"], process.execPath),
    maxConcurrency: 2,
  }, {
    runner,
  });
  t.after(() => manager.dispose());

  const first = manager.validate(
    await makeRequest(firstRoot, { requestVersion: 1 }),
    ["xvlog"],
  );
  const second = manager.validate(
    await makeRequest(secondRoot, { requestVersion: 1 }),
    ["xvlog"],
  );
  await waitUntil(
    () => runner.calls.length === 2,
    "both roots did not start their xvlog generation",
  );
  assert.equal(manager.cancel(firstRoot, "xvlog", 1), true);
  const [firstBatch, secondBatch] = await Promise.all([first, second]);
  assert.equal(firstBatch.results[0].status, "cancelled");
  assert.equal(secondBatch.results[0].status, "completed");
});

test("failure stdout and stderr are retained and do not overwrite another backend", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "validation-failure-"));
  await mkdir(path.join(root, "rtl"), { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));
  const runner = {
    async run(options) {
      if (isXvlog(options.args)) {
        throw new ToolRunError("exit", "compiler failed", {
          stdout: "xvlog stdout",
          stderr: "xvlog stderr",
          exitCode: 3,
        });
      }
      return { stdout: "vlog survived", stderr: "", exitCode: 0 };
    },
  };
  const manager = new ValidationManager({
    backends: configurations(["xvlog", "vlog"], process.execPath),
    maxConcurrency: 2,
  }, {
    runner,
  });
  t.after(() => manager.dispose());

  const batch = await manager.validate(
    await makeRequest(root),
    ["xvlog", "vlog"],
  );
  const failed = batch.results.find((result) => result.backendId === "xvlog");
  const healthy = batch.results.find((result) => result.backendId === "vlog");
  assert.equal(failed.status, "failed");
  assert.equal(failed.stdout, "xvlog stdout");
  assert.equal(failed.stderr, "xvlog stderr");
  assert.equal(failed.exitCode, 3);
  assert.equal(failed.failure.message, "compiler failed");
  assert.equal(healthy.status, "completed");
  assert.equal(healthy.stdout, "vlog survived");
});

test("diagnostics use each invocation cwd while preserving absolute paths", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "validation-diagnostic-cwd-"));
  const packageDirectory = path.join(root, "pkg");
  const rtlDirectory = path.join(root, "rtl");
  await mkdir(packageDirectory, { recursive: true });
  await mkdir(rtlDirectory, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const packageSource = "package sample_pkg is\nend package;\n";
  const targetSource = "entity sample is\nend entity;\n";
  const packageFile = path.join(packageDirectory, "sample_pkg.vhd");
  const target = path.join(rtlDirectory, "sample.vhd");
  await writeFile(packageFile, packageSource);
  await writeFile(target, targetSource);

  const runner = {
    calls: 0,
    async run(options) {
      this.calls += 1;
      const reportedPath = (filePath) =>
        path.relative(options.cwd, filePath).replaceAll("\\", "/");
      if (this.calls === 1) {
        return {
          stdout: [
            `${reportedPath(packageFile)}:2:1: warning: relative package path`,
            `${packageFile}:3:1: warning: absolute package path`,
          ].join("\n"),
          stderr: "",
          exitCode: 0,
        };
      }
      throw new ToolRunError("exit", "GHDL failed", {
        stdout: "",
        stderr:
          `${reportedPath(target)}:4:2: error: expected expression`,
        exitCode: 1,
      });
    },
  };
  const manager = new ValidationManager({
    backends: configurations(["ghdl"], process.execPath),
    maxConcurrency: 1,
  }, {
    runner,
  });
  t.after(() => manager.dispose());

  const batch = await manager.validate({
    plan: createValidationPlan({
      root,
      orderedFiles: [
        { path: packageFile, language: "vhdl" },
        { path: target, language: "vhdl" },
      ],
      libraries: [
        { name: "pkg", dependencies: [], files: [packageFile] },
        { name: "rtl", dependencies: ["pkg"], files: [target] },
      ],
      targetPath: target,
    }),
    requestVersion: 1,
    savedSnapshot: {
      documentVersion: 1,
      contentHash: digest(targetSource),
      dirty: false,
    },
  }, ["ghdl"]);
  const result = batch.results[0];

  assert.equal(result.status, "failed");
  assert.equal(result.commandOutputs.length, 2);
  assert.equal(result.diagnostics.length, 3);
  assert.equal(result.diagnostics.filter((diagnostic) =>
    samePath(diagnostic.path, packageFile)).length, 2);
  assert.equal(result.diagnostics.filter((diagnostic) =>
    samePath(diagnostic.path, target)).length, 1);
  assert.ok(result.diagnostics.every((diagnostic) =>
    diagnostic.source === "ghdl"));
  assert.equal(result.diagnostics.find((diagnostic) =>
    diagnostic.message === "relative package path")?.line, 2);
  assert.equal(result.diagnostics.find((diagnostic) =>
    diagnostic.message === "absolute package path")?.line, 3);
  assert.equal(result.diagnostics.find((diagnostic) =>
    diagnostic.message === "expected expression")?.line, 4);
  assert.equal(result.workDirectoryRemoved, true);
  assert.ok(result.workDirectory);
  assert.equal(await exists(result.workDirectory), false);
});

test("dirty documents skip by default and stale saved hashes never spawn", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "validation-snapshot-"));
  await mkdir(path.join(root, "rtl"), { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));
  const runner = new ImmediateRunner();
  const manager = new ValidationManager({
    backends: configurations(["xvlog"], process.execPath),
    maxConcurrency: 1,
  }, {
    runner,
  });
  t.after(() => manager.dispose());

  const dirty = await manager.validate(
    await makeRequest(root, { dirty: true }),
    ["xvlog"],
  );
  assert.equal(dirty.results[0].status, "skipped");
  assert.equal(dirty.results[0].skipReason, "dirty-document");
  assert.equal(runner.calls.length, 0);

  const saved = await manager.validate(
    await makeRequest(root, {
      dirty: true,
      dirtyPolicy: "validate-saved-file",
      requestVersion: 2,
    }),
    ["xvlog"],
  );
  assert.equal(saved.results[0].status, "completed");
  assert.equal(saved.results[0].diagnosticBasis, "saved-file");
  assert.equal(runner.calls.length, 1);

  const request = await makeRequest(root, {
    contentHash: digest("different saved content"),
    requestVersion: 3,
  });
  const stale = await manager.validate(request, ["xvlog"]);
  assert.equal(stale.results[0].status, "failed");
  assert.equal(stale.results[0].failure.code, "stale-snapshot");
  assert.equal(runner.calls.length, 1);
});

test("a source change during a run discards diagnostics from the old mapping", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "validation-race-"));
  await mkdir(path.join(root, "rtl"), { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));
  const baseRequest = await makeRequest(root);
  const dependency = path.join(root, "rtl", "dependency.sv");
  const targetSource = Buffer.alloc(2 * 1024 * 1024 + 19, 0x6a);
  targetSource[targetSource.length - 1] = 0x7b;
  await writeFile(baseRequest.plan.targetPath, targetSource);
  const dependencySource = Buffer.alloc(2 * 1024 * 1024 + 47, 0x6b);
  dependencySource[dependencySource.length - 1] = 0x7c;
  await writeFile(dependency, dependencySource);
  const request = {
    requestVersion: baseRequest.requestVersion,
    plan: createValidationPlan({
      root,
      orderedFiles: [
        { path: baseRequest.plan.targetPath, language: "systemverilog" },
      ],
      targetPath: baseRequest.plan.targetPath,
    }),
    savedSnapshot: {
      documentVersion: baseRequest.savedSnapshot.documentVersion,
      contentHash: digest(targetSource),
      dirty: false,
      fileHashes: [{
        path: dependency,
        contentHash: digest(dependencySource),
      }],
    },
  };
  let runnerCalled = false;
  const runner = {
    async run() {
      runnerCalled = true;
      await writeFile(
        dependency,
        Buffer.alloc(2 * 1024 * 1024 + 79, 0x7d),
      );
      throw new ToolRunError("exit", "compiler failed", {
        stdout:
          "ERROR: [VRFC 10-4982] syntax error near '=' "
          + `[${dependency}:1]`,
        stderr: "compiler detail",
        exitCode: 2,
      });
    },
  };
  const manager = new ValidationManager({
    backends: configurations(["xvlog"], process.execPath),
    maxConcurrency: 1,
  }, {
    runner,
  });
  t.after(() => manager.dispose());

  const batch = await manager.validate(request, ["xvlog"]);
  const result = batch.results[0];
  assert.equal(runnerCalled, true);
  assert.equal(result.status, "failed");
  assert.equal(result.failure.code, "stale-snapshot");
  assert.equal(result.exitCode, 2);
  assert.equal(result.diagnostics.length, 0);
  assert.match(result.stdout, /VRFC 10-4982/);
  assert.equal(result.stderr, "compiler detail");
});

test("a newer generation cannot race past lease release during post-run hashing", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "validation-posthash-race-"));
  await mkdir(path.join(root, "rtl"), { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));
  const largePath = path.join(root, "rtl", "large.sv");
  const smallPath = path.join(root, "rtl", "small.sv");
  const largeSize = 256 * 1024 * 1024;
  await writeFile(largePath, "");
  await truncate(largePath, largeSize);
  const smallSource = "module small; endmodule\n";
  await writeFile(smallPath, smallSource);
  const oldRequest = {
    plan: createValidationPlan({
      root,
      orderedFiles: [{ path: largePath, language: "systemverilog" }],
      targetPath: largePath,
    }),
    requestVersion: 1,
    savedSnapshot: {
      documentVersion: 1,
      contentHash: digestZeros(largeSize),
      dirty: false,
    },
  };
  const newRequest = {
    plan: createValidationPlan({
      root,
      orderedFiles: [{ path: smallPath, language: "systemverilog" }],
      targetPath: smallPath,
    }),
    requestVersion: 2,
    savedSnapshot: {
      documentVersion: 2,
      contentHash: digest(smallSource),
      dirty: false,
    },
  };
  let firstWorkDirectory;
  let startedResolve;
  const started = new Promise((resolve) => {
    startedResolve = resolve;
  });
  const runner = {
    async run(options) {
      if (firstWorkDirectory === undefined) {
        firstWorkDirectory = options.cwd;
        startedResolve();
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    },
  };
  const manager = new ValidationManager({
    backends: configurations(["xvlog"], process.execPath),
    maxConcurrency: 2,
  }, {
    runner,
  });
  t.after(() => manager.dispose());

  const oldPending = manager.validate(oldRequest, ["xvlog"]);
  await started;
  await waitUntilAsync(
    async () =>
      firstWorkDirectory !== undefined
      && !await exists(firstWorkDirectory),
    "old work directory did not close before post-run hashing",
  );
  const newPending = manager.validate(newRequest, ["xvlog"]);
  const [oldBatch, newBatch] = await Promise.all([oldPending, newPending]);
  assert.equal(oldBatch.results[0].status, "cancelled");
  assert.equal(newBatch.results[0].status, "completed");
  assert.equal(manager.cancel(root, "xvlog", 2), false);
});

test("cancel by root and backend remains effective during post-run hashing", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "validation-posthash-cancel-"));
  await mkdir(path.join(root, "rtl"), { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));
  const target = path.join(root, "rtl", "large.sv");
  const targetSize = 256 * 1024 * 1024;
  await writeFile(target, "");
  await truncate(target, targetSize);
  let workDirectory;
  let startedResolve;
  const started = new Promise((resolve) => {
    startedResolve = resolve;
  });
  const runner = {
    async run(options) {
      workDirectory = options.cwd;
      startedResolve();
      return { stdout: "", stderr: "", exitCode: 0 };
    },
  };
  const manager = new ValidationManager({
    backends: configurations(["xvlog"], process.execPath),
    maxConcurrency: 1,
  }, {
    runner,
  });
  t.after(() => manager.dispose());
  const pending = manager.validate({
    plan: createValidationPlan({
      root,
      orderedFiles: [{ path: target, language: "systemverilog" }],
      targetPath: target,
    }),
    requestVersion: 1,
    savedSnapshot: {
      documentVersion: 1,
      contentHash: digestZeros(targetSize),
      dirty: false,
    },
  }, ["xvlog"]);

  await started;
  await waitUntilAsync(
    async () =>
      workDirectory !== undefined
      && !await exists(workDirectory),
    "work directory did not close before post-run hashing",
  );
  assert.equal(manager.cancel(root, "xvlog", 1), true);
  const batch = await pending;
  assert.equal(batch.results[0].status, "cancelled");
  assert.equal(manager.cancel(root, "xvlog", 1), false);
});

test("disabled backends cancel only their own prior generation", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "validation-disabled-"));
  await mkdir(path.join(root, "rtl"), { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));
  const runner = new ImmediateRunner();
  const manager = new ValidationManager({
    backends: {
      xvlog: { enabled: false, executable: process.execPath },
      vlog: { enabled: true, executable: process.execPath },
    },
    maxConcurrency: 1,
  }, {
    runner,
  });
  t.after(() => manager.dispose());
  const batch = await manager.validate(
    await makeRequest(root),
    ["xvlog", "vlog"],
  );
  assert.deepEqual(
    batch.results.map((result) => [result.backendId, result.status]),
    [
      ["xvlog", "disabled"],
      ["vlog", "completed"],
    ],
  );
});

test("turning one active backend off does not cancel another active backend", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "validation-toggle-"));
  await mkdir(path.join(root, "rtl"), { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));
  const runner = new ControlledRunner();
  const manager = new ValidationManager({
    backends: configurations(["xvlog", "vlog"], process.execPath),
    maxConcurrency: 2,
  }, {
    runner,
  });
  t.after(() => manager.dispose());

  const first = manager.validate(
    await makeRequest(root, { requestVersion: 1 }),
    ["xvlog", "vlog"],
  );
  await waitUntil(
    () => runner.calls.length === 2,
    "initial backends did not start",
  );
  const second = manager.validate(
    await makeRequest(root, { requestVersion: 2 }),
    ["xvlog"],
    {
      backends: {
        xvlog: { enabled: false, executable: process.execPath },
      },
    },
  );
  const [initial, disabled] = await Promise.all([first, second]);
  assert.equal(
    initial.results.find((result) => result.backendId === "xvlog").status,
    "cancelled",
  );
  assert.equal(
    initial.results.find((result) => result.backendId === "vlog").status,
    "completed",
  );
  assert.equal(disabled.results[0].status, "disabled");
});

test("an omitted Verible process stays disabled when the LSP owns default diagnostics", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "validation-verible-default-"));
  await mkdir(path.join(root, "rtl"), { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));
  const runner = new ImmediateRunner();
  const manager = new ValidationManager({
    backends: {
      xvlog: { enabled: true, executable: process.execPath },
      "verible-syntax": { enabled: false, executable: process.execPath },
    },
    maxConcurrency: 1,
  }, {
    runner,
  });
  t.after(() => manager.dispose());

  const batch = await manager.validate(
    await makeRequest(root),
    ["xvlog", "verible-syntax"],
  );
  assert.deepEqual(
    batch.results.map((result) => [result.backendId, result.status]),
    [
      ["xvlog", "completed"],
      ["verible-syntax", "disabled"],
    ],
  );
  assert.equal(runner.calls.length, 1);
});

test("one host-level manager accepts independent backend settings per root", async (t) => {
  const firstRoot = await mkdtemp(path.join(tmpdir(), "validation-config-a-"));
  const secondRoot = await mkdtemp(path.join(tmpdir(), "validation-config-b-"));
  await Promise.all([
    mkdir(path.join(firstRoot, "rtl"), { recursive: true }),
    mkdir(path.join(secondRoot, "rtl"), { recursive: true }),
  ]);
  t.after(() => Promise.all([
    rm(firstRoot, { recursive: true, force: true }),
    rm(secondRoot, { recursive: true, force: true }),
  ]));
  const runner = new ImmediateRunner();
  const manager = new ValidationManager({
    backends: {},
    maxConcurrency: 2,
  }, {
    runner,
  });
  t.after(() => manager.dispose());
  const firstConfiguration = {
    maxConcurrency: 1,
    backends: configurations(["xvlog"], process.execPath),
  };
  const secondConfiguration = {
    maxConcurrency: 1,
    backends: configurations(["vlog"], process.execPath),
  };

  const [first, second] = await Promise.all([
    manager.validate(
      await makeRequest(firstRoot),
      ["xvlog", "vlog"],
      firstConfiguration,
    ),
    manager.validate(
      await makeRequest(secondRoot),
      ["xvlog", "vlog"],
      secondConfiguration,
    ),
  ]);
  assert.deepEqual(
    first.results.map((result) => [result.backendId, result.status]),
    [
      ["xvlog", "completed"],
      ["vlog", "disabled"],
    ],
  );
  assert.deepEqual(
    second.results.map((result) => [result.backendId, result.status]),
    [
      ["xvlog", "disabled"],
      ["vlog", "completed"],
    ],
  );
});
