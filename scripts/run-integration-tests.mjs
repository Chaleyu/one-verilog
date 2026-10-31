import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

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
const candidates = [
  process.env.VSCODE_EXECUTABLE,
  "D:\\Programs\\VS Code\\Code.exe",
  "C:\\Program Files\\Microsoft VS Code\\Code.exe",
].filter(Boolean);
const codeExecutable = candidates.find((candidate) => existsSync(candidate));
assert.ok(
  codeExecutable,
  "VS Code Code.exe not found. Set VSCODE_EXECUTABLE to the executable path.",
);

const tempRoot = mkdtempSync(join(tmpdir(), "one-verilog-integration-"));
const workspace = join(tempRoot, "workspace");
const userData = join(tempRoot, "user-data");
const extensions = join(tempRoot, "extensions");
const output = join(tempRoot, "result.json");
const { mkdirSync } = await import("node:fs");
mkdirSync(workspace, { recursive: true });
const vsixPath = process.argv.find((argument) =>
  argument.startsWith("--vsix="))?.slice("--vsix=".length);
let extensionRoot = root;
if (vsixPath) {
  const codeRoot = dirname(codeExecutable);
  const cli = [
    codeRoot,
    ...readdirSync(codeRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(codeRoot, entry.name)),
  ]
    .map((candidate) => join(candidate, "resources/app/out/cli.js"))
    .find(existsSync);
  assert.ok(cli, "VS Code CLI entry point required for isolated VSIX install");
  const install = spawnSync(codeExecutable, [
    cli,
    "--extensions-dir",
    extensions,
    "--user-data-dir",
    userData,
    "--install-extension",
    vsixPath,
    "--force",
  ], {
    encoding: "utf8",
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    timeout: 60_000,
  });
  assert.equal(install.status, 0, `${install.stdout}\n${install.stderr}`);
  const installed = readdirSync(extensions).find((entry) =>
    entry.startsWith("local.one-verilog-"));
  assert.ok(installed, "Installed one-verilog extension directory not found");
  extensionRoot = join(extensions, installed);
}

const args = [
  `--extensionDevelopmentPath=${extensionRoot}`,
  `--extensionTestsPath=${join(root, "test", "integration", "index.cjs")}`,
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

try {
  const result = spawnSync(codeExecutable, args, {
    cwd: workspace,
    encoding: "utf8",
    env: {
      ...process.env,
      HDL_INTEGRATION_ROOT: extensionRoot,
      HDL_INTEGRATION_WORKSPACE: workspace,
      HDL_INTEGRATION_OUTPUT: output,
      HDL_INTEGRATION_VERIBLE_DIR: veribleDirectory,
    },
    timeout: 120_000,
  });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    const hostReport = existsSync(output)
      ? readFileSync(output, "utf8")
      : "<no host report>";
    throw new Error(
      `VS Code integration host failed with exit code ${String(result.status)}.\n`
      + `${result.stdout ?? ""}\n${result.stderr ?? ""}\nHost report:\n${hostReport}`,
    );
  }
  assert.ok(existsSync(output), "Integration host did not produce a result file.");
  const report = JSON.parse(readFileSync(output, "utf8"));
  assert.equal(report.passed, true, report.error ?? "Integration checks failed.");
  mkdirSync(join(root, ".research"), { recursive: true });
  writeFileSync(
    join(
      root,
      ".research",
      vsixPath ? "m4-integration-installed-result.json" : "m4-integration-host-result.json",
    ),
    JSON.stringify({
      ...report,
      extensionId: "local.one-verilog",
      installedFrom: vsixPath,
    }, null, 2),
  );
  console.log(`Integration passed in VS Code ${report.vscodeVersion}.`);
} finally {
  rmSync(tempRoot, { recursive: true, force: true });
}
