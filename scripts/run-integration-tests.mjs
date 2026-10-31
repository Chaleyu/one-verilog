import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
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
const veribleDirectory = process.env.HDL_INTEGRATION_VERIBLE_DIR
  ?? join(
    root,
    ".research",
    "tools",
    "verible",
    "verible-v0.0-4298-g085eef05-win64",
  );
assert.ok(
  existsSync(join(veribleDirectory, "verible-verilog-format.exe")),
  "Real Verible formatter not found. Set HDL_INTEGRATION_VERIBLE_DIR.",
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
const userData = join(tempRoot, "user-data");
const extensions = join(tempRoot, "extensions");
const output = join(tempRoot, "result.json");
mkdirSync(workspace);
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
      workspace,
      extraArguments: ["--disable-workspace-trust"],
    })
    : [
      `--extensionDevelopmentPath=${extensionRoot}`,
      `--extensionTestsPath=${extensionTestsPath}`,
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

  const result = spawnSync(codeExecutable, launchArguments, {
    cwd: workspace,
    encoding: "utf8",
    env: {
      ...process.env,
      HDL_INTEGRATION_ROOT: extensionRoot,
      HDL_INTEGRATION_WORKSPACE: workspace,
      HDL_INTEGRATION_OUTPUT: output,
      HDL_INTEGRATION_VERIBLE_DIR: veribleDirectory,
      ...(vsixHost
        ? { HDL_INTEGRATION_EXPECTED_EXTENSION_ROOT: extensionRoot }
        : {}),
    },
    timeout: 120_000,
  });
  const report = existsSync(output)
    ? JSON.parse(readFileSync(output, "utf8"))
    : {
      passed: false,
      error: result.error?.message ?? "Integration host did not produce a result file.",
    };
  const runtimeVerified = result.status === 0 && report.passed === true;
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
    }, null, 2)}\n`,
  );
  if (result.error) throw result.error;
  assert.equal(
    result.status,
    0,
    `${JSON.stringify({ ...report, extensionSource })}\n`
    + `${result.stdout ?? ""}\n${result.stderr ?? ""}`,
  );
  assert.equal(report.passed, true, report.error ?? "Integration checks failed.");
  console.log(`Integration passed in VS Code ${report.vscodeVersion}.`);
} finally {
  vsixHost?.cleanup();
  rmSync(tempRoot, { recursive: true, force: true });
}
