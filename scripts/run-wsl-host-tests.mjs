import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import {
  access,
  appendFile,
  cp,
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { inflateRawSync } from "node:zlib";

const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const resultPath = path.join(
  repositoryRoot,
  ".research",
  "m6-wsl-host-result.json",
);
const harnessRoot = path.join(repositoryRoot, "test", "wsl-host");
const harnessId = "local.one-verilog-wsl-host";
const productId = "local.one-verilog";
const expectedRemoteRepository = process.env.WSL_REPOSITORY;
const runOwnershipFile = ".one-verilog-wsl-run.json";

class WslHostError extends Error {
  constructor(message, details) {
    super(message);
    this.name = "WslHostError";
    this.details = details;
  }
}

function parseArguments(argv) {
  const options = {
    cleanupTest: undefined,
    executeRecovery: false,
    keep: false,
    recoverRun: undefined,
    vsix: undefined,
    timeoutMs: 180_000,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--keep") {
      options.keep = true;
    } else if (argument.startsWith("--vsix=")) {
      options.vsix = argument.slice("--vsix=".length);
    } else if (argument === "--vsix") {
      const value = argv[index + 1];
      if (!value) throw new Error("--vsix requires a following path.");
      options.vsix = value;
      index += 1;
    } else if (argument.startsWith("--timeout-ms=")) {
      options.timeoutMs = Number(argument.slice("--timeout-ms=".length));
    } else if (argument === "--timeout-ms") {
      options.timeoutMs = Number(argv[index + 1]);
      index += 1;
    } else if (argument.startsWith("--cleanup-test=")) {
      options.cleanupTest = argument.slice("--cleanup-test=".length);
    } else if (argument === "--cleanup-test") {
      options.cleanupTest = argv[index + 1];
      if (!options.cleanupTest) {
        throw new Error("--cleanup-test requires a following value.");
      }
      index += 1;
    } else if (argument.startsWith("--recover-run=")) {
      options.recoverRun = argument.slice("--recover-run=".length);
    } else if (argument === "--recover-run") {
      options.recoverRun = argv[index + 1];
      if (!options.recoverRun) {
        throw new Error("--recover-run requires a following path or run ID.");
      }
      index += 1;
    } else if (argument === "--execute-recovery") {
      options.executeRecovery = true;
    } else {
      throw new Error(`Unknown argument: ${argument}`);
    }
  }
  if (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 10_000) {
    throw new Error("--timeout-ms must be an integer of at least 10000.");
  }
  if (
    options.cleanupTest !== undefined
    && !["deadline", "host-result-hang", "failure"].includes(options.cleanupTest)
  ) {
    throw new Error(
      "--cleanup-test must be deadline, host-result-hang, or failure.",
    );
  }
  if (options.executeRecovery && options.recoverRun === undefined) {
    throw new Error("--execute-recovery requires --recover-run.");
  }
  return options;
}

function sha256(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function readZipEntries(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22) {
    throw new Error("VSIX is too small to be a ZIP archive.");
  }
  let eocdOffset = -1;
  const lowerBound = Math.max(0, buffer.length - 65_557);
  for (let offset = buffer.length - 22; offset >= lowerBound; offset -= 1) {
    if (buffer.readUInt32LE(offset) === 0x06054b50) {
      eocdOffset = offset;
      break;
    }
  }
  if (eocdOffset < 0) throw new Error("VSIX has no ZIP end-of-central-directory record.");
  const entryCount = buffer.readUInt16LE(eocdOffset + 10);
  const centralOffset = buffer.readUInt32LE(eocdOffset + 16);
  if (centralOffset >= buffer.length) throw new Error("VSIX central directory is outside the file.");

  const entries = new Map();
  let cursor = centralOffset;
  for (let index = 0; index < entryCount; index += 1) {
    if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error(`VSIX central-directory entry ${String(index)} is invalid.`);
    }
    const flags = buffer.readUInt16LE(cursor + 8);
    const compression = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const fileNameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const localOffset = buffer.readUInt32LE(cursor + 42);
    const externalAttributes = buffer.readUInt32LE(cursor + 38);
    const fileNameStart = cursor + 46;
    const fileNameEnd = fileNameStart + fileNameLength;
    if (fileNameEnd > buffer.length) throw new Error("VSIX entry name exceeds the archive.");
    const fileName = buffer.subarray(fileNameStart, fileNameEnd).toString("utf8");
    if (entries.has(fileName)) {
      throw new Error(`VSIX contains duplicate entry ${fileName}.`);
    }
    entries.set(fileName, {
      fileName,
      flags,
      compression,
      compressedSize,
      uncompressedSize,
      localOffset,
      externalAttributes,
    });
    cursor = fileNameEnd + extraLength + commentLength;
  }
  return entries;
}

function readZipEntry(buffer, entry) {
  const localOffset = entry.localOffset;
  if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== 0x04034b50) {
    throw new Error("VSIX entry has an invalid local header.");
  }
  const localFlags = buffer.readUInt16LE(localOffset + 6);
  const localCompression = buffer.readUInt16LE(localOffset + 8);
  const fileNameLength = buffer.readUInt16LE(localOffset + 26);
  const extraLength = buffer.readUInt16LE(localOffset + 28);
  const dataStart = localOffset + 30 + fileNameLength + extraLength;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataStart > buffer.length || dataEnd > buffer.length) {
    throw new Error("VSIX entry data exceeds the archive.");
  }
  const localFileName = buffer
    .subarray(localOffset + 30, localOffset + 30 + fileNameLength)
    .toString("utf8");
  if (
    localFileName !== entry.fileName
    || (localFlags & 0x1) !== 0
    || localCompression !== entry.compression
  ) {
    throw new Error(`VSIX entry header disagrees with ${entry.fileName}.`);
  }
  const compressed = buffer.subarray(dataStart, dataEnd);
  let result;
  if (entry.compression === 0) {
    result = compressed;
  } else if (entry.compression === 8) {
    result = inflateRawSync(compressed);
  } else {
    throw new Error(`Unsupported VSIX compression method ${String(entry.compression)}.`);
  }
  if (result.length !== entry.uncompressedSize) {
    throw new Error("VSIX entry size does not match its central-directory record.");
  }
  return result;
}

function validateArchiveRelativePath(relativePath, archiveEntry) {
  if (
    !relativePath
    || relativePath.includes("\\")
    || /[\0-\x1f<>:"|?*]/.test(relativePath)
    || path.posix.isAbsolute(relativePath)
    || /^[A-Za-z]:/.test(relativePath)
  ) {
    throw new Error(`Unsafe VSIX path ${archiveEntry}.`);
  }
  const segments = relativePath.split("/");
  if (segments.some((segment) =>
    segment === ".."
    || segment === "."
    || segment === ""
    || /[. ]$/.test(segment)
    || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(segment))) {
    throw new Error(`Unsafe VSIX path ${archiveEntry}.`);
  }
}

async function extractVsixExtension(bytes, entries, destinationRoot) {
  const destination = path.resolve(destinationRoot);
  await mkdir(destination, { mode: 0o700 });
  let extractedBytes = 0;
  let extractedFiles = 0;
  const extractedPaths = new Set();
  const pathTypes = new Map();
  for (const [entryName, entry] of entries) {
    if (entryName !== "extension/" && !entryName.startsWith("extension/")) {
      continue;
    }
    if ((entry.flags & 0x1) !== 0) {
      throw new Error(`Encrypted VSIX entry is not supported: ${entryName}.`);
    }
    const unixMode = (entry.externalAttributes >>> 16) & 0xffff;
    if ((unixMode & 0o170000) === 0o120000) {
      throw new Error(`Symbolic-link VSIX entry is not supported: ${entryName}.`);
    }
    const relative = entryName.slice("extension/".length);
    if (!relative) continue;
    const directoryEntry = entryName.endsWith("/");
    const normalizedRelative = directoryEntry
      ? relative.slice(0, -1)
      : relative;
    validateArchiveRelativePath(normalizedRelative, entryName);
    const pathKey = normalizedRelative.normalize("NFC").toLowerCase();
    const priorType = pathTypes.get(pathKey);
    const entryType = directoryEntry ? "directory" : "file";
    if (priorType !== undefined && priorType !== entryType) {
      throw new Error(`VSIX path is both a file and directory: ${entryName}.`);
    }
    if (!directoryEntry && extractedPaths.has(pathKey)) {
      throw new Error(`VSIX contains duplicate case-insensitive path ${entryName}.`);
    }
    extractedPaths.add(pathKey);
    pathTypes.set(pathKey, entryType);
    const pathSegments = normalizedRelative.split("/");
    for (let index = 1; index < pathSegments.length; index += 1) {
      const ancestorKey = pathSegments
        .slice(0, index)
        .join("/")
        .normalize("NFC")
        .toLowerCase();
      if (pathTypes.get(ancestorKey) === "file") {
        throw new Error(`VSIX file entry is used as a directory: ${entryName}.`);
      }
      pathTypes.set(ancestorKey, "directory");
    }
    const target = path.resolve(destination, ...normalizedRelative.split("/"));
    const relativeTarget = path.relative(destination, target);
    if (
      relativeTarget === ""
      || relativeTarget === ".."
      || relativeTarget.startsWith(`..${path.sep}`)
      || path.isAbsolute(relativeTarget)
    ) {
      throw new Error(`VSIX entry escapes the extraction root: ${entryName}.`);
    }
    if (directoryEntry) {
      await mkdir(target, { recursive: true, mode: 0o755 });
      continue;
    }
    if (entry.uncompressedSize > 256 * 1024 * 1024) {
      throw new Error(`VSIX entry exceeds the extraction limit: ${entryName}.`);
    }
    const data = readZipEntry(bytes, entry);
    extractedBytes += data.length;
    extractedFiles += 1;
    if (extractedBytes > 256 * 1024 * 1024 || extractedFiles > 8192) {
      throw new Error("VSIX extraction exceeds the configured size or entry limit.");
    }
    await mkdir(path.dirname(target), { recursive: true, mode: 0o755 });
    await writeFile(target, data, { mode: 0o644 });
  }
  await access(path.join(destination, "package.json"));
  return { destination, extractedBytes, extractedFiles };
}

function archiveNameMatches(extensionName, id) {
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^${escaped}-\\d`).test(extensionName);
}

async function snapshotRemoteExtensionDirectory(distribution, extensionsDir) {
  const existsResult = await runWsl(
    distribution,
    ["test", "-d", extensionsDir],
    { allowFailure: true, timeoutMs: 10_000 },
  );
  if (existsResult.code !== 0) {
    return { exists: false, directory: extensionsDir, entries: [] };
  }
  const result = await runWsl(distribution, [
    "find",
    extensionsDir,
    "-mindepth",
    "1",
    "-maxdepth",
    "1",
    "-printf",
    "%f\t%y\t%s\t%T@\n",
  ], { timeoutMs: 30_000 });
  const entries = result.stdout
    .split(/\r?\n/)
    .map((line) => {
      const [name, type, size, modifiedAt] = line.split("\t");
      if (!name || !type) return undefined;
      return {
        name,
        type,
        size: Number(size),
        modifiedAt: Number(modifiedAt),
      };
    })
    .filter((entry) => entry !== undefined)
    .sort((left, right) => left.name.localeCompare(right.name));
  return { exists: true, directory: extensionsDir, entries };
}

function extensionEntriesForId(snapshot, id) {
  return snapshot.entries
    .filter((entry) => archiveNameMatches(entry.name, id))
    .map((entry) => entry.name);
}

function changedSnapshotEntries(before, after) {
  const beforeByName = new Map(before.entries.map((entry) => [entry.name, entry]));
  const afterByName = new Map(after.entries.map((entry) => [entry.name, entry]));
  return [...new Set([...beforeByName.keys(), ...afterByName.keys()])]
    .filter((name) =>
      JSON.stringify(beforeByName.get(name)) !== JSON.stringify(afterByName.get(name)))
    .sort();
}

async function findLocalRemoteWslExtension() {
  const roots = [...new Set([
    process.env.VSCODE_EXTENSIONS,
    process.env.USERPROFILE
      ? path.join(process.env.USERPROFILE, ".vscode", "extensions")
      : undefined,
  ].filter(Boolean))];
  const candidates = [];
  for (const root of roots) {
    let names;
    try {
      names = await readdir(root);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.startsWith("ms-vscode-remote.remote-wsl-")) continue;
      const directory = path.join(root, name);
      try {
        const packageJson = JSON.parse(
          await readFile(path.join(directory, "package.json"), "utf8"),
        );
        if (
          packageJson.publisher === "ms-vscode-remote"
          && packageJson.name === "remote-wsl"
          && Array.isArray(packageJson.extensionKind)
          && packageJson.extensionKind.includes("ui")
        ) {
          candidates.push({
            directory,
            name,
            version: String(packageJson.version),
          });
        }
      } catch {
        // Ignore incomplete extension directories, but fail if none is usable.
      }
    }
  }
  candidates.sort((left, right) => right.version.localeCompare(left.version));
  if (!candidates[0]) {
    throw new WslHostError(
      "Unable to find the installed Remote-WSL UI extension needed for isolated Remote-WSL launch.",
    );
  }
  return candidates[0];
}

async function isolateRemoteWslServerExtensionRoot(extensionDirectory) {
  const serverScript = path.join(extensionDirectory, "scripts", "wslServer.sh");
  const original = await readFile(serverScript, "utf8");
  const insertion = [
    "if [ -z \"$ONE_VERILOG_WSL_EXTENSIONS\" ]; then",
    "\techo \"ONE_VERILOG_WSL_EXTENSIONS is required for the isolated host run.\" >&2",
    "\texit 64",
    "fi",
    "if [ -z \"$ONE_VERILOG_WSL_SERVER_DATA\" ]; then",
    "\techo \"ONE_VERILOG_WSL_SERVER_DATA is required for the isolated host run.\" >&2",
    "\texit 64",
    "fi",
    "export VSCODE_EXTENSIONS=\"$ONE_VERILOG_WSL_EXTENSIONS\"",
    "",
  ].join("\n");
  const marker = "\"$VSCODE_REMOTE_BIN/$COMMIT/bin/$SERVER_APPNAME\" \"$@\"\n";
  if (!original.startsWith("#!/usr/bin/env sh\n") || !original.includes(marker)) {
    throw new WslHostError(
      `Unexpected Remote-WSL launcher layout in ${serverScript}.`,
    );
  }
  const profileStart = original.indexOf('CODE_PROFILE="$HOME/$DATAFOLDER/server-env-setup"');
  const profileEnd = original.indexOf("\nVSCODE_REMOTE_BIN=", profileStart);
  if (profileStart < 0 || profileEnd < 0) {
    throw new WslHostError(
      `Unexpected Remote-WSL server environment setup in ${serverScript}.`,
    );
  }
  const withoutGlobalProfile =
    `${original.slice(0, profileStart)}`
    + "echo \"Skipping the global server-env-setup file for this isolated run.\"\n"
    + original.slice(profileEnd + 1);
  const downloadPattern =
    /"\$\(dirname "\$0"\)\/wslDownload\.sh" "\$COMMIT" "\$QUALITY" "\$VSCODE_REMOTE_BIN"\r?\nRC=\$\?;\r?\nif \[ \$RC -ne 0 \]; then\s*\r?\n\texit \$RC\r?\nfi/;
  if (!downloadPattern.test(withoutGlobalProfile)) {
    throw new WslHostError(
      `Unable to disable server downloads in ${serverScript}.`,
    );
  }
  const withoutDownload = withoutGlobalProfile.replace(
    downloadPattern,
    [
      "if [ ! -x \"$VSCODE_REMOTE_BIN/$COMMIT/bin/$SERVER_APPNAME\" ]; then",
      "\techo \"The required VS Code Server binary is not installed; downloads are disabled for this run.\" >&2",
      "\texit 69",
      "fi",
    ].join("\n"),
  );
  const patched = withoutDownload.replace(
    marker,
    `${insertion}\"$VSCODE_REMOTE_BIN/$COMMIT/bin/$SERVER_APPNAME\" \"$@\" --extensions-dir \"$ONE_VERILOG_WSL_EXTENSIONS\" --server-data-dir \"$ONE_VERILOG_WSL_SERVER_DATA\"\n`,
  );
  await writeFile(serverScript, patched, "utf8");
  return {
    path: serverScript,
    sha256: sha256(Buffer.from(patched, "utf8")),
  };
}

function withWslEnvVariable(
  environment,
  variableName,
  value,
  options = {},
) {
  const variablePrefix = `${variableName.toUpperCase()}/`;
  const existing = (environment.WSLENV ?? "")
    .split(":")
    .filter(Boolean)
    .filter((entry) => !entry.toUpperCase().startsWith(variablePrefix)
      && entry.toUpperCase() !== variableName.toUpperCase());
  return {
    ...environment,
    [variableName]: value,
    WSLENV: [
      ...existing,
      `${variableName}/${options.translatePath === true ? "p" : "u"}`,
    ].join(":"),
  };
}

function withWslPathVariable(environment, variableName, windowsPath) {
  return withWslEnvVariable(environment, variableName, windowsPath, {
    translatePath: true,
  });
}

async function createOwnedRunDirectory(runRoot, runId) {
  await mkdir(runRoot, { recursive: true, mode: 0o755 });
  const runDirectory = path.join(runRoot, runId);
  await mkdir(runDirectory, { mode: 0o700 });
  const ownership = {
    protocolVersion: 1,
    token: randomUUID(),
    runId,
    ownerPid: process.pid,
    repositoryRoot,
    createdAt: new Date().toISOString(),
  };
  await writeFile(
    path.join(runDirectory, runOwnershipFile),
    `${JSON.stringify(ownership, null, 2)}\n`,
    { encoding: "utf8", flag: "wx", mode: 0o600 },
  );
  return { runDirectory, ownership };
}

async function verifyRunDirectoryOwnership(runRoot, runDirectory, ownership) {
  const resolvedRoot = await realpath(runRoot);
  const resolvedRun = await realpath(runDirectory);
  if (path.dirname(resolvedRun) !== resolvedRoot) return false;
  const directoryStats = await lstat(resolvedRun);
  if (!directoryStats.isDirectory() || directoryStats.isSymbolicLink()) return false;
  const markerPath = path.join(resolvedRun, runOwnershipFile);
  const markerStats = await lstat(markerPath);
  if (!markerStats.isFile() || markerStats.isSymbolicLink()) return false;
  const marker = JSON.parse(await readFile(markerPath, "utf8"));
  return marker.protocolVersion === 1
    && marker.token === ownership.token
    && marker.runId === ownership.runId
    && marker.ownerPid === ownership.ownerPid
    && path.resolve(marker.repositoryRoot) === path.resolve(repositoryRoot);
}

async function inspectVsix(vsixPath, expectedVersion) {
  const bytes = await readFile(vsixPath);
  if (bytes.length > 256 * 1024 * 1024) {
    throw new Error("Product VSIX exceeds the 256 MiB validation limit.");
  }
  const entries = readZipEntries(bytes);
  const packageEntry = entries.get("extension/package.json");
  if (!packageEntry) throw new Error("VSIX has no extension/package.json.");
  const packageJson = JSON.parse(readZipEntry(bytes, packageEntry).toString("utf8"));
  const id = `${String(packageJson.publisher)}.${String(packageJson.name)}`;
  if (id !== productId) {
    throw new Error(`VSIX id is ${id}; expected ${productId}.`);
  }
  if (packageJson.version !== expectedVersion) {
    throw new Error(
      `VSIX version ${String(packageJson.version)} does not match package.json ${expectedVersion}; refusing stale evidence.`,
    );
  }
  if (
    !Array.isArray(packageJson.extensionKind)
    || !packageJson.extensionKind.includes("workspace")
  ) {
    throw new Error("Product VSIX is not declared as a workspace extension.");
  }
  if (packageJson.main !== "./dist/extension.js") {
    throw new Error(`Unexpected product main entry: ${String(packageJson.main)}.`);
  }
  for (const required of [
    "extension/dist/extension.js",
    "extension/dist/features/ValidationController.js",
    "extension/dist/tools/installer.js",
    "extension/dist/validation/index.js",
    "extension/resources/tools/manifest.json",
    "extension/LICENSE.txt",
  ]) {
    if (!entries.has(required)) {
      throw new Error(`Product VSIX is missing required entry ${required}.`);
    }
  }
  const manifestEntry = entries.get("extension/resources/tools/manifest.json");
  const manifest = JSON.parse(readZipEntry(bytes, manifestEntry).toString("utf8"));
  const verible = manifest.tools.find((tool) => tool.id === "verible");
  if (!verible) throw new Error("Packaged tool manifest has no Verible descriptor.");
  const linuxAsset = verible.platformAssets.find((asset) =>
    asset.platform === "linux" && asset.arch === "x64" && asset.format === "tar.gz");
  if (!linuxAsset) {
    throw new Error("Packaged tool manifest has no Linux x64 Verible archive.");
  }
  return {
    bytes,
    entries,
    sha256: sha256(bytes),
    packageJson,
    manifest,
    verible,
    linuxAsset,
  };
}

async function command(commandPath, args, options = {}) {
  const timeoutMs = options.timeoutMs ?? 30_000;
  return await new Promise((resolve, reject) => {
    const child = spawn(commandPath, args, {
      cwd: options.cwd ?? repositoryRoot,
      env: options.env ?? process.env,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);
    const append = (current, chunk) => {
      const next = current + chunk.toString("utf8");
      if (next.length > 32 * 1024 * 1024) {
        child.kill();
        return next.slice(0, 32 * 1024 * 1024);
      }
      return next;
    };
    child.stdout.on("data", (chunk) => {
      stdout = append(stdout, chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr = append(stderr, chunk);
    });
    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const result = { code, signal, stdout, stderr, timedOut };
      if (timedOut) {
        reject(new Error(
          `Command timed out after ${String(timeoutMs)} ms: ${commandPath} ${args.join(" ")}`,
        ));
      } else if (code !== 0 && options.allowFailure !== true) {
        reject(new Error(
          `Command failed (${String(code)}): ${commandPath} ${args.join(" ")}\n${stdout}\n${stderr}`,
        ));
      } else {
        resolve(result);
      }
    });
  });
}

function remoteUri(authority, remotePath) {
  const encodedPath = remotePath
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  return `vscode-remote://${encodeURIComponent(authority)}${encodedPath}`;
}

async function runWsl(distribution, args, options = {}) {
  return await command("wsl.exe", ["-d", distribution, "-e", ...args], options);
}

async function readRemoteExtensionHostLog(distribution, remoteHome) {
  const logsRoot = `${remoteHome}/.vscode-server/data/logs`;
  const found = await runWsl(distribution, [
    "find",
    logsRoot,
    "-type",
    "f",
    "-name",
    "remoteexthost.log",
    "-printf",
    "%T@ %p\n",
  ], { allowFailure: true, timeoutMs: 30_000 });
  const candidates = found.stdout.split(/\r?\n/)
    .map((line) => {
      const separator = line.indexOf(" ");
      return separator > 0
        ? { timestamp: Number(line.slice(0, separator)), path: line.slice(separator + 1) }
        : undefined;
    })
    .filter((entry) => entry !== undefined && Number.isFinite(entry.timestamp))
    .sort((left, right) => right.timestamp - left.timestamp);
  const latest = candidates[0];
  if (!latest) return undefined;
  const tail = await runWsl(distribution, ["tail", "-n", "200", latest.path], {
    allowFailure: true,
    timeoutMs: 30_000,
  });
  return {
    path: latest.path,
    text: `${tail.stdout}${tail.stderr}`.trim(),
  };
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function sameProcessIdentity(left, right) {
  return left.pid === right.pid
    && left.startedAt === right.startedAt;
}

function processIdentityKey(processInfo) {
  return `${String(processInfo.pid)}\0${processInfo.startedAt}`;
}

function recordProcessClaims(claims, processes) {
  for (const processInfo of processes) {
    claims.set(processIdentityKey(processInfo), processInfo);
  }
}

function relevantRemoteProcess(commandLine) {
  return /wslServer\.sh|(?:^|\/)code-server(?:\s|$)|server-main\.js|bootstrap-fork.*--type=(?:extensionHost|agentHost)|verible-verilog-ls|vhdl_ls/.test(
    commandLine,
  );
}

async function readRemoteProcessTable(distribution) {
  const result = await runWsl(distribution, [
    "ps",
    "-ww",
    "-e",
    "-o",
    "pid=,ppid=,lstart=,args=",
  ], { timeoutMs: 30_000 });
  return result.stdout
    .split(/\r?\n/)
    .map((line) => {
      const match =
        /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(\d+)\s+(\S+)\s+(\d+)\s+(.*)$/.exec(
          line,
        );
      if (!match) return undefined;
      return {
        pid: Number(match[1]),
        parentPid: Number(match[2]),
        startedAt: `${match[3]} ${match[4]} ${match[5]} ${match[6]} ${match[7]}`,
        commandLine: match[8],
      };
    })
    .filter((entry) => entry !== undefined);
}

async function readRemoteRunTokenPids(distribution, runToken) {
  const script = [
    "needle=\"ONE_VERILOG_WSL_RUN_TOKEN=$ONE_VERILOG_OWNERSHIP_PROBE_TOKEN\"",
    "for env_path in /proc/[0-9]*/environ; do",
    "  [ -r \"$env_path\" ] || continue",
    "  if tr '\\0' '\\n' < \"$env_path\" 2>/dev/null | grep -Fqx \"$needle\"; then",
    "    pid=${env_path#/proc/}",
    "    printf '%s\\n' \"${pid%/environ}\"",
    "  fi",
    "done",
  ].join("\n");
  const result = await runWsl(distribution, ["sh", "-c", script], {
    allowFailure: true,
    env: withWslEnvVariable(
      process.env,
      "ONE_VERILOG_OWNERSHIP_PROBE_TOKEN",
      runToken,
    ),
    timeoutMs: 30_000,
  });
  if (result.code !== 0) {
    throw new Error(
      `Unable to inspect WSL process ownership: ${result.stderr.trim()}`,
    );
  }
  return new Set(
    result.stdout
      .split(/\r?\n/)
      .map((value) => Number(value.trim()))
      .filter((pid) => Number.isSafeInteger(pid) && pid > 0),
  );
}

async function snapshotRemoteRunProcesses(
  distribution,
  runToken,
  runDirectoryWsl,
  serverDataRootWsl,
  extensionRootWsl,
) {
  const [table, tokenPids] = await Promise.all([
    readRemoteProcessTable(distribution),
    readRemoteRunTokenPids(distribution, runToken),
  ]);
  const byPid = new Map(table.map((entry) => [entry.pid, entry]));
  const ownedPids = new Set(tokenPids);
  for (const entry of table) {
    if (
      entry.commandLine.includes(runDirectoryWsl)
      || entry.commandLine.includes(runToken)
    ) {
      ownedPids.add(entry.pid);
    }
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const entry of table) {
      if (
        !ownedPids.has(entry.pid)
        && ownedPids.has(entry.parentPid)
        && byPid.has(entry.parentPid)
      ) {
        ownedPids.add(entry.pid);
        changed = true;
      }
    }
  }
  return {
    relevant: table
      .filter((entry) =>
        relevantRemoteProcess(entry.commandLine)
        || ownedPids.has(entry.pid))
      .map((entry) => ({
        ...entry,
        ownership: ownedPids.has(entry.pid) ? "run-token-or-path" : "unknown",
        dedicatedRunServer:
          serverDataRootWsl !== undefined
          && extensionRootWsl !== undefined
          && entry.commandLine.includes(serverDataRootWsl)
          && entry.commandLine.includes(extensionRootWsl)
          && /server-main\.js|(?:^|\/)code-server(?:\s|$)/.test(
            entry.commandLine,
          ),
      })),
    owned: table
      .filter((entry) => ownedPids.has(entry.pid))
      .map((entry) => ({
        ...entry,
        ownership: "run-token-or-path",
        dedicatedRunServer:
          serverDataRootWsl !== undefined
          && extensionRootWsl !== undefined
          && entry.commandLine.includes(serverDataRootWsl)
          && entry.commandLine.includes(extensionRootWsl)
          && /server-main\.js|(?:^|\/)code-server(?:\s|$)/.test(
            entry.commandLine,
          ),
      })),
  };
}

const windowsProcessQuery = [
  "$ErrorActionPreference = 'Stop'",
  "$items = Get-CimInstance Win32_Process | Where-Object { $_.Name -match '(?i)^(code|wsl|windowsterminal)(\\.exe)?$' } | ForEach-Object { $startedAt = if ($null -ne $_.CreationDate) { $_.CreationDate.ToUniversalTime().ToString('o') } else { '' }; [pscustomobject]@{ pid = [int]$_.ProcessId; parentPid = [int]$_.ParentProcessId; startedAt = $startedAt; executable = $_.ExecutablePath; commandLine = $_.CommandLine } }",
  "@($items) | ConvertTo-Json -Compress",
].join("; ");

async function readWindowsProcesses() {
  const result = await command(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", windowsProcessQuery],
    { timeoutMs: 30_000 },
  );
  const text = result.stdout.trim();
  if (!text) return [];
  const parsed = JSON.parse(text);
  return (Array.isArray(parsed) ? parsed : [parsed])
    .filter((entry) =>
      Number.isSafeInteger(entry?.pid)
      && Number.isSafeInteger(entry?.parentPid)
      && typeof entry?.startedAt === "string")
    .map((entry) => ({
      pid: entry.pid,
      parentPid: entry.parentPid,
      startedAt: entry.startedAt,
      executable: entry.executable ?? "",
      commandLine: entry.commandLine ?? "",
    }));
}

function classifyWindowsRunProcesses(
  processes,
  runDirectory,
  runCreatedAtMs,
) {
  const normalizedRunDirectory = runDirectory.toLowerCase();
  const byPid = new Map(processes.map((entry) => [entry.pid, entry]));
  const ownedPids = new Set();
  for (const entry of processes) {
    const created = Date.parse(entry.startedAt);
    if (
      Number.isFinite(created)
      && created >= runCreatedAtMs - 2_000
      && entry.commandLine.toLowerCase().includes(normalizedRunDirectory)
    ) {
      ownedPids.add(entry.pid);
    }
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const entry of processes) {
      if (
        !ownedPids.has(entry.pid)
        && ownedPids.has(entry.parentPid)
        && byPid.has(entry.parentPid)
      ) {
        ownedPids.add(entry.pid);
        changed = true;
      }
    }
  }
  return processes
    .filter((entry) => ownedPids.has(entry.pid))
    .map((entry) => ({
      ...entry,
      ownership: "unique-run-path-or-descendant",
    }));
}

function remoteTargetIsEligible(processInfo, claims, baseline) {
  return processInfo.ownership === "run-token-or-path"
    && claims.has(processIdentityKey(processInfo))
    && !baseline.some((entry) =>
      sameProcessIdentity(entry, processInfo));
}

async function waitForRemoteTargetsToExit(
  distribution,
  runToken,
  runDirectoryWsl,
  serverDataRootWsl,
  extensionRootWsl,
  targetKeys,
  timeoutMs,
) {
  const deadline = Date.now() + timeoutMs;
  let snapshot = await snapshotRemoteRunProcesses(
    distribution,
    runToken,
    runDirectoryWsl,
    serverDataRootWsl,
    extensionRootWsl,
  );
  const targetStillPresent = () => snapshot.relevant.some((entry) =>
    targetKeys.has(processIdentityKey(entry)));
  while (targetStillPresent() && Date.now() < deadline) {
    await delay(200);
    snapshot = await snapshotRemoteRunProcesses(
      distribution,
      runToken,
      runDirectoryWsl,
      serverDataRootWsl,
      extensionRootWsl,
    );
  }
  return snapshot;
}

async function terminateRemoteRunProcesses(
  distribution,
  runToken,
  runDirectoryWsl,
  serverDataRootWsl,
  extensionRootWsl,
  claims,
  baseline,
  timeoutMs,
) {
  const before = await snapshotRemoteRunProcesses(
    distribution,
    runToken,
    runDirectoryWsl,
    serverDataRootWsl,
    extensionRootWsl,
  );
  const ownedServers = before.owned.filter((entry) =>
    /server-main\.js|(?:^|\/)code-server(?:\s|$)/.test(entry.commandLine));
  const nonDedicatedServers = ownedServers.filter((entry) =>
    entry.dedicatedRunServer !== true);
  if (nonDedicatedServers.length > 0) {
    return {
      before,
      after: before,
      signals: [],
      rejectedSharedServerCandidates: nonDedicatedServers,
    };
  }
  const unclaimedOwned = before.owned.filter((entry) =>
    !claims.has(processIdentityKey(entry)));
  if (unclaimedOwned.length > 0) {
    return {
      before,
      after: before,
      signals: [],
      rejectedUnclaimedProcesses: unclaimedOwned,
    };
  }
  const signals = [];
  const initialTargets = before.owned.filter((entry) =>
    remoteTargetIsEligible(entry, claims, baseline));
  const initialTargetKeys = new Set(
    initialTargets.map((entry) => processIdentityKey(entry)),
  );
  if (initialTargets.length > 0) {
    const immediate = await snapshotRemoteRunProcesses(
      distribution,
      runToken,
      runDirectoryWsl,
      serverDataRootWsl,
      extensionRootWsl,
    );
    const immediateUnclaimed = immediate.owned.filter((entry) =>
      !claims.has(processIdentityKey(entry)));
    if (immediateUnclaimed.length > 0) {
      return {
        before,
        after: immediate,
        signals: [],
        rejectedUnclaimedProcesses: immediateUnclaimed,
      };
    }
    const verifiedTargets = initialTargets.filter((target) =>
      immediate.relevant.some((current) =>
        sameProcessIdentity(current, target)
        && remoteTargetIsEligible(current, claims, baseline)));
    if (verifiedTargets.length > 0) {
      const term = await runWsl(
        distribution,
        ["kill", "-TERM", ...verifiedTargets.map((entry) => String(entry.pid))],
        { allowFailure: true, timeoutMs: 10_000 },
      );
      signals.push({
        signal: "SIGTERM",
        targets: verifiedTargets,
        code: term.code,
        stderr: term.stderr.trim(),
      });
    }
  }
  const afterTerm = await waitForRemoteTargetsToExit(
    distribution,
    runToken,
    runDirectoryWsl,
    serverDataRootWsl,
    extensionRootWsl,
    initialTargetKeys,
    Math.min(timeoutMs, 5_000),
  );
  const afterTermTargets = afterTerm.relevant.filter((entry) =>
    initialTargetKeys.has(processIdentityKey(entry))
    && remoteTargetIsEligible(entry, claims, baseline));
  if (afterTermTargets.length > 0) {
    const immediate = await snapshotRemoteRunProcesses(
      distribution,
      runToken,
      runDirectoryWsl,
      serverDataRootWsl,
      extensionRootWsl,
    );
    const immediateUnclaimed = immediate.owned.filter((entry) =>
      !claims.has(processIdentityKey(entry)));
    if (immediateUnclaimed.length > 0) {
      return {
        before,
        after: immediate,
        signals,
        rejectedUnclaimedProcesses: immediateUnclaimed,
      };
    }
    const verifiedTargets = afterTermTargets.filter((target) =>
      immediate.relevant.some((current) =>
        sameProcessIdentity(current, target)
        && remoteTargetIsEligible(current, claims, baseline)));
    if (verifiedTargets.length > 0) {
      const kill = await runWsl(
        distribution,
        ["kill", "-KILL", ...verifiedTargets.map((entry) => String(entry.pid))],
        { allowFailure: true, timeoutMs: 10_000 },
      );
      signals.push({
        signal: "SIGKILL",
        targets: verifiedTargets,
        code: kill.code,
        stderr: kill.stderr.trim(),
      });
    }
  }
  const after = afterTermTargets.length > 0
    ? await waitForRemoteTargetsToExit(
      distribution,
      runToken,
      runDirectoryWsl,
      serverDataRootWsl,
      extensionRootWsl,
      initialTargetKeys,
      Math.min(timeoutMs, 5_000),
    )
    : afterTerm;
  return { before, after, signals };
}

async function waitForWindowsRunProcessesToExit(
  runDirectory,
  runCreatedAtMs,
  timeoutMs,
) {
  const deadline = Date.now() + timeoutMs;
  let processes = await readWindowsProcesses();
  let owned = classifyWindowsRunProcesses(
    processes,
    runDirectory,
    runCreatedAtMs,
  );
  while (owned.length > 0 && Date.now() < deadline) {
    await delay(200);
    processes = await readWindowsProcesses();
    owned = classifyWindowsRunProcesses(
      processes,
      runDirectory,
      runCreatedAtMs,
    );
  }
  return { processes, owned };
}

async function terminateWindowsRunProcesses(
  runDirectory,
  runCreatedAtMs,
  timeoutMs,
) {
  const before = await readWindowsProcesses();
  const initialOwned = classifyWindowsRunProcesses(
    before,
    runDirectory,
    runCreatedAtMs,
  );
  const signals = [];
  const deadline = Date.now() + Math.min(timeoutMs, 10_000);
  while (Date.now() < deadline) {
    const current = await readWindowsProcesses();
    const owned = classifyWindowsRunProcesses(
      current,
      runDirectory,
      runCreatedAtMs,
    );
    if (owned.length === 0) break;
    for (const target of owned) {
      const verified = await readWindowsProcesses();
      const verifiedTarget = classifyWindowsRunProcesses(
        verified,
        runDirectory,
        runCreatedAtMs,
      ).find((candidate) =>
        candidate.pid === target.pid
        && candidate.startedAt === target.startedAt);
      if (!verifiedTarget) continue;
      const result = await command(
        "taskkill.exe",
        ["/F", "/PID", String(verifiedTarget.pid)],
        { allowFailure: true, timeoutMs: 10_000 },
      );
      signals.push({
        signal: "taskkill-force",
        target: verifiedTarget,
        code: result.code,
        stdout: result.stdout.trim(),
        stderr: result.stderr.trim(),
      });
    }
    await delay(250);
  }
  const after = await waitForWindowsRunProcessesToExit(
    runDirectory,
    runCreatedAtMs,
    Math.min(timeoutMs, 5_000),
  );
  return { before, initialOwned, after, signals };
}

function newProcesses(current, baseline) {
  return current.filter((entry) =>
    !baseline.some((existing) => sameProcessIdentity(entry, existing)));
}

function disappearedProcesses(baseline, current) {
  return baseline.filter((entry) =>
    !current.some((existing) => sameProcessIdentity(entry, existing)));
}

async function toWslPath(distribution, windowsPath) {
  const result = await runWsl(
    distribution,
    ["wslpath", "-u", windowsPath],
    { timeoutMs: 30_000 },
  );
  const converted = result.stdout.trim();
  if (!converted.startsWith("/")) {
    throw new Error(`wslpath returned a non-Linux path: ${converted}`);
  }
  return converted;
}

async function writeRunLog(runDirectory, message) {
  const line = `[${new Date().toISOString()}] ${message}\n`;
  process.stdout.write(line);
  await appendFile(path.join(runDirectory, "runner.log"), line, "utf8");
}

async function packageHarness(runDirectory) {
  const vsceRoot = path.join(repositoryRoot, "node_modules", "@vscode", "vsce");
  const packageJson = JSON.parse(
    await readFile(path.join(vsceRoot, "package.json"), "utf8"),
  );
  const bin = typeof packageJson.bin === "string"
    ? packageJson.bin
    : Object.values(packageJson.bin ?? {})[0];
  if (typeof bin !== "string") throw new Error("Unable to locate the installed vsce CLI.");
  const harnessVsix = path.join(runDirectory, "one-verilog-wsl-host.vsix");
  const result = await command(process.execPath, [
    path.join(vsceRoot, bin),
    "package",
    "--no-dependencies",
    "--allow-missing-repository",
    "--out",
    harnessVsix,
  ], {
    cwd: harnessRoot,
    timeoutMs: 60_000,
  });
  await writeRunLog(runDirectory, `Harness package stdout:\n${result.stdout}`);
  if (result.stderr.trim()) {
    await writeRunLog(runDirectory, `Harness package stderr:\n${result.stderr}`);
  }
  await access(harnessVsix);
  return harnessVsix;
}

async function launchRemoteHost(options) {
  const {
    codeExecutable,
    claimRemoteProcesses,
    extensionRootWindows,
    serverDataRootWindows,
    workspaceUri,
    resultFile,
    runDirectory,
    runToken,
    postResultExitTimeoutMs = 10_000,
    timeoutMs,
    remoteHome,
    testPhase,
  } = options;
  const localUserData = path.join(runDirectory, "local-user-data");
  await mkdir(localUserData, { recursive: true });
  const args = [
    `--remote=wsl+${options.distribution}`,
    `--file-uri=${workspaceUri}`,
    `--user-data-dir=${localUserData}`,
    `--extensions-dir=${extensionRootWindows}`,
    "--disable-workspace-trust",
    "--skip-welcome",
    "--skip-release-notes",
    "--disable-telemetry",
    "--new-window",
    "--wait",
  ];
  const child = spawn(codeExecutable, args, {
    cwd: runDirectory,
    env: withWslEnvVariable(
      withWslEnvVariable(
        withWslPathVariable(
          process.env,
          "ONE_VERILOG_WSL_EXTENSIONS",
          extensionRootWindows,
        ),
        "ONE_VERILOG_WSL_SERVER_DATA",
        serverDataRootWindows,
        { translatePath: true },
      ),
      "ONE_VERILOG_WSL_RUN_TOKEN",
      runToken,
    ),
    shell: false,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const appendOutput = async (prefix, chunk) => {
    const text = chunk.toString("utf8");
    if (text) await writeRunLog(runDirectory, `${prefix}${text.trimEnd()}`);
  };
  child.stdout.on("data", (chunk) => {
    void appendOutput("Code stdout: ", chunk);
  });
  child.stderr.on("data", (chunk) => {
    void appendOutput("Code stderr: ", chunk);
  });
  const spawnError = new Promise((_, reject) => {
    child.once("error", reject);
  });
  const exited = new Promise((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  const deadline = Date.now() + timeoutMs;
  let nextProcessClaimAt = Date.now();
  let hostResult;
  while (Date.now() < deadline) {
    if (claimRemoteProcesses && Date.now() >= nextProcessClaimAt) {
      await claimRemoteProcesses();
      nextProcessClaimAt = Date.now() + 750;
    }
    if (fs.existsSync(resultFile)) {
      try {
        hostResult = JSON.parse(await readFile(resultFile, "utf8"));
        await claimRemoteProcesses?.();
        break;
      } catch (error) {
        await writeRunLog(
          runDirectory,
          `Result file is not complete yet: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    const exit = await Promise.race([
      exited.then((value) => ({ exited: true, value })),
      new Promise((resolve) => setTimeout(() => resolve({ exited: false }), 200)),
      spawnError.then((error) => ({ failed: true, error })),
    ]);
    if (exit.exited) {
      await claimRemoteProcesses?.();
      const remoteLog = await readRemoteExtensionHostLog(
        options.distribution,
        remoteHome,
      );
      if (remoteLog) {
        await writeRunLog(
          runDirectory,
          `Remote extension-host log ${remoteLog.path}:\n${remoteLog.text}`,
        );
      }
      throw new WslHostError(
        `Code exited before the WSL harness result was written (code ${String(exit.value.code)}, signal ${String(exit.value.signal)}).`,
        remoteLog ? { remoteLog } : undefined,
      );
    }
    if (exit.failed) {
      const remoteLog = await readRemoteExtensionHostLog(
        options.distribution,
        remoteHome,
      );
      throw new WslHostError(
        `Unable to start Code for the WSL acceptance run: ${exit.error instanceof Error ? exit.error.message : String(exit.error)}`,
        remoteLog ? { remoteLog } : undefined,
      );
    }
  }
  if (!hostResult) {
    await claimRemoteProcesses?.();
    const remoteLog = await readRemoteExtensionHostLog(
      options.distribution,
      remoteHome,
    );
    if (remoteLog) {
      await writeRunLog(
        runDirectory,
        `Remote extension-host log ${remoteLog.path}:\n${remoteLog.text}`,
      );
    }
    throw new WslHostError(
      `Timed out after ${String(timeoutMs)} ms waiting for ${resultFile}. The run directory was retained for diagnosis.`,
      {
        phase: "deadline",
        testPhase,
        launcherPid: child.pid,
        launchArgs: args,
        ...(remoteLog ? { remoteLog } : {}),
      },
    );
  }
  const exit = await Promise.race([
    exited,
    new Promise((resolve) =>
      setTimeout(() => resolve(undefined), postResultExitTimeoutMs)),
  ]);
  if (exit === undefined && child.exitCode === null) {
    const remoteLog = await readRemoteExtensionHostLog(
      options.distribution,
      remoteHome,
    );
    throw new WslHostError(
      `The WSL harness wrote ${resultFile}, but the Windows Code launcher did not exit within ${String(postResultExitTimeoutMs)} ms. Final cleanup will verify and terminate only run-owned processes.`,
      {
        phase: "host-result-but-hang",
        testPhase,
        hostResult,
        launcherPid: child.pid,
        launchArgs: args,
        ...(remoteLog ? { remoteLog } : {}),
      },
    );
  }
  return {
    hostResult,
    launchArgs: args,
    launcherPid: child.pid,
    launcherExit: exit,
  };
}

async function writeResult(value) {
  await mkdir(path.dirname(resultPath), { recursive: true });
  const temporary = `${resultPath}.${String(process.pid)}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  await fs.promises.rename(temporary, resultPath);
}

function recoveryRunDirectory(value) {
  const runRoot = path.resolve(repositoryRoot, ".research", "wsl-host-runs");
  const relativeCandidate =
    value.includes("/") || value.includes("\\")
      ? path.resolve(repositoryRoot, value)
      : path.join(runRoot, value);
  const resolved = path.resolve(
    path.isAbsolute(value) ? value : relativeCandidate,
  );
  if (path.dirname(resolved) !== runRoot) {
    throw new WslHostError(
      `Recovery path must be an immediate child of ${runRoot}: ${resolved}`,
    );
  }
  return { runRoot, runDirectory: resolved };
}

async function readSavedClaims(runDirectory) {
  const claimsPath = path.join(runDirectory, "process-claims.json");
  if (fs.existsSync(claimsPath)) {
    const saved = JSON.parse(await readFile(claimsPath, "utf8"));
    return Array.isArray(saved) ? saved : saved.claims ?? [];
  }
  const saved = JSON.parse(await readFile(resultPath, "utf8"));
  if (
    saved.artifacts?.runDirectory === undefined
    || path.resolve(saved.artifacts.runDirectory) !== path.resolve(runDirectory)
  ) {
    throw new WslHostError(
      `The global result does not describe recovery run ${runDirectory}.`,
    );
  }
  return saved.processes?.claimedRemoteAtLaunch ?? [];
}

async function recoverAbandonedRun(options) {
  const { runRoot, runDirectory } = recoveryRunDirectory(options.recoverRun);
  const markerPath = path.join(runDirectory, runOwnershipFile);
  const marker = JSON.parse(await readFile(markerPath, "utf8"));
  if (!await verifyRunDirectoryOwnership(runRoot, runDirectory, marker)) {
    throw new WslHostError(
      `Run ownership verification failed for ${runDirectory}.`,
    );
  }
  const distribution = process.env.WSL_DISTRO ?? "FedoraLinux-44";
  const serverDataRootWindows = path.join(runDirectory, "server-data");
  const extensionRootWindows = path.join(runDirectory, "extensions");
  const [serverDataRootWsl, extensionRootWsl] = await Promise.all([
    toWslPath(distribution, serverDataRootWindows),
    toWslPath(distribution, extensionRootWindows),
  ]);
  const savedClaims = await readSavedClaims(runDirectory);
  const claims = new Map();
  recordProcessClaims(claims, savedClaims);
  const savedResult = JSON.parse(await readFile(resultPath, "utf8"));
  const baseline = savedResult.artifacts?.runDirectory !== undefined
    && path.resolve(savedResult.artifacts.runDirectory)
      === path.resolve(runDirectory)
    ? savedResult.processes?.before?.remoteRelevant ?? []
    : [];
  const current = await snapshotRemoteRunProcesses(
    distribution,
    marker.token,
    await toWslPath(distribution, runDirectory),
    serverDataRootWsl,
    extensionRootWsl,
  );
  const claimedLive = current.owned.filter((entry) =>
    claims.has(processIdentityKey(entry)));
  const unclaimedOwned = current.owned.filter((entry) =>
    !claims.has(processIdentityKey(entry)));
  const baselineOwned = current.owned.filter((entry) =>
    baseline.some((baselineProcess) =>
      sameProcessIdentity(baselineProcess, entry)));
  const unsafeServers = current.owned.filter((entry) =>
    /server-main\.js|(?:^|\/)code-server(?:\s|$)/.test(entry.commandLine)
    && entry.dedicatedRunServer !== true);
  const safeToSignal =
    unclaimedOwned.length === 0
    && baselineOwned.length === 0
    && unsafeServers.length === 0;
  let termination;
  let final = current;
  if (options.executeRecovery && safeToSignal && claimedLive.length > 0) {
    termination = await terminateRemoteRunProcesses(
      distribution,
      marker.token,
      await toWslPath(distribution, runDirectory),
      serverDataRootWsl,
      extensionRootWsl,
      claims,
      baseline,
      10_000,
    );
    final = await snapshotRemoteRunProcesses(
      distribution,
      marker.token,
      await toWslPath(distribution, runDirectory),
      serverDataRootWsl,
      extensionRootWsl,
    );
  }
  const residualOwned = final.owned.filter((entry) =>
    claims.has(processIdentityKey(entry)));
  const residualUnclaimed = final.owned.filter((entry) =>
    !claims.has(processIdentityKey(entry)));
  const windowsOwned = classifyWindowsRunProcesses(
    await readWindowsProcesses(),
    runDirectory,
    Date.parse(marker.createdAt),
  );
  const passed = safeToSignal
    && residualOwned.length === 0
    && residualUnclaimed.length === 0
    && windowsOwned.length === 0;
  const recovery = {
    protocolVersion: 1,
    mode: options.executeRecovery ? "execute" : "dry-run",
    runDirectory,
    runToken: marker.token,
    serverDataRootWsl,
    extensionRootWsl,
    frozenClaimCount: claims.size,
    currentClaimedLive: claimedLive,
    unclaimedOwned,
    baselineOwned,
    unsafeServers,
    safeToSignal,
    termination,
    finalClaimedResidual: residualOwned,
    finalUnclaimedResidual: residualUnclaimed,
    windowsOwnedNotSignaled: windowsOwned,
    runDirectoryRetained: true,
    passed,
  };
  await writeFile(
    path.join(runDirectory, "recovery-result.json"),
    `${JSON.stringify(recovery, null, 2)}\n`,
    "utf8",
  );
  process.stdout.write(`${JSON.stringify(recovery, null, 2)}\n`);
  return recovery;
}

async function main(options) {
  const startedAt = new Date().toISOString();
  const started = Date.now();
  const result = {
    protocolVersion: 1,
    startedAt,
    passed: false,
    blockers: [],
    cleanup: {
      attempted: false,
      passed: false,
      status: "not-started",
      failures: [],
    },
  };
  let distribution;
  let remoteHome;
  let remoteExtensionsDir;
  let extensionRootWindows;
  let extensionRootWsl;
  let serverDataRootWindows;
  let serverDataRootWsl;
  let runDirectory;
  let runDirectoryWsl;
  let runOwnership;
  let runToken;
  let runCreatedAtMs;
  let runnerLogReady = false;
  let globalExtensionsBefore;
  let productDirectoriesBefore;
  let harnessDirectoriesBefore;
  let remoteProcessesBefore;
  let windowsProcessesBefore;
  let launchAttempted = false;
  let claimRemoteProcesses;
  const claimedRemoteProcesses = new Map();
  let keepRunDirectory = false;

  try {
    if (process.platform !== "win32") {
      throw new WslHostError("This runner must be launched from Windows.");
    }
    keepRunDirectory = options.keep;
    if (options.cleanupTest !== undefined) {
      result.cleanupTest = {
        name: options.cleanupTest,
        expectedFailure: true,
      };
    }
    const rootPackage = JSON.parse(
      await readFile(path.join(repositoryRoot, "package.json"), "utf8"),
    );
    const harnessPackage = JSON.parse(
      await readFile(path.join(harnessRoot, "package.json"), "utf8"),
    );
    const defaultVsix = path.join(
      repositoryRoot,
      `one-verilog-${String(rootPackage.version)}.vsix`,
    );
    const productVsixCandidate = options.vsix === undefined
      ? defaultVsix
      : path.resolve(options.vsix);
    result.artifacts = {
      productVsix: path.resolve(productVsixCandidate),
      expectedProductVersion: rootPackage.version,
    };
    try {
      await access(productVsixCandidate);
    } catch (error) {
      result.blockers.push(
        `Final product VSIX is unavailable: ${productVsixCandidate}. Build the final one-verilog ${String(rootPackage.version)} VSIX and rerun with --vsix=<path>. Access error: ${error instanceof Error ? error.message : String(error)}`,
      );
      throw new WslHostError(result.blockers.at(-1));
    }

    distribution = process.env.WSL_DISTRO ?? "FedoraLinux-44";
    const codeServer = process.env.WSL_CODE_SERVER;
    if (!codeServer) {
      throw new Error("Set WSL_CODE_SERVER to the installed VS Code Server executable in WSL.");
    }
    const codeExecutable = process.env.VSCODE_EXECUTABLE
      ?? "D:\\Programs\\VS Code\\Code.exe";
    const veribleWindowsDirectory = process.env.WSL_VERIBLE_DIR
      ? path.resolve(process.env.WSL_VERIBLE_DIR)
      : path.join(
          repositoryRoot,
          ".research",
          "tools",
          "verible-linux",
          "verible-v0.0-4298-g085eef05",
          "bin",
        );
    const archiveWindowsPath = process.env.WSL_VERIBLE_ARCHIVE
      ? path.resolve(process.env.WSL_VERIBLE_ARCHIVE)
      : path.join(
          repositoryRoot,
          ".research",
          "tools",
          "verible-linux-x64.tar.gz",
        );
    await Promise.all([
      access(codeExecutable),
      access(veribleWindowsDirectory),
      access(archiveWindowsPath),
    ]);
    const inspected = await inspectVsix(productVsixCandidate, rootPackage.version);
    result.artifacts.productVsixSha256 = inspected.sha256;
    result.artifacts.productPackage = {
      id: productId,
      version: inspected.packageJson.version,
    };

    const archiveBytes = await readFile(archiveWindowsPath);
    const archiveSha256 = sha256(archiveBytes);
    if (archiveSha256 !== inspected.linuxAsset.sha256) {
      throw new Error(
        `Linux Verible archive hash ${archiveSha256} does not match packaged manifest ${String(inspected.linuxAsset.sha256)}.`,
      );
    }

    await runWsl(distribution, ["test", "-x", codeServer]);
    const serverVersionResult = await runWsl(distribution, [codeServer, "--version"]);
    const [serverVersion, serverCommit, serverArch] = serverVersionResult.stdout
      .split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    if (!serverVersion || !serverCommit || !serverArch) {
      throw new Error(`Unable to parse code-server version output: ${serverVersionResult.stdout}`);
    }
    const codeServerMatch = /\.vscode-server\/bin\/([0-9a-f]{40})\/bin\/code-server$/.exec(codeServer);
    if (!codeServerMatch || codeServerMatch[1] !== serverCommit) {
      throw new Error(
        `WSL_CODE_SERVER commit does not match the running server (${serverCommit}): ${codeServer}`,
      );
    }
    const remoteHomeResult = await runWsl(distribution, ["printenv", "HOME"]);
    remoteHome = remoteHomeResult.stdout.trim();
    if (!remoteHome.startsWith("/")) throw new Error(`Invalid WSL HOME: ${remoteHome}`);
    remoteExtensionsDir = `${remoteHome}/.vscode-server/extensions`;
    const serverCommitRoot = path.posix.dirname(path.posix.dirname(codeServer));
    if (path.posix.basename(serverCommitRoot) !== serverCommit) {
      throw new Error(
        `Unable to derive the code-server commit root from ${codeServer}.`,
      );
    }
    const serverNode = path.posix.join(serverCommitRoot, "node");
    await runWsl(distribution, ["test", "-x", serverNode]);
    const distroRelease = await runWsl(distribution, ["cat", "/etc/os-release"]);
    const distroName = /^PRETTY_NAME="?([^"\r\n]+)"?/m.exec(distroRelease.stdout)?.[1]
      ?? distribution;
    const veribleVersionResult = await runWsl(distribution, [
      path.posix.join(await toWslPath(distribution, veribleWindowsDirectory), "verible-verilog-format"),
      "--version",
    ]);
    if (!veribleVersionResult.stdout.includes(inspected.verible.version)) {
      throw new Error(
        `Linux Verible version mismatch: ${veribleVersionResult.stdout.trim()}`,
      );
    }
    const vhdlLsProbe = await runWsl(
      distribution,
      ["which", "vhdl_ls"],
      { allowFailure: true, timeoutMs: 10_000 },
    );
    const globalVhdlLsCommand = vhdlLsProbe.code === 0
      ? vhdlLsProbe.stdout.trim() || undefined
      : undefined;
    globalExtensionsBefore = await snapshotRemoteExtensionDirectory(
      distribution,
      remoteExtensionsDir,
    );
    productDirectoriesBefore = extensionEntriesForId(
      globalExtensionsBefore,
      productId,
    );
    harnessDirectoriesBefore = extensionEntriesForId(
      globalExtensionsBefore,
      harnessId,
    );
    if (productDirectoriesBefore.length > 0) {
      throw new WslHostError(
        `Remote product extension ${productId} already exists in the user extension directory. Refusing to run or alter it; the user installation is unchanged.`,
        {
          directories: productDirectoriesBefore,
        },
      );
    }
    if (harnessDirectoriesBefore.length > 0) {
      throw new WslHostError(
        `Remote harness extension ${harnessId} already exists in the user extension directory. Refusing to run or alter it; the user installation is unchanged.`,
        {
          directories: harnessDirectoriesBefore,
        },
      );
    }
    result.globalExtensionRegistry = {
      before: globalExtensionsBefore,
      productDirectoriesBefore,
      harnessDirectoriesBefore,
      after: undefined,
      productDirectoriesAfter: undefined,
      harnessDirectoriesAfter: undefined,
    };
    const runId = `${new Date().toISOString().replaceAll(":", "-").replaceAll(".", "-")}-${String(process.pid)}-${randomUUID().slice(0, 8)}`;
    const runRoot = path.join(
      repositoryRoot,
      ".research",
      "wsl-host-runs",
    );
    ({
      runDirectory,
      ownership: runOwnership,
    } = await createOwnedRunDirectory(runRoot, runId));
    runToken = runOwnership.token;
    runCreatedAtMs = Date.parse(runOwnership.createdAt);
    await writeFile(path.join(runDirectory, "runner.log"), "", "utf8");
    runnerLogReady = true;
    result.artifacts.runDirectory = runDirectory;
    const archiveWsl = await toWslPath(distribution, archiveWindowsPath);
    const veribleDirectoryWsl = await toWslPath(distribution, veribleWindowsDirectory);
    const repositoryWsl = await toWslPath(distribution, repositoryRoot);
    runDirectoryWsl = await toWslPath(distribution, runDirectory);
    if (expectedRemoteRepository) assert.equal(repositoryWsl, expectedRemoteRepository);
    remoteProcessesBefore = await snapshotRemoteRunProcesses(
      distribution,
      runToken,
      runDirectoryWsl,
      undefined,
      undefined,
    );
    windowsProcessesBefore = await readWindowsProcesses();
    result.processes = {
      before: {
        remoteRelevant: remoteProcessesBefore.relevant,
        remoteOwned: remoteProcessesBefore.owned,
        windows: windowsProcessesBefore,
      },
      after: undefined,
      cleanup: undefined,
    };
    const baselineServers = remoteProcessesBefore.relevant.filter((entry) =>
      /server-main\.js|(?:^|\/)code-server(?:\s|$)/.test(entry.commandLine));
    if (baselineServers.length > 0) {
      throw new WslHostError(
        "A WSL code-server is already running. Refusing to share it because a run-local server data directory cannot be guaranteed for that process.",
        { baselineServers },
      );
    }
    result.environment = {
      distro: distribution,
      distroName,
      codeServer,
      serverVersion,
      serverCommit,
      serverArch,
      serverNode,
      remoteExtensionsDir,
      extensionRootWsl: undefined,
      codeExecutable,
      veribleDirectory: veribleDirectoryWsl,
      veribleVersion: inspected.verible.version,
      globalVhdlLsCommand,
      repository: repositoryWsl,
    };

    serverDataRootWindows = path.join(runDirectory, "server-data");
    await mkdir(serverDataRootWindows, { mode: 0o700 });
    serverDataRootWsl = await toWslPath(
      distribution,
      serverDataRootWindows,
    );
    result.environment.serverDataRootWsl = serverDataRootWsl;
    extensionRootWindows = path.join(runDirectory, "extensions");
    await mkdir(extensionRootWindows, { mode: 0o700 });
    const remoteWslExtension = await findLocalRemoteWslExtension();
    const remoteWslExtensionDirectory = path.join(
      extensionRootWindows,
      remoteWslExtension.name,
    );
    await cp(
      remoteWslExtension.directory,
      remoteWslExtensionDirectory,
      { recursive: true, dereference: true, errorOnExist: true },
    );
    const remoteWslLauncher = await isolateRemoteWslServerExtensionRoot(
      remoteWslExtensionDirectory,
    );
    const productExtensionDirectory = path.join(
      extensionRootWindows,
      `${productId}-${String(inspected.packageJson.version)}`,
    );
    const productExtraction = await extractVsixExtension(
      inspected.bytes,
      inspected.entries,
      productExtensionDirectory,
    );
    const extractedProductPackage = JSON.parse(
      await readFile(
        path.join(productExtensionDirectory, "package.json"),
        "utf8",
      ),
    );
    assert.equal(extractedProductPackage.publisher, "local");
    assert.equal(extractedProductPackage.name, "one-verilog");
    assert.equal(extractedProductPackage.version, inspected.packageJson.version);

    const harnessVsix = await packageHarness(runDirectory);
    const harnessInspectionBuffer = await readFile(harnessVsix);
    const harnessEntries = readZipEntries(harnessInspectionBuffer);
    const harnessPackageEntry = harnessEntries.get("extension/package.json");
    if (!harnessPackageEntry) throw new Error("Packaged harness has no package.json.");
    const packagedHarness = JSON.parse(
      readZipEntry(harnessInspectionBuffer, harnessPackageEntry).toString("utf8"),
    );
    if (
      !Array.isArray(packagedHarness.extensionDependencies)
      || !packagedHarness.extensionDependencies.includes(productId)
    ) {
      throw new Error("Packaged harness does not depend on the product extension.");
    }
    result.artifacts.harnessVsix = harnessVsix;
    result.artifacts.harnessVsixSha256 = sha256(harnessInspectionBuffer);
    const harnessExtensionDirectory = path.join(
      extensionRootWindows,
      `${harnessId}-${String(harnessPackage.version)}`,
    );
    const harnessExtraction = await extractVsixExtension(
      harnessInspectionBuffer,
      harnessEntries,
      harnessExtensionDirectory,
    );
    const productExtensionPathWsl = await toWslPath(
      distribution,
      productExtensionDirectory,
    );
    const harnessExtensionPathWsl = await toWslPath(
      distribution,
      harnessExtensionDirectory,
    );
    extensionRootWsl = await toWslPath(
      distribution,
      extensionRootWindows,
    );
    result.environment.extensionRootWsl = extensionRootWsl;
    claimRemoteProcesses = async () => {
      const snapshot = await snapshotRemoteRunProcesses(
        distribution,
        runToken,
        runDirectoryWsl,
        serverDataRootWsl,
        extensionRootWsl,
      );
      recordProcessClaims(claimedRemoteProcesses, snapshot.owned);
      return snapshot;
    };
    const isolatedVhdlLsWindows = path.join(
      runDirectory,
      "isolated-missing-vhdl-ls",
      "bin",
      "vhdl_ls",
    );
    const isolatedVhdlLsWsl = await toWslPath(
      distribution,
      isolatedVhdlLsWindows,
    );

    const rootOneName = "root one α &";
    const rootTwoName = "root two β &";
    const workspaceRoot = path.join(runDirectory, "workspace");
    const rootOneWindows = path.join(workspaceRoot, rootOneName);
    const rootTwoWindows = path.join(workspaceRoot, rootTwoName);
    await cp(path.join(harnessRoot, "fixtures", "root-one"), rootOneWindows, {
      recursive: true,
    });
    await cp(path.join(harnessRoot, "fixtures", "root-two"), rootTwoWindows, {
      recursive: true,
    });
    const rootOneWsl = await toWslPath(distribution, rootOneWindows);
    const rootTwoWsl = await toWslPath(distribution, rootTwoWindows);
    const authority = `wsl+${distribution}`;
    const rootOneUri = remoteUri(authority, rootOneWsl);
    const rootTwoUri = remoteUri(authority, rootTwoWsl);
    const workspacePath = path.join(workspaceRoot, "workspace.code-workspace");
    await writeFile(workspacePath, `${JSON.stringify({
      folders: [
        { name: rootOneName, uri: rootOneUri },
        { name: rootTwoName, uri: rootTwoUri },
      ],
      settings: {
        "hdlToolkit.verible.path": veribleDirectoryWsl,
        "hdlToolkit.vhdlLs.path": isolatedVhdlLsWsl,
        "hdlToolkit.languageServices.enabled": true,
        "hdlToolkit.tools.timeoutMs": 30_000,
        "hdlToolkit.validation.verible.enabled": false,
      },
    }, null, 2)}\n`, "utf8");
    const workspaceWsl = await toWslPath(distribution, workspacePath);
    const workspaceUri = remoteUri(authority, workspaceWsl);
    const hostResultPath = path.join(runDirectory, "host-result.json");
    const requestPath = path.join(rootOneWindows, "wsl-host-request.json");
    const cleanupTestHooks = options.cleanupTest === "deadline"
      ? { beforeResultDelayMs: 60_000 }
      : options.cleanupTest === "host-result-hang"
        ? { holdAfterResultMs: 60_000 }
        : options.cleanupTest === "failure"
          ? { forceFailureMessage: "Intentional cleanup failure-path verification." }
          : undefined;
    const launchTimeoutMs = options.cleanupTest === "deadline"
      ? 3_000
      : options.timeoutMs;
    const postResultExitTimeoutMs = options.cleanupTest === "host-result-hang"
      ? 2_000
      : 10_000;
    const productExtensionPath = productExtensionPathWsl;
    const harnessExtensionPath = harnessExtensionPathWsl;
    await writeFile(requestPath, `${JSON.stringify({
      protocolVersion: 1,
      resultPath: path.posix.join(runDirectoryWsl, "host-result.json"),
      cacheRoot: path.posix.join(runDirectoryWsl, "cache"),
      ...(cleanupTestHooks === undefined
        ? {}
        : { testHooks: cleanupTestHooks }),
      expected: {
        productId,
        productVersion: inspected.packageJson.version,
        productVsixSha256: inspected.sha256,
        extensionLoadMode: "isolatedExtensionsDir",
        extensionRoot: extensionRootWsl,
        productExtensionPath,
        harnessId,
        harnessVersion: harnessPackage.version,
        harnessExtensionPath,
        distro: distribution,
        distroName,
        serverVersion,
        serverCommit,
        serverNode,
        remoteExtensionsDir,
        globalVhdlLsCommand,
        vhdlLsIsolationPath: isolatedVhdlLsWsl,
        veribleVersion: inspected.verible.version,
        veribleDirectory: veribleDirectoryWsl,
        veribleArchivePath: archiveWsl,
        roots: {
          one: {
            name: rootOneName,
            path: rootOneWsl,
            uri: rootOneUri,
            top: "rtl/root_one_top.sv",
            entity: "rtl/root_one_entity.vhd",
            sources: [
              "rtl/root_one_top.sv",
              "rtl/shared.sv",
              "rtl/root_one_entity.vhd",
            ],
          },
          two: {
            name: rootTwoName,
            path: rootTwoWsl,
            uri: rootTwoUri,
            top: "rtl/root_two_top.sv",
            entity: "rtl/root_two_entity.vhd",
            sources: [
              "rtl/root_two_top.sv",
              "rtl/shared.sv",
              "rtl/root_two_entity.vhd",
            ],
          },
        },
        decoys: [
          "rtl/unlisted_decoy.sv",
          "rtl/unlisted_decoy.vhd",
        ],
      },
    }, null, 2)}\n`, "utf8");

    result.extensionLoad = {
      mode: "isolatedExtensionsDir",
      extensionRootWindows,
      extensionRootWsl,
      serverDataRootWindows,
      serverDataRootWsl,
      serverConnection: {
        host: "127.0.0.1",
        port: "ephemeral-allocated-by-server",
        connectionToken: "unique-per-launch",
        sharedExistingServerRefused: true,
      },
      remoteWslExtension: {
        ...remoteWslExtension,
        runDirectory: remoteWslExtensionDirectory,
        launcher: remoteWslLauncher,
      },
      product: {
        id: productId,
        version: inspected.packageJson.version,
        extensionPath: productExtensionPath,
        extraction: productExtraction,
      },
      harness: {
        id: harnessId,
        version: harnessPackage.version,
        extensionPath: harnessExtensionPath,
        extraction: harnessExtraction,
      },
    };

    launchAttempted = true;
    const launch = await launchRemoteHost({
      codeExecutable,
      claimRemoteProcesses,
      extensionRootWindows,
      serverDataRootWindows,
      distribution,
      workspaceUri,
      resultFile: hostResultPath,
      runDirectory,
      runToken,
      postResultExitTimeoutMs,
      testPhase: options.cleanupTest,
      timeoutMs: launchTimeoutMs,
      remoteHome,
    });
    result.hostResult = launch.hostResult;
    result.hostLaunchArgs = launch.launchArgs;
    result.launcher = {
      pid: launch.launcherPid,
      exit: launch.launcherExit,
    };
    if (launch.hostResult.passed !== true) {
      throw new Error(
        `Remote host harness failed: ${JSON.stringify(launch.hostResult.failure ?? launch.hostResult.checks)}`,
      );
    }
    result.passed = true;
    result.artifacts.harnessPackage = {
      id: harnessId,
      version: harnessPackage.version,
    };
  } catch (error) {
    result.passed = false;
    if (error instanceof WslHostError && error.details !== undefined) {
      result.blockerDetails = error.details;
      if (error.details.remoteLog !== undefined) {
        result.remoteExtensionHostLog = error.details.remoteLog;
      }
      if (error.details.hostResult !== undefined) {
        result.hostResult = error.details.hostResult;
      }
      if (error.details.launchArgs !== undefined) {
        result.hostLaunchArgs = error.details.launchArgs;
      }
      if (error.details.launcherPid !== undefined) {
        result.launcher = {
          pid: error.details.launcherPid,
          exit: null,
        };
      }
    }
    result.failure = {
      message: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : undefined,
    };
    if (result.blockers.length === 0) {
      result.blockers.push(result.failure.message);
    }
    if (error instanceof WslHostError) {
      if (!result.blockers.includes(error.message)) {
        result.blockers.push(error.message);
      }
    }
    if (runDirectory && runnerLogReady) {
      try {
        await writeRunLog(
          runDirectory,
          `Runner failure: ${error instanceof Error ? error.stack ?? error.message : String(error)}`,
        );
      } catch (logError) {
        process.stderr.write(
          `Unable to append runner failure log: ${logError instanceof Error ? logError.message : String(logError)}\n`,
        );
      }
    }
  } finally {
    const cleanupFailures = [];
    const addCleanupFailure = (message) => {
      cleanupFailures.push(message);
    };
    result.cleanup = {
      attempted: runDirectory !== undefined,
      passed: false,
      status: runDirectory === undefined ? "not-required" : "running",
      failures: cleanupFailures,
      startedAt: new Date().toISOString(),
    };

    if (runDirectory) {
      result.processes = {
        ...result.processes,
        claimedRemoteAtLaunch: [...claimedRemoteProcesses.values()],
      };
      try {
        await writeFile(
          path.join(runDirectory, "process-claims.json"),
          `${JSON.stringify({
            protocolVersion: 1,
            runDirectory,
            runToken,
            claims: [...claimedRemoteProcesses.values()],
          }, null, 2)}\n`,
          "utf8",
        );
      } catch (error) {
        addCleanupFailure(
          `Unable to persist the frozen process claims: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      if (distribution && remoteExtensionsDir && globalExtensionsBefore) {
        try {
          const globalExtensionsAfter = await snapshotRemoteExtensionDirectory(
            distribution,
            remoteExtensionsDir,
          );
          const productDirectoriesAfter = extensionEntriesForId(
            globalExtensionsAfter,
            productId,
          );
          const harnessDirectoriesAfter = extensionEntriesForId(
            globalExtensionsAfter,
            harnessId,
          );
          const unchangedByRunner =
            JSON.stringify(productDirectoriesBefore)
              === JSON.stringify(productDirectoriesAfter)
            && JSON.stringify(harnessDirectoriesBefore)
              === JSON.stringify(harnessDirectoriesAfter);
          result.globalExtensionRegistry = {
            ...result.globalExtensionRegistry,
            after: globalExtensionsAfter,
            productDirectoriesAfter,
            harnessDirectoriesAfter,
            unchangedByRunner,
            changedByOtherProcesses: changedSnapshotEntries(
              globalExtensionsBefore,
              globalExtensionsAfter,
            ),
          };
          if (!unchangedByRunner) {
            addCleanupFailure(
              "The global Remote-WSL product/harness extension entries changed during the isolated run.",
            );
          }
        } catch (error) {
          addCleanupFailure(
            `Unable to collect the post-run global extension snapshot: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      } else {
        addCleanupFailure(
          "The post-run global extension snapshot is unavailable.",
        );
      }

      if (
        launchAttempted
        && distribution
        && runToken
        && runDirectoryWsl
      ) {
        try {
          const natural = await snapshotRemoteRunProcesses(
            distribution,
            runToken,
            runDirectoryWsl,
            serverDataRootWsl,
            extensionRootWsl,
          );
          const naturalNew = newProcesses(
            natural.relevant,
            remoteProcessesBefore?.relevant ?? [],
          );
          const termination = await terminateRemoteRunProcesses(
            distribution,
            runToken,
            runDirectoryWsl,
            serverDataRootWsl,
            extensionRootWsl,
            claimedRemoteProcesses,
            remoteProcessesBefore?.relevant ?? [],
            10_000,
          );
          const final = await snapshotRemoteRunProcesses(
            distribution,
            runToken,
            runDirectoryWsl,
            serverDataRootWsl,
            extensionRootWsl,
          );
          const finalNew = newProcesses(
            final.relevant,
            remoteProcessesBefore?.relevant ?? [],
          );
          const residualOwned = final.owned.filter((entry) =>
            claimedRemoteProcesses.has(processIdentityKey(entry)));
          const unclaimedOwned = final.owned.filter((entry) =>
            !claimedRemoteProcesses.has(processIdentityKey(entry)));
          const residualUnknown = finalNew.filter((entry) =>
            entry.ownership !== "run-token-or-path");
          const disappeared = disappearedProcesses(
            remoteProcessesBefore?.relevant ?? [],
            final.relevant,
          );
          result.processes = {
            ...result.processes,
            after: {
              remoteNatural: natural.relevant,
              remoteNew: naturalNew,
            },
            cleanup: {
              remoteNatural: natural,
              remoteTermination: termination,
              remoteFinal: final,
              residualOwned,
              unclaimedOwned,
              residualUnknown,
              disappeared,
            },
          };
        } catch (error) {
          addCleanupFailure(
            `Unable to collect or terminate WSL run-owned processes: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }

      if (launchAttempted && runCreatedAtMs !== undefined) {
        try {
          const naturalProcesses = await readWindowsProcesses();
          const naturalOwned = classifyWindowsRunProcesses(
            naturalProcesses,
            runDirectory,
            runCreatedAtMs,
          );
          const termination = await terminateWindowsRunProcesses(
            runDirectory,
            runCreatedAtMs,
            10_000,
          );
          const finalProcesses = await readWindowsProcesses();
          const residualOwned = classifyWindowsRunProcesses(
            finalProcesses,
            runDirectory,
            runCreatedAtMs,
          );
          const baseline = windowsProcessesBefore ?? [];
          const newUnrelated = newProcesses(finalProcesses, baseline)
            .filter((entry) =>
              !residualOwned.some((owned) =>
                sameProcessIdentity(owned, entry)));
          const disappeared = disappearedProcesses(baseline, finalProcesses);
          const signalTargets = termination.signals.flatMap((signal) =>
            signal.target === undefined ? [] : [signal.target]);
          const signaledBaseline = baseline.filter((existing) =>
            signalTargets.some((target) =>
              sameProcessIdentity(existing, target)));
          result.processes = {
            ...result.processes,
            cleanup: {
              ...(result.processes?.cleanup ?? {}),
              windowsNaturalOwned: naturalOwned,
              windowsTermination: termination,
              windowsFinal: finalProcesses,
              windowsResidualOwned: residualOwned,
              windowsNewUnrelated: newUnrelated,
              windowsDisappearedBaseline: disappeared,
              windowsSignaledBaseline: signaledBaseline,
            },
          };
          if (residualOwned.length > 0) {
            addCleanupFailure(
              `Run-owned Windows Code/wsl processes remain after bounded termination: ${JSON.stringify(residualOwned)}.`,
            );
          }
          if (signaledBaseline.length > 0) {
            addCleanupFailure(
              `The runner signaled pre-existing Windows Code/wsl processes: ${JSON.stringify(signaledBaseline)}.`,
            );
          }
        } catch (error) {
          addCleanupFailure(
            `Unable to collect or terminate run-owned Windows processes: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }

      if (
        launchAttempted
        && distribution
        && runToken
        && runDirectoryWsl
      ) {
        try {
          const postWindowsTermination = await terminateRemoteRunProcesses(
            distribution,
            runToken,
            runDirectoryWsl,
            serverDataRootWsl,
            extensionRootWsl,
            claimedRemoteProcesses,
            remoteProcessesBefore?.relevant ?? [],
            10_000,
          );
          const final = await snapshotRemoteRunProcesses(
            distribution,
            runToken,
            runDirectoryWsl,
            serverDataRootWsl,
            extensionRootWsl,
          );
          const finalNew = newProcesses(
            final.relevant,
            remoteProcessesBefore?.relevant ?? [],
          );
          const residualOwned = final.owned.filter((entry) =>
            claimedRemoteProcesses.has(processIdentityKey(entry)));
          const unclaimedOwned = final.owned.filter((entry) =>
            !claimedRemoteProcesses.has(processIdentityKey(entry)));
          const residualUnknown = finalNew.filter((entry) =>
            entry.ownership !== "run-token-or-path");
          const disappeared = disappearedProcesses(
            remoteProcessesBefore?.relevant ?? [],
            final.relevant,
          );
          const signalTargets = [
            ...(result.processes?.cleanup?.remoteTermination?.signals ?? []),
            ...(postWindowsTermination.signals ?? []),
          ].flatMap((signal) => signal.targets ?? []);
          const signaledBaseline = (remoteProcessesBefore?.relevant ?? [])
            .filter((baselineProcess) => signalTargets.some((target) =>
              sameProcessIdentity(baselineProcess, target)));
          result.processes = {
            ...result.processes,
            cleanup: {
              ...(result.processes?.cleanup ?? {}),
              remotePostWindowsTermination: postWindowsTermination,
              remotePostWindowsFinal: final,
              residualOwned,
              unclaimedOwned,
              residualUnknown,
              disappeared,
              signaledBaseline,
            },
          };
          if (residualOwned.length > 0) {
            addCleanupFailure(
              `Run-owned WSL processes remain after all run-owned Windows launchers were terminated: ${JSON.stringify(residualOwned)}.`,
            );
          }
          if (unclaimedOwned.length > 0) {
            addCleanupFailure(
              `Run-token descendant processes were not present in the frozen launch claim set and were not killed: ${JSON.stringify(unclaimedOwned)}.`,
            );
          }
          if (residualUnknown.length > 0) {
            addCleanupFailure(
              `New WSL validation/server-like processes have unknown ownership and were not killed: ${JSON.stringify(residualUnknown)}.`,
            );
          }
          if (signaledBaseline.length > 0) {
            addCleanupFailure(
              `The runner signaled pre-existing WSL validation/server processes: ${JSON.stringify(signaledBaseline)}.`,
            );
          }
        } catch (error) {
          addCleanupFailure(
            `Unable to verify final WSL process state: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    }

    let ownershipValid = false;
    if (runDirectory) {
      const cleanupRunRoot = path.resolve(
        repositoryRoot,
        ".research",
        "wsl-host-runs",
      );
      const resolvedRunDirectory = path.resolve(runDirectory);
      try {
        ownershipValid = runOwnership !== undefined
          && await verifyRunDirectoryOwnership(
            cleanupRunRoot,
            resolvedRunDirectory,
            runOwnership,
          );
      } catch (error) {
        addCleanupFailure(
          `Unable to verify run-directory ownership: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      if (!ownershipValid) {
        addCleanupFailure(
          `Refusing to clean run directory ${resolvedRunDirectory}: ownership marker or path did not match.`,
        );
      }
    }

    const cleanupPassed = cleanupFailures.length === 0;
    if (!cleanupPassed) result.passed = false;
    result.cleanup = {
      ...result.cleanup,
      passed: cleanupPassed,
      status: runDirectory === undefined
        ? "not-required"
        : cleanupPassed
          ? "verified"
          : "failed",
      failures: cleanupFailures,
      completedAt: new Date().toISOString(),
    };

    if (runDirectory) {
      const resolvedRunDirectory = path.resolve(runDirectory);
      const removeRun = cleanupPassed
        && ownershipValid
        && !keepRunDirectory
        && result.passed;
      result.artifacts = {
        ...result.artifacts,
        runDirectory,
        runDirectoryRetained: !removeRun,
      };
      if (removeRun) {
        try {
          await rm(resolvedRunDirectory, {
            recursive: true,
            force: false,
            maxRetries: 40,
            retryDelay: 500,
          });
          result.artifacts.runDirectoryRetained = false;
        } catch (error) {
          result.passed = false;
          result.cleanup = {
            ...result.cleanup,
            passed: false,
            status: "failed",
            failures: [
              ...result.cleanup.failures,
              `Run directory cleanup failed: ${error instanceof Error ? error.message : String(error)}`,
            ],
          };
          result.artifacts.runDirectoryRetained = true;
        }
      }
    }
    if (result.cleanupTest !== undefined) {
      const expectedFailureObserved =
        result.cleanupTest.name === "deadline"
          ? result.blockerDetails?.phase === "deadline"
          : result.cleanupTest.name === "host-result-hang"
            ? result.blockerDetails?.phase === "host-result-but-hang"
            : result.hostResult?.passed === false
              && typeof result.hostResult?.failure?.message === "string"
              && result.hostResult.failure.message.includes(
                "Intentional cleanup failure-path verification.",
              );
      result.cleanupTest = {
        ...result.cleanupTest,
        expectedFailureObserved,
        cleanupVerified:
          expectedFailureObserved === true
          && result.cleanup.passed === true,
      };
    }
    result.completedAt = new Date().toISOString();
    result.durationMs = Date.now() - started;
    await writeResult(result);
  }
  if (!result.passed) process.exitCode = 1;
}

const options = parseArguments(process.argv.slice(2));
if (options.recoverRun !== undefined) {
  const recovery = await recoverAbandonedRun(options);
  if (!recovery.passed) process.exitCode = 1;
} else {
  await main(options);
}
