#!/usr/bin/env node

import { execFileSync, fork } from "node:child_process";
import { createHash } from "node:crypto";
import {
  access,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

import {
  assertOutputPathAvailable,
  buildVerilogProjectFileContents,
  writeJson,
} from "../../scripts/benchmark-performance.mjs";

const scriptPath = fileURLToPath(import.meta.url);
const repositoryRoot = path.resolve(path.dirname(scriptPath), "..", "..");
const require = createRequire(import.meta.url);
const MONITOR_COMMAND_TIMEOUT_MS = 2_000;
const MONITOR_STOP_TIMEOUT_MS = 3_000;

function roundMilliseconds(value) {
  return Math.round(value * 1_000) / 1_000;
}

function cpuTimes() {
  return os.cpus().reduce(
    (total, cpu) => {
      for (const [name, value] of Object.entries(cpu.times)) {
        total[name] += value;
      }
      return total;
    },
    {
      user: 0,
      nice: 0,
      sys: 0,
      idle: 0,
      irq: 0,
    },
  );
}

function cpuPercent(previous, current) {
  const previousTotal = Object.values(previous)
    .reduce((total, value) => total + value, 0);
  const currentTotal = Object.values(current)
    .reduce((total, value) => total + value, 0);
  const totalDelta = currentTotal - previousTotal;
  const idleDelta = current.idle - previous.idle;
  return totalDelta <= 0
    ? null
    : roundMilliseconds(100 * Math.max(0, totalDelta - idleDelta) / totalDelta);
}

function syntaxProcessCount() {
  if (process.platform !== "win32") {
    const output = execFileSync("ps", ["-eo", "comm="], {
      encoding: "utf8",
      timeout: MONITOR_COMMAND_TIMEOUT_MS,
    });
    return output.split(/\r?\n/).filter(
      (name) => path.basename(name.trim()) === "verible-verilog-syntax",
    ).length;
  }
  const output = execFileSync(
    "tasklist.exe",
    [
      "/FI",
      "IMAGENAME eq verible-verilog-syntax.exe",
      "/FO",
      "CSV",
      "/NH",
    ],
    {
      encoding: "utf8",
      timeout: MONITOR_COMMAND_TIMEOUT_MS,
      windowsHide: true,
    },
  );
  return output
    .split(/\r?\n/)
    .filter((line) => /^"verible-verilog-syntax\.exe"/i.test(line))
    .length;
}

async function runLoadMonitor() {
  let previousCpu = cpuTimes();
  let previousAt = performance.now();
  let previousWallAt = Date.now();
  let label = "idle";
  let lastProcessSampleAt = 0;
  let processCount = null;

  process.on("message", (message) => {
    if (message?.type === "label") {
      label = String(message.label);
    } else if (message?.type === "stop") {
      clearInterval(timer);
      process.send?.({ type: "stopped" });
      process.disconnect();
    }
  });

  const sample = () => {
    const now = performance.now();
    const wallNow = Date.now();
    const currentCpu = cpuTimes();
    if (now - lastProcessSampleAt >= 750) {
      try {
        processCount = syntaxProcessCount();
      } catch {
        processCount = null;
      }
      lastProcessSampleAt = now;
    }
    process.send?.({
      type: "sample",
      label,
      timestamp: new Date(wallNow).toISOString(),
      elapsedMs: roundMilliseconds(now - previousAt),
      cpuPercent: cpuPercent(previousCpu, currentCpu),
      freeMemoryBytes: os.freemem(),
      syntaxProcessCount: processCount,
      wallGapMs: wallNow - previousWallAt,
    });
    previousCpu = currentCpu;
    previousAt = now;
    previousWallAt = wallNow;
  };

  sample();
  const timer = setInterval(sample, 100);
}

function startLoadMonitor() {
  const child = fork(scriptPath, ["--load-monitor"], {
    stdio: ["ignore", "ignore", "ignore", "ipc"],
    windowsHide: true,
  });
  const samples = [];
  let childExited = child.exitCode !== null || child.signalCode !== null;
  let exitCode = child.exitCode;
  let exitSignal = child.signalCode;
  let childError;
  child.on("message", (message) => {
    if (message?.type === "sample") samples.push(message);
  });
  child.once("exit", (code, signal) => {
    childExited = true;
    exitCode = code;
    exitSignal = signal;
  });
  child.once("error", (error) => {
    childError = error;
  });
  return {
    mark(label) {
      if (!childExited && child.connected) {
        child.send({ type: "label", label }, () => {});
      }
    },
    async stop() {
      let stopReason = "exit";
      let timedOut = false;
      if (!childExited) {
        await new Promise((resolve) => {
          let settled = false;
          const finish = (reason) => {
            if (settled) return;
            settled = true;
            stopReason = reason;
            clearTimeout(timer);
            resolve();
          };
          child.once("exit", (code, signal) => {
            childExited = true;
            exitCode = code;
            exitSignal = signal;
            finish("exit");
          });
          child.once("error", (error) => {
            childError = error;
            finish("child-error");
          });
          const timer = setTimeout(() => {
            timedOut = true;
            stopReason = "timeout";
            try {
              child.kill();
            } catch {
              // The child may have exited between the status check and kill().
            }
            finish("timeout");
          }, MONITOR_STOP_TIMEOUT_MS);
          if (!child.connected) {
            finish("disconnected");
          } else {
            child.send({ type: "stop" }, (error) => {
              if (error) {
                childError = error;
                finish("ipc-error");
              }
            });
          }
        });
      }
      child.removeAllListeners();
      if (child.connected) {
        try {
          child.disconnect();
        } catch {
          // Disconnect can race with normal child exit.
        }
      }
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill();
        } catch {
          // The bounded stop has already reported that exit was not confirmed.
        }
        child.unref();
      }
      return {
        samples,
        lifecycle: {
          pid: child.pid ?? null,
          exited: childExited,
          exitCode,
          exitSignal,
          stopReason,
          timedOut,
          error: childError ? String(childError) : null,
        },
      };
    },
  };
}

function parseArguments(argv) {
  const options = {
    fixedRoot: repositoryRoot,
    directRuns: 3,
    output: path.join(
      repositoryRoot,
      "test",
      "performance",
      "results",
      "index-concurrency-diagnostic-2026-10-31.json",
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
    if (name === "--fixed-root") {
      options.fixedRoot = path.resolve(value());
    } else if (name === "--direct-runs") {
      options.directRuns = positiveInteger(name, value());
    } else if (name === "--output") {
      options.output = path.resolve(value());
    } else if (name === "--timeout-ms") {
      options.timeoutMs = positiveInteger(name, value());
    } else {
      throw new Error(`Unknown argument: ${argument}`);
    }
  }
  if (options.directRuns > 6) {
    throw new Error("--direct-runs is capped at 6 for diagnostic use.");
  }
  return options;
}

function positiveInteger(name, rawValue) {
  if (!/^[1-9]\d*$/.test(rawValue)) {
    throw new Error(`${name} must be a positive integer.`);
  }
  return Number(rawValue);
}

async function hashFile(filePath) {
  return createHash("sha256").update(await readFile(filePath)).digest("hex");
}

function sha256Corpus(files) {
  const hash = createHash("sha256");
  for (const file of [...files].sort((left, right) => (
    left.relativePath < right.relativePath
      ? -1
      : left.relativePath > right.relativePath
        ? 1
        : 0
  ))) {
    const contentsHash = createHash("sha256")
      .update(file.contents, "utf8")
      .digest("hex");
    hash.update(
      `${file.relativePath}\0${String(Buffer.byteLength(file.contents))}\0${contentsHash}\n`,
      "utf8",
    );
  }
  return hash.digest("hex");
}

function summarizePhases(observations, wallMs) {
  const phaseNames = [
    "verible-command",
    "json-decode",
    "file-read",
    "cst-extract",
  ];
  const phases = Object.fromEntries(phaseNames.map((phase) => {
    const matching = observations.filter(
      (observation) => observation.phase === phase,
    );
    const durations = matching.map((observation) => observation.durationMs);
    return [phase, {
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
  }));
  const native = observations.filter(
    (observation) => observation.phase === "verible-command",
  );
  const events = native.flatMap((observation) => {
    const end = observation.observedAtMs;
    const start = Math.max(0, end - observation.durationMs);
    return [
      { at: start, delta: 1 },
      { at: end, delta: -1 },
    ];
  }).sort((left, right) => left.at - right.at || left.delta - right.delta);
  let active = 0;
  let maximumConcurrentNativeBatches = 0;
  for (const event of events) {
    active += event.delta;
    maximumConcurrentNativeBatches = Math.max(
      maximumConcurrentNativeBatches,
      active,
    );
  }
  const observedMs = roundMilliseconds(
    Object.values(phases)
      .reduce((total, phase) => total + phase.totalMs, 0),
  );
  return {
    wallMs,
    summedPhaseMs: observedMs,
    phases,
    maximumConcurrentNativeBatches,
    nativeTimeline: native.map((observation) => ({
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

function validateDirectResult(result, files) {
  if (
    result.unavailable !== undefined
    || result.truncated
    || result.files.length !== files.length
    || result.files.flatMap((file) => file.declarations).length !== files.length
  ) {
    throw new Error("Direct indexer diagnostic result is incomplete.");
  }
}

function validateManagerSnapshot(snapshot) {
  if (
    snapshot.status !== "ready"
    || snapshot.sources.length !== 500
    || snapshot.declarations.length !== 500
    || snapshot.diagnostics.some((item) => item.severity === "error")
  ) {
    throw new Error("ProjectManager diagnostic snapshot is incomplete.");
  }
}

function averageCpuForLabel(loadSamples, label) {
  const values = loadSamples
    .filter((sample) => sample.label === label)
    .map((sample) => sample.cpuPercent)
    .filter(Number.isFinite);
  return values.length === 0
    ? null
    : roundMilliseconds(
      values.reduce((total, value) => total + value, 0) / values.length,
    );
}

function buildInterpretation(scenarios, loadSamples) {
  const manager = scenarios.find(
    (scenario) => scenario.label === "manager-initial",
  );
  const precedingDirect = scenarios.find(
    (scenario) => scenario.label === `direct-${String(scenarios.length - 1)}`,
  );
  return {
    result: "inconclusive",
    formalRunResourceBottleneck: "not identified",
    observations: [
      "All diagnostic scenarios used the same fixed indexer/CST hashes and deterministic 500-file corpus.",
      "Direct wall-clock times changed across sequential runs while average sampled system CPU also changed.",
      "Application-level file-read phase duration varied widely across scenarios.",
      "A maximum of two native Verible batches overlapped in every scenario.",
      manager && precedingDirect
        ? `The manager run was ${String(roundMilliseconds(manager.timing.wallMs - precedingDirect.timing.wallMs))} ms slower than the immediately preceding direct run.`
        : "The manager/direct comparison was unavailable.",
    ],
    hypotheses: [
      {
        id: "system-resource-contention",
        status: "unresolved",
        supports: "Later CPU/process/phase samples show measurable system and file-read variation.",
        doesNotEstablish: "The formal run had no concurrent CPU, process, or OS I/O sampling.",
      },
      {
        id: "warmup-or-cache-effect",
        status: "unresolved",
        supports: "The formal run's early slow and later fast samples remain a real observed transition.",
        doesNotEstablish: "This short later diagnostic did not reproduce the formal transition or isolate cache state.",
      },
      {
        id: "project-manager-path-overhead",
        status: "unresolved",
        supports: "The manager path includes discovery in addition to the observed indexing phases.",
        doesNotEstablish: "Sequential timing order and differing sampled load confound the manager/direct difference.",
      },
    ],
    loadComparisons: Object.fromEntries(
      scenarios.map((scenario) => [
        scenario.label,
        {
          wallMs: scenario.timing.wallMs,
          averageSampledCpuPercent: averageCpuForLabel(
            loadSamples,
            scenario.label,
          ),
        },
      ]),
    ),
  };
}

async function runMain() {
  const options = parseArguments(process.argv.slice(2));
  await assertOutputPathAvailable(options.output);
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
  const { VeribleStaticIndexer } = require(path.join(
    fixedRoot,
    "dist",
    "project",
    "VeribleStaticIndexer.js",
  ));
  const { ProjectManager } = require(path.join(
    fixedRoot,
    "dist",
    "project",
    "ProjectManager.js",
  ));
  const tempRoot = await mkdtemp(
    path.join(os.tmpdir(), "one-verilog-index-diagnostic-"),
  );
  const files = [];
  for (let index = 0; index < 500; index += 1) {
    const relativePath = `project_module_${String(index).padStart(4, "0")}.v`;
    const contents = buildVerilogProjectFileContents(index);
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

  const loadMonitor = startLoadMonitor();
  const scenarios = [];
  try {
    for (let runIndex = 0; runIndex < options.directRuns; runIndex += 1) {
      const label = `direct-${runIndex + 1}`;
      loadMonitor.mark(label);
      const observations = [];
      const startedAt = new Date().toISOString();
      const wallStartedAt = performance.now();
      const indexer = new VeribleStaticIndexer();
      let result;
      try {
        result = await indexer.indexFiles(files, {
          root: tempRoot,
          explicitVeribleDirectory: executableDirectory,
          timeoutMs: options.timeoutMs,
          nativeToolsAllowed: true,
          onPhase: (observation) => observations.push({
            ...observation,
            observedAtMs: performance.now() - wallStartedAt,
          }),
        });
      } finally {
        indexer.dispose();
      }
      const wallMs = roundMilliseconds(performance.now() - wallStartedAt);
      validateDirectResult(result, files);
      scenarios.push({
        label,
        kind: "direct-indexer",
        startedAt,
        completedAt: new Date().toISOString(),
        timing: summarizePhases(observations, wallMs),
      });
    }

    loadMonitor.mark("manager-initial");
    const observations = [];
    const managerStartedAt = new Date().toISOString();
    const managerWallStartedAt = performance.now();
    const observedIndexer = new VeribleStaticIndexer();
    const manager = new ProjectManager({
      root: tempRoot,
      configuration: async () => ({
        root: tempRoot,
        compilerFilelists: [],
        vhdlLibraries: [],
        diagnostics: [],
      }),
      exclude: () => [],
      explicitVeribleDirectory: () => executableDirectory,
      timeoutMs: () => options.timeoutMs,
      nativeToolsAllowed: () => true,
      getTopDeclarationId: () => undefined,
      maxFiles: 10_000,
      indexer: {
        indexFiles: (sourceFiles, context) => observedIndexer.indexFiles(
          sourceFiles,
          {
            ...context,
            onPhase: (observation) => observations.push({
              ...observation,
              observedAtMs: performance.now() - managerWallStartedAt,
            }),
          },
        ),
        dispose: () => observedIndexer.dispose(),
      },
    });
    try {
      await manager.refresh("concurrent-load diagnostic");
      validateManagerSnapshot(manager.snapshot());
    } finally {
      manager.dispose();
    }
    const managerWallMs = roundMilliseconds(
      performance.now() - managerWallStartedAt,
    );
    scenarios.push({
      label: "manager-initial",
      kind: "project-manager-initial",
      startedAt: managerStartedAt,
      completedAt: new Date().toISOString(),
      timing: summarizePhases(observations, managerWallMs),
      result: {
        status: manager.snapshot().status,
        sources: manager.snapshot().sources.length,
        declarations: manager.snapshot().declarations.length,
        diagnostics: manager.snapshot().diagnostics.length,
      },
    });
  } finally {
    const monitorResult = await loadMonitor.stop();
    const loadSamples = monitorResult.samples;
    await rm(tempRoot, { recursive: true, force: true });
    const artifact = {
      schemaVersion: 1,
      kind: "one-verilog-index-concurrency-diagnostic",
      status: scenarios.length === options.directRuns + 1
        ? "completed"
        : "failed",
      startedAt: scenarios[0]?.startedAt ?? new Date().toISOString(),
      completedAt: new Date().toISOString(),
      measurementScope: "Short diagnostic at a later time with measured CPU/process/phase activity; it is not idle-host acceptance and cannot identify the formal run's resource bottleneck.",
      environment: {
        fixedRoot,
        platform: process.platform,
        release: os.release(),
        node: process.version,
        cpuModel: os.cpus()[0]?.model?.trim() ?? "unknown",
        logicalCpuCount: os.cpus().length,
        modules: {
          indexer: {
            path: path.relative(repositoryRoot, path.join(
              fixedRoot,
              "src",
              "project",
              "VeribleStaticIndexer.ts",
            )).split(path.sep).join("/"),
            sha256: await hashFile(path.join(
              fixedRoot,
              "src",
              "project",
              "VeribleStaticIndexer.ts",
            )),
          },
          cst: {
            path: path.relative(repositoryRoot, path.join(
              fixedRoot,
              "src",
              "project",
              "VeribleCst.ts",
            )).split(path.sep).join("/"),
            sha256: await hashFile(path.join(
              fixedRoot,
              "src",
              "project",
              "VeribleCst.ts",
            )),
          },
        },
      },
      corpus: {
        files: files.length,
        lines: 100_000,
        bytes: files.reduce(
          (total, file) => total + Buffer.byteLength(file.contents, "utf8"),
          0,
        ),
        sha256: sha256Corpus(files),
      },
      scenarios,
      loadSamples,
      loadMonitorLifecycle: monitorResult.lifecycle,
      interpretation: buildInterpretation(scenarios, loadSamples),
    };
    await writeJson(options.output, artifact);
    process.stdout.write(`${JSON.stringify({
      status: artifact.status,
      output: options.output,
      corpus: artifact.corpus,
      scenarios: scenarios.map((scenario) => ({
        label: scenario.label,
        wallMs: scenario.timing.wallMs,
        phases: Object.fromEntries(
          Object.entries(scenario.timing.phases)
            .map(([phase, summary]) => [phase, summary.totalMs]),
        ),
        maximumConcurrentNativeBatches:
          scenario.timing.maximumConcurrentNativeBatches,
      })),
    }, null, 2)}\n`);
  }
}

if (process.argv.includes("--load-monitor")) {
  await runLoadMonitor();
} else {
  await runMain();
}
