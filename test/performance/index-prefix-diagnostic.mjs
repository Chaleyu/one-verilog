#!/usr/bin/env node

import { fork } from "node:child_process";
import { createHash } from "node:crypto";
import {
  access,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  PerformanceObserver,
  performance,
} from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  assertOutputPathAvailable,
  writeJson,
} from "../../scripts/benchmark-performance.mjs";

const scriptPath = fileURLToPath(import.meta.url);
const repositoryRoot = path.resolve(path.dirname(scriptPath), "..", "..");
const loadMonitorPath = path.join(
  repositoryRoot,
  "test",
  "performance",
  "index-concurrency-diagnostic.mjs",
);
const expectedCorpusSha256 =
  "99e58b6d929537324f0488f9c98655b3a5ab4e7da474234abaa01f5a7d9b5bba";
const monitorStopTimeoutMs = 3_000;
const prefixRepetitionsPerKind = 33;
const defaultCaseTimeoutMs = 600_000;

function roundMilliseconds(value) {
  return Math.round(value * 1_000) / 1_000;
}

function parseArguments(argv) {
  const options = {
    role: "orchestrator",
    fixedRoot: repositoryRoot,
    indexRuns: 3,
    caseTimeoutMs: defaultCaseTimeoutMs,
    cleanupGraceMs: 3_000,
    onlyCase: null,
    output: path.join(
      repositoryRoot,
      "test",
      "performance",
      "results",
      "index-prefix-diagnostic-2026-11-01.json",
    ),
    timeoutMs: 60_000,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    const [name, inlineValue] = argument.split("=", 2);
    const value = () => {
      if (inlineValue !== undefined) return inlineValue;
      const next = argv[++index];
      if (next === undefined || next.startsWith("--")) {
        throw new Error(`${name} requires a value.`);
      }
      return next;
    };
    if (name === "--case") {
      options.role = value();
    } else if (name === "--fixed-root") {
      options.fixedRoot = path.resolve(value());
    } else if (name === "--index-runs") {
      options.indexRuns = positiveInteger(name, value());
    } else if (name === "--case-timeout-ms") {
      options.caseTimeoutMs = positiveInteger(name, value());
    } else if (name === "--cleanup-grace-ms") {
      options.cleanupGraceMs = positiveInteger(name, value());
    } else if (name === "--only-case") {
      const onlyCase = value();
      if (!["direct", "format-prefix"].includes(onlyCase)) {
        throw new Error("--only-case must be direct or format-prefix.");
      }
      options.onlyCase = onlyCase;
    } else if (name === "--output") {
      options.output = path.resolve(value());
    } else if (name === "--timeout-ms") {
      options.timeoutMs = positiveInteger(name, value());
    } else {
      throw new Error(`Unknown argument: ${argument}`);
    }
  }
  if (!["orchestrator", "direct", "format-prefix"].includes(options.role)) {
    throw new Error(`Unknown diagnostic case: ${options.role}`);
  }
  if (options.indexRuns < 2 || options.indexRuns > 3) {
    throw new Error("--index-runs must be 2 or 3.");
  }
  return options;
}

function positiveInteger(name, rawValue) {
  if (!/^[1-9]\d*$/.test(rawValue)) {
    throw new Error(`${name} must be a positive integer.`);
  }
  return Number(rawValue);
}

function startLoadMonitor() {
  const child = fork(loadMonitorPath, ["--load-monitor"], {
    stdio: ["ignore", "ignore", "ignore", "ipc"],
    windowsHide: true,
  });
  const samples = [];
  let exited = child.exitCode !== null || child.signalCode !== null;
  let exitCode = child.exitCode;
  let exitSignal = child.signalCode;
  child.on("message", (message) => {
    if (message?.type === "sample") samples.push(message);
  });
  child.once("exit", (code, signal) => {
    exited = true;
    exitCode = code;
    exitSignal = signal;
  });
  return {
    mark(label) {
      if (!exited && child.connected) {
        child.send({ type: "label", label }, () => {});
      }
    },
    async stop() {
      let stopReason = "exit";
      let timedOut = false;
      if (!exited) {
        await new Promise((resolve) => {
          let settled = false;
          const finish = (reason) => {
            if (settled) return;
            settled = true;
            stopReason = reason;
            clearTimeout(timer);
            resolve();
          };
          const timer = setTimeout(() => {
            timedOut = true;
            try {
              child.kill();
            } catch {
              // The child may already have exited.
            }
            finish("timeout");
          }, monitorStopTimeoutMs);
          child.once("exit", (code, signal) => {
            exited = true;
            exitCode = code;
            exitSignal = signal;
            finish("exit");
          });
          child.once("error", () => finish("child-error"));
          if (!child.connected) {
            finish("disconnected");
          } else {
            child.send({ type: "stop" }, (error) => {
              if (error) finish("ipc-error");
            });
          }
        });
      }
      child.removeAllListeners();
      if (child.connected) {
        try {
          child.disconnect();
        } catch {
          // Disconnect can race with exit.
        }
      }
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill();
        } catch {
          // Stop remains bounded even when exit cannot be confirmed.
        }
        child.unref();
      }
      return {
        samples,
        lifecycle: {
          pid: child.pid ?? null,
          exited,
          exitCode,
          exitSignal,
          stopReason,
          timedOut,
        },
      };
    },
  };
}

function activeResources() {
  return typeof process.getActiveResourcesInfo === "function"
    ? process.getActiveResourcesInfo().sort()
    : [];
}

function createGcCollector() {
  const events = [];
  const observer = new PerformanceObserver((list) => {
    events.push(...list.getEntries().map((entry) => ({
      startTime: roundMilliseconds(entry.startTime),
      durationMs: roundMilliseconds(entry.duration),
      kind: entry.kind ?? null,
      flags: entry.flags ?? null,
      detail: entry.detail ?? null,
    })));
  });
  observer.observe({ entryTypes: ["gc"] });
  return {
    drain() {
      const pending = observer.takeRecords().map((entry) => ({
        startTime: roundMilliseconds(entry.startTime),
        durationMs: roundMilliseconds(entry.duration),
        kind: entry.kind ?? null,
        flags: entry.flags ?? null,
        detail: entry.detail ?? null,
      }));
      events.push(...pending);
      return pending;
    },
    all() {
      return [...events];
    },
    disconnect() {
      observer.disconnect();
    },
  };
}

function memorySnapshot() {
  return process.memoryUsage();
}

async function settleEventLoop() {
  await new Promise((resolve) => setImmediate(resolve));
}

async function resourceSnapshot(label, gcCollector) {
  await settleEventLoop();
  return {
    label,
    timestamp: new Date().toISOString(),
    memory: memorySnapshot(),
    activeResources: activeResources(),
    gcEvents: gcCollector.drain(),
    resourceUsage: process.resourceUsage(),
  };
}

async function measureOperation(label, operation, validate, gcCollector) {
  const memoryBefore = memorySnapshot();
  const cpuBefore = process.cpuUsage();
  const resourcesBefore = activeResources();
  const startedAt = new Date().toISOString();
  const started = performance.now();
  try {
    const result = await operation();
    const durationMs = roundMilliseconds(performance.now() - started);
    const evidence = validate(result);
    const snapshot = await resourceSnapshot(`${label}-after`, gcCollector);
    const cpu = process.cpuUsage(cpuBefore);
    return {
      label,
      status: "success",
      startedAt,
      completedAt: new Date().toISOString(),
      durationMs,
      error: null,
      evidence,
      memoryBefore,
      memoryAfter: snapshot.memory,
      activeResourcesBefore: resourcesBefore,
      activeResourcesAfter: snapshot.activeResources,
      gcEvents: snapshot.gcEvents,
      parentCpu: {
        userMs: roundMilliseconds(cpu.user / 1_000),
        systemMs: roundMilliseconds(cpu.system / 1_000),
        totalMs: roundMilliseconds((cpu.user + cpu.system) / 1_000),
      },
    };
  } catch (error) {
    const snapshot = await resourceSnapshot(`${label}-after`, gcCollector);
    const cpu = process.cpuUsage(cpuBefore);
    return {
      label,
      status: "failure",
      startedAt,
      completedAt: new Date().toISOString(),
      durationMs: roundMilliseconds(performance.now() - started),
      error: {
        name: error instanceof Error ? error.name : typeof error,
        message: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack ?? null : null,
      },
      evidence: null,
      memoryBefore,
      memoryAfter: snapshot.memory,
      activeResourcesBefore: resourcesBefore,
      activeResourcesAfter: snapshot.activeResources,
      gcEvents: snapshot.gcEvents,
      parentCpu: {
        userMs: roundMilliseconds(cpu.user / 1_000),
        systemMs: roundMilliseconds(cpu.system / 1_000),
        totalMs: roundMilliseconds((cpu.user + cpu.system) / 1_000),
      },
    };
  }
}

function hashOutput(value) {
  if (typeof value === "string") {
    return {
      bytes: Buffer.byteLength(value, "utf8"),
      sha256: createHash("sha256").update(value, "utf8").digest("hex"),
    };
  }
  if (value && Array.isArray(value.files)) {
    const digestInput = value.files
      .map((file) => {
        const names = file.declarations
          .map((declaration) => declaration.name)
          .join(",");
        return `${path.basename(file.filePath)}\0${file.language}\0${names}\n`;
      })
      .join("");
    return {
      bytes: value.files.length,
      sha256: createHash("sha256").update(digestInput, "utf8").digest("hex"),
    };
  }
  return {
    bytes: 0,
    sha256: createHash("sha256").update("", "utf8").digest("hex"),
  };
}

function validateFormat(expectedName) {
  return (output) => {
    if (
      typeof output !== "string"
      || output.trim().length === 0
      || !new RegExp(`\\b${expectedName}\\b`).test(output)
    ) {
      throw new Error("Formatter output is empty or lost the benchmark module.");
    }
    return hashOutput(output);
  };
}

function validateIndex(result, expectedFiles) {
  if (
    !result
    || result.unavailable !== undefined
    || result.truncated
    || result.files.length !== expectedFiles
    || result.files.flatMap((file) => file.declarations).length !== expectedFiles
    || result.diagnostics.some((item) => item.severity === "error")
  ) {
    throw new Error("Index result is incomplete.");
  }
  return {
    ...hashOutput(result),
    files: result.files.length,
    declarations: result.files.flatMap((file) => file.declarations).length,
    diagnostics: result.diagnostics.length,
  };
}

function summarizePhases(observations, wallMs) {
  const names = [
    "verible-command",
    "json-decode",
    "file-read",
    "cst-extract",
  ];
  return {
    wallMs,
    phases: Object.fromEntries(names.map((name) => {
      const matching = observations.filter(
        (observation) => observation.phase === name,
      );
      const durations = matching.map((observation) => observation.durationMs);
      return [name, {
        observations: matching.length,
        succeeded: matching.filter((observation) => observation.succeeded).length,
        totalMs: roundMilliseconds(
          durations.reduce((total, duration) => total + duration, 0),
        ),
        minMs: durations.length === 0 ? null : Math.min(...durations),
        maxMs: durations.length === 0 ? null : Math.max(...durations),
        stdoutBytes: matching.reduce(
          (total, observation) => total + (observation.stdoutBytes ?? 0),
          0,
        ),
      }];
    })),
    nativeTimeline: observations
      .filter((observation) => observation.phase === "verible-command")
      .map((observation) => ({
        batchIndex: observation.batchIndex,
        fileCount: observation.fileCount,
        startMs: roundMilliseconds(
          Math.max(0, observation.observedAtMs - observation.durationMs),
        ),
        endMs: roundMilliseconds(observation.observedAtMs),
        durationMs: observation.durationMs,
        stdoutBytes: observation.stdoutBytes,
      })),
  };
}

async function sha256File(filePath) {
  return createHash("sha256").update(await readFile(filePath)).digest("hex");
}

async function validateFixedRoot(fixedRoot) {
  const executableName = process.platform === "win32" ? ".exe" : "";
  const toolDirectory = process.platform === "win32"
    ? path.join(
      fixedRoot,
      ".research",
      "tools",
      "verible",
      "verible-v0.0-4298-g085eef05-win64",
    )
    : path.join(
      fixedRoot,
      ".research",
      "tools",
      "verible-linux",
      "verible-v0.0-4298-g085eef05",
      "bin",
    );
  await Promise.all([
    access(path.join(fixedRoot, "package.json")),
    access(path.join(fixedRoot, "scripts", "benchmark-performance.mjs")),
    access(path.join(fixedRoot, "dist", "core", "ToolRunner.js")),
    access(path.join(fixedRoot, "dist", "format", "VeribleFormatter.js")),
    access(path.join(fixedRoot, "dist", "format", "VhdlFormatter.js")),
    access(path.join(
      fixedRoot,
      "dist",
      "project",
      "VeribleStaticIndexer.js",
    )),
    access(path.join(toolDirectory, `verible-verilog-format${executableName}`)),
    access(path.join(toolDirectory, `verible-verilog-syntax${executableName}`)),
  ]);
}

function corpusHash(files) {
  const hash = createHash("sha256");
  for (const file of [...files].sort((left, right) => (
    left.relativePath < right.relativePath
      ? -1
      : left.relativePath > right.relativePath
        ? 1
        : 0
  ))) {
    const fileHash = createHash("sha256")
      .update(file.contents, "utf8")
      .digest("hex");
    hash.update(
      `${file.relativePath}\0${String(Buffer.byteLength(file.contents))}\0${fileHash}\n`,
      "utf8",
    );
  }
  return hash.digest("hex");
}

async function createCaseCorpus(tempRoot, fixedBenchmark) {
  const files = [];
  for (let index = 0; index < 500; index += 1) {
    const relativePath = `project_module_${String(index).padStart(4, "0")}.v`;
    const contents = fixedBenchmark.buildVerilogProjectFileContents(index);
    const filePath = path.join(tempRoot, relativePath);
    await writeFile(filePath, contents, "utf8");
    files.push({
      path: filePath,
      relativePath,
      contents,
      language: "verilog",
      origin: "scan",
    });
  }
  return files;
}

function throwIfAborted(signal) {
  if (!signal.aborted) return;
  const error = new Error(
    typeof signal.reason === "string"
      ? signal.reason
      : "Prefix diagnostic case was stopped.",
  );
  error.name = "AbortError";
  throw error;
}

async function runCase(options, signal, reportCleanup) {
  throwIfAborted(signal);
  const fixedRoot = options.fixedRoot;
  const executableDirectory = process.platform === "win32"
    ? path.join(
      fixedRoot,
      ".research",
      "tools",
      "verible",
      "verible-v0.0-4298-g085eef05-win64",
    )
    : path.join(
      fixedRoot,
      ".research",
      "tools",
      "verible-linux",
      "verible-v0.0-4298-g085eef05",
      "bin",
    );
  await access(path.join(
    executableDirectory,
    process.platform === "win32"
      ? "verible-verilog-syntax.exe"
      : "verible-verilog-syntax",
  ));
  throwIfAborted(signal);
  const fixedBenchmark = await import(pathToFileURL(path.join(
    fixedRoot,
    "scripts",
    "benchmark-performance.mjs",
  )).href);
  const require = await import("node:module").then(({ createRequire }) => (
    createRequire(import.meta.url)
  ));
  const { ToolRunner } = require(path.join(
    fixedRoot,
    "dist",
    "core",
    "ToolRunner.js",
  ));
  const { formatVerible } = require(path.join(
    fixedRoot,
    "dist",
    "format",
    "VeribleFormatter.js",
  ));
  const { formatVhdl } = require(path.join(
    fixedRoot,
    "dist",
    "format",
    "VhdlFormatter.js",
  ));
  const { VeribleStaticIndexer } = require(path.join(
    fixedRoot,
    "dist",
    "project",
    "VeribleStaticIndexer.js",
  ));
  const formatExecutable = path.join(
    executableDirectory,
    process.platform === "win32"
      ? "verible-verilog-format.exe"
      : "verible-verilog-format",
  );
  const tempRoot = await mkdtemp(
    path.join(os.tmpdir(), `one-verilog-prefix-${options.role}-`),
  );
  let gcCollector;
  let runner;
  let runnerDisposed = false;
  try {
    gcCollector = createGcCollector();
    runner = new ToolRunner();
    throwIfAborted(signal);
    const files = await createCaseCorpus(tempRoot, fixedBenchmark);
    const corpus = {
      files: files.length,
      lines: 100_000,
      bytes: files.reduce(
        (total, file) => total + Buffer.byteLength(file.contents, "utf8"),
        0,
      ),
      sha256: corpusHash(files),
    };
    if (corpus.sha256 !== expectedCorpusSha256) {
      throw new Error(`Diagnostic corpus hash mismatch: ${corpus.sha256}`);
    }

    const prefixResults = [];
    if (options.role === "format-prefix") {
      const verilog1k = fixedBenchmark.buildVerilogFormatCorpus(1_000);
      const verilog10k = fixedBenchmark.buildVerilogFormatCorpus(10_000);
      const vhdl1k = fixedBenchmark.buildVhdlFormatCorpus(1_000);
      const vhdl10k = fixedBenchmark.buildVhdlFormatCorpus(10_000);
      const specs = [
        {
          id: "verible-format-1k",
          software: "formatVerible",
          text: verilog1k,
          fileName: "perf_1000.sv",
          expectedName: "perf_1000",
        },
        {
          id: "verible-format-10k",
          software: "formatVerible",
          text: verilog10k,
          fileName: "perf_10000.sv",
          expectedName: "perf_10000",
        },
        {
          id: "vhdl-worker-format-1k",
          software: "formatVhdl",
          text: vhdl1k,
          fileName: null,
          expectedName: "perf_1000",
        },
        {
          id: "vhdl-worker-format-10k",
          software: "formatVhdl",
          text: vhdl10k,
          fileName: null,
          expectedName: "perf_10000",
        },
      ];
      for (const spec of specs) {
        for (let attempt = 0; attempt < prefixRepetitionsPerKind; attempt += 1) {
          if (signal.aborted) break;
          const phase = attempt < 3 ? "warmup" : "measured";
          const result = await measureOperation(
            `${spec.id}-${phase}-${String(attempt)}`,
            () => spec.software === "formatVerible"
              ? formatVerible(
                runner,
                formatExecutable,
                spec.text,
                {
                  fileName: spec.fileName,
                  workingDirectory: tempRoot,
                  tabSize: 2,
                  insertSpaces: true,
                  timeoutMs: 30_000,
                  signal,
                },
              )
              : formatVhdl(spec.text, {
                tabSize: 2,
                insertSpaces: true,
                timeoutMs: 30_000,
                signal,
              }),
            validateFormat(spec.expectedName),
            gcCollector,
          );
          prefixResults.push({
            ...result,
            corpusId: spec.id,
            attempt,
            phase,
          });
        }
        if (signal.aborted) break;
      }
    }

    runner.dispose();
    runnerDisposed = true;
    const resourcesAfterPrefix = await resourceSnapshot(
      "after-prefix-cleanup",
      gcCollector,
    );
    const resourcesBeforeIndexes = await resourceSnapshot(
      "before-indexes",
      gcCollector,
    );
    const indexes = [];
    for (let index = 0; index < options.indexRuns; index += 1) {
      if (signal.aborted) break;
      const observations = [];
      const indexStartedAt = new Date().toISOString();
      const operation = await measureOperation(
        `index-${String(index + 1)}`,
        async () => {
          const wallStartedAt = performance.now();
          const indexer = new VeribleStaticIndexer();
          try {
            const result = await indexer.indexFiles(files, {
              root: tempRoot,
              explicitVeribleDirectory: executableDirectory,
              timeoutMs: options.timeoutMs,
              nativeToolsAllowed: true,
              signal,
              onPhase: (observation) => observations.push({
                ...observation,
                observedAtMs: performance.now() - wallStartedAt,
              }),
            });
            return { result, wallMs: performance.now() - wallStartedAt };
          } finally {
            indexer.dispose();
          }
        },
        ({ result, wallMs }) => ({
          ...validateIndex(result, files.length),
          timing: summarizePhases(observations, roundMilliseconds(wallMs)),
        }),
        gcCollector,
      );
      indexes.push({
        ...operation,
        startedAt: indexStartedAt,
      });
    }

    if (global.gc) global.gc();
    await settleEventLoop();
    const finalResources = await resourceSnapshot("case-end", gcCollector);
    const expectedPrefixAttempts = options.role === "format-prefix"
      ? 4 * prefixRepetitionsPerKind
      : 0;
    const prefixSucceeded =
      prefixResults.length === expectedPrefixAttempts
      && prefixResults.every((result) => result.status === "success");
    const indexesSucceeded =
      indexes.length === options.indexRuns
      && indexes.every((result) => result.status === "success");
    return {
      role: options.role,
      status: prefixSucceeded && indexesSucceeded
        ? "completed"
        : "failed",
      aborted: signal.aborted,
      signalReason: typeof signal.reason === "string"
        ? signal.reason
        : signal.reason
          ? String(signal.reason)
          : null,
      operationFailures:
        prefixResults.filter((result) => result.status !== "success").length
        + indexes.filter((result) => result.status !== "success").length,
      prefixSucceeded,
      indexesSucceeded,
      fixedRoot,
      modules: {
        indexSourceSha256: await sha256File(path.join(
          fixedRoot,
          "src",
          "project",
          "VeribleStaticIndexer.ts",
        )),
        cstSourceSha256: await sha256File(path.join(
          fixedRoot,
          "src",
          "project",
          "VeribleCst.ts",
        )),
        indexDistSha256: await sha256File(path.join(
          fixedRoot,
          "dist",
          "project",
          "VeribleStaticIndexer.js",
        )),
        cstDistSha256: await sha256File(path.join(
          fixedRoot,
          "dist",
          "project",
          "VeribleCst.js",
        )),
      },
      process: {
        pid: process.pid,
        node: process.version,
        v8: process.versions.v8,
        platform: process.platform,
        architecture: process.arch,
      },
      corpus,
      tempRoot,
      prefix: {
        requiredAttempts: 132,
        attempts: prefixResults.length,
        succeeded: prefixResults.filter((item) => item.status === "success").length,
        failed: prefixResults.filter((item) => item.status === "failure").length,
        results: prefixResults,
      },
      resourcesAfterPrefix,
      resourcesBeforeIndexes,
      indexes,
      gcEvents: gcCollector.all(),
      finalResources,
    };
  } finally {
    let cleanupError = null;
    try {
      if (global.gc) global.gc();
    } catch (error) {
      cleanupError ??= error;
    }
    try {
      gcCollector?.disconnect();
    } catch (error) {
      cleanupError ??= error;
    }
    if (runner && !runnerDisposed) {
      try {
        runner.dispose();
        runnerDisposed = true;
      } catch (error) {
        cleanupError ??= error;
      }
    }
    try {
      await rm(tempRoot, { recursive: true, force: true });
    } catch (error) {
      cleanupError ??= error;
    }
    reportCleanup({
      cleanupConfirmed: cleanupError === null,
      cleanupError: cleanupError === null
        ? null
        : {
          name: cleanupError instanceof Error
            ? cleanupError.name
            : typeof cleanupError,
          message: cleanupError instanceof Error
            ? cleanupError.message
            : String(cleanupError),
          stack: cleanupError instanceof Error
            ? cleanupError.stack ?? null
            : null,
        },
    });
    if (cleanupError !== null) throw cleanupError;
  }
}

function boundedOutput(state, chunk) {
  if (state.bytes >= 1024 * 1024) return;
  const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
  const kept = buffer.subarray(0, Math.max(0, 1024 * 1024 - state.bytes));
  state.chunks.push(kept);
  state.bytes += kept.length;
}

async function runCaseChild(options) {
  const controller = new AbortController();
  let cleanupConfirmed = false;
  let cleanupError = null;
  let stopReason = null;
  const onMessage = (message) => {
    if (message?.type === "stop" && !controller.signal.aborted) {
      stopReason = typeof message.reason === "string"
        ? message.reason
        : "parent-request";
      controller.abort(stopReason);
    }
  };
  process.on("message", onMessage);
  let result;
  try {
    result = await runCase(
      options,
      controller.signal,
      (outcome) => {
        cleanupConfirmed = outcome.cleanupConfirmed;
        cleanupError = outcome.cleanupError;
      },
    );
  } catch (error) {
    result = {
      role: options.role,
      status: "failed",
      aborted: controller.signal.aborted,
      signalReason: controller.signal.reason
        ? String(controller.signal.reason)
        : stopReason,
      fixedRoot: options.fixedRoot,
      cleanupConfirmed,
      cleanupError,
      error: {
        name: error instanceof Error ? error.name : typeof error,
        message: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack ?? null : null,
      },
    };
  }
  process.removeListener("message", onMessage);
  const send = (message) => new Promise((resolve) => {
    if (!process.connected) {
      resolve(false);
      return;
    }
    process.send(message, (error) => resolve(!error));
  });
  await send({ type: "case-result", result });
  await send({
    type: "cleanup-complete",
    cleanupConfirmed,
    cleanupError,
    stopReason,
  });
  if (process.connected) process.disconnect();
}

async function runCaseInNewNode(options, caseName) {
  const child = fork(
    scriptPath,
    [
      "--case",
      caseName,
      `--fixed-root=${options.fixedRoot}`,
      `--index-runs=${String(options.indexRuns)}`,
      `--timeout-ms=${String(options.timeoutMs)}`,
    ],
    {
      execArgv: [...new Set([...process.execArgv, "--expose-gc"])],
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      windowsHide: true,
    },
  );
  const stdout = { chunks: [], bytes: 0 };
  const stderr = { chunks: [], bytes: 0 };
  child.stdout.on("data", (chunk) => boundedOutput(stdout, chunk));
  child.stderr.on("data", (chunk) => boundedOutput(stderr, chunk));
  const startedAt = new Date().toISOString();
  const started = performance.now();
  let result;
  let stopError = null;
  let exitCode = null;
  let exitSignal = null;
  let exited = false;
  let stopReason = "exit";
  let deadlineTimedOut = false;
  let stopRequested = false;
  let cleanupConfirmed = false;
  let cleanupError = null;
  let graceTimedOut = false;
  let killRequested = false;
  let killReturned = null;
  await new Promise((resolve) => {
    let settled = false;
    let graceTimer;
    const finish = (reason) => {
      if (settled) return;
      settled = true;
      stopReason = reason;
      clearTimeout(deadline);
      clearTimeout(graceTimer);
      resolve();
    };
    const requestStop = (reason) => {
      if (stopRequested) return;
      stopRequested = true;
      if (child.connected) {
        child.send({ type: "stop", reason }, (error) => {
          if (error) {
            stopError = {
              name: error.name,
              message: error.message,
              code: error.code ?? null,
            };
          }
        });
      }
      graceTimer = setTimeout(() => {
        graceTimedOut = true;
        killRequested = true;
        try {
          killReturned = child.kill();
        } catch (error) {
          stopError = {
            name: error instanceof Error ? error.name : typeof error,
            message: error instanceof Error ? error.message : String(error),
            code: typeof error?.code === "string" ? error.code : null,
          };
          killReturned = false;
        }
        finish("kill-after-grace");
      }, options.cleanupGraceMs);
    };
    child.on("message", (message) => {
      if (message?.type === "case-result") result = message.result;
      if (message?.type === "cleanup-complete") {
        cleanupConfirmed = message.cleanupConfirmed === true;
        cleanupError = message.cleanupError ?? null;
      }
    });
    child.once("error", (error) => {
      stopError = {
        name: error.name,
        message: error.message,
        code: error.code ?? null,
      };
      finish("child-error");
    });
    child.once("exit", (code, signal) => {
      exitCode = code;
      exitSignal = signal;
      exited = true;
      finish("exit");
    });
    const deadline = setTimeout(() => {
      deadlineTimedOut = true;
      requestStop("deadline");
    }, options.caseTimeoutMs);
  });
  child.removeAllListeners();
  if (child.connected) {
    try {
      child.disconnect();
    } catch {
      // Disconnect can race with an already closing child.
    }
  }
  const confirmedExit = exited
    || child.exitCode !== null
    || child.signalCode !== null;
  if (!confirmedExit) child.unref();
  return {
    case: caseName,
    startedAt,
    completedAt: new Date().toISOString(),
    childPid: child.pid,
    wallMs: roundMilliseconds(performance.now() - started),
    exitCode,
    signal: exitSignal,
    exited: confirmedExit,
    stopReason,
    deadlineTimedOut,
    caseTimeoutMs: options.caseTimeoutMs,
    cleanupGraceMs: options.cleanupGraceMs,
    stopRequested,
    cleanupConfirmed,
    cleanupError,
    graceTimedOut,
    killRequested,
    killReturned,
    error: stopError,
    stdout: Buffer.concat(stdout.chunks).toString("utf8"),
    stderr: Buffer.concat(stderr.chunks).toString("utf8"),
    result: result ?? null,
  };
}

function indexWallTimes(caseResult) {
  return caseResult?.indexes
    ?.filter((item) => item.status === "success")
    .map((item) => item.durationMs) ?? [];
}

function buildInterpretation(cases) {
  const direct = cases.find((item) => item.case === "direct")?.result;
  const prefix = cases.find((item) => item.case === "format-prefix")?.result;
  const directIndexes = indexWallTimes(direct);
  const prefixIndexes = indexWallTimes(prefix);
  return {
    result: "inconclusive",
    formalRunResourceBottleneck: "not identified",
    observations: [
      `Direct case index wall times: ${directIndexes.join(", ") || "unavailable"}.`,
      `Format-prefix case index wall times: ${prefixIndexes.join(", ") || "unavailable"}.`,
      `Direct case prefix attempts: ${String(direct?.prefix?.attempts ?? 0)}.`,
      `Format-prefix case attempts: ${String(prefix?.prefix?.attempts ?? 0)}.`,
      `Observed diagnostic cases: ${cases.map((item) => item.case).join(", ") || "none"}.`,
      "Each observed case used a separate new Node process and the fixed 500-file corpus hash.",
    ],
    hypotheses: [
      {
        id: "formatter-prefix-memory-or-gc-pressure",
        status: "unresolved",
        supports: "Heap, external memory, RSS, GC, active-resource, and phase data are retained for comparison.",
        doesNotEstablish: "One time-ordered pair under concurrent load cannot establish causation.",
      },
      {
        id: "jit-or-runtime-warmup",
        status: "unresolved",
        supports: "The two cases start in separate Node processes and retain per-index timings.",
        doesNotEstablish: "No optimization/tiering telemetry was captured.",
      },
      {
        id: "ambient-system-load",
        status: "unresolved",
        supports: "Independent monitor samples CPU, free memory, and Verible process count.",
        doesNotEstablish: "Other agents continue running and the cases are not repeated in a controlled idle window.",
      },
    ],
  };
}

async function runMain() {
  const options = parseArguments(process.argv.slice(2));
  await assertOutputPathAvailable(options.output);
  await validateFixedRoot(options.fixedRoot);
  const monitor = startLoadMonitor();
  const cases = [];
  const caseNames = options.onlyCase
    ? [options.onlyCase]
    : ["direct", "format-prefix"];
  try {
    for (const caseName of caseNames) {
      monitor.mark(`${caseName}-case`);
      cases.push(await runCaseInNewNode(options, caseName));
    }
  } finally {
    const monitorResult = await monitor.stop();
    const casesCompleted = cases.length === caseNames.length && cases.every((item) => (
      item.result?.status === "completed"
      && item.exitCode === 0
      && item.exited
      && item.cleanupConfirmed
      && !item.killRequested
      && !item.deadlineTimedOut
      && item.error === null
    ));
    const artifact = {
      schemaVersion: 1,
      kind: "one-verilog-index-prefix-diagnostic",
      status: casesCompleted ? "completed" : "failed",
      startedAt: cases[0]?.startedAt ?? new Date().toISOString(),
      completedAt: new Date().toISOString(),
      measurementScope: caseNames.length === 1
        ? "Concurrent-load diagnostic with one new Node process; not idle-host performance acceptance."
        : "Concurrent-load diagnostic with two separate new Node processes; not idle-host performance acceptance.",
      fixedRoot: options.fixedRoot,
      caseTimeoutMs: options.caseTimeoutMs,
      cleanupGraceMs: options.cleanupGraceMs,
      cases,
      loadSamples: monitorResult.samples,
      loadMonitorLifecycle: monitorResult.lifecycle,
      interpretation: buildInterpretation(cases),
    };
    await writeJson(options.output, artifact);
    process.stdout.write(`${JSON.stringify({
      status: artifact.status,
      output: options.output,
      cases: cases.map((item) => ({
        case: item.case,
        childPid: item.childPid,
        exitCode: item.exitCode,
        wallMs: item.wallMs,
        resultStatus: item.result?.status ?? null,
        exited: item.exited,
        stopReason: item.stopReason,
        cleanupConfirmed: item.cleanupConfirmed,
        cleanupError: item.cleanupError,
        graceTimedOut: item.graceTimedOut,
        deadlineTimedOut: item.deadlineTimedOut,
        killRequested: item.killRequested,
        killReturned: item.killReturned,
        error: item.error,
        prefixAttempts: item.result?.prefix?.attempts ?? null,
        indexWallTimes: indexWallTimes(item.result),
      })),
      interpretation: artifact.interpretation,
    }, null, 2)}\n`);
  }
}

const options = parseArguments(process.argv.slice(2));
if (options.role === "orchestrator") {
  await runMain();
} else {
  await runCaseChild(options);
}
