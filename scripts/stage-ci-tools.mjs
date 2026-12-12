import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { ToolInstaller } from "../dist/tools/installer.js";
import { checkArchive, embeddedRoot, manifestPath, pkg, platformTools, releaseName } from "./embedded-tools.mjs";

const target = process.argv[2];
const { GITHUB_ACTIONS, GITHUB_ENV, GITHUB_REF_TYPE, GITHUB_REF_NAME, RUNNER_TEMP } = process.env;
assert.ok(GITHUB_ACTIONS === "true" && GITHUB_ENV && RUNNER_TEMP, "Staging requires GitHub Actions");
assert.equal(target, process.platform + "-" + process.arch);
const vsix = releaseName(target, GITHUB_REF_TYPE === "tag" ? GITHUB_REF_NAME : undefined);
const tools = platformTools(target);
const installer = new ToolInstaller({ manifestPath, storageRoot: join(RUNNER_TEMP, "verified-native-tools") });
const binaries = new Map();

function download(tool, archivePath) {
  mkdirSync(dirname(archivePath), { recursive: true });
  execFileSync(process.platform === "win32" ? "curl.exe" : "curl", [
    "--fail", "--silent", "--show-error", "--location", "--proto", "=https",
    "--retry", "3", "--max-time", "180", "--output", archivePath, tool.source,
  ], { stdio: "inherit" });
  checkArchive(tool, readFileSync(archivePath));
}

for (const tool of tools) {
  assert.equal(tool.platformKey, installer.platformKey);
  const archivePath = join(embeddedRoot, tool.archive);
  download(tool, archivePath);
  const { installed } = await installer.install(tool.id, { archivePath, offline: true });
  assert.equal(installed.assetSha256, tool.sha256);
  for (const entry of installed.executables) binaries.set(entry.name.replace(/\.exe$/i, ""), entry.path);
}
writeFileSync(join(embeddedRoot, "provenance.json"), JSON.stringify({ version: 1, tools }, null, 2) + "\n");

// Archive tests read both formats on every host. Keep test inputs outside the VSIX.
const fixtures = resolve(".research/tools");
mkdirSync(fixtures, { recursive: true });
for (const [platform, filename] of [["win32-x64", "verible-win64.zip"], ["linux-x64", "verible-linux-x64.tar.gz"]]) {
  const verible = platformTools(platform).find(tool => tool.id === "verible");
  const destination = join(fixtures, filename);
  if (platform === target) copyFileSync(join(embeddedRoot, verible.archive), destination);
  else download(verible, destination);
}

const cli = binaries.get("slang");
const syntax = binaries.get("verible-verilog-syntax");
const veribleDir = dirname(syntax);
const values = {
  VSIX_VERSION: pkg.version,
  VSIX_PATH: resolve("artifacts", vsix),
  SLANG_EXECUTABLE: cli,
  HDL_SLANG_CLI: cli,
  HDL_LSP_SLANG_DIR: dirname(binaries.get("slang-server")),
  VERIBLE_SYNTAX: syntax,
  VERIBLE_DIR: veribleDir,
  VERIBLE_SYNTAX_DIRECTORY: veribleDir,
  VERIBLE_FORMAT_EXECUTABLE: binaries.get("verible-verilog-format"),
  VERIBLE_LINT: binaries.get("verible-verilog-lint"),
  HDL_INTEGRATION_VERIBLE_DIR: veribleDir,
  HDL_GENERATION_VERIBLE_DIR: veribleDir,
};
for (const [key, value] of Object.entries(values)) {
  assert.ok(value && !/[\r\n]/.test(value), "Invalid CI environment value for " + key);
  appendFileSync(GITHUB_ENV, key + "=" + value + "\n");
}
