import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, cpSync, writeFileSync, readFileSync, rmSync, readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const verible = process.env.HDL_INTEGRATION_VERIBLE_DIR ?? join(root, ".research/tools/verible/verible-v0.0-4298-g085eef05-win64");
const vhdl = process.env.VHDL_LS_EXECUTABLE ?? join(root, ".research/tools/vhdl-ls/vhdl_ls-x86_64-pc-windows-msvc/bin/vhdl_ls.exe");
const code = process.env.VSCODE_EXECUTABLE ?? "D:/Programs/VS Code/Code.exe";
for (const file of [join(verible, "verible-verilog-ls.exe"), vhdl, code]) assert.ok(existsSync(file), `Real tool required: ${file}`);
const directory = mkdtempSync(join(tmpdir(), "hdl-lsp-host-"));
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const restricted = process.argv.includes("--restricted");
const vsixPath = process.argv.find((argument) => argument.startsWith("--vsix="))?.slice("--vsix=".length)
  ?? process.env.HDL_LSP_VSIX;
const output = join(directory, "result.json");
let extensionRoot = root;
if (vsixPath) {
  const codeRoot = dirname(code);
  const cli = [codeRoot, ...readdirSync(codeRoot, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => join(codeRoot, entry.name))]
    .map((candidate) => join(candidate, "resources/app/out/cli.js")).find(existsSync);
  assert.ok(cli, "VS Code CLI entry point required for isolated VSIX install");
  const install = spawnSync(code, [cli, "--extensions-dir", join(directory, "extensions"), "--user-data-dir", join(directory, "user"), "--install-extension", vsixPath, "--force"], {
    encoding: "utf8", env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, timeout: 60000,
  });
  assert.equal(install.status, 0, `${install.stdout}\n${install.stderr}`);
  const installed = readdirSync(join(directory, "extensions")).find((entry) =>
    entry.startsWith(`${manifest.publisher}.${manifest.name}-`));
  assert.ok(installed, "VSIX installation directory not found");
  extensionRoot = join(directory, "extensions", installed);
  assert.equal(existsSync(join(extensionRoot, "node_modules")), false, "Installed VSIX must not rely on node_modules");
}
const folders = ["sv-a", "sv-b", "vhdl-a", "vhdl-b"];
for (const folder of folders) {
  cpSync(join(root, "test/fixtures/lsp", folder.startsWith("sv") ? "sv" : "vhdl"), join(directory, folder), { recursive: true });
}
const workspace = join(directory, "multi.code-workspace");
if (restricted) {
  mkdirSync(join(directory, "user/User"), { recursive: true });
  writeFileSync(join(directory, "user/User/settings.json"), JSON.stringify({
    "security.workspace.trust.enabled": true,
    "security.workspace.trust.startupPrompt": "never",
    "security.workspace.trust.banner": "never",
  }));
}
writeFileSync(workspace, JSON.stringify({ folders: folders.map((name) => ({ path: name })), settings: {
  "hdlToolkit.verible.path": verible, "hdlToolkit.vhdlLs.path": vhdl,
  "hdlToolkit.languageServices.enabled": true,
} }));
mkdirSync(join(root, ".research"), { recursive: true });
try {
  const result = spawnSync(code, [
    `--extensionDevelopmentPath=${extensionRoot}`, `--extensionTestsPath=${join(root, restricted ? "test/lsp/restricted.cjs" : "test/lsp/index.cjs")}`,
    `--user-data-dir=${join(directory, "user")}`, `--extensions-dir=${join(directory, "extensions")}`,
    "--disable-extensions", "--disable-gpu", ...(restricted ? [] : ["--disable-workspace-trust"]), "--skip-welcome", "--skip-release-notes", "--new-window", "--wait", workspace,
  ], { cwd: directory, env: { ...process.env, HDL_LSP_ROOT: root, HDL_LSP_EXTENSION_ROOT: extensionRoot, HDL_LSP_WORKSPACE: directory, HDL_LSP_OUTPUT: output }, encoding: "utf8", timeout: 180_000 });
  const report = existsSync(output) ? JSON.parse(readFileSync(output, "utf8")) : { passed: false, error: result.error?.message ?? "No host result" };
  const evidence = restricted ? "m3-lsp-restricted-result.json" : vsixPath ? "m3-lsp-installed-result.json" : "m3-lsp-host-result.json";
  writeFileSync(join(root, ".research", evidence), JSON.stringify(report, null, 2));
  assert.equal(result.status, 0, `${JSON.stringify(report)}\n${result.stderr?.slice(-4000)}`);
  assert.equal(report.passed, true, report.error);
  console.log(`Real LSP host checks passed in VS Code ${report.vscodeVersion}: ${report.checks.join(", ")}`);
} finally {
  if (process.env.HDL_LSP_KEEP_OUTPUT) console.log(`LSP host evidence: ${directory}`);
  else rmSync(directory, { recursive: true, force: true });
}
