#!/usr/bin/env node

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  access,
  link,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";

export const SCHEMA_VERSION = 2;
export const MINIMUM_SAMPLES = 30;
export const DEFAULT_WARMUPS = 3;
export const FORMAT_1K_BUDGET_MS = 500;
export const FORMAT_10K_BUDGET_MS = 2_000;
export const INDEX_BUDGET_MS = 10_000;
export const INCREMENTAL_INDEX_BUDGET_MS = 1_000;

const scriptPath = fileURLToPath(import.meta.url);
const repositoryRoot = path.resolve(path.dirname(scriptPath), "..");
const require = createRequire(import.meta.url);

const DIST_MODULES = Object.freeze({
  verible: path.join(repositoryRoot, "dist", "format", "VeribleFormatter.js"),
  toolRunner: path.join(repositoryRoot, "dist", "core", "ToolRunner.js"),
  vhdl: path.join(repositoryRoot, "dist", "format", "VhdlFormatter.js"),
  vhdlWorker: path.join(repositoryRoot, "dist", "format", "vhdlWorker.js"),
  index: path.join(
    repositoryRoot,
    "dist",
    "project",
    "VeribleStaticIndexer.js",
  ),
  projectManager: path.join(
    repositoryRoot,
    "dist",
    "project",
    "ProjectManager.js",
  ),
});

const SOURCE_MODULES = Object.freeze({
  verible: path.join(repositoryRoot, "src", "format", "VeribleFormatter.ts"),
  toolRunner: path.join(repositoryRoot, "src", "core", "ToolRunner.ts"),
  vhdl: path.join(repositoryRoot, "src", "format", "VhdlFormatter.ts"),
  vhdlWorker: path.join(repositoryRoot, "src", "format", "vhdlWorker.ts"),
  index: path.join(
    repositoryRoot,
    "src",
    "project",
    "VeribleStaticIndexer.ts",
  ),
  projectManager: path.join(
    repositoryRoot,
    "src",
    "project",
    "ProjectManager.ts",
  ),
});

export function parseArguments(argv) {
  const options = {
    samples: MINIMUM_SAMPLES,
    warmups: DEFAULT_WARMUPS,
    formatTimeoutMs: 30_000,
    indexTimeoutMs: 60_000,
    veribleDirectory: undefined,
    formatExecutable: undefined,
    syntaxExecutable: undefined,
    output: undefined,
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

    switch (name) {
      case "--samples":
        options.samples = positiveInteger(name, value());
        break;
      case "--warmups":
        options.warmups = positiveInteger(name, value());
        break;
      case "--format-timeout-ms":
        options.formatTimeoutMs = positiveInteger(name, value());
        break;
      case "--index-timeout-ms":
        options.indexTimeoutMs = positiveInteger(name, value());
        break;
      case "--verible-directory":
        options.veribleDirectory = path.resolve(value());
        break;
      case "--format-executable":
        options.formatExecutable = path.resolve(value());
        break;
      case "--syntax-executable":
        options.syntaxExecutable = path.resolve(value());
        break;
      case "--output":
        options.output = path.resolve(value());
        break;
      case "--quiet":
        options.quiet = true;
        break;
      case "--help":
        options.help = true;
        break;
      default:
        throw new Error(`Unknown argument: ${argument}`);
    }
  }

  if (options.samples < MINIMUM_SAMPLES) {
    throw new Error(
      `--samples must be at least ${String(MINIMUM_SAMPLES)}; performance claims require real repeated runs.`,
    );
  }
  if (options.warmups < 1) {
    throw new Error("--warmups must be at least 1 so warm-up evidence remains separate.");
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

export function buildVerilogFormatCorpus(lineCount) {
  if (!Number.isSafeInteger(lineCount) || lineCount < 4 || lineCount % 2 !== 0) {
    throw new Error("Verilog corpus line count must be an even integer of at least 4.");
  }
  const pairCount = lineCount - 2;
  const width = Math.max(pairCount - 1, 0);
  const lines = [
    `module perf_${String(lineCount)} (input wire [${String(width)}:0] data_in, output wire [${String(width)}:0] data_out);`,
  ];
  for (let index = 0; index < pairCount; index += 1) {
    lines.push(
      `wire [${String(width)}:0]word_${String(index)};assign word_${String(index)}=data_in;`,
    );
  }
  lines.push("endmodule");
  const text = `${lines.join("\n")}\n`;
  assertLineCount("Verilog format corpus", text, lineCount);
  return text;
}

export function buildVhdlFormatCorpus(lineCount) {
  if (!Number.isSafeInteger(lineCount) || lineCount < 16) {
    throw new Error("VHDL corpus line count must be an integer of at least 16.");
  }
  const signalCount = lineCount - 12;
  const entityName = `perf_${String(lineCount)}`;
  const lines = [
    "library ieee;",
    "use ieee.std_logic_1164.all;",
    `entity ${entityName} is`,
    "port(",
    "clk:in std_logic;",
    "done:out std_logic",
    ");",
    `end entity ${entityName};`,
    `architecture rtl of ${entityName} is`,
  ];
  for (let index = 0; index < signalCount; index += 1) {
    lines.push(`signal s_${String(index)}:integer;`);
  }
  lines.push(
    "begin",
    "done<=clk;",
    "end architecture rtl;",
  );
  const text = `${lines.join("\n")}\n`;
  assertLineCount("VHDL format corpus", text, lineCount);
  return text;
}

function assertLineCount(label, text, expected) {
  const actual = countLines(text);
  if (actual !== expected) {
    throw new Error(`${label} has ${String(actual)} lines; expected ${String(expected)}.`);
  }
}

export function countLines(text) {
  if (text.length === 0) return 0;
  return text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
}

export function hashText(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function percentile(values, fraction) {
  if (values.length === 0) return null;
  if (!(fraction > 0 && fraction <= 1)) {
    throw new Error("Percentile fraction must be in (0, 1].");
  }
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.max(0, Math.ceil(fraction * sorted.length) - 1);
  return roundMilliseconds(sorted[index]);
}

export function summarizeSamples(samples) {
  assertCompleteSamples(samples);
  const durations = samples.map((sample) => sample.durationMs);
  const succeeded = samples.filter((sample) => sample.status === "success");
  const failed = samples.filter((sample) => sample.status === "failure");
  const timedOut = samples.filter((sample) => sample.status === "timeout");
  return {
    attempted: samples.length,
    succeeded: succeeded.length,
    failed: failed.length,
    timedOut: timedOut.length,
    minMs: durations.length === 0 ? null : roundMilliseconds(Math.min(...durations)),
    p50Ms: percentile(durations, 0.5),
    p95Ms: percentile(durations, 0.95),
    maxMs: durations.length === 0 ? null : roundMilliseconds(Math.max(...durations)),
    successfulOnly: {
      minMs: succeeded.length === 0
        ? null
        : roundMilliseconds(Math.min(...succeeded.map((sample) => sample.durationMs))),
      p50Ms: percentile(succeeded.map((sample) => sample.durationMs), 0.5),
      p95Ms: percentile(succeeded.map((sample) => sample.durationMs), 0.95),
      maxMs: succeeded.length === 0
        ? null
        : roundMilliseconds(Math.max(...succeeded.map((sample) => sample.durationMs))),
    },
  };
}

export function evaluateBenchmarkGate({
  warmup,
  measured,
  expectedWarmups,
  expectedSamples,
  budgetMs,
}) {
  const failureReasons = [];
  if (warmup.attempted !== expectedWarmups) {
    failureReasons.push(
      `warm-up sample count ${String(warmup.attempted)} != ${String(expectedWarmups)}`,
    );
  }
  if (warmup.failed > 0) {
    failureReasons.push(`${String(warmup.failed)} warm-up failure(s)`);
  }
  if (warmup.timedOut > 0) {
    failureReasons.push(`${String(warmup.timedOut)} warm-up timeout(s)`);
  }
  if (measured.attempted !== expectedSamples) {
    failureReasons.push(
      `measured sample count ${String(measured.attempted)} != ${String(expectedSamples)}`,
    );
  }
  if (measured.failed > 0) {
    failureReasons.push(`${String(measured.failed)} measured failure(s)`);
  }
  if (measured.timedOut > 0) {
    failureReasons.push(`${String(measured.timedOut)} measured timeout(s)`);
  }

  const p95BelowBudget =
    measured.p95Ms !== null && measured.p95Ms < budgetMs;
  if (measured.p95Ms === null) {
    failureReasons.push("measured P95 is unavailable");
  } else if (!p95BelowBudget) {
    failureReasons.push(
      `measured P95 ${String(measured.p95Ms)} ms is not below ${String(budgetMs)} ms`,
    );
  }

  const allSamplesValid =
    warmup.attempted === expectedWarmups
    && warmup.failed === 0
    && warmup.timedOut === 0
    && measured.attempted === expectedSamples
    && measured.failed === 0
    && measured.timedOut === 0;
  return {
    budgetMs,
    p95BelowBudget,
    allSamplesValid,
    passed: allSamplesValid && p95BelowBudget,
    failureReasons,
  };
}

export function assertCompleteSamples(samples) {
  const indices = samples.map((sample) => sample.index);
  assert.equal(
    new Set(indices).size,
    indices.length,
    "Sample indices must be unique; dropped or duplicated samples invalidate the result.",
  );
  indices.forEach((index, position) => {
    assert.equal(
      index,
      position,
      "Samples must be retained in contiguous index order.",
    );
  });
  for (const sample of samples) {
    assert.ok(
      Number.isFinite(sample.durationMs) && sample.durationMs >= 0,
      `Sample ${String(sample.index)} has an invalid duration.`,
    );
    assert.ok(
      ["success", "failure", "timeout"].includes(sample.status),
      `Sample ${String(sample.index)} has an invalid status.`,
    );
  }
}

function roundMilliseconds(value) {
  return Math.round(value * 1_000) / 1_000;
}

function usage() {
  return [
    "Usage: node scripts/benchmark-performance.mjs [options]",
    "",
    "Options:",
    `  --samples <n>             Measured samples per benchmark (minimum ${String(MINIMUM_SAMPLES)}; default ${String(MINIMUM_SAMPLES)})`,
    `  --warmups <n>             Separate warm-up samples per benchmark (default ${String(DEFAULT_WARMUPS)})`,
    "  --format-timeout-ms <n>   Per formatting call timeout (default 30000)",
    "  --index-timeout-ms <n>    Per full-index timeout (default 60000)",
    "  --verible-directory <p>   Directory containing fixed Verible executables",
    "  --format-executable <p>   Explicit verible-verilog-format executable",
    "  --syntax-executable <p>   Explicit verible-verilog-syntax executable",
    "  --output <p>              Also write the raw JSON artifact to a file",
    "  --quiet                   Do not echo raw JSON when --output is used",
    "  --help                    Show this help",
    "",
    "The script requires built dist/ modules. Run pnpm run compile before it.",
  ].join("\n");
}

function defaultVeribleDirectory() {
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

async function resolveTools(options) {
  const environmentDirectory = process.env.VERIBLE_DIRECTORY
    ? path.resolve(process.env.VERIBLE_DIRECTORY)
    : defaultVeribleDirectory();
  const executableName = process.platform === "win32" ? ".exe" : "";
  const directory = options.veribleDirectory ?? environmentDirectory;
  const formatExecutable = options.formatExecutable
    ?? (process.env.VERIBLE_FORMAT_EXECUTABLE
      ? path.resolve(process.env.VERIBLE_FORMAT_EXECUTABLE)
      : path.join(directory, `verible-verilog-format${executableName}`));
  const syntaxExecutable = options.syntaxExecutable
    ?? (process.env.VERIBLE_SYNTAX_EXECUTABLE
      ? path.resolve(process.env.VERIBLE_SYNTAX_EXECUTABLE)
      : path.join(directory, `verible-verilog-syntax${executableName}`));

  await Promise.all([
    access(formatExecutable),
    access(syntaxExecutable),
    ...Object.values(DIST_MODULES).map((filePath) => access(filePath)),
  ]);
  return {
    directory,
    formatExecutable,
    syntaxExecutable,
  };
}

async function moduleEvidence() {
  const entries = await Promise.all(
    Object.entries(DIST_MODULES).map(async ([name, distPath]) => {
      const sourcePath = SOURCE_MODULES[name];
      return [
        name,
        {
          distPath: relativePath(distPath),
          distSha256: await hashFile(distPath),
          sourcePath: relativePath(sourcePath),
          sourceSha256: await hashFile(sourcePath),
        },
      ];
    }),
  );
  return Object.fromEntries(entries);
}

async function hashFile(filePath) {
  return createHash("sha256").update(await readFile(filePath)).digest("hex");
}

function relativePath(filePath) {
  return path.relative(repositoryRoot, filePath).split(path.sep).join("/");
}

async function captureVersion(executable) {
  const fileSha256 = await hashFile(executable);
  try {
    const stdout = execFileSync(executable, ["--version"], {
      cwd: repositoryRoot,
      encoding: "utf8",
      timeout: 10_000,
      windowsHide: true,
    }).trim();
    return {
      executable: relativePath(executable),
      executableSha256: fileSha256,
      versionOutput: stdout,
      error: null,
    };
  } catch (error) {
    return {
      executable: relativePath(executable),
      executableSha256: fileSha256,
      versionOutput: "",
      error: errorDetails(error),
    };
  }
}

async function collectEnvironment(tools) {
  const [formatTool, syntaxTool, modules, linuxDetails] = await Promise.all([
    captureVersion(tools.formatExecutable),
    captureVersion(tools.syntaxExecutable),
    moduleEvidence(),
    collectLinuxDetails(),
  ]);
  const windowsDetails = process.platform === "win32"
    ? collectWindowsDetails()
    : null;
  const host = linuxDetails?.isWsl
    ? "wsl-native"
    : process.env.CODESPACES
      ? "codespace-native"
      : process.env.VSCODE_REMOTE_NAME
        ? "remote-native"
        : "local-native";
  return {
    capturedAt: new Date().toISOString(),
    host,
    command: [process.execPath, scriptPath, ...process.argv.slice(2)],
    cwd: repositoryRoot,
    process: {
      platform: process.platform,
      architecture: process.arch,
      execPath: process.execPath,
      pid: process.pid,
    },
    os: {
      type: os.type(),
      platform: os.platform(),
      release: os.release(),
      version: os.version(),
      architecture: os.arch(),
      uptimeSeconds: roundMilliseconds(os.uptime()),
      windows: windowsDetails,
      linux: linuxDetails,
    },
    hardware: {
      cpuModel: os.cpus()[0]?.model?.trim() ?? "unknown",
      logicalCpuCount: os.cpus().length,
      availableParallelism: os.availableParallelism?.() ?? os.cpus().length,
      totalMemoryBytes: os.totalmem(),
      freeMemoryBytesAtStart: os.freemem(),
      windowsProcessor: windowsDetails?.processor ?? null,
    },
    runtime: {
      node: process.version,
      v8: process.versions.v8,
      userAgent: process.env.npm_config_user_agent ?? null,
    },
    tools: {
      veribleFormat: formatTool,
      veribleSyntax: syntaxTool,
      vhdlFormatter: await vhdlFormatterEvidence(),
    },
    modules,
    notes: {
      vscodeActivation: "pending acceptance: this process does not measure VS Code activation.",
      remoteHost: host === "remote-native"
        ? "reported from environment; full VS Code Remote Host execution remains pending acceptance"
        : "pending acceptance: VS Code Remote Host was not exercised",
      unmeasuredPlatforms: "macOS, Windows arm64, Linux arm64, and browser/restricted hosts remain unmeasured",
    },
  };
}

async function vhdlFormatterEvidence() {
  const readmePath = path.join(
    repositoryRoot,
    "third_party",
    "vhdl-formatter",
    "README.md",
  );
  const sourcePath = path.join(
    repositoryRoot,
    "third_party",
    "vhdl-formatter",
    "upstream",
    "VHDLFormatter.js",
  );
  const readme = await readFile(readmePath, "utf8");
  return {
    name: "g2384/VHDLFormatter",
    version: readme.match(/VHDLFormatter`\s+([^\s:]+)/)?.[1] ?? "unknown",
    commit: readme.match(/Commit:\s*`([^`]+)`/)?.[1] ?? "unknown",
    source: relativePath(sourcePath),
    sourceSha256: await hashFile(sourcePath),
    execution: "fresh Node worker thread per measured formatting call",
  };
}

function collectWindowsDetails() {
  const script = [
    "$cpu = Get-CimInstance Win32_Processor | Select-Object -First 1;",
    "$os = Get-CimInstance Win32_OperatingSystem;",
    "[pscustomobject]@{",
    "Caption = $os.Caption;",
    "Version = $os.Version;",
    "OSArchitecture = $os.OSArchitecture;",
    "Processor = $cpu.Name;",
    "PhysicalCores = [int]$cpu.NumberOfCores;",
    "LogicalProcessors = [int]$cpu.NumberOfLogicalProcessors",
    "} | ConvertTo-Json -Compress",
  ].join(" ");
  try {
    const raw = execFileSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", script],
      {
        cwd: repositoryRoot,
        encoding: "utf8",
        timeout: 10_000,
        windowsHide: true,
      },
    );
    return JSON.parse(raw.replace(/^\uFEFF/, "").trim());
  } catch (error) {
    return { error: errorDetails(error) };
  }
}

async function collectLinuxDetails() {
  if (process.platform !== "linux") return null;
  const readOptional = async (filePath) => {
    try {
      return (await readFile(filePath, "utf8")).trim();
    } catch {
      return null;
    }
  };
  const [osRelease, procVersion, kernel] = await Promise.all([
    readOptional("/etc/os-release"),
    readOptional("/proc/version"),
    readOptional("/proc/sys/kernel/osrelease"),
  ]);
  return {
    distribution: osRelease,
    procVersion,
    kernel,
    isWsl: /microsoft|wsl/i.test(`${procVersion ?? ""} ${kernel ?? ""}`),
    wslDistroName: process.env.WSL_DISTRO_NAME ?? null,
  };
}

function errorDetails(error) {
  return {
    name: error instanceof Error ? error.name : typeof error,
    message: error instanceof Error ? error.message : String(error),
    code: typeof error?.code === "string" ? error.code : null,
  };
}

async function createCorpora(tempRoot) {
  const verilog1k = buildVerilogFormatCorpus(1_000);
  const verilog10k = buildVerilogFormatCorpus(10_000);
  const vhdl1k = buildVhdlFormatCorpus(1_000);
  const vhdl10k = buildVhdlFormatCorpus(10_000);
  const projectRoot = path.join(tempRoot, "project-500-files");
  await mkdir(projectRoot, { recursive: true });

  const projectFiles = [];
  for (let index = 0; index < 500; index += 1) {
    const fileName = `project_module_${String(index).padStart(4, "0")}.v`;
    const contents = buildVerilogProjectFileContents(index);
    await writeFile(path.join(projectRoot, fileName), contents, "utf8");
    projectFiles.push({
      relativePath: fileName,
      absolutePath: path.join(projectRoot, fileName),
      path: path.join(projectRoot, fileName),
      language: "verilog",
      origin: "scan",
      contents,
    });
  }

  return {
    tempRoot,
    projectFiles,
    entries: [
      corpusEntry(
        "verilog-1000-lines",
        "deterministic unformatted Verilog formatter input",
        [{ relativePath: "perf_1000.sv", contents: verilog1k }],
      ),
      corpusEntry(
        "verilog-10000-lines",
        "deterministic unformatted Verilog formatter input",
        [{ relativePath: "perf_10000.sv", contents: verilog10k }],
      ),
      corpusEntry(
        "vhdl-1000-lines",
        "deterministic unformatted VHDL formatter input",
        [{ relativePath: "perf_1000.vhd", contents: vhdl1k }],
      ),
      corpusEntry(
        "vhdl-10000-lines",
        "deterministic unformatted VHDL formatter input",
        [{ relativePath: "perf_10000.vhd", contents: vhdl10k }],
      ),
      corpusEntry(
        "project-500-files-100000-lines",
        "deterministic 500-file Verilog project; each file has 200 lines",
        projectFiles,
      ),
    ],
  };
}

export function buildVerilogProjectFileContents(fileIndex) {
  const pairCount = 198;
  const width = pairCount - 1;
  const moduleName = `project_module_${String(fileIndex).padStart(4, "0")}`;
  const lines = [
    `module ${moduleName}(input wire [${String(width)}:0]data_in,output wire [${String(width)}:0]data_out);`,
  ];
  for (let index = 0; index < pairCount; index += 1) {
    lines.push(
      `wire [${String(width)}:0]word_${String(index)};assign word_${String(index)}=data_in;`,
    );
  }
  lines.push("endmodule");
  const contents = `${lines.join("\n")}\n`;
  assertLineCount("project file", contents, 200);
  return contents;
}

export function buildIncrementalProjectFileContents(fileIndex, revision) {
  if (!Number.isSafeInteger(revision) || revision < 0) {
    throw new Error("Incremental revision must be a non-negative safe integer.");
  }
  const original = buildVerilogProjectFileContents(fileIndex);
  const originalName = `project_module_${String(fileIndex).padStart(4, "0")}`;
  const revisedName = `${originalName}_rev_${String(revision)}`;
  const replacement = original.replace(
    `module ${originalName}(`,
    `module ${revisedName}(`,
  );
  if (replacement === original) {
    throw new Error("Unable to replace the project module name for an incremental sample.");
  }
  assertLineCount("Incremental project file", replacement, 200);
  return { contents: replacement, originalName, revisedName };
}

export function validateIncrementalSnapshot(snapshot, expected) {
  assert.ok(snapshot && typeof snapshot === "object", "ProjectManager returned no snapshot.");
  assert.equal(snapshot.status, "ready", "Incremental index did not reach ready.");
  assert.ok(
    snapshot.generation > expected.previousGeneration,
    "Incremental index did not advance the project generation.",
  );
  assert.equal(
    snapshot.sources.length,
    expected.expectedSources,
    "Incremental indexing changed the source count.",
  );
  const declarations = snapshot.declarations;
  assert.equal(
    declarations.length,
    expected.expectedDeclarations,
    "Incremental indexing changed the declaration count.",
  );
  assert.ok(
    declarations.some((declaration) => declaration.name === expected.revisedName),
    `Incremental snapshot is missing ${expected.revisedName}.`,
  );
  assert.equal(
    declarations.some((declaration) => declaration.name === expected.originalName),
    false,
    `Incremental snapshot retained stale ${expected.originalName}.`,
  );
  const errorDiagnostics = snapshot.diagnostics.filter(
    (diagnostic) => diagnostic.severity === "error",
  );
  assert.equal(
    errorDiagnostics.length,
    0,
    "Incremental indexing produced error diagnostics.",
  );
  return {
    generation: snapshot.generation,
    sources: snapshot.sources.length,
    declarations: declarations.length,
    revisedModule: expected.revisedName,
    outputSha256: hashText(
      declarations
        .map((declaration) => declaration.name)
        .sort()
        .join("\n"),
    ),
  };
}

function corpusEntry(id, description, files) {
  const manifest = [...files]
    .sort((left, right) => (
      left.relativePath < right.relativePath
        ? -1
        : left.relativePath > right.relativePath
          ? 1
          : 0
    ))
    .map((file) => {
      const sha256 = hashText(file.contents);
      return `${file.relativePath}\0${String(Buffer.byteLength(file.contents))}\0${sha256}\n`;
    })
    .join("");
  return {
    id,
    description,
    eol: "LF",
    encoding: "utf8",
    files: files.length,
    lines: files.reduce((total, file) => total + countLines(file.contents), 0),
    bytes: files.reduce(
      (total, file) => total + Buffer.byteLength(file.contents),
      0,
    ),
    sha256: hashText(manifest),
    hashScope: "sorted relative file paths plus NUL, byte length, per-file SHA-256",
  };
}

async function runMeasuredSamples({
  operation,
  validate,
  samples,
  warmups,
  timeoutMs,
  progressLabel,
  quiet,
}) {
  const warmupSamples = [];
  const measuredSamples = [];
  const total = warmups + samples;

  for (let index = 0; index < total; index += 1) {
    const target = index < warmups ? warmupSamples : measuredSamples;
    const targetIndex = index < warmups ? index : index - warmups;
    const sample = await runTimedSample(operation, validate, timeoutMs, targetIndex);
    target.push(sample);
    if (!quiet) {
      process.stderr.write(
        `[benchmark] ${new Date().toISOString()} ${progressLabel}: ${String(target.length)}/${String(index < warmups ? warmups : samples)} ${index < warmups ? "warm-up" : "measured"}; ${sample.status}; ${String(sample.durationMs)} ms\n`,
      );
    }
  }
  assertCompleteSamples(warmupSamples);
  assertCompleteSamples(measuredSamples);
  return { warmupSamples, measuredSamples };
}

async function runTimedSample(operation, validate, timeoutMs, index) {
  const controller = new AbortController();
  const watchdog = setTimeout(() => {
    controller.abort(new Error("Outer benchmark timeout."));
  }, timeoutMs + 1_000);
  watchdog.unref();
  const startedAt = performance.now();
  try {
    const result = await operation(controller.signal);
    const durationMs = roundMilliseconds(performance.now() - startedAt);
    const evidence = validate(result);
    return {
      index,
      status: "success",
      durationMs,
      error: null,
      ...evidence,
    };
  } catch (error) {
    const code = typeof error?.code === "string" ? error.code : null;
    const timedOut = controller.signal.aborted || code === "timeout";
    return {
      index,
      status: timedOut ? "timeout" : "failure",
      durationMs: roundMilliseconds(performance.now() - startedAt),
      error: {
        ...errorDetails(error),
        stack: error instanceof Error ? error.stack ?? null : null,
      },
      outputBytes: null,
      outputLines: null,
      outputSha256: null,
    };
  } finally {
    clearTimeout(watchdog);
  }
}

function formatValidation(expectedName) {
  return (formatted) => {
    assert.equal(typeof formatted, "string", "Formatter result must be a string.");
    assert.ok(formatted.trim().length > 0, "Formatter output must not be empty.");
    assert.match(formatted, new RegExp(`\\b${expectedName}\\b`), "Formatter output lost the benchmark design name.");
    return {
      outputBytes: Buffer.byteLength(formatted, "utf8"),
      outputLines: countLines(formatted),
      outputSha256: hashText(formatted),
    };
  };
}

function indexValidation(corpus) {
  return (result) => validateIndexResult(result, corpus);
}

export function validateIndexResult(result, corpus) {
  assert.ok(result && typeof result === "object", "Indexer returned no result.");
  assert.ok(
    Number.isSafeInteger(corpus.files) && corpus.files >= 0,
    "Index corpus metadata must report its expected file count.",
  );
  assert.ok(Array.isArray(result.files), "Indexer result has no files array.");
  assert.ok(
    Array.isArray(result.diagnostics),
    "Indexer result has no diagnostics array.",
  );
  assert.equal(result.unavailable, undefined, "Indexer reported an unavailable backend.");
  assert.equal(result.truncated, false, "Indexer output was truncated.");
  assert.equal(
    result.files.length,
    corpus.files,
    `Indexer dropped project files (${String(result.files.length)} != ${String(corpus.files)}).`,
  );
  for (const file of result.files) {
    assert.ok(
      Array.isArray(file.declarations),
      `Indexed file ${String(file.filePath)} has no declarations array.`,
    );
  }
  const declarations = result.files.flatMap((file) => file.declarations);
  assert.equal(
    declarations.length,
    corpus.files,
    `Indexer dropped module declarations (${String(declarations.length)} != ${String(corpus.files)}).`,
  );
  assert.equal(
    result.diagnostics.filter((item) => item.severity === "error").length,
    0,
    "Indexer produced error diagnostics.",
  );
  const digestInput = result.files
    .map((file) => {
      const names = file.declarations.map((declaration) => declaration.name).join(",");
      return `${path.basename(file.filePath)}\0${file.language}\0${names}\n`;
    })
    .join("");
  return {
    outputBytes: corpus.bytes,
    outputLines: corpus.lines,
    outputSha256: hashText(digestInput),
    resultFiles: result.files.length,
    resultDeclarations: declarations.length,
    resultDiagnostics: result.diagnostics.length,
  };
}

async function runAll(options) {
  const tools = await resolveTools(options);
  const environment = await collectEnvironment(tools);
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "one-verilog-performance-"));
  const startedAt = new Date().toISOString();
  try {
    const corpora = await createCorpora(tempRoot);
    const corpusById = Object.fromEntries(
      corpora.entries.map((corpus) => [corpus.id, corpus]),
    );
    const projectRoot = path.join(tempRoot, "project-500-files");
    const verilog1k = buildVerilogFormatCorpus(1_000);
    const verilog10k = buildVerilogFormatCorpus(10_000);
    const vhdl1k = buildVhdlFormatCorpus(1_000);
    const vhdl10k = buildVhdlFormatCorpus(10_000);

    const { formatVerible } = require(DIST_MODULES.verible);
    const { ToolRunner } = require(DIST_MODULES.toolRunner);
    const { formatVhdl } = require(DIST_MODULES.vhdl);
    const { VeribleStaticIndexer } = require(DIST_MODULES.index);
    const { ProjectManager } = require(DIST_MODULES.projectManager);
    const runner = new ToolRunner();
    const benchmarks = [];
    let incrementalManager;
    let incrementalSetup;
    try {
      benchmarks.push(await benchmarkRecord({
        id: "verible-format-1k",
        operationName: "formatVerible",
        corpus: corpusById["verilog-1000-lines"],
        budgetMs: FORMAT_1K_BUDGET_MS,
        timeoutMs: options.formatTimeoutMs,
        options,
        operation: (signal) => formatVerible(
          runner,
          tools.formatExecutable,
          verilog1k,
          {
            fileName: "perf_1000.sv",
            workingDirectory: tempRoot,
            tabSize: 2,
            insertSpaces: true,
            timeoutMs: options.formatTimeoutMs,
            signal,
          },
        ),
        validate: formatValidation("perf_1000"),
      }));
      benchmarks.push(await benchmarkRecord({
        id: "verible-format-10k",
        operationName: "formatVerible",
        corpus: corpusById["verilog-10000-lines"],
        budgetMs: FORMAT_10K_BUDGET_MS,
        timeoutMs: options.formatTimeoutMs,
        options,
        operation: (signal) => formatVerible(
          runner,
          tools.formatExecutable,
          verilog10k,
          {
            fileName: "perf_10000.sv",
            workingDirectory: tempRoot,
            tabSize: 2,
            insertSpaces: true,
            timeoutMs: options.formatTimeoutMs,
            signal,
          },
        ),
        validate: formatValidation("perf_10000"),
      }));
      benchmarks.push(await benchmarkRecord({
        id: "vhdl-worker-format-1k",
        operationName: "formatVhdl",
        corpus: corpusById["vhdl-1000-lines"],
        budgetMs: FORMAT_1K_BUDGET_MS,
        timeoutMs: options.formatTimeoutMs,
        options,
        operation: (signal) => formatVhdl(vhdl1k, {
          tabSize: 2,
          insertSpaces: true,
          timeoutMs: options.formatTimeoutMs,
          signal,
        }),
        validate: formatValidation("perf_1000"),
      }));
      benchmarks.push(await benchmarkRecord({
        id: "vhdl-worker-format-10k",
        operationName: "formatVhdl",
        corpus: corpusById["vhdl-10000-lines"],
        budgetMs: FORMAT_10K_BUDGET_MS,
        timeoutMs: options.formatTimeoutMs,
        options,
        operation: (signal) => formatVhdl(vhdl10k, {
          tabSize: 2,
          insertSpaces: true,
          timeoutMs: options.formatTimeoutMs,
          signal,
        }),
        validate: formatValidation("perf_10000"),
      }));
      benchmarks.push(await benchmarkRecord({
        id: "project-index-500-files-100k",
        operationName: "VeribleStaticIndexer.indexFiles",
        corpus: corpusById["project-500-files-100000-lines"],
        budgetMs: INDEX_BUDGET_MS,
        timeoutMs: options.indexTimeoutMs,
        options,
        operation: async (signal) => {
          const indexer = new VeribleStaticIndexer();
          try {
            return await indexer.indexFiles(corpora.projectFiles, {
              root: projectRoot,
              explicitVeribleDirectory: path.dirname(tools.syntaxExecutable),
              timeoutMs: options.indexTimeoutMs,
              signal,
              nativeToolsAllowed: true,
            });
          } finally {
            indexer.dispose();
          }
        },
        validate: indexValidation(corpusById["project-500-files-100000-lines"]),
      }));
      incrementalManager = new ProjectManager({
        root: projectRoot,
        configuration: async () => ({
          root: projectRoot,
          compilerFilelists: [],
          vhdlLibraries: [],
          diagnostics: [],
        }),
        exclude: () => [],
        explicitVeribleDirectory: () => path.dirname(tools.syntaxExecutable),
        timeoutMs: () => options.indexTimeoutMs,
        nativeToolsAllowed: () => true,
        indexer: new VeribleStaticIndexer(),
        getTopDeclarationId: () => undefined,
        maxFiles: 10_000,
      });
      const incrementalSetupStartedAt = performance.now();
      await incrementalManager.refresh("performance incremental setup");
      const initialSnapshot = incrementalManager.snapshot();
      if (
        initialSnapshot.status !== "ready"
        || initialSnapshot.sources.length !== 500
        || initialSnapshot.declarations.length !== 500
      ) {
        throw new Error(
          `Incremental benchmark setup failed: status=${initialSnapshot.status}, sources=${String(initialSnapshot.sources.length)}, declarations=${String(initialSnapshot.declarations.length)}.`,
        );
      }
      incrementalSetup = {
        purpose: "initial full index; excluded from incremental sample statistics",
        durationMs: roundMilliseconds(performance.now() - incrementalSetupStartedAt),
        status: initialSnapshot.status,
        generation: initialSnapshot.generation,
        sources: initialSnapshot.sources.length,
        declarations: initialSnapshot.declarations.length,
        diagnostics: initialSnapshot.diagnostics.length,
      };
      let incrementalRevision = 0;
      benchmarks.push(await benchmarkRecord({
        id: "project-incremental-change-500-files-100k",
        operationName: "ProjectManager.applyChange",
        corpus: corpusById["project-500-files-100000-lines"],
        budgetMs: INCREMENTAL_INDEX_BUDGET_MS,
        timeoutMs: options.indexTimeoutMs,
        options,
        operation: async (signal) => {
          signal.throwIfAborted();
          const revision = incrementalRevision;
          incrementalRevision += 1;
          const fileIndex = (revision * 37) % corpora.projectFiles.length;
          const file = corpora.projectFiles[fileIndex];
          const previousGeneration = incrementalManager.snapshot().generation;
          const changed = buildIncrementalProjectFileContents(fileIndex, revision);
          await writeFile(file.path, changed.contents, "utf8");
          await incrementalManager.applyChange({
            kind: "change",
            filePath: file.path,
          });
          signal.throwIfAborted();
          return {
            snapshot: incrementalManager.snapshot(),
            previousGeneration,
            originalName: changed.originalName,
            revisedName: changed.revisedName,
          };
        },
        validate: (result) => validateIncrementalSnapshot(result.snapshot, {
          previousGeneration: result.previousGeneration,
          expectedSources: 500,
          expectedDeclarations: 500,
          originalName: result.originalName,
          revisedName: result.revisedName,
        }),
      }));
    } finally {
      incrementalManager?.dispose();
      runner.dispose();
    }

    const completedAt = new Date().toISOString();
    const passed = benchmarks.every((benchmark) => benchmark.gate.passed);
    return {
      schemaVersion: SCHEMA_VERSION,
      status: passed ? "passed" : "failed",
      startedAt,
      completedAt,
      durationMs: roundMilliseconds(
        new Date(completedAt).getTime() - new Date(startedAt).getTime(),
      ),
      evidencePolicy: {
        samplesPerBenchmark: options.samples,
        separateWarmupSamples: options.warmups,
        failuresRetained: true,
        emptyOutputRejected: true,
        mockTools: false,
        incrementalInitialFullIndexExcludedFromSamples: true,
        incrementalSampleIncludesSourceWriteAndReadySnapshot: true,
        temporaryCorporaRemovedAfterRun: true,
      },
      environment,
      incrementalSetup,
      corpora: corpora.entries,
      benchmarks,
    };
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
}

async function benchmarkRecord({
  id,
  operationName,
  corpus,
  budgetMs,
  timeoutMs,
  options,
  operation,
  validate,
}) {
  if (!options.quiet) {
    process.stderr.write(`[benchmark] starting ${id}\n`);
  }
  const { warmupSamples, measuredSamples } = await runMeasuredSamples({
    operation,
    validate,
    samples: options.samples,
    warmups: options.warmups,
    timeoutMs,
    progressLabel: id,
    quiet: options.quiet,
  });
  const warmup = summarizeSamples(warmupSamples);
  const measured = summarizeSamples(measuredSamples);
  const gate = evaluateBenchmarkGate({
    warmup,
    measured,
    expectedWarmups: options.warmups,
    expectedSamples: options.samples,
    budgetMs,
  });
  return {
    id,
    operation: operationName,
    corpusId: corpus.id,
    corpus,
    timeoutMs,
    gate,
    warmup: {
      samples: warmupSamples,
      summary: warmup,
    },
    measured: {
      samples: measuredSamples,
      summary: measured,
    },
  };
}

export async function writeJson(filePath, value, hooks = {}) {
  await mkdir(path.dirname(filePath), { recursive: true });
  const temporaryPath =
    `${filePath}.${String(process.pid)}.${randomUUID()}.tmp`;
  try {
    await writeFile(
      temporaryPath,
      `${JSON.stringify(value, null, 2)}\n`,
      { encoding: "utf8", flag: "wx" },
    );
    await hooks.beforeCommit?.({ filePath, temporaryPath });
    // link(2)/CreateHardLink is atomic and fails with EEXIST. Unlike rename, it
    // cannot replace a target created after the CLI's early availability check.
    await link(temporaryPath, filePath);
  } finally {
    try {
      await unlink(temporaryPath);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }
}

export async function assertOutputPathAvailable(filePath) {
  try {
    await access(filePath);
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw error;
  }
  throw new Error(
    `Refusing to overwrite existing result artifact: ${filePath}. Use a new file name.`,
  );
}

async function main(argv) {
  const options = parseArguments(argv);
  if (options.help) {
    process.stdout.write(`${usage()}\n`);
    return;
  }
  if (options.output) {
    await assertOutputPathAvailable(options.output);
  }
  const result = await runAll(options);
  const json = `${JSON.stringify(result, null, 2)}\n`;
  if (options.output) {
    await writeJson(options.output, result);
  }
  if (!options.quiet || !options.output) {
    process.stdout.write(json);
  }
  if (result.status !== "passed") {
    process.exitCode = 1;
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(
      `Performance benchmark failed before producing a result artifact.\n${error instanceof Error ? error.stack ?? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  });
}
