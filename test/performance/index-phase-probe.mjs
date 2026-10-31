#!/usr/bin/env node

import { execFileSync } from "node:child_process";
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

import { buildVerilogProjectFileContents } from "../../scripts/benchmark-performance.mjs";

const scriptPath = fileURLToPath(import.meta.url);
const repositoryRoot = path.resolve(path.dirname(scriptPath), "..", "..");
const require = createRequire(import.meta.url);
const phaseNames = [
  "verible-command",
  "json-decode",
  "file-read",
  "cst-extract",
  "vhdl-parse",
];

function parseArguments(argv) {
  const options = {
    output: undefined,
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
    if (name === "--output") {
      options.output = path.resolve(value());
    } else if (name === "--timeout-ms") {
      const parsed = Number(value());
      if (!Number.isSafeInteger(parsed) || parsed <= 0) {
        throw new Error("--timeout-ms must be a positive integer.");
      }
      options.timeoutMs = parsed;
    } else {
      throw new Error(`Unknown argument: ${argument}`);
    }
  }
  return options;
}

function executableDirectory() {
  if (process.env.VERIBLE_SYNTAX_DIRECTORY) {
    return path.resolve(process.env.VERIBLE_SYNTAX_DIRECTORY);
  }
  return process.platform === "win32"
    ? path.join(
      repositoryRoot,
      ".research",
      "tools",
      "verible",
      "verible-v0.0-4298-g085eef05-win64",
    )
    : path.join(
      repositoryRoot,
      ".research",
      "tools",
      "verible-linux",
      "verible-v0.0-4298-g085eef05",
      "bin",
    );
}

async function sha256File(filePath) {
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
  const phases = {};
  for (const phaseName of phaseNames) {
    const matching = observations.filter(
      (observation) => observation.phase === phaseName,
    );
    const durations = matching.map((observation) => observation.durationMs);
    phases[phaseName] = {
      observations: matching.length,
      succeeded: matching.filter((observation) => observation.succeeded).length,
      failed: matching.filter((observation) => !observation.succeeded).length,
      totalMs: roundMilliseconds(
        durations.reduce((total, duration) => total + duration, 0),
      ),
      minMs: durations.length === 0 ? null : Math.min(...durations),
      maxMs: durations.length === 0 ? null : Math.max(...durations),
      stdoutBytes: matching.reduce(
        (total, observation) => total + (observation.stdoutBytes ?? 0),
        0,
      ),
      stderrBytes: matching.reduce(
        (total, observation) => total + (observation.stderrBytes ?? 0),
        0,
      ),
      batchFileCounts: [...new Set(
        matching
          .filter((observation) => observation.phase === "verible-command")
          .map((observation) => observation.fileCount),
      )],
    };
  }
  const observedMs = roundMilliseconds(
    Object.values(phases)
      .reduce((total, phase) => total + phase.totalMs, 0),
  );
  return {
    wallMs,
    observedMs,
    unobservedMs: roundMilliseconds(Math.max(wallMs - observedMs, 0)),
    phaseCoveragePercent: wallMs === 0
      ? 100
      : roundMilliseconds((observedMs / wallMs) * 100),
    phases,
  };
}

function roundMilliseconds(value) {
  return Math.round(value * 1_000) / 1_000;
}

function validateResult(result, files, observations) {
  const errors = [];
  if (!result || typeof result !== "object") {
    return ["Indexer returned no result."];
  }
  if (result.unavailable !== undefined) errors.push("Indexer reported unavailable.");
  if (result.truncated !== false) errors.push("Indexer reported truncation.");
  if (!Array.isArray(result.files) || result.files.length !== files.length) {
    errors.push(
      `Indexer returned ${String(result.files?.length)} files; expected ${String(files.length)}.`,
    );
  } else {
    const actualPaths = result.files.map((file) => file.filePath);
    const expectedPaths = files.map((file) => file.path);
    if (actualPaths.some((filePath, index) => filePath !== expectedPaths[index])) {
      errors.push("Indexer did not preserve caller input order.");
    }
    const declarations = result.files.flatMap((file) => file.declarations);
    if (declarations.length !== files.length) {
      errors.push(
        `Indexer returned ${String(declarations.length)} declarations; expected ${String(files.length)}.`,
      );
    }
  }
  const errorDiagnostics = result.diagnostics?.filter(
    (item) => item.severity === "error",
  ) ?? [];
  if (errorDiagnostics.length > 0) {
    errors.push(
      `Indexer returned ${String(errorDiagnostics.length)} error diagnostics.`,
    );
  }
  const failedPhases = observations.filter((observation) => !observation.succeeded);
  if (failedPhases.length > 0) {
    errors.push(`Probe recorded ${String(failedPhases.length)} failed phase observations.`);
  }
  if (!observations.some((observation) => observation.phase === "verible-command")) {
    errors.push("No native Verible command phase was observed.");
  }
  if (!observations.some((observation) => observation.phase === "json-decode")) {
    errors.push("No JSON decode phase was observed.");
  }
  if (!observations.some((observation) => observation.phase === "cst-extract")) {
    errors.push("No CST extraction phase was observed.");
  }
  return errors;
}

async function run() {
  const options = parseArguments(process.argv.slice(2));
  const veribleDirectory = executableDirectory();
  const syntaxExecutable = path.join(
    veribleDirectory,
    process.platform === "win32"
      ? "verible-verilog-syntax.exe"
      : "verible-verilog-syntax",
  );
  await access(syntaxExecutable);
  const tempRoot = await mkdtemp(
    path.join(os.tmpdir(), "one-verilog-index-probe-"),
  );
  const startedAt = new Date().toISOString();
  try {
    const files = [];
    for (let index = 499; index >= 0; index -= 1) {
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

    const { VeribleStaticIndexer } = require(
      path.join(repositoryRoot, "dist", "project", "VeribleStaticIndexer.js"),
    );
    const observations = [];
    const indexer = new VeribleStaticIndexer();
    let result;
    const indexStartedAt = performance.now();
    try {
      result = await indexer.indexFiles(files, {
        root: tempRoot,
        explicitVeribleDirectory: veribleDirectory,
        timeoutMs: options.timeoutMs,
        nativeToolsAllowed: true,
        onPhase: (observation) => observations.push(observation),
      });
    } finally {
      indexer.dispose();
    }
    const indexWallMs = roundMilliseconds(performance.now() - indexStartedAt);
    const errors = validateResult(result, files, observations);
    const completedAt = new Date().toISOString();
    return {
      schemaVersion: 1,
      kind: "single-real-index-phase-probe",
      status: errors.length === 0 ? "passed" : "failed",
      errors,
      startedAt,
      completedAt,
      measurementScope: "One real 500-file/100000-line index invocation; not a 30-sample performance acceptance run.",
      environment: {
        platform: process.platform,
        architecture: process.arch,
        osRelease: os.release(),
        osVersion: os.version(),
        cpuModel: os.cpus()[0]?.model?.trim() ?? "unknown",
        logicalCpuCount: os.cpus().length,
        totalMemoryBytes: os.totalmem(),
        node: process.version,
        veribleSyntax: {
          executable: syntaxExecutable,
          executableSha256: await sha256File(syntaxExecutable),
          version: execFileSync(syntaxExecutable, ["--version"], {
            cwd: repositoryRoot,
            encoding: "utf8",
            timeout: 10_000,
            windowsHide: true,
          }).trim(),
        },
      },
      corpus: {
        files: files.length,
        lines: files.reduce(
          (total, file) => total + file.contents.split("\n").length - 1,
          0,
        ),
        bytes: files.reduce(
          (total, file) => total + Buffer.byteLength(file.contents, "utf8"),
          0,
        ),
        sha256: sha256Corpus(files),
        inputOrder: "descending project_module indices",
      },
      result: {
        fileCount: result?.files?.length ?? null,
        declarationCount:
          result?.files?.flatMap((file) => file.declarations).length ?? null,
        diagnosticCount: result?.diagnostics?.length ?? null,
        truncated: result?.truncated ?? null,
        unavailable: result?.unavailable ?? null,
      },
      timing: summarizePhases(observations, indexWallMs),
      observations,
    };
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
}

const artifact = await run().catch((error) => ({
  schemaVersion: 1,
  kind: "single-real-index-phase-probe",
  status: "failed",
  errors: [error instanceof Error ? error.stack ?? error.message : String(error)],
  startedAt: new Date().toISOString(),
  completedAt: new Date().toISOString(),
  measurementScope: "One real 500-file/100000-line index invocation; not a 30-sample performance acceptance run.",
}));
const json = `${JSON.stringify(artifact, null, 2)}\n`;
const outputIndex = process.argv.indexOf("--output");
const inlineOutput = process.argv.find((argument) => argument.startsWith("--output="));
const output = outputIndex >= 0
  ? process.argv[outputIndex + 1]
  : inlineOutput?.slice("--output=".length);
if (output) {
  await writeFile(path.resolve(output), json, { encoding: "utf8", flag: "wx" });
}
process.stdout.write(json);
if (artifact.status !== "passed") process.exitCode = 1;
