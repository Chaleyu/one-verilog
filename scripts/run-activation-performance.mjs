#!/usr/bin/env node

import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rm,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  DEFAULT_WARMUPS,
  MINIMUM_SAMPLES,
  assertOutputPathAvailable,
  evaluateBenchmarkGate,
  summarizeSamples,
  writeJson,
} from "./benchmark-performance.mjs";

export const ACTIVATION_BUDGET_MS = 300;

const scriptPath = fileURLToPath(import.meta.url);
const repositoryRoot = path.resolve(path.dirname(scriptPath), "..");
const hostTestPath = path.join(
  repositoryRoot,
  "test",
  "performance",
  "activation-host",
  "index.cjs",
);
const maximumCaptureBytes = 1024 * 1024;

export function parseActivationArguments(argv) {
  const options = {
    samples: MINIMUM_SAMPLES,
    warmups: DEFAULT_WARMUPS,
    timeoutMs: 60_000,
    output: undefined,
    vscodeExecutable: process.env.VSCODE_EXECUTABLE,
    validateHost: false,
    quiet: false,
    help: false,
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
    if (name === "--samples") {
      options.samples = positiveInteger(name, value());
    } else if (name === "--warmups") {
      options.warmups = positiveInteger(name, value());
    } else if (name === "--timeout-ms") {
      options.timeoutMs = positiveInteger(name, value());
    } else if (name === "--output") {
      options.output = path.resolve(value());
    } else if (name === "--vscode-executable") {
      options.vscodeExecutable = path.resolve(value());
    } else if (name === "--validate-host") {
      options.validateHost = true;
    } else if (name === "--quiet") {
      options.quiet = true;
    } else if (name === "--help") {
      options.help = true;
    } else {
      throw new Error(`Unknown argument: ${argument}`);
    }
  }
  if (!options.validateHost && options.samples < MINIMUM_SAMPLES) {
    throw new Error(
      `--samples must be at least ${String(MINIMUM_SAMPLES)} for a performance acceptance run.`,
    );
  }
  if (!options.validateHost && options.warmups < 1) {
    throw new Error("--warmups must be at least 1.");
  }
  return options;
}

function positiveInteger(name, rawValue) {
  if (!/^[1-9]\d*$/.test(rawValue)) {
    throw new Error(`${name} must be a positive integer.`);
  }
  const value = Number(rawValue);
  if (!Number.isSafeInteger(value)) {
    throw new Error(`${name} exceeds the safe integer range.`);
  }
  return value;
}

export function buildHostArguments({
  workspace,
  userData,
  extensions,
}) {
  return [
    `--extensionDevelopmentPath=${repositoryRoot}`,
    `--extensionTestsPath=${hostTestPath}`,
    `--user-data-dir=${userData}`,
    `--extensions-dir=${extensions}`,
    "--disable-extensions",
    "--disable-gpu",
    "--disable-workspace-trust",
    "--skip-welcome",
    "--skip-release-notes",
    "--new-window",
    "--wait",
    workspace,
  ];
}

async function findVsCodeExecutable(explicitPath) {
  const candidates = [
    explicitPath,
    "D:\\Programs\\VS Code\\Code.exe",
    "C:\\Program Files\\Microsoft VS Code\\Code.exe",
  ].filter(Boolean);
  for (const candidate of candidates) {
    const resolved = path.resolve(candidate);
    try {
      await access(resolved);
      return resolved;
    } catch {
      // Try the next deterministic local candidate.
    }
  }
  throw new Error(
    "VS Code executable not found. Pass --vscode-executable or set VSCODE_EXECUTABLE.",
  );
}

async function hashFile(filePath) {
  return createHash("sha256").update(await readFile(filePath)).digest("hex");
}

function roundMilliseconds(value) {
  return Math.round(value * 1_000) / 1_000;
}

function errorDetails(error) {
  return {
    name: error instanceof Error ? error.name : typeof error,
    message: error instanceof Error ? error.message : String(error),
    code: typeof error?.code === "string" ? error.code : null,
    stack: error instanceof Error ? error.stack ?? null : null,
  };
}

function appendBounded(state, chunk) {
  const remaining = maximumCaptureBytes - state.bytes;
  if (remaining <= 0) {
    state.truncated = true;
    return;
  }
  const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
  const kept = buffer.subarray(0, remaining);
  state.chunks.push(kept);
  state.bytes += kept.length;
  if (kept.length < buffer.length) state.truncated = true;
}

function terminateProcessTree(child) {
  if (child.pid === undefined) return;
  if (process.platform === "win32") {
    const killer = spawn(
      "taskkill.exe",
      ["/PID", String(child.pid), "/T", "/F"],
      { stdio: "ignore", windowsHide: true },
    );
    killer.unref();
    return;
  }
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    child.kill("SIGKILL");
  }
}

async function runVsCodeHost({
  codeExecutable,
  baseRoot,
  sequence,
  phase,
  timeoutMs,
}) {
  const marker = `${phase}_${String(sequence)}_${randomUUID().replaceAll("-", "")}`;
  const profileRoot = path.join(baseRoot, `${phase}-${String(sequence)}`);
  const workspace = path.join(profileRoot, "workspace");
  const userData = path.join(profileRoot, "user-data");
  const extensions = path.join(profileRoot, "extensions");
  const reportPath = path.join(profileRoot, "host-report.json");
  await Promise.all([
    mkdir(workspace, { recursive: true }),
    mkdir(userData, { recursive: true }),
    mkdir(extensions, { recursive: true }),
  ]);

  const stdout = { chunks: [], bytes: 0, truncated: false };
  const stderr = { chunks: [], bytes: 0, truncated: false };
  const args = buildHostArguments({ workspace, userData, extensions });
  const launchStartedAt = performance.now();
  let timedOut = false;
  let launchError;
  let exitCode = null;
  let signal = null;
  try {
    await new Promise((resolve) => {
      const child = spawn(codeExecutable, args, {
        cwd: workspace,
        env: {
          ...process.env,
          HDL_ACTIVATION_EXTENSION_ROOT: repositoryRoot,
          HDL_ACTIVATION_WORKSPACE: workspace,
          HDL_ACTIVATION_OUTPUT: reportPath,
          HDL_ACTIVATION_MARKER: marker,
        },
        detached: process.platform !== "win32",
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      const timeout = setTimeout(() => {
        timedOut = true;
        terminateProcessTree(child);
      }, timeoutMs);
      timeout.unref();
      child.stdout.on("data", (chunk) => appendBounded(stdout, chunk));
      child.stderr.on("data", (chunk) => appendBounded(stderr, chunk));
      child.once("error", (error) => {
        launchError = error;
      });
      child.once("close", (code, closeSignal) => {
        clearTimeout(timeout);
        exitCode = code;
        signal = closeSignal;
        resolve();
      });
    });
  } finally {
    // The isolated profile remains until after its report is read.
  }
  const hostWallMs = roundMilliseconds(performance.now() - launchStartedAt);

  let hostReport;
  let reportError;
  try {
    hostReport = JSON.parse(await readFile(reportPath, "utf8"));
  } catch (error) {
    reportError = errorDetails(error);
  }
  await rm(profileRoot, { recursive: true, force: true });

  const failure = timedOut
    ? { name: "TimeoutError", code: "timeout", message: `VS Code host exceeded ${String(timeoutMs)} ms.`, stack: null }
    : launchError
      ? errorDetails(launchError)
      : exitCode !== 0
        ? {
          name: "HostExitError",
          code: "exit",
          message: `VS Code host exited with code ${String(exitCode)}.`,
          stack: null,
        }
        : reportError
          ? {
            ...reportError,
            message: `Unable to read activation host report: ${reportError.message}`,
          }
          : hostReport?.status !== "passed"
            ? {
              name: "HostValidationError",
              code: "validation",
              message: hostReport?.error?.message ?? "Activation host did not pass.",
              stack: hostReport?.error?.stack ?? null,
            }
            : !hostReport.activation
              || hostReport.activation.wasActiveBefore !== false
              || hostReport.activation.activeAfter !== true
              || !Number.isFinite(hostReport.activation.durationMs)
              ? {
                name: "HostValidationError",
                code: "validation",
                message: "Activation host evidence is incomplete or used a cached activation.",
                stack: null,
              }
              : null;

  return {
    marker,
    profileRoot,
    hostWallMs,
    process: {
      exitCode,
      signal,
      stdout: Buffer.concat(stdout.chunks).toString("utf8"),
      stderr: Buffer.concat(stderr.chunks).toString("utf8"),
      stdoutTruncated: stdout.truncated,
      stderrTruncated: stderr.truncated,
    },
    hostReport: hostReport ?? null,
    failure,
  };
}

function sampleFromHost(index, host, failure) {
  const durationMs = host.hostReport?.activation?.durationMs
    ?? host.hostWallMs;
  return {
    index,
    status: failure === null ? "success" : "failure",
    durationMs,
    error: failure,
    hostWallMs: host.hostWallMs,
    hostPid: host.hostReport?.process?.pid ?? null,
    marker: host.marker,
    profileRoot: host.profileRoot,
    hostReport: host.hostReport,
    process: host.process,
  };
}

async function collectEnvironment(codeExecutable, extensionMain) {
  return {
    capturedAt: new Date().toISOString(),
    host: "local-vscode-extension-host",
    platform: process.platform,
    architecture: process.arch,
    osRelease: os.release(),
    osVersion: os.version(),
    cpuModel: os.cpus()[0]?.model?.trim() ?? "unknown",
    logicalCpuCount: os.cpus().length,
    totalMemoryBytes: os.totalmem(),
    node: process.version,
    vscodeExecutable: codeExecutable,
    vscodeExecutableSha256: await hashFile(codeExecutable),
    extensionMain: path.relative(repositoryRoot, extensionMain)
      .split(path.sep)
      .join("/"),
    extensionMainSha256: await hashFile(extensionMain),
    profileIsolation: "one new VS Code process, user-data directory, and extensions directory per host",
    nativeToolPolicy: "clean profile using manifest defaults; empty non-HDL workspace; no tool installation invoked",
  };
}

function usage() {
  return [
    "Usage: node scripts/run-activation-performance.mjs [options]",
    "",
    "Options:",
    `  --samples <n>             Measured fresh hosts (minimum ${String(MINIMUM_SAMPLES)}; default ${String(MINIMUM_SAMPLES)})`,
    `  --warmups <n>             Fresh warm-up hosts (default ${String(DEFAULT_WARMUPS)})`,
    "  --timeout-ms <n>          Timeout for each VS Code host launch",
    "  --vscode-executable <p>   Explicit Code.exe path",
    "  --output <p>              New raw JSON result path (never overwritten)",
    "  --validate-host           Run one fresh host as protocol validation only",
    "  --quiet                   Suppress progress messages",
    "  --help                    Show this help",
  ].join("\n");
}

async function main(argv) {
  const options = parseActivationArguments(argv);
  if (options.help) {
    process.stdout.write(`${usage()}\n`);
    return;
  }
  if (options.output) {
    await assertOutputPathAvailable(options.output);
  }
  const codeExecutable = await findVsCodeExecutable(options.vscodeExecutable);
  const extensionMain = path.join(repositoryRoot, "dist", "extension.js");
  await Promise.all([
    access(hostTestPath),
    access(extensionMain),
    access(path.join(repositoryRoot, "package.json")),
  ]);
  const environment = await collectEnvironment(codeExecutable, extensionMain);
  const baseRoot = await mkdtemp(
    path.join(os.tmpdir(), "one-verilog-activation-performance-"),
  );
  const startedAt = new Date().toISOString();
  try {
    if (options.validateHost) {
      if (!options.quiet) {
        process.stderr.write("[activation] validating one fresh VS Code host\n");
      }
      const host = await runVsCodeHost({
        codeExecutable,
        baseRoot,
        sequence: 0,
        phase: "validation",
        timeoutMs: options.timeoutMs,
      });
      const sample = sampleFromHost(0, host, host.failure);
      const artifact = {
        schemaVersion: 1,
        kind: "one-verilog-activation-protocol-validation",
        status: sample.status === "success" ? "passed" : "failed",
        startedAt,
        completedAt: new Date().toISOString(),
        measurementScope: "One fresh VS Code host for protocol validation only; not a 30-sample performance acceptance run.",
        environment,
        sample,
      };
      if (options.output) await writeJson(options.output, artifact);
      if (!options.quiet || !options.output) process.stdout.write(
        `${JSON.stringify(artifact, null, 2)}\n`,
      );
      if (artifact.status !== "passed") process.exitCode = 1;
      return;
    }

    const warmupSamples = [];
    const measuredSamples = [];
    const total = options.warmups + options.samples;
    for (let index = 0; index < total; index += 1) {
      const isWarmup = index < options.warmups;
      const sampleIndex = isWarmup ? index : index - options.warmups;
      const host = await runVsCodeHost({
        codeExecutable,
        baseRoot,
        sequence: index,
        phase: isWarmup ? "warmup" : "measured",
        timeoutMs: options.timeoutMs,
      });
      const sample = sampleFromHost(sampleIndex, host, host.failure);
      (isWarmup ? warmupSamples : measuredSamples).push(sample);
      if (!options.quiet) {
        process.stderr.write(
          `[activation] ${isWarmup ? "warm-up" : "measured"} ${String(sampleIndex + 1)}: ${sample.status}, ${String(sample.durationMs)} ms\n`,
        );
      }
    }

    const warmup = summarizeSamples(warmupSamples);
    const measured = summarizeSamples(measuredSamples);
    const uniquePids = new Set(
      measuredSamples
        .filter((sample) => sample.status === "success")
        .map((sample) => sample.hostPid)
        .filter(Number.isSafeInteger),
    );
    const gate = evaluateBenchmarkGate({
      warmup,
      measured,
      expectedWarmups: options.warmups,
      expectedSamples: options.samples,
      budgetMs: ACTIVATION_BUDGET_MS,
    });
    if (uniquePids.size !== options.samples) {
      gate.failureReasons.push(
        `measured host PID count ${String(uniquePids.size)} != ${String(options.samples)}`,
      );
      gate.passed = false;
    }
    const artifact = {
      schemaVersion: 1,
      kind: "one-verilog-vscode-activation-performance",
      status: gate.passed ? "passed" : "failed",
      startedAt,
      completedAt: new Date().toISOString(),
      measurementScope: "One new isolated VS Code host per measured sample; activation() is timed inside each host.",
      environment,
      evidencePolicy: {
        freshHostPerSample: true,
        cachedActivationRejected: true,
        failuresRetained: true,
        nativeToolsDownloaded: false,
        nativeToolsStartedByActivation: false,
      },
      gate,
      warmup: { summary: warmup, samples: warmupSamples },
      measured: { summary: measured, samples: measuredSamples },
      uniqueMeasuredHostPids: uniquePids.size,
    };
    if (options.output) await writeJson(options.output, artifact);
    if (!options.quiet || !options.output) process.stdout.write(
      `${JSON.stringify(artifact, null, 2)}\n`,
    );
    if (artifact.status !== "passed") process.exitCode = 1;
  } finally {
    await rm(baseRoot, { recursive: true, force: true });
  }
}

if (
  process.argv[1]
  && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(
      `Activation performance harness failed before producing a result artifact.\n${error instanceof Error ? error.stack ?? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  });
}
