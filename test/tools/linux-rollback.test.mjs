import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  detectLinuxLibc,
  inspectExecutableArchitectures,
  parseToolManifest,
  resolvePlatform,
  selectPlatformAsset,
  ToolInstaller,
} from "../../dist/tools/index.js";
import { LspClient } from "../helpers/lsp-client.mjs";

const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const manifestPath = path.join(
  repositoryRoot,
  "resources",
  "tools",
  "manifest.json",
);
const archivePaths = {
  "v0.87.0": path.join(
    repositoryRoot,
    ".research",
    "tools",
    "vhdl_ls-v0.87.0-x86_64-unknown-linux-gnu.zip",
  ),
  "v0.88.0": path.join(
    repositoryRoot,
    ".research",
    "tools",
    "vhdl_ls-v0.88.0-x86_64-unknown-linux-gnu.zip",
  ),
};
const linuxX64Gnu =
  process.platform === "linux"
  && process.arch === "x64"
  && detectLinuxLibc(process.arch) === "gnu";

function sha256(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function linuxInstaller(storage, overrides = {}) {
  return new ToolInstaller({
    manifestPath,
    storageRoot: storage,
    platform: "linux",
    arch: "x64",
    linuxLibc: "gnu",
    ...overrides,
  });
}

async function assertFileHash(filePath, expectedHash) {
  await access(filePath);
  assert.equal(sha256(await readFile(filePath)), expectedHash, filePath);
}

async function assertInstalledExecutable(installed) {
  const executable = installed.executables.find((item) =>
    item.name === "vhdl_ls");
  assert.ok(executable, JSON.stringify(installed));
  await assertFileHash(executable.path, executable.sha256);
  assert.equal((await stat(executable.path)).size, executable.sizeBytes);
  assert.equal(
    (await inspectExecutableArchitectures(executable.path)).includes("x64"),
    true,
  );
  return executable;
}

function assertNativeVersion(executable, expectedVersion) {
  const result = spawnSync(executable, ["--version"], {
    encoding: "utf8",
    shell: false,
    timeout: 10_000,
    windowsHide: true,
  });
  assert.equal(
    result.status,
    0,
    `version probe failed: ${result.stdout}\n${result.stderr}`,
  );
  assert.match(`${result.stdout}\n${result.stderr}`, expectedVersion);
}

async function initializeAndShutdown(executable, workspaceRoot) {
  const server = new LspClient(executable, ["--silent"], workspaceRoot);
  try {
    const rootUri = pathToFileURL(workspaceRoot).href;
    const initialized = await server.request("initialize", {
      processId: process.pid,
      rootUri,
      capabilities: {
        workspace: { workspaceFolders: true },
      },
      workspaceFolders: [{ uri: rootUri, name: "linux-rollback" }],
    });
    assert.ok(
      initialized?.capabilities !== undefined,
      "VHDL-LS returned no initialize capabilities.",
    );
    server.notify("initialized", {});
    assert.equal(await server.request("shutdown", null), null);
    server.notify("exit", null);
    const exit = await server.exited();
    assert.equal(exit.code, 0, JSON.stringify(exit));
  } finally {
    await server.dispose();
  }
}

test(
  "Linux v0.87 to v0.88 rollback resolves and starts the cached old LSP offline",
  {
    skip: linuxX64Gnu
      ? false
      : "Requires a glibc Linux x64 host and the fixed GNU archive.",
  },
  async (t) => {
    const manifest = parseToolManifest(JSON.parse(
      await readFile(manifestPath, "utf8"),
    ));
    const platform = resolvePlatform({
      platform: "linux",
      arch: "x64",
      linuxLibc: "gnu",
    });
    assert.equal(platform.key, "linux-x64-gnu");

    for (const [version, archivePath] of Object.entries(archivePaths)) {
      const descriptor = manifest.tools.find((tool) =>
        tool.id === "vhdl-ls" && tool.version === version);
      assert.ok(descriptor, `Missing vhdl-ls ${version} manifest entry.`);
      assert.equal(descriptor.rollbackCompatible, true);
      const asset = selectPlatformAsset(descriptor, platform);
      assert.equal(asset.url.endsWith(
        `/${version}/vhdl_ls-x86_64-unknown-linux-gnu.zip`,
      ), true);
      const archive = await readFile(archivePath);
      assert.equal(sha256(archive), asset.sha256, archivePath);
    }

    const storage = await mkdtemp(
      path.join(tmpdir(), "vhdl-ls-linux-rollback-"),
    );
    t.after(() => rm(storage, { recursive: true, force: true }));
    const installer = linuxInstaller(storage);

    const oldInstall = await installer.install("vhdl-ls", {
      version: "v0.87.0",
      archivePath: archivePaths["v0.87.0"],
    });
    assert.equal(oldInstall.changed, true);
    assert.equal(oldInstall.installed.version, "v0.87.0");
    assert.equal(oldInstall.installed.platformKey, "linux-x64-gnu");
    const oldExecutable = await assertInstalledExecutable(
      oldInstall.installed,
    );
    assertNativeVersion(oldExecutable.path, /vhdl_ls 0\.87\.0/u);

    const currentInstall = await installer.install("vhdl-ls", {
      version: "v0.88.0",
      archivePath: archivePaths["v0.88.0"],
    });
    assert.equal(currentInstall.changed, true);
    assert.equal(currentInstall.installed.version, "v0.88.0");
    const currentExecutable = await assertInstalledExecutable(
      currentInstall.installed,
    );
    assertNativeVersion(currentExecutable.path, /vhdl_ls 0\.88\.0/u);

    const currentStatus = await installer.status("vhdl-ls");
    assert.equal(currentStatus.active?.version, "v0.88.0");
    assert.equal(currentStatus.requestedVersion, "v0.88.0");
    assert.equal(currentStatus.platformKey, "linux-x64-gnu");
    assert.equal(currentStatus.verified, true);
    assert.equal(currentStatus.rollbackAvailable, true);

    const rollback = await installer.rollback("vhdl-ls");
    assert.equal(rollback.rolledBack, true, rollback.diagnostic);
    assert.equal(rollback.from?.version, "v0.88.0");
    assert.equal(rollback.installed?.version, "v0.87.0");

    const status = await installer.status("vhdl-ls");
    const cache = await installer.verifyCache("vhdl-ls");
    assert.equal(status.active?.version, "v0.87.0");
    assert.equal(status.requestedVersion, "v0.88.0");
    assert.equal(status.verified, true);
    assert.equal(status.rollbackAvailable, true);
    assert.equal(cache.verified, true);
    assert.equal(cache.installed.version, "v0.87.0");
    assert.deepEqual(cache.paths, [oldExecutable.path]);
    await assertFileHash(cache.paths[0], oldExecutable.sha256);

    let fetchCalls = 0;
    const offline = linuxInstaller(storage, {
      fetch: async () => {
        fetchCalls += 1;
        throw new Error("rollback resolution must remain offline");
      },
    });
    const resolution = await offline.resolveExecutable({
      toolId: "vhdl-ls",
      executableName: "vhdl_ls",
      environment: { PATH: "" },
    });
    assert.equal(fetchCalls, 0);
    assert.equal(resolution.source, "cache");
    assert.equal(resolution.executable, oldExecutable.path);
    assert.match(resolution.executable, /v0\.87\.0/u);
    await assertFileHash(resolution.executable, oldExecutable.sha256);

    const lspRoot = path.join(storage, "lsp-workspace");
    await mkdir(lspRoot);
    await writeFile(
      path.join(lspRoot, "vhdl_ls.toml"),
      '[libraries]\ndefaultlib.files = []\n',
      "utf8",
    );
    await initializeAndShutdown(resolution.executable, lspRoot);
    t.diagnostic(JSON.stringify({
      platformKey: status.platformKey,
      active: status.active?.version,
      requested: status.requestedVersion,
      executable: resolution.executable,
      executableSha256: oldExecutable.sha256,
      archiveSha256: status.asset?.sha256,
      offlineFetchCalls: fetchCalls,
    }));
  },
);
