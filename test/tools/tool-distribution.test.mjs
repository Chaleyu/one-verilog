import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  access,
  mkdir,
  mkdtemp,
  readdir,
  rename,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import {
  inspectExecutableArchitectures,
  OFFICIAL_TOOL_DOWNLOAD_ALLOWLIST,
  parseToolManifest,
  resolvePlatform,
  selectPlatformAsset,
  ToolDistributionError,
  ToolInstaller,
} from "../../dist/tools/index.js";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const manifestPath = join(projectRoot, "resources/tools/manifest.json");
const veribleZip = join(projectRoot, ".research/tools/verible-win64.zip");
const vhdlZip = join(projectRoot, ".research/tools/vhdl-ls-win64.zip");
const vhdl087Zip = join(
  projectRoot,
  ".research/tools/vhdl_ls-v0.87.0-x86_64-pc-windows-msvc.zip",
);

async function realManifest() {
  return parseToolManifest(JSON.parse(await readFile(manifestPath, "utf8")));
}

async function tempStorage(t) {
  const root = await mkdtemp(join(tmpdir(), "tool-distribution-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function windowsInstaller(storage, overrides = {}) {
  return new ToolInstaller({
    manifestPath,
    storageRoot: storage,
    platform: "win32",
    arch: "x64",
    ...overrides,
  });
}

async function vhdlVersionManifest(
  root,
  versions,
  expectedVersion = "vhdl_ls 0.88.0",
  compatibleVersions = versions,
) {
  const manifest = await realManifest();
  const source = manifest.tools.find((tool) => tool.id === "vhdl-ls");
  assert.ok(source);
  const asset = selectPlatformAsset(
    source,
    resolvePlatform({ platform: "win32", arch: "x64" }),
  );
  const sizeBytes = (await stat(vhdlZip)).size;
  const tools = versions.map((version) => ({
    ...source,
    version,
    rollbackCompatible: compatibleVersions.includes(version),
    versionProbe: {
      ...source.versionProbe,
      contains: expectedVersion,
    },
    platformAssets: [{
      ...asset,
      sizeBytes,
    }],
  }));
  const target = join(root, `manifest-${versions.join("-")}.json`);
  await writeFile(target, JSON.stringify({ schemaVersion: 1, tools }, null, 2));
  return target;
}

function sha256Buffer(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function assertNativeVersion(executable, expected, cwd) {
  const result = spawnSync(executable, ["--version"], {
    cwd,
    encoding: "utf8",
    shell: false,
    windowsHide: true,
  });
  assert.equal(
    result.status,
    0,
    `version probe failed: ${result.stdout}\n${result.stderr}`,
  );
  assert.match(`${result.stdout}\n${result.stderr}`, expected);
}

async function lspInitialize(executable, cwd) {
  return await new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(executable, ["--silent"], {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      windowsHide: true,
    });
    let output = "";
    let settled = false;
    let initialized = false;
    let timeoutError;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) rejectPromise(error);
      else resolvePromise(undefined);
    };
    const timer = setTimeout(() => {
      timeoutError =
        new Error(`VHDL-LS initialize timed out. Output: ${output}`);
      child.kill("SIGKILL");
    }, 10_000);
    child.once("error", (error) => {
      child.kill();
      finish(error);
    });
    child.once("close", (code) => {
      if (timeoutError !== undefined) {
        finish(timeoutError);
      } else if (initialized) {
        finish();
      } else {
        finish(new Error(
          `VHDL-LS exited before initialize response (${String(code)}): ${output}`,
        ));
      }
    });
    child.stdout.on("data", (chunk) => {
      output += chunk.toString("utf8");
      if (!initialized && output.includes("\"capabilities\"")) {
        initialized = true;
        child.stdin.end();
        child.kill();
      }
    });
    child.stderr.on("data", (chunk) => {
      output += chunk.toString("utf8");
    });
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        processId: null,
        rootUri: null,
        capabilities: {},
        workspaceFolders: null,
      },
    });
    child.stdin.write(
      `Content-Length: ${Buffer.byteLength(body, "utf8")}\r\n\r\n${body}`,
      "utf8",
    );
  });
}

test("fixed manifest exposes only the official verified platform mappings", async (t) => {
  const manifest = await realManifest();
  const evidence = JSON.parse(await readFile(
    join(projectRoot, "docs/tool-release-evidence.json"),
    "utf8",
  ));
  const evidence087 = JSON.parse(await readFile(
    join(projectRoot, "test/tools/fixtures/vhdl-ls-v0.87.0-release.json"),
    "utf8",
  ));
  const evidenceDigests = new Map([...evidence, evidence087].flatMap((release) =>
    release.assets.map((asset) => [
      asset.browser_download_url ?? asset.url,
      (asset.digest ?? `sha256:${asset.sha256}`).replace(/^sha256:/u, ""),
    ])));
  assert.deepEqual(
    [...new Set(manifest.tools.map((tool) => tool.id))],
    ["verible", "vhdl-ls", "slang", "slang-server"],
  );
  assert.deepEqual(
    manifest.tools.filter((tool) => tool.id === "vhdl-ls")
      .map((tool) => tool.version),
    ["v0.88.0", "v0.87.0"],
  );
  assert.equal(manifest.tools.every((tool) => tool.rollbackCompatible), true);
  const verible = manifest.tools[0];
  const vhdl = manifest.tools[1];
  assert.equal(verible.platformAssets[0].sha256,
    "5d22bb16318ec8b1134fdff95ecdcf64a493dfddea7f5ce8fd47c23c63c1da3f");
  assert.equal(vhdl.platformAssets[0].sha256,
    "999f644aeb86bba19ab1b4bcda7460925186a3a5ca287d2f2f865cb4c1f4579d");
  assert.throws(
    () => selectPlatformAsset(
      verible,
      resolvePlatform({ platform: "win32", arch: "arm64" }),
    ),
    (error) => error instanceof ToolDistributionError
      && error.code === "unsupported-platform",
  );
  assert.throws(
    () => selectPlatformAsset(
      vhdl,
      resolvePlatform({ platform: "darwin", arch: "x64" }),
    ),
    (error) => error.code === "unsupported-platform",
  );
  assert.match(
    selectPlatformAsset(
      vhdl,
      resolvePlatform({
        platform: "linux",
        arch: "x64",
        linuxLibc: "musl",
      }),
    ).url,
    /linux-musl/u,
  );
  assert.equal(OFFICIAL_TOOL_DOWNLOAD_ALLOWLIST.every((value) =>
    value.startsWith("https://")), true);
  for (const tool of manifest.tools) {
    for (const asset of tool.platformAssets) {
      assert.equal(evidenceDigests.get(asset.url), asset.sha256);
    }
  }

  const insecureManifest = structuredClone(manifest);
  insecureManifest.tools[0].platformAssets[0].url =
    insecureManifest.tools[0].platformAssets[0].url.replace("https:", "http:");
  const root = await tempStorage(t);
  const insecurePath = join(root, "insecure-manifest.json");
  await writeFile(insecurePath, JSON.stringify(insecureManifest));
  let fetched = false;
  const insecure = new ToolInstaller({
    manifestPath: insecurePath,
    storageRoot: root,
    platform: "win32",
    arch: "x64",
    fetch: async () => {
      fetched = true;
      throw new Error("must not run");
    },
  });
  await assert.rejects(
    () => insecure.status("verible"),
    (error) => error.code === "manifest",
  );
  assert.equal(fetched, false);
});

test("Mach-O inspection reports actual executable architectures", async (t) => {
  const root = await tempStorage(t);
  const thin = Buffer.alloc(32);
  thin.writeUInt32LE(0xfeedfacf, 0);
  thin.writeUInt32LE(0x01000007, 4);
  const thinPath = join(root, "x64");
  await writeFile(thinPath, thin);
  assert.deepEqual(await inspectExecutableArchitectures(thinPath), ["x64"]);

  const fat = Buffer.alloc(64);
  fat.writeUInt32BE(0xcafebabe, 0);
  fat.writeUInt32BE(2, 4);
  fat.writeUInt32BE(0x01000007, 8);
  fat.writeUInt32BE(0x0100000c, 28);
  const fatPath = join(root, "universal");
  await writeFile(fatPath, fat);
  assert.deepEqual(
    await inspectExecutableArchitectures(fatPath),
    ["x64", "arm64"],
  );
});

test("installs the real Verible package, reuses its verified cache offline", {
  skip: process.platform !== "win32",
}, async (t) => {
  const storage = await tempStorage(t);
  const installer = windowsInstaller(storage);
  const phases = [];
  const result = await installer.install("verible", {
    archivePath: veribleZip,
    onProgress: (progress) => phases.push(progress.phase),
  });
  assert.equal(result.changed, true);
  assert.equal(result.installed.version, "v0.0-4298-g085eef05");
  assert.match(result.installed.readyPath, /win32-x64/u);
  assert.match(result.installed.readyPath, /v0\.0-4298-g085eef05/u);
  assert.deepEqual(phases, [
    "checking-cache",
    "verifying",
    "extracting",
    "validating",
    "activating",
    "complete",
  ]);

  const offline = windowsInstaller(storage, {
    fetch: async () => {
      throw new Error("network must not be used for a verified cache");
    },
  });
  // An existing installation must stay usable offline after the rename.
  await rename(
    join(result.installed.readyPath, ".one-verilog-install.json"),
    join(result.installed.readyPath, ".hdl-toolkit-install.json"),
  );
  const cached = await offline.install("verible", { offline: true });
  assert.equal(cached.changed, false);
  assert.equal((await offline.status("verible")).verified, true);
  const paths = await offline.verifiedCachedPaths(
    "verible",
    "verible-verilog-format",
  );
  assert.equal(paths.length, 1);
  await access(paths[0]);
  const resolved = await offline.resolveExecutable({
    toolId: "verible",
    executableName: "verible-verilog-format",
    environment: { PATH: "" },
  });
  assert.equal(resolved.source, "cache");
  assert.equal(resolved.executable, paths[0]);
  const invalidExplicit = await offline.resolveExecutable({
    toolId: "verible",
    executableName: "verible-verilog-format",
    explicitDirectory: join(storage, "missing"),
    environment: { PATH: "" },
  });
  assert.equal(invalidExplicit.executable, undefined);
  assert.equal(invalidExplicit.source, undefined);
  assert.match(invalidExplicit.diagnostic, /not a readable directory/u);

  const linux = new ToolInstaller({
    manifestPath,
    storageRoot: storage,
    platform: "linux",
    arch: "x64",
    linuxLibc: "gnu",
  });
  const isolated = await linux.status("verible");
  assert.equal(isolated.platformKey, "linux-x64-gnu");
  assert.equal(isolated.active, undefined);
});

test("installs the real VHDL-LS package with its standard libraries", {
  skip: process.platform !== "win32",
}, async (t) => {
  const storage = await tempStorage(t);
  const installer = windowsInstaller(storage);
  const result = await installer.install("vhdl-ls", { archivePath: vhdlZip });
  assert.equal(result.changed, true);
  assert.equal(result.installed.version, "v0.88.0");
  const executable = result.installed.executables[0];
  assert.ok(executable);
  const libraryRoot = join(dirname(executable.path), "..", "vhdl_libraries");
  const libraryConfig = join(libraryRoot, "vhdl_ls.toml");
  const standardLibrary = join(libraryRoot, "std", "standard.vhd");
  const receipt = JSON.parse(await readFile(
    join(result.installed.readyPath, ".one-verilog-install.json"),
    "utf8",
  ));
  assert.ok(receipt.payloads.length > 10);
  assert.equal(receipt.payloads.some((entry) =>
    entry.relativePath === ".one-verilog-install.json"), false);
  assert.equal(receipt.payloads.some((entry) =>
    entry.relativePath.endsWith("/vhdl_libraries/vhdl_ls.toml")), true);
  await access(libraryConfig);
  assert.equal((await installer.status("vhdl-ls")).verified, true);

  const libraryConfigContents = await readFile(libraryConfig);
  await rm(libraryConfig);
  const missingResource = await installer.verifyCache("vhdl-ls");
  assert.equal(missingResource.verified, false);
  assert.match(missingResource.diagnostic, /payload is missing.*vhdl_ls\.toml/u);
  await writeFile(libraryConfig, libraryConfigContents);
  assert.equal((await installer.verifyCache("vhdl-ls")).verified, true);

  const standardLibraryContents = await readFile(standardLibrary);
  const tamperedStandardLibrary = Buffer.from(standardLibraryContents);
  tamperedStandardLibrary[tamperedStandardLibrary.length - 1] ^= 0x01;
  await writeFile(standardLibrary, tamperedStandardLibrary);
  const corruptResource = await installer.verifyCache("vhdl-ls");
  assert.equal(corruptResource.verified, false);
  assert.match(corruptResource.diagnostic, /payload checksum changed.*standard\.vhd/u);
  await writeFile(standardLibrary, standardLibraryContents);
  assert.equal((await installer.verifyCache("vhdl-ls")).verified, true);

  const extraPayload = join(result.installed.readyPath, "unexpected.txt");
  await writeFile(extraPayload, "extra");
  const extraResource = await installer.verifyCache("vhdl-ls");
  assert.equal(extraResource.verified, false);
  assert.match(extraResource.diagnostic, /undeclared payload/u);
  await rm(extraPayload);
  await access(join(
    dirname(executable.path),
    "..",
    "vhdl_libraries",
    "vhdl_ls.toml",
  ));
  assert.equal((await installer.status("vhdl-ls")).verified, true);
});

test("cancellation during activating leaves the previous active version", {
  skip: process.platform !== "win32",
}, async (t) => {
  const storage = await tempStorage(t);
  const syntheticManifest = await vhdlVersionManifest(
    storage,
    ["cancel-old", "cancel-new"],
  );
  const installer = new ToolInstaller({
    manifestPath: syntheticManifest,
    storageRoot: storage,
    platform: "win32",
    arch: "x64",
    maxRollbackEntries: 2,
  });
  const first = await installer.install("vhdl-ls", {
    version: "cancel-old",
    archivePath: vhdlZip,
  });
  const versionRoot = dirname(dirname(first.installed.readyPath));
  const before = (await readdir(versionRoot, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();

  const controller = new AbortController();
  await assert.rejects(
    () => installer.install("vhdl-ls", {
      version: "cancel-new",
      archivePath: vhdlZip,
      signal: controller.signal,
      onProgress: (progress) => {
        if (progress.phase === "activating") controller.abort();
      },
    }),
    (error) => error.code === "aborted",
  );

  const status = await installer.status("vhdl-ls");
  assert.equal(status.active.version, "cancel-old");
  assert.equal(status.verified, true);
  const after = (await readdir(versionRoot, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  assert.deepEqual(after, before);
});

test("active verification respects compatible rollback versions and rejects incompatible ones", {
  skip: process.platform !== "win32",
}, async (t) => {
  const storage = await tempStorage(t);
  const oldOnlyManifest = await vhdlVersionManifest(
    storage,
    ["compat-old"],
  );
  const oldInstaller = new ToolInstaller({
    manifestPath: oldOnlyManifest,
    storageRoot: storage,
    platform: "win32",
    arch: "x64",
  });
  await oldInstaller.install("vhdl-ls", { archivePath: vhdlZip });

  const incompatibleManifest = await vhdlVersionManifest(
    storage,
    ["compat-current", "compat-old"],
    "vhdl_ls 0.88.0",
    ["compat-current"],
  );
  const incompatible = new ToolInstaller({
    manifestPath: incompatibleManifest,
    storageRoot: storage,
    platform: "win32",
    arch: "x64",
  });
  const incompatibleOldCache = await incompatible.verifyCache("vhdl-ls");
  assert.equal(incompatibleOldCache.verified, false);
  assert.match(
    incompatibleOldCache.diagnostic,
    /not a registered compatible version/u,
  );
  assert.equal((await incompatible.status("vhdl-ls")).verified, false);
  await incompatible.install("vhdl-ls", {
    version: "compat-current",
    archivePath: vhdlZip,
  });
  await assert.rejects(
    () => incompatible.install("vhdl-ls", {
      version: "compat-old",
      archivePath: vhdlZip,
    }),
    (error) => error.code === "manifest",
  );
  const rejected = await incompatible.rollback("vhdl-ls");
  assert.equal(rejected.rolledBack, false);
  assert.match(rejected.diagnostic, /not rollback-compatible/u);
  assert.equal(
    (await incompatible.status("vhdl-ls")).active.version,
    "compat-current",
  );

  const compatibleManifest = await vhdlVersionManifest(
    storage,
    ["compat-current", "compat-old"],
  );
  const compatible = new ToolInstaller({
    manifestPath: compatibleManifest,
    storageRoot: storage,
    platform: "win32",
    arch: "x64",
  });
  const rolledBack = await compatible.rollback("vhdl-ls");
  assert.equal(rolledBack.rolledBack, true);
  assert.equal(rolledBack.installed.version, "compat-old");
  const status = await compatible.status("vhdl-ls");
  const cache = await compatible.verifyCache("vhdl-ls");
  assert.equal(status.verified, cache.verified);
  assert.equal(status.verified, true);
  assert.equal(status.active.version, "compat-old");
  const resolution = await compatible.resolveExecutable({
    toolId: "vhdl-ls",
    executableName: "vhdl_ls",
    environment: { PATH: "" },
  });
  assert.equal(resolution.source, "cache");
  assert.match(resolution.executable, /compat-old/u);
});

test("history limits prune only managed unreferenced versions", {
  skip: process.platform !== "win32",
}, async (t) => {
  const storage = await tempStorage(t);
  const versions = [
    "prune-a",
    "prune-b",
    "prune-c",
    "prune-c-reinstalled",
    "prune-d",
    "prune-e",
  ];
  const manifest = await vhdlVersionManifest(storage, versions);
  const installer = new ToolInstaller({
    manifestPath: manifest,
    storageRoot: storage,
    platform: "win32",
    arch: "x64",
    maxRollbackEntries: 2,
  });
  const installed = [];
  for (const version of versions.slice(0, 3)) {
    installed.push(await installer.install("vhdl-ls", {
      version,
      archivePath: vhdlZip,
    }));
  }
  const corruptCurrent = installed[2].installed;
  const corruptKey = dirname(corruptCurrent.readyPath).split(/[\\/]/u).at(-1);
  const versionRoot = dirname(dirname(corruptCurrent.readyPath));
  const foreignDirectory = join(versionRoot, "__foreign");
  await mkdir(foreignDirectory);
  await writeFile(corruptCurrent.executables[0].path, "corrupt");
  assert.equal((await installer.verifyCache("vhdl-ls")).verified, false);
  for (const version of versions.slice(3)) {
    installed.push(await installer.install("vhdl-ls", {
      version,
      archivePath: vhdlZip,
    }));
  }
  assert.equal((await installer.status("vhdl-ls")).verified, true);

  const directories = (await readdir(versionRoot, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  assert.equal(directories.includes("__foreign"), true);
  assert.equal(directories.filter((entry) => entry !== "__foreign").length, 3);
  assert.equal(directories.includes(corruptKey), false);
  const state = JSON.parse(await readFile(
    join(storage, "state", "vhdl-ls", "win32-x64.json"),
    "utf8",
  ));
  assert.equal(state.history.length, 2);
  assert.equal(new Set([state.current, ...state.history]).size, 3);
});

test("two installer processes share a file lock during concurrent installs", {
  skip: process.platform !== "win32",
}, async (t) => {
  const storage = await tempStorage(t);
  const manifest = await vhdlVersionManifest(
    storage,
    ["concurrent-a", "concurrent-b"],
  );
  const helper = join(
    projectRoot,
    "test/tools/fixtures/install-vhdl-version.mjs",
  );
  const runInstaller = (version) => new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [
      helper,
      manifest,
      storage,
      vhdlZip,
      version,
    ], {
      cwd: projectRoot,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.once("error", rejectPromise);
    child.once("close", (code) => {
      if (code !== 0) {
        rejectPromise(new Error(
          `installer child exited ${String(code)}: ${stdout}\n${stderr}`,
        ));
      } else {
        resolvePromise(JSON.parse(stdout));
      }
    });
  });
  const [a, b] = await Promise.all([
    runInstaller("concurrent-a"),
    runInstaller("concurrent-b"),
  ]);
  assert.equal(a.changed, true);
  assert.equal(b.changed, true);
  const state = JSON.parse(await readFile(
    join(storage, "state", "vhdl-ls", "win32-x64.json"),
    "utf8",
  ));
  assert.equal(state.history.length, 1);
  assert.equal(new Set([state.current, ...state.history]).size, 2);
  const verifier = new ToolInstaller({
    manifestPath: manifest,
    storageRoot: storage,
    platform: "win32",
    arch: "x64",
  });
  assert.equal((await verifier.verifyCache("vhdl-ls")).verified, true);
});

test("stale temporary cleanup removes only dead owned work directories", {
  skip: process.platform !== "win32",
}, async (t) => {
  const storage = await tempStorage(t);
  const manifest = await vhdlVersionManifest(
    storage,
    ["tmp-cleanup"],
  );
  const temporaryRoot = join(storage, "tmp");
  await mkdir(temporaryRoot, { recursive: true });
  const deadRoot = join(temporaryRoot, "install-dead-owner");
  const liveRoot = join(temporaryRoot, "install-live-owner");
  const unownedRoot = join(temporaryRoot, "install-unowned");
  const orphanOwnerRoot = join(temporaryRoot, "install-orphan-owner");
  await mkdir(deadRoot);
  await mkdir(liveRoot);
  await mkdir(unownedRoot);
  for (const [workRoot, pid] of [
    [deadRoot, 999_999_999],
    [liveRoot, process.pid],
    [orphanOwnerRoot, 999_999_999],
  ]) {
    await writeFile(
      `${workRoot}.owner.json`,
      JSON.stringify({
        token: `owner-${String(pid)}`,
        pid,
        createdAt: new Date().toISOString(),
        workRoot,
      }),
    );
  }

  const installer = new ToolInstaller({
    manifestPath: manifest,
    storageRoot: storage,
    platform: "win32",
    arch: "x64",
  });
  await installer.install("vhdl-ls", { archivePath: vhdlZip });

  await assert.rejects(access(deadRoot));
  await assert.rejects(access(`${deadRoot}.owner.json`));
  await assert.rejects(access(`${orphanOwnerRoot}.owner.json`));
  await access(liveRoot);
  await access(`${liveRoot}.owner.json`);
  await access(unownedRoot);
});

test("real v0.87 to v0.88 rollback resolves and initializes the old LSP offline", {
  skip: process.platform !== "win32",
}, async (t) => {
  const fixture = await readFile(vhdl087Zip);
  assert.equal(
    sha256Buffer(fixture),
    "f1b9ecb9977289d2823ac4db153440f21b3ce0efd1dcd85d21f9efed4caa9fd6",
  );
  const storage = await tempStorage(t);
  const installer = windowsInstaller(storage);
  const oldInstall = await installer.install("vhdl-ls", {
    version: "v0.87.0",
    archivePath: vhdl087Zip,
  });
  assert.equal(oldInstall.installed.version, "v0.87.0");
  assertNativeVersion(
    oldInstall.installed.executables[0].path,
    /vhdl_ls 0\.87\.0/u,
    storage,
  );

  const currentInstall = await installer.install("vhdl-ls", {
    version: "v0.88.0",
    archivePath: vhdlZip,
  });
  assert.equal(currentInstall.installed.version, "v0.88.0");
  assertNativeVersion(
    currentInstall.installed.executables[0].path,
    /vhdl_ls 0\.88\.0/u,
    storage,
  );

  const rollback = await installer.rollback("vhdl-ls");
  assert.equal(rollback.rolledBack, true);
  assert.equal(rollback.installed.version, "v0.87.0");
  const status = await installer.status("vhdl-ls");
  const cache = await installer.verifyCache("vhdl-ls");
  assert.equal(status.verified, true);
  assert.equal(cache.verified, true);
  assert.equal(status.active.version, "v0.87.0");
  assert.equal(status.requestedVersion, "v0.88.0");

  const offline = new ToolInstaller({
    manifestPath,
    storageRoot: storage,
    platform: "win32",
    arch: "x64",
    fetch: async () => {
      throw new Error("rollback resolution must remain offline");
    },
  });
  const resolution = await offline.resolveExecutable({
    toolId: "vhdl-ls",
    executableName: "vhdl_ls",
    environment: { PATH: "" },
  });
  assert.equal(resolution.source, "cache");
  assert.match(resolution.executable, /v0\.87\.0/u);
  assertNativeVersion(
    resolution.executable,
    /vhdl_ls 0\.87\.0/u,
    storage,
  );
  await lspInitialize(resolution.executable, storage);
});

test("downloads the fixed VHDL-LS asset only in an explicit network smoke test", {
  skip:
    process.platform !== "win32"
    || process.env.ONE_VERILOG_NETWORK_SMOKE !== "1",
}, async (t) => {
  const storage = await tempStorage(t);
  const phases = [];
  const installer = windowsInstaller(storage);
  const result = await installer.install("vhdl-ls", {
    onProgress: (progress) => phases.push(progress.phase),
  });
  assert.equal(result.changed, true);
  assert.equal(result.installed.version, "v0.88.0");
  assert.equal(phases.includes("downloading"), true);
});

test("rollback, failed installs, corruption, and cancellation retain usable history", {
  skip: process.platform !== "win32",
}, async (t) => {
  const storage = await tempStorage(t);
  const versions = ["fixture-a", "fixture-b"];
  const syntheticManifest = await vhdlVersionManifest(storage, [
    ...versions,
    "fixture-bad-probe",
    "fixture-bad-download",
    "fixture-redirect",
    "fixture-cancelled",
  ]);
  const installer = new ToolInstaller({
    manifestPath: syntheticManifest,
    storageRoot: storage,
    platform: "win32",
    arch: "x64",
  });
  await installer.install("vhdl-ls", {
    version: versions[0],
    archivePath: vhdlZip,
  });
  const second = await installer.install("vhdl-ls", {
    version: versions[1],
    archivePath: vhdlZip,
  });
  assert.equal(second.installed.version, versions[1]);
  assert.equal((await installer.status("vhdl-ls")).rollbackAvailable, true);

  const wrongProbeManifest = await vhdlVersionManifest(
    storage,
    ["fixture-bad-probe"],
    "vhdl_ls 9.99.9",
  );
  const wrongProbe = new ToolInstaller({
    manifestPath: wrongProbeManifest,
    storageRoot: storage,
    platform: "win32",
    arch: "x64",
  });
  await assert.rejects(
    () => wrongProbe.install("vhdl-ls", { archivePath: vhdlZip }),
    (error) => error.code === "validation",
  );
  assert.equal(
    (await installer.status("vhdl-ls")).active.version,
    versions[1],
  );
  assert.equal((await installer.verifyCache("vhdl-ls")).verified, true);

  const redirecting = new ToolInstaller({
    manifestPath: syntheticManifest,
    storageRoot: storage,
    platform: "win32",
    arch: "x64",
    fetch: async () => new Response(null, {
      status: 302,
      headers: {
        location: "https://example.com/not-official.zip",
      },
    }),
  });
  await assert.rejects(
    () => redirecting.install("vhdl-ls", {
      version: "fixture-redirect",
    }),
    (error) => error.code === "download",
  );
  assert.equal(
    (await installer.status("vhdl-ls")).active.version,
    versions[1],
  );

  const damagedArchive = Buffer.from(await readFile(vhdlZip));
  damagedArchive[damagedArchive.length - 30] ^= 0xff;
  let request;
  const malformedDownload = new ToolInstaller({
    manifestPath: syntheticManifest,
    storageRoot: storage,
    platform: "win32",
    arch: "x64",
    fetch: async (url, init) => {
      request = { url: String(url), init };
      return new Response(damagedArchive, {
        status: 200,
        headers: {
          "content-length": String(damagedArchive.length),
        },
      });
    },
  });
  await assert.rejects(
    () => malformedDownload.install("vhdl-ls", {
      version: "fixture-bad-download",
    }),
    (error) => error.code === "integrity",
  );
  assert.equal(request.init.method, "GET");
  assert.equal(request.init.body, undefined);
  assert.match(request.url, /^https:\/\/github\.com\/VHDL-LS\/rust_hdl/u);
  assert.equal(
    (await installer.status("vhdl-ls")).active.version,
    versions[1],
  );

  const controller = new AbortController();
  const cancelled = new ToolInstaller({
    manifestPath: syntheticManifest,
    storageRoot: storage,
    platform: "win32",
    arch: "x64",
    fetch: async (_url, init) => await new Promise((_resolve, reject) => {
      const abort = () => {
        const error = new Error("cancelled");
        error.name = "AbortError";
        reject(error);
      };
      if (init.signal?.aborted) {
        abort();
      } else {
        init.signal?.addEventListener("abort", abort, { once: true });
      }
    }),
  });
  const pending = cancelled.install("vhdl-ls", {
    version: "fixture-cancelled",
    signal: controller.signal,
  });
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(
    pending,
    (error) => error.code === "aborted",
  );
  assert.equal(
    (await installer.status("vhdl-ls")).active.version,
    versions[1],
  );

  const active = (await installer.status("vhdl-ls")).active;
  assert.ok(active);
  await writeFile(active.executables[0].path, "corrupt executable");
  assert.equal((await installer.verifyCache("vhdl-ls")).verified, false);
  const rollback = await installer.rollback("vhdl-ls");
  assert.equal(rollback.rolledBack, true);
  assert.equal(rollback.installed.version, versions[0]);
  assert.equal((await installer.status("vhdl-ls")).verified, true);
  assert.equal((await installer.status("vhdl-ls")).rollbackAvailable, false);
});
