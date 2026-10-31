import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  createInstalledVsixHost,
  findVsCodeExecutable,
  parseVsixOption,
} from "./vscode-host-vsix.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

function preserveFailureEvidence({
  logs,
  checkpoint,
  result,
  report,
  parseError,
  installed,
}) {
  mkdirSync(join(root, ".research"), { recursive: true });
  const evidenceRoot = mkdtempSync(join(
    root,
    ".research",
    installed
      ? "m4-integration-installed-failure-"
      : "m4-integration-host-failure-",
  ));
  const preservedLogs = join(evidenceRoot, "logs");
  let logsCopyError = null;
  try {
    cpSync(logs, preservedLogs, {
      recursive: true,
      force: false,
      errorOnExist: true,
    });
  } catch (error) {
    logsCopyError = error instanceof Error
      ? { name: error.name, message: error.message, stack: error.stack }
      : { message: String(error) };
  }
  let checkpointCopyError = null;
  let checkpointPresent = false;
  if (existsSync(checkpoint)) {
    checkpointPresent = true;
    try {
      cpSync(checkpoint, join(evidenceRoot, "checkpoint.jsonl"), {
        force: false,
        errorOnExist: true,
      });
    } catch (error) {
      checkpointCopyError = error instanceof Error
        ? { name: error.name, message: error.message, stack: error.stack }
        : { message: String(error) };
    }
  }
  const hostProcess = {
    status: result.status,
    signal: result.signal,
    pid: result.pid ?? null,
    error: result.error instanceof Error
      ? {
        name: result.error.name,
        message: result.error.message,
        stack: result.error.stack,
      }
      : null,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    resultFile: existsSync(output)
      ? { present: true, parseError }
      : { present: false, parseError },
    report,
  };
  writeFileSync(
    join(evidenceRoot, "host-process.json"),
    `${JSON.stringify(hostProcess, null, 2)}\n`,
  );
  return {
    evidenceRoot,
    preservedLogs,
    checkpoint: {
      present: checkpointPresent,
      path: join(evidenceRoot, "checkpoint.jsonl"),
      copyError: checkpointCopyError,
    },
    requestedLogsPath: logs,
    logsCopyError,
    hostProcess: {
      status: result.status,
      signal: result.signal,
      pid: result.pid ?? null,
      error: hostProcess.error,
      stdoutBytes: Buffer.byteLength(hostProcess.stdout, "utf8"),
      stderrBytes: Buffer.byteLength(hostProcess.stderr, "utf8"),
      resultFilePresent: hostProcess.resultFile.present,
      parseError,
    },
  };
}

const veribleDirectory = process.env.HDL_INTEGRATION_VERIBLE_DIR
  ?? join(
    root,
    ".research",
    "tools",
    "verible",
    "verible-v0.0-4298-g085eef05-win64",
  );
const executableSuffix = process.platform === "win32" ? ".exe" : "";
const veribleFormatter = join(
  veribleDirectory,
  `verible-verilog-format${executableSuffix}`,
);
assert.ok(
  existsSync(veribleFormatter),
  `Real Verible formatter not found: ${veribleFormatter}. Set HDL_INTEGRATION_VERIBLE_DIR.`,
);

const codeExecutable = findVsCodeExecutable();
const vsixPath = parseVsixOption(
  process.argv.slice(2),
  "HDL_INTEGRATION_VSIX",
);
const packageManifest = JSON.parse(
  readFileSync(join(root, "package.json"), "utf8"),
);

const tempRoot = mkdtempSync(join(tmpdir(), "one-verilog-integration-"));
const workspace = join(tempRoot, "workspace");
const workspaceFile = join(tempRoot, "integration.code-workspace");
const userData = join(tempRoot, "user-data");
const extensions = join(tempRoot, "extensions");
const output = join(tempRoot, "result.json");
const logs = join(tempRoot, "logs");
const checkpoint = join(tempRoot, "checkpoint.jsonl");
mkdirSync(workspace);
mkdirSync(logs);
writeFileSync(
  workspaceFile,
  `${JSON.stringify({
    folders: [
      {
        path: "./workspace",
        name: "workspace",
      },
    ],
    settings: {
      "files.enableTrash": false,
    },
  }, null, 2)}\n`,
);
if (!vsixPath) {
  mkdirSync(userData);
  mkdirSync(extensions);
}

let vsixHost;
try {
  if (vsixPath) {
    vsixHost = createInstalledVsixHost({
      vsixPath,
      manifest: packageManifest,
      expectedSha256: process.env.HDL_INTEGRATION_VSIX_SHA256,
      codeExecutable,
      temporaryPrefix: "one-verilog-integration-vsix-",
    });
  }
  const extensionRoot = vsixHost?.extensionRoot ?? root;
  const extensionTestsPath = join(root, "test", "integration", "index.cjs");
  const launchArguments = vsixHost
    ? vsixHost.launchArguments({
      extensionTestsPath,
      workspace: workspaceFile,
      extraArguments: [
        "--disable-workspace-trust",
        `--logsPath=${logs}`,
      ],
    })
    : [
      `--extensionDevelopmentPath=${extensionRoot}`,
      `--extensionTestsPath=${extensionTestsPath}`,
      `--user-data-dir=${userData}`,
      `--extensions-dir=${extensions}`,
      "--disable-extensions",
      "--disable-gpu",
      "--disable-workspace-trust",
      `--logsPath=${logs}`,
      "--skip-welcome",
      "--skip-release-notes",
      "--new-window",
      "--wait",
      workspaceFile,
    ];

  const result = spawnSync(codeExecutable, launchArguments, {
    cwd: workspace,
    encoding: "utf8",
    env: {
      ...process.env,
      HDL_INTEGRATION_ROOT: extensionRoot,
      HDL_INTEGRATION_WORKSPACE: workspace,
      HDL_INTEGRATION_WORKSPACE_FILE: workspaceFile,
      HDL_INTEGRATION_OUTPUT: output,
      HDL_INTEGRATION_CHECKPOINT: checkpoint,
      HDL_INTEGRATION_VERIBLE_DIR: veribleDirectory,
      ...(vsixHost
        ? { HDL_INTEGRATION_EXPECTED_EXTENSION_ROOT: extensionRoot }
        : {}),
    },
    timeout: 120_000,
  });
  let report;
  let parseError;
  if (existsSync(output)) {
    try {
      report = JSON.parse(readFileSync(output, "utf8"));
    } catch (error) {
      parseError = error instanceof Error ? error.message : String(error);
      report = {
        passed: false,
        error: `Integration result JSON is invalid: ${parseError}`,
      };
    }
  } else {
    report = {
      passed: false,
      error: result.error?.message ?? "Integration host did not produce a result file.",
    };
  }
  const runtimeVerified = result.status === 0 && report.passed === true;
  const failed = result.error !== undefined
    || result.status !== 0
    || report.passed !== true;
  const diagnostics = failed
    ? preserveFailureEvidence({
      logs,
      checkpoint,
      result,
      report,
      parseError,
      installed: vsixHost !== undefined,
    })
    : undefined;
  const extensionSource = vsixHost
    ? {
      kind: "installed-vsix",
      extensionRoot,
      version: vsixHost.version,
      sourceVsixPath: vsixHost.sourceVsixPath,
      pinnedVsixPath: vsixHost.pinnedVsixPath,
      sha256: vsixHost.sha256,
      extensionPathVerified: runtimeVerified,
      extensionUriVerified: runtimeVerified,
      nodeModulesAbsent: true,
    }
    : {
      kind: "repository-development",
      extensionRoot,
    };
  mkdirSync(join(root, ".research"), { recursive: true });
  writeFileSync(
    join(
      root,
      ".research",
      vsixHost
        ? "m4-integration-installed-result.json"
        : "m4-integration-host-result.json",
    ),
    `${JSON.stringify({
      ...report,
      extensionId: "local.one-verilog",
      installedFrom: vsixHost?.sourceVsixPath,
      extensionSource,
      diagnostics,
    }, null, 2)}\n`,
  );
  if (result.error) throw result.error;
  assert.equal(
    result.status,
    0,
    `${JSON.stringify({ ...report, extensionSource, diagnostics })}\n`
    + `${result.stdout ?? ""}\n${result.stderr ?? ""}`,
  );
  assert.equal(report.passed, true, report.error ?? "Integration checks failed.");
  console.log(`Integration passed in VS Code ${report.vscodeVersion}.`);
} finally {
  vsixHost?.cleanup();
  rmSync(tempRoot, { recursive: true, force: true });
}
