import { createHash, randomUUID } from "node:crypto";
import type { Dirent } from "node:fs";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import * as path from "node:path";

import { ToolResolver, type ToolResolution } from "../core/ToolResolver";
import { ToolRunner } from "../core/ToolRunner";
import {
  DEFAULT_ARCHIVE_LIMITS,
  extractArchiveSafely,
} from "./archive";
import {
  executableFileName,
  inspectExecutableArchitectures,
} from "./executable";
import {
  findTool,
  loadToolManifest,
  OFFICIAL_TOOL_DOWNLOAD_ALLOWLIST,
  resolvePlatform,
  selectPlatformAsset,
  validateOfficialAssetUrls,
} from "./manifest";
import type {
  ArchiveLimits,
  InstallToolOptions,
  InstalledToolVersion,
  ResolveInstalledToolOptions,
  ResolvedPlatform,
  RollbackToolOptions,
  ToolDescriptor,
  ToolInstallProgress,
  ToolInstallResult,
  ToolInstallerOptions,
  ToolManifest,
  ToolPlatformAsset,
  ToolRollbackResult,
  ToolStatus,
  ToolVersionProbe,
  VerifyCacheResult,
} from "./types";
import {
  ToolDistributionError,
} from "./types";

interface PersistedExecutable {
  readonly name: string;
  readonly relativePath: string;
  readonly sha256: string;
  readonly sizeBytes: number;
}

interface PersistedPayload {
  readonly relativePath: string;
  readonly sha256: string;
  readonly sizeBytes: number;
}

interface InstalledReceipt {
  readonly schemaVersion: 1;
  readonly toolId: string;
  readonly displayName: string;
  readonly version: string;
  readonly repository: string;
  readonly license: string;
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly platformKey: string;
  readonly assetSha256: string;
  readonly archiveFormat: ToolPlatformAsset["format"];
  readonly installedAt: string;
  readonly requiredExecutables: readonly string[];
  readonly versionProbe: ToolVersionProbe;
  readonly executables: readonly PersistedExecutable[];
  readonly payloads: readonly PersistedPayload[];
}

interface ActiveState {
  readonly schemaVersion: 1;
  readonly toolId: string;
  readonly platformKey: string;
  readonly current?: string;
  readonly history: readonly string[];
}

interface DownloadResult {
  readonly archivePath: string;
}

interface StorageLockOwner {
  readonly token: string;
  readonly pid: number;
  readonly createdAt: string;
}

interface WorkOwner extends StorageLockOwner {
  readonly workRoot: string;
}

const RECEIPT_NAME = ".one-verilog-install.json";
// Read existing 0.5.9 caches without rewriting them or reinstalling tools.
const LEGACY_RECEIPT_NAME = ".hdl-toolkit-install.json";
const WORK_OWNER_SUFFIX = ".owner.json";
const DOWNLOAD_REDIRECT_CODES = new Set([301, 302, 303, 307, 308]);
const VERSION_OUTPUT_LIMIT = 64 * 1024;
const SHA256_PATTERN = /^[a-f0-9]{64}$/u;
const LOCK_WAIT_TIMEOUT_MS = 30_000;
const LOCK_POLL_INTERVAL_MS = 100;
const INVALID_LOCK_STALE_MS = 5_000;
const DEAD_OWNER_GRACE_MS = 5_000;

function abortError(): ToolDistributionError {
  return new ToolDistributionError(
    "aborted",
    "Tool installation was cancelled; the active version was not changed.",
  );
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw abortError();
  }
}

function processIsAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return isNodeError(error, "EPERM");
  }
}

async function waitForLock(signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal);
  await waitForDelay(LOCK_POLL_INTERVAL_MS, signal);
}

async function waitForDelay(
  milliseconds: number,
  signal?: AbortSignal,
): Promise<void> {
  throwIfAborted(signal);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, milliseconds);
    const abort = (): void => {
      clearTimeout(timer);
      reject(abortError());
    };
    signal?.addEventListener("abort", abort, { once: true });
  });
}

async function renameWithRetry(
  source: string,
  destination: string,
  signal?: AbortSignal,
): Promise<void> {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    throwIfAborted(signal);
    try {
      await rename(source, destination);
      return;
    } catch (error) {
      if (
        !isNodeError(error, "EPERM")
        && !isNodeError(error, "EACCES")
        && !isNodeError(error, "EBUSY")
      ) {
        throw error;
      }
      if (attempt === 7) throw error;
      await waitForDelay(Math.min(500, 50 * (2 ** attempt)), signal);
    }
  }
}

function safeSegment(value: string): string {
  const normalized = value
    .normalize("NFKD")
    .replace(/[^a-z0-9._-]+/giu, "-")
    .replace(/^[.-]+|[.-]+$/gu, "")
    .slice(0, 80);
  if (!normalized) {
    throw new ToolDistributionError(
      "manifest",
      `Value cannot be represented as a cache directory name: ${value}`,
    );
  }
  return normalized.toLowerCase();
}

function isContained(root: string, candidate: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

function isNodeError(error: unknown, code: string): boolean {
  return (
    typeof error === "object"
    && error !== null
    && "code" in error
    && (error as NodeJS.ErrnoException).code === code
  );
}

function isSafeRelativePath(value: string): boolean {
  return value !== ""
    && !value.startsWith("/")
    && !value.includes("\\")
    && !value.split("/").some((segment) =>
      segment === "" || segment === "." || segment === "..");
}

async function atomicWriteJson(filePath: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const temporary = `${filePath}.${randomUUID()}.tmp`;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(temporary, "wx", 0o600);
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(temporary, filePath);
  } catch (error) {
    await handle?.close().catch(() => undefined);
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}

async function hashFile(
  filePath: string,
  signal?: AbortSignal,
): Promise<string> {
  const hash = createHash("sha256");
  const handle = await open(filePath, "r");
  try {
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let position = 0;
    while (true) {
      throwIfAborted(signal);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
      if (bytesRead === 0) {
        break;
      }
      hash.update(buffer.subarray(0, bytesRead));
      position += bytesRead;
    }
  } finally {
    await handle.close();
  }
  return hash.digest("hex");
}

async function readReceipt(readyPath: string): Promise<{ name: string; receipt: InstalledReceipt }> {
  let name = RECEIPT_NAME;
  let raw: string;
  try {
    raw = await readFile(path.join(readyPath, name), "utf8");
  } catch (error) {
    if (!isNodeError(error, "ENOENT")) throw error;
    name = LEGACY_RECEIPT_NAME;
    raw = await readFile(path.join(readyPath, name), "utf8");
  }
  return { name, receipt: parseReceipt(raw) };
}

function parseReceipt(raw: string): InstalledReceipt {
  let value: unknown;
  try {
    value = JSON.parse(raw) as unknown;
  } catch (error) {
    throw new ToolDistributionError(
      "cache",
      "Installed receipt is not valid JSON.",
      error,
    );
  }
  if (
    typeof value !== "object"
    || value === null
    || !("schemaVersion" in value)
    || (value as { schemaVersion?: unknown }).schemaVersion !== 1
  ) {
    throw new ToolDistributionError("cache", "Installed receipt schema is invalid.");
  }
  const receipt = value as Record<string, unknown>;
  const strings = [
    "toolId",
    "displayName",
    "version",
    "repository",
    "license",
    "platform",
    "arch",
    "platformKey",
    "assetSha256",
    "archiveFormat",
    "installedAt",
  ] as const;
  for (const key of strings) {
    if (typeof receipt[key] !== "string" || receipt[key] === "") {
      throw new ToolDistributionError(
        "cache",
        `Installed receipt field ${key} is invalid.`,
      );
    }
  }
  if (
    !Array.isArray(receipt.requiredExecutables)
    || !receipt.requiredExecutables.every((entry) =>
      typeof entry === "string" && entry !== "" && !/[\\/]/u.test(entry))
    || !Array.isArray(receipt.executables)
  ) {
    throw new ToolDistributionError(
      "cache",
      "Installed receipt executable metadata is invalid.",
    );
  }
  const probe = receipt.versionProbe;
  if (
    typeof probe !== "object"
    || probe === null
    || !("args" in probe)
    || !Array.isArray(probe.args)
    || !probe.args.every((entry) => typeof entry === "string")
    || !("contains" in probe)
    || typeof probe.contains !== "string"
    || !("timeoutMs" in probe)
    || !Number.isSafeInteger(probe.timeoutMs)
    || (probe.timeoutMs as number) <= 0
    || typeof probe.contains !== "string"
    || probe.contains === ""
    || probe.args.some((entry) =>
      /[;&|`$<>\u0000\r\n]/u.test(entry as string))
  ) {
    throw new ToolDistributionError(
      "cache",
      "Installed receipt version probe is invalid.",
    );
  }
  const executables: PersistedExecutable[] = receipt.executables.map((entry) => {
    if (
      typeof entry !== "object"
      || entry === null
      || !("name" in entry)
      || typeof entry.name !== "string"
      || !("relativePath" in entry)
      || typeof entry.relativePath !== "string"
      || !isSafeRelativePath(entry.relativePath)
      || !("sha256" in entry)
      || typeof entry.sha256 !== "string"
      || !SHA256_PATTERN.test(entry.sha256)
      || !("sizeBytes" in entry)
      || !Number.isSafeInteger(entry.sizeBytes)
      || (entry.sizeBytes as number) < 0
    ) {
      throw new ToolDistributionError(
        "cache",
        "Installed receipt contains invalid executable metadata.",
      );
    }
    return {
      name: entry.name,
      relativePath: entry.relativePath,
      sha256: entry.sha256,
      sizeBytes: entry.sizeBytes as number,
    };
  });
  if (!Array.isArray(receipt.payloads)) {
    throw new ToolDistributionError(
      "cache",
      "Installed receipt must contain a complete payload hash list.",
    );
  }
  const payloads: PersistedPayload[] = receipt.payloads.map((entry) => {
    if (
      typeof entry !== "object"
      || entry === null
      || !("relativePath" in entry)
      || typeof entry.relativePath !== "string"
      || !isSafeRelativePath(entry.relativePath)
      || entry.relativePath === RECEIPT_NAME
      || entry.relativePath === LEGACY_RECEIPT_NAME
      || !("sha256" in entry)
      || typeof entry.sha256 !== "string"
      || !SHA256_PATTERN.test(entry.sha256)
      || !("sizeBytes" in entry)
      || !Number.isSafeInteger(entry.sizeBytes)
      || (entry.sizeBytes as number) < 0
    ) {
      throw new ToolDistributionError(
        "cache",
        "Installed receipt contains invalid payload metadata.",
      );
    }
    return {
      relativePath: entry.relativePath,
      sha256: entry.sha256,
      sizeBytes: entry.sizeBytes as number,
    };
  });
  if (
    typeof receipt.platform !== "string"
    || !["darwin", "linux", "win32"].includes(receipt.platform)
    || (receipt.archiveFormat !== "zip" && receipt.archiveFormat !== "tar.gz")
    || typeof receipt.assetSha256 !== "string"
    || !SHA256_PATTERN.test(receipt.assetSha256)
    || new Set(receipt.requiredExecutables).size
      !== receipt.requiredExecutables.length
    || new Set(executables.map((entry) => entry.name.toLowerCase())).size
      !== executables.length
    || payloads.length === 0
    || new Set(payloads.map((entry) =>
      entry.relativePath.normalize("NFC").toLowerCase())).size
      !== payloads.length
  ) {
    throw new ToolDistributionError(
      "cache",
      "Installed receipt platform, format, or digest metadata is invalid.",
    );
  }
  const executableNames = new Set(
    executables.map((entry) => entry.name.toLowerCase()),
  );
  for (const required of receipt.requiredExecutables) {
    const expected = executableFileName(
      required,
      receipt.platform as NodeJS.Platform,
    ).toLowerCase();
    if (!executableNames.has(expected)) {
      throw new ToolDistributionError(
        "cache",
        `Installed receipt omits required executable ${expected}.`,
      );
    }
  }
  const payloadsByPath = new Map(payloads.map((entry) => [
    entry.relativePath.normalize("NFC").toLowerCase(),
    entry,
  ]));
  for (const executable of executables) {
    const payload = payloadsByPath.get(
      executable.relativePath.normalize("NFC").toLowerCase(),
    );
    if (
      payload === undefined
      || payload.sha256 !== executable.sha256
      || payload.sizeBytes !== executable.sizeBytes
    ) {
      throw new ToolDistributionError(
        "cache",
        `Installed receipt payload list is inconsistent for ${executable.relativePath}.`,
      );
    }
  }
  return {
    schemaVersion: 1,
    toolId: receipt.toolId as string,
    displayName: receipt.displayName as string,
    version: receipt.version as string,
    repository: receipt.repository as string,
    license: receipt.license as string,
    platform: receipt.platform as NodeJS.Platform,
    arch: receipt.arch as string,
    platformKey: receipt.platformKey as string,
    assetSha256: receipt.assetSha256 as string,
    archiveFormat: receipt.archiveFormat as ToolPlatformAsset["format"],
    installedAt: receipt.installedAt as string,
    requiredExecutables: receipt.requiredExecutables as string[],
    versionProbe: {
      args: probe.args as string[],
      contains: probe.contains as string,
      timeoutMs: probe.timeoutMs as number,
    },
    executables,
    payloads,
  };
}

function installedVersion(
  receipt: InstalledReceipt,
  installKey: string,
  readyPath: string,
): InstalledToolVersion {
  return {
    installKey,
    toolId: receipt.toolId,
    version: receipt.version,
    platformKey: receipt.platformKey,
    platform: receipt.platform,
    arch: receipt.arch,
    assetSha256: receipt.assetSha256,
    installedAt: receipt.installedAt,
    readyPath,
    executables: receipt.executables.map((entry) => ({
      name: entry.name,
      path: path.join(readyPath, ...entry.relativePath.split("/")),
      sha256: entry.sha256,
      sizeBytes: entry.sizeBytes,
    })),
  };
}

export class ToolInstaller {
  private readonly manifestPath: string;
  private readonly storageRoot: string;
  private readonly platform: ResolvedPlatform;
  private readonly fetchImplementation: typeof globalThis.fetch;
  private readonly archiveLimits: Partial<ArchiveLimits> | undefined;
  private readonly versionProbeTimeoutMs: number | undefined;
  private readonly maxRollbackEntries: number;
  private manifestPromise: Promise<ToolManifest> | undefined;
  private mutationTail: Promise<void> = Promise.resolve();

  public constructor(options: ToolInstallerOptions) {
    if (!options.manifestPath.trim() || !options.storageRoot.trim()) {
      throw new TypeError("Manifest and storage paths must not be empty.");
    }
    if (
      options.maxRollbackEntries !== undefined
      && (
        !Number.isSafeInteger(options.maxRollbackEntries)
        || options.maxRollbackEntries < 1
        || options.maxRollbackEntries > 20
      )
    ) {
      throw new RangeError("maxRollbackEntries must be between 1 and 20.");
    }
    for (const [name, value] of Object.entries(options.archiveLimits ?? {})) {
      const defaultLimit =
        DEFAULT_ARCHIVE_LIMITS[name as keyof ArchiveLimits];
      if (
        !Number.isSafeInteger(value)
        || value <= 0
        || value > defaultLimit
      ) {
        throw new RangeError(
          `archiveLimits.${name} must be between 1 and ${String(defaultLimit)}.`,
        );
      }
    }
    this.manifestPath = path.resolve(options.manifestPath);
    this.storageRoot = path.resolve(options.storageRoot);
    this.platform = resolvePlatform({
      platform: options.platform ?? process.platform,
      arch: options.arch ?? process.arch,
      ...(options.linuxLibc === undefined ? {} : { linuxLibc: options.linuxLibc }),
    });
    this.fetchImplementation = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.archiveLimits = options.archiveLimits;
    this.versionProbeTimeoutMs = options.versionProbeTimeoutMs;
    this.maxRollbackEntries = options.maxRollbackEntries ?? 5;
  }

  public get platformKey(): string {
    return this.platform.key;
  }

  public async manifestSummary(): Promise<ToolManifest> {
    return await this.manifest();
  }

  public async install(
    toolId: string,
    options: InstallToolOptions = {},
  ): Promise<ToolInstallResult> {
    return await this.enqueueMutation(() =>
      this.withStorageLock(options.signal, () =>
        this.installSerialized(toolId, options)));
  }

  private async installSerialized(
    toolId: string,
    options: InstallToolOptions,
  ): Promise<ToolInstallResult> {
    throwIfAborted(options.signal);
    const manifest = await this.manifest();
    const descriptor = findTool(manifest, toolId, options.version);
    if (!this.descriptorIsCompatible(manifest, descriptor)) {
      throw new ToolDistributionError(
        "manifest",
        `${descriptor.id} ${descriptor.version} is not registered as rollback-compatible with the manifest's current version.`,
      );
    }
    const asset = selectPlatformAsset(descriptor, this.platform);
    await this.emitProgress(options, "checking-cache", toolId);

    const cache = await this.verifyCacheForTool(descriptor, options.signal);
    if (cache.verified) {
      await this.emitProgress(options, "complete", toolId);
      return { changed: false, installed: cache.installed };
    }
    throwIfAborted(options.signal);
    if (options.offline === true && options.archivePath === undefined) {
      throw new ToolDistributionError(
        "offline",
        cache.diagnostic,
      );
    }

    const temporaryRoot = path.join(this.storageRoot, "tmp");
    await mkdir(temporaryRoot, { recursive: true });
    const workRoot = path.join(temporaryRoot, `install-${randomUUID()}`);
    const readyRoot = path.join(workRoot, "ready");
    await mkdir(readyRoot, { recursive: true });
    const workOwnerPath = `${workRoot}${WORK_OWNER_SUFFIX}`;
    const workOwner: WorkOwner = {
      token: randomUUID(),
      pid: process.pid,
      createdAt: new Date().toISOString(),
      workRoot,
    };
    try {
      await writeFile(
        workOwnerPath,
        `${JSON.stringify(workOwner, null, 2)}\n`,
        { flag: "wx", mode: 0o600 },
      );
    } catch (error) {
      await this.removeTreeIfPresent(workRoot);
      throw new ToolDistributionError(
        "filesystem",
        `Unable to create ownership marker for ${descriptor.id}.`,
        error,
      );
    }

    let publishedRoot: string | undefined;
    let committed = false;
    try {
      const download = options.archivePath === undefined
        ? await this.download(descriptor, asset, workRoot, options)
        : await this.copyLocalArchive(
            asset,
            options.archivePath,
            path.join(workRoot, "archive.local"),
          );
      throwIfAborted(options.signal);
      await this.emitProgress(options, "verifying", descriptor.id);
      const digest = await hashFile(download.archivePath, options.signal);
      if (digest !== asset.sha256) {
        throw new ToolDistributionError(
          "integrity",
          `SHA-256 mismatch for ${descriptor.id}: expected ${asset.sha256}, received ${digest}.`,
        );
      }
      throwIfAborted(options.signal);
      await this.emitProgress(options, "extracting", descriptor.id);
      await extractArchiveSafely(
        download.archivePath,
        readyRoot,
        asset.format,
        this.archiveLimits,
      );
      throwIfAborted(options.signal);
      await this.emitProgress(options, "validating", descriptor.id);
      const executables = await this.discoverExecutables(
        readyRoot,
        descriptor,
        this.platform.platform,
        options.signal,
      );
      await this.markExecutables(
        readyRoot,
        executables,
        this.platform.platform,
      );
      await this.verifyExecutablesFromRoot(
        readyRoot,
        executables,
        descriptor.versionProbe,
        options.signal,
      );
      const payloads = await this.collectPayloads(
        readyRoot,
        executables,
        options.signal,
      );
      const receipt: InstalledReceipt = {
        schemaVersion: 1,
        toolId: descriptor.id,
        displayName: descriptor.displayName,
        version: descriptor.version,
        repository: descriptor.repository,
        license: descriptor.license,
        platform: this.platform.platform,
        arch: this.platform.arch,
        platformKey: this.platform.key,
        assetSha256: asset.sha256,
        archiveFormat: asset.format,
        installedAt: new Date().toISOString(),
        requiredExecutables: descriptor.requiredExecutables,
        versionProbe: descriptor.versionProbe,
        executables,
        payloads,
      };
      await writeFile(
        path.join(readyRoot, RECEIPT_NAME),
        `${JSON.stringify(receipt, null, 2)}\n`,
        { flag: "wx", mode: 0o600 },
      );
      throwIfAborted(options.signal);

      const installKey = [
        safeSegment(descriptor.version),
        asset.sha256.slice(0, 12),
        randomUUID().slice(0, 8),
      ].join("-");
      const finalRoot = this.versionRoot(descriptor.id, installKey);
      await mkdir(path.dirname(finalRoot), { recursive: true });
      await renameWithRetry(workRoot, finalRoot, options.signal);
      publishedRoot = finalRoot;
      throwIfAborted(options.signal);

      await this.emitProgress(options, "activating", descriptor.id);
      throwIfAborted(options.signal);
      const installed = installedVersion(
        receipt,
        installKey,
        path.join(finalRoot, "ready"),
      );
      await this.activate(descriptor.id, installKey, options.signal);
      committed = true;
      await this.pruneUnreferencedVersions(descriptor.id)
        .catch(() => undefined);
      await this.emitProgress(options, "complete", descriptor.id);
      return { changed: true, installed };
    } catch (error) {
      if (error instanceof ToolDistributionError) {
        throw error;
      }
      throw new ToolDistributionError(
        "filesystem",
        `Unable to install ${descriptor.id}.`,
        error,
      );
    } finally {
      const workRemoved = await this.removeTreeIfPresent(workRoot);
      if (workRemoved) {
        await unlink(workOwnerPath).catch(() => undefined);
      }
      if (!committed && publishedRoot !== undefined) {
        await this.removeTreeIfPresent(publishedRoot);
      }
    }
  }

  public async rollback(
    toolId: string,
    options: RollbackToolOptions = {},
  ): Promise<ToolRollbackResult> {
    return await this.enqueueMutation(() =>
      this.withStorageLock(options.signal, () =>
        this.rollbackSerialized(toolId, options)));
  }

  private async rollbackSerialized(
    toolId: string,
    options: RollbackToolOptions,
  ): Promise<ToolRollbackResult> {
    throwIfAborted(options.signal);
    const manifest = await this.manifest();
    const state = await this.readState(toolId);
    if (state.history.length === 0) {
      return {
        rolledBack: false,
        diagnostic: "No previous verified version is available for rollback.",
      };
    }
    const current = state.current === undefined
      ? undefined
      : await this.readInstalledVersion(toolId, state.current).catch(() => undefined);
    const rejected: string[] = [];
    for (const key of state.history) {
      throwIfAborted(options.signal);
      let candidate: InstalledToolVersion;
      try {
        const verified = await this.readAndVerifyVersion(toolId, key, options.signal);
        const descriptor = manifest.tools.find((entry) =>
          entry.id === toolId
          && entry.version === verified.installed.version);
        if (descriptor === undefined) {
          rejected.push(`${key}: version is not registered in the manifest`);
          continue;
        }
        if (!this.descriptorIsCompatible(manifest, descriptor)) {
          rejected.push(`${key}: version is not rollback-compatible`);
          continue;
        }
        if (!this.assetMatchesDescriptor(descriptor, verified.installed)) {
          rejected.push(`${key}: receipt asset does not match the manifest`);
          continue;
        }
        candidate = verified.installed;
      } catch (error) {
        rejected.push(
          `${key}: ${error instanceof Error ? error.message : String(error)}`,
        );
        continue;
      }
      const nextHistory = [
        ...(state.current === undefined ? [] : [state.current]),
        ...state.history.filter((entry) => entry !== key && entry !== state.current),
      ].slice(0, this.maxRollbackEntries);
      await atomicWriteJson(this.statePath(toolId), {
        schemaVersion: 1,
        toolId,
        platformKey: this.platform.key,
        current: key,
        history: nextHistory,
      } satisfies ActiveState);
      await this.pruneUnreferencedVersions(toolId).catch(() => undefined);
      return {
        rolledBack: true,
        ...(current === undefined ? {} : { from: current }),
        installed: candidate,
      };
    }
    return {
      rolledBack: false,
      diagnostic: rejected.length === 0
        ? "No previous cached version passed integrity and version checks."
        : `No previous rollback candidate is eligible. ${rejected.join("; ")}`,
      ...(current === undefined ? {} : { from: current }),
    };
  }

  public async status(toolId: string): Promise<ToolStatus> {
    const manifest = await this.manifest();
    const descriptor = findTool(manifest, toolId);
    let asset: ToolPlatformAsset | undefined;
    let assetDiagnostic: string | undefined;
    try {
      asset = selectPlatformAsset(descriptor, this.platform);
    } catch (error) {
      assetDiagnostic = error instanceof Error ? error.message : String(error);
    }
    const state = await this.readState(toolId);
    let active: InstalledToolVersion | undefined;
    let verified = false;
    let diagnostic = assetDiagnostic;
    const activeCache = await this.verifyActiveCache(toolId);
    if (activeCache.verified) {
      active = activeCache.installed;
      verified = true;
    } else if (state.current !== undefined) {
      diagnostic = activeCache.diagnostic;
      active = await this.readInstalledVersion(toolId, state.current)
        .catch(() => undefined);
    }
    let rollbackAvailable = false;
    for (const key of state.history) {
      try {
        const verified = await this.readAndVerifyVersion(toolId, key);
        const descriptor = manifest.tools.find((entry) =>
          entry.id === toolId
          && entry.version === verified.installed.version);
        if (
          descriptor === undefined
          || !this.descriptorIsCompatible(manifest, descriptor)
          || !this.assetMatchesDescriptor(descriptor, verified.installed)
        ) {
          continue;
        }
        rollbackAvailable = true;
        break;
      } catch {
        // A corrupt history entry must remain unavailable to rollback.
      }
    }
    return {
      toolId,
      displayName: descriptor.displayName,
      requestedVersion: descriptor.version,
      platformKey: this.platform.key,
      ...(asset === undefined ? {} : { asset }),
      ...(active === undefined ? {} : { active }),
      verified,
      rollbackAvailable,
      ...(diagnostic === undefined ? {} : { diagnostic }),
    };
  }

  public async verifyCache(
    toolId: string,
    signal?: AbortSignal,
  ): Promise<VerifyCacheResult> {
    return await this.verifyActiveCache(toolId, signal);
  }

  public async verifiedCachedPaths(
    toolId: string,
    executableName?: string,
  ): Promise<readonly string[]> {
    const cache = await this.verifyCache(toolId).catch(() => undefined);
    if (cache?.verified !== true) {
      return [];
    }
    if (executableName === undefined) {
      return cache.paths;
    }
    const expected = executableFileName(executableName, this.platform.platform);
    return cache.installed.executables
      .filter((entry) => entry.name === expected)
      .map((entry) => entry.path);
  }

  public async resolveExecutable(
    options: ResolveInstalledToolOptions,
  ): Promise<ToolResolution> {
    const manifest = await this.manifest();
    const descriptor = findTool(manifest, options.toolId);
    const name = options.executableName ?? descriptor.requiredExecutables[0]!;
    const explicitDirectory = options.explicitDirectory?.trim();
    return await new ToolResolver().resolve({
      name,
      ...(explicitDirectory === undefined || explicitDirectory === ""
        ? {}
        : { explicitDirectory }),
      ...(options.environment === undefined
        ? {}
        : { environment: options.environment }),
      verifiedCachedPaths: explicitDirectory === undefined || explicitDirectory === ""
        ? await this.verifiedCachedPaths(options.toolId, name)
        : [],
      platform: this.platform.platform,
    });
  }

  private async manifest(): Promise<ToolManifest> {
    this.manifestPromise ??= loadToolManifest(this.manifestPath).then((manifest) => {
      validateOfficialAssetUrls(manifest, OFFICIAL_TOOL_DOWNLOAD_ALLOWLIST);
      return manifest;
    });
    return await this.manifestPromise;
  }

  private toolStateDirectory(toolId: string): string {
    const root = path.join(this.storageRoot, "state", safeSegment(toolId));
    const candidate = path.join(root, `${safeSegment(this.platform.key)}.json`);
    if (!isContained(path.join(this.storageRoot, "state"), candidate)) {
      throw new ToolDistributionError("filesystem", "Tool state path escaped storage.");
    }
    return candidate;
  }

  private statePath(toolId: string): string {
    return this.toolStateDirectory(toolId);
  }

  private versionRoot(toolId: string, installKey: string): string {
    const root = path.join(
      this.storageRoot,
      "versions",
      safeSegment(toolId),
      safeSegment(this.platform.key),
      safeSegment(installKey),
    );
    if (!isContained(path.join(this.storageRoot, "versions"), root)) {
      throw new ToolDistributionError("filesystem", "Tool version path escaped storage.");
    }
    return root;
  }

  private async readState(toolId: string): Promise<ActiveState> {
    try {
      const parsed = JSON.parse(await readFile(this.statePath(toolId), "utf8")) as unknown;
      if (
        typeof parsed !== "object"
        || parsed === null
        || (parsed as ActiveState).schemaVersion !== 1
        || (parsed as ActiveState).toolId !== toolId
        || (parsed as ActiveState).platformKey !== this.platform.key
        || !Array.isArray((parsed as ActiveState).history)
        || !(parsed as ActiveState).history.every((entry) => typeof entry === "string")
      ) {
        throw new ToolDistributionError("cache", `Active cache state for ${toolId} is invalid.`);
      }
      return parsed as ActiveState;
    } catch (error) {
      if (isNodeError(error, "ENOENT")) {
        return {
          schemaVersion: 1,
          toolId,
          platformKey: this.platform.key,
          history: [],
        };
      }
      if (error instanceof ToolDistributionError) {
        throw error;
      }
      throw new ToolDistributionError(
        "cache",
        `Unable to read active cache state for ${toolId}.`,
        error,
      );
    }
  }

  private async activate(
    toolId: string,
    installKey: string,
    signal?: AbortSignal,
  ): Promise<void> {
    throwIfAborted(signal);
    const state = await this.readState(toolId);
    throwIfAborted(signal);
    const history = [
      ...(state.current === undefined || state.current === installKey
        ? []
        : [state.current]),
      ...state.history.filter((entry) => entry !== installKey),
    ].slice(0, this.maxRollbackEntries);
    await atomicWriteJson(this.statePath(toolId), {
      schemaVersion: 1,
      toolId,
      platformKey: this.platform.key,
      current: installKey,
      history,
    } satisfies ActiveState);
  }

  private async emitProgress(
    options: InstallToolOptions,
    phase: ToolInstallProgress["phase"],
    toolId: string,
    downloadedBytes?: number,
    totalBytes?: number,
  ): Promise<void> {
    try {
      options.onProgress?.({
        phase,
        toolId,
        platformKey: this.platform.key,
        ...(downloadedBytes === undefined ? {} : { downloadedBytes }),
        ...(totalBytes === undefined ? {} : { totalBytes }),
      });
    } catch {
      // UI progress reporting cannot alter installation transaction state.
    }
  }

  private async copyLocalArchive(
    asset: ToolPlatformAsset,
    sourcePath: string,
    destination: string,
  ): Promise<DownloadResult> {
    const source = await stat(sourcePath).catch((error: unknown) => {
      throw new ToolDistributionError(
        "filesystem",
        `Local tool archive is not readable: ${sourcePath}`,
        error,
      );
    });
    if (!source.isFile() || source.size === 0) {
      throw new ToolDistributionError(
        "archive",
        `Local tool archive is not a non-empty file: ${sourcePath}`,
      );
    }
    if (
      asset.sizeBytes !== undefined
      && source.size !== asset.sizeBytes
    ) {
      throw new ToolDistributionError(
        "integrity",
        `Local archive size differs from the fixed manifest for ${asset.url}.`,
      );
    }
    await mkdir(path.dirname(destination), { recursive: true });
    await copyFile(sourcePath, destination, 1);
    return { archivePath: destination };
  }

  private ensureAllowedAssetUrl(asset: ToolPlatformAsset): URL {
    let url: URL;
    try {
      url = new URL(asset.url);
    } catch (error) {
      throw new ToolDistributionError(
        "download",
        `Invalid fixed download URL for ${asset.url}.`,
        error,
      );
    }
    if (
      url.protocol !== "https:"
      || url.username !== ""
      || url.password !== ""
      || url.hash !== ""
      || !OFFICIAL_TOOL_DOWNLOAD_ALLOWLIST.some((prefix) =>
        url.href.startsWith(prefix))
    ) {
      throw new ToolDistributionError(
        "download",
        `Download URL is outside the trusted HTTPS allowlist: ${url.href}`,
      );
    }
    return url;
  }

  private async download(
    descriptor: ToolDescriptor,
    asset: ToolPlatformAsset,
    workRoot: string,
    options: InstallToolOptions,
  ): Promise<DownloadResult> {
    let currentUrl = this.ensureAllowedAssetUrl(asset);
    const destination = path.join(workRoot, "archive.download");
    const output = await open(destination, "wx", 0o600);
    let downloaded = 0;
    try {
      for (let redirect = 0; redirect <= 5; redirect += 1) {
        throwIfAborted(options.signal);
        let response: Response;
        try {
          response = await this.fetchImplementation(currentUrl, {
            method: "GET",
            redirect: "manual",
            signal: options.signal,
            headers: {
              accept: "application/octet-stream",
              "user-agent": "one-verilog-tool-installer",
            },
          });
        } catch (error) {
          if (options.signal?.aborted) {
            throw abortError();
          }
          throw new ToolDistributionError(
            "download",
            `Unable to download ${descriptor.id} from its fixed official URL.`,
            error,
          );
        }
        if (DOWNLOAD_REDIRECT_CODES.has(response.status)) {
          const location = response.headers.get("location");
          if (location === null) {
            throw new ToolDistributionError(
              "download",
              `Official download redirect has no location for ${descriptor.id}.`,
            );
          }
          currentUrl = new URL(location, currentUrl);
          if (
            currentUrl.protocol !== "https:"
            || currentUrl.username !== ""
            || currentUrl.password !== ""
            || currentUrl.hash !== ""
            || !OFFICIAL_TOOL_DOWNLOAD_ALLOWLIST.some((prefix) =>
              currentUrl.href.startsWith(prefix))
          ) {
            throw new ToolDistributionError(
              "download",
              `Download redirect left the trusted HTTPS allowlist: ${currentUrl.href}`,
            );
          }
          await response.body?.cancel().catch(() => undefined);
          continue;
        }
        if (!response.ok || response.body === null) {
          await response.body?.cancel().catch(() => undefined);
          throw new ToolDistributionError(
            "download",
            `Official download failed for ${descriptor.id} with HTTP ${String(response.status)}.`,
          );
        }
        const contentLength = response.headers.get("content-length");
        if (
          contentLength !== null
          && Number(contentLength) >= 0
          && (
            (asset.sizeBytes !== undefined && Number(contentLength) !== asset.sizeBytes)
            || Number(contentLength) > (this.archiveLimits?.maxArchiveBytes ?? 64 * 1024 * 1024)
          )
        ) {
          throw new ToolDistributionError(
            "integrity",
            `Downloaded size does not match the fixed manifest for ${descriptor.id}.`,
          );
        }
        const reader = response.body.getReader();
        while (true) {
          throwIfAborted(options.signal);
          const chunk = await reader.read();
          if (chunk.done) {
            break;
          }
          downloaded += chunk.value.byteLength;
          const maximum = Math.min(
            asset.sizeBytes ?? Number.MAX_SAFE_INTEGER,
            this.archiveLimits?.maxArchiveBytes ?? 64 * 1024 * 1024,
          );
          if (downloaded > maximum) {
            await reader.cancel().catch(() => undefined);
            throw new ToolDistributionError(
              "integrity",
              `Downloaded ${descriptor.id} archive exceeded its fixed size limit.`,
            );
          }
          await output.write(chunk.value);
          await this.emitProgress(
            options,
            "downloading",
            descriptor.id,
            downloaded,
            asset.sizeBytes,
          );
        }
        if (asset.sizeBytes !== undefined && downloaded !== asset.sizeBytes) {
          throw new ToolDistributionError(
            "integrity",
            `Downloaded ${String(downloaded)} bytes; expected ${String(asset.sizeBytes)} for ${descriptor.id}.`,
          );
        }
        return { archivePath: destination };
      }
      throw new ToolDistributionError(
        "download",
        `Official download for ${descriptor.id} exceeded the redirect limit.`,
      );
    } catch (error) {
      if (options.signal?.aborted && !(error instanceof ToolDistributionError && error.code === "aborted")) {
        throw abortError();
      }
      throw error;
    } finally {
      await output.close();
    }
  }

  private async discoverExecutables(
    readyRoot: string,
    descriptor: ToolDescriptor,
    platform: NodeJS.Platform,
    signal?: AbortSignal,
  ): Promise<readonly PersistedExecutable[]> {
    const files = await this.safeFiles(readyRoot);
    const executables: PersistedExecutable[] = [];
    for (const name of descriptor.requiredExecutables) {
      const expected = executableFileName(name, platform);
      const matches = files.filter((file) =>
        path.basename(file).toLowerCase() === expected.toLowerCase());
      if (matches.length !== 1) {
        throw new ToolDistributionError(
          "validation",
          `Expected exactly one ${expected} in ${descriptor.id}, found ${String(matches.length)}.`,
        );
      }
      const executable = matches[0]!;
      const architectures = await inspectExecutableArchitectures(executable);
      if (!architectures.includes(this.platform.arch)) {
        throw new ToolDistributionError(
          "unsupported-platform",
          `${expected} binary architecture ${architectures.join(", ") || "unknown"} does not match ${this.platform.key}.`,
        );
      }
      const info = await stat(executable);
      executables.push({
        name: expected,
        relativePath: path.relative(readyRoot, executable).split(path.sep).join("/"),
        sha256: await hashFile(executable, signal),
        sizeBytes: info.size,
      });
    }
    return executables;
  }

  private async safeFiles(root: string): Promise<readonly string[]> {
    const output: string[] = [];
    const maximumEntries =
      this.archiveLimits?.maxEntries ?? DEFAULT_ARCHIVE_LIMITS.maxEntries;
    let visitedEntries = 0;
    const rootInfo = await lstat(root);
    if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
      throw new ToolDistributionError(
        "validation",
        `Installed tool root is not a real directory: ${root}`,
      );
    }
    const visit = async (directory: string): Promise<void> => {
      const entries = await readdir(directory, { withFileTypes: true });
      for (const entry of entries) {
        visitedEntries += 1;
        if (visitedEntries > maximumEntries) {
          throw new ToolDistributionError(
            "validation",
            `Installed tool cache exceeds ${String(maximumEntries)} filesystem entries.`,
          );
        }
        const candidate = path.join(directory, entry.name);
        const info = await lstat(candidate);
        if (info.isSymbolicLink()) {
          throw new ToolDistributionError(
            "validation",
            `Symbolic link in installed tool cache rejected: ${candidate}`,
          );
        }
        if (info.isDirectory()) {
          await visit(candidate);
        } else if (info.isFile()) {
          output.push(candidate);
        } else {
          throw new ToolDistributionError(
            "validation",
            `Special file in installed tool cache rejected: ${candidate}`,
          );
        }
      }
    };
    await visit(root);
    return output;
  }

  private async collectPayloads(
    readyRoot: string,
    executables: readonly PersistedExecutable[],
    signal?: AbortSignal,
  ): Promise<readonly PersistedPayload[]> {
    const files = await this.safeFiles(readyRoot);
    const executableByPath = new Map(executables.map((entry) => [
      entry.relativePath,
      entry,
    ]));
    const payloads: PersistedPayload[] = [];
    for (const filePath of files) {
      const relativePath = path.relative(readyRoot, filePath)
        .split(path.sep)
        .join("/");
      if (relativePath === RECEIPT_NAME) continue;
      const executable = executableByPath.get(relativePath);
      const info = await stat(filePath);
      const sha256 = executable?.sha256 ?? await hashFile(filePath, signal);
      if (
        executable !== undefined
        && executable.sizeBytes !== info.size
      ) {
        throw new ToolDistributionError(
          "integrity",
          `Executable changed while building the payload receipt: ${relativePath}`,
        );
      }
      payloads.push({
        relativePath,
        sha256,
        sizeBytes: info.size,
      });
    }
    for (const executable of executables) {
      if (!payloads.some((entry) => entry.relativePath === executable.relativePath)) {
        throw new ToolDistributionError(
          "cache",
          `Required executable is absent from the payload list: ${executable.relativePath}`,
        );
      }
    }
    return payloads.sort((left, right) =>
      left.relativePath.localeCompare(right.relativePath));
  }

  private async markExecutables(
    readyRoot: string,
    executables: readonly PersistedExecutable[],
    platform: NodeJS.Platform,
  ): Promise<void> {
    if (platform === "win32") {
      return;
    }
    for (const executable of executables) {
      const executablePath = path.resolve(
        readyRoot,
        ...executable.relativePath.split("/"),
      );
      if (!isContained(readyRoot, executablePath)) {
        throw new ToolDistributionError(
          "cache",
          `Executable path escaped its version: ${executable.name}`,
        );
      }
      await chmod(executablePath, 0o755);
    }
  }

  private async readInstalledVersion(
    toolId: string,
    installKey: string,
  ): Promise<InstalledToolVersion> {
    const finalRoot = this.versionRoot(toolId, installKey);
    const readyPath = path.join(finalRoot, "ready");
    if (!isContained(path.join(this.storageRoot, "versions"), readyPath)) {
      throw new ToolDistributionError("cache", "Cached tool path escaped storage.");
    }
    const { receipt } = await readReceipt(readyPath);
    if (
      receipt.toolId !== toolId
      || receipt.platformKey !== this.platform.key
      || receipt.platform !== this.platform.platform
      || receipt.arch !== this.platform.arch
    ) {
      throw new ToolDistributionError(
        "cache",
        "Cached receipt does not match the requested tool or platform.",
      );
    }
    return installedVersion(receipt, installKey, readyPath);
  }

  private async readAndVerifyVersion(
    toolId: string,
    installKey: string,
    signal?: AbortSignal,
  ): Promise<{ readonly installed: InstalledToolVersion }> {
    const finalRoot = this.versionRoot(toolId, installKey);
    const readyPath = path.join(finalRoot, "ready");
    const { receipt, name: receiptName } = await readReceipt(readyPath);
    if (
      receipt.toolId !== toolId
      || receipt.platformKey !== this.platform.key
      || receipt.platform !== this.platform.platform
      || receipt.arch !== this.platform.arch
    ) {
      throw new ToolDistributionError(
        "cache",
        "Cached receipt does not match the requested tool or platform.",
      );
    }
    const files = await this.safeFiles(readyPath);
    const actualByPath = new Map<string, string>();
    for (const filePath of files) {
      const relativePath = path.relative(readyPath, filePath)
        .split(path.sep)
        .join("/");
      actualByPath.set(this.payloadPathKey(relativePath), filePath);
    }
    if (!actualByPath.has(this.payloadPathKey(receiptName))) {
      throw new ToolDistributionError(
        "cache",
        "Installed receipt disappeared during verification.",
      );
    }
    const expectedByPath = new Map(receipt.payloads.map((entry) => [
      this.payloadPathKey(entry.relativePath),
      entry,
    ]));
    for (const [key, payload] of expectedByPath) {
      const filePath = actualByPath.get(key);
      if (filePath === undefined) {
        throw new ToolDistributionError(
          "cache",
          `Cached payload is missing: ${payload.relativePath}`,
        );
      }
      const info = await stat(filePath);
      if (info.size !== payload.sizeBytes) {
        throw new ToolDistributionError(
          "integrity",
          `Cached payload size changed: ${payload.relativePath}`,
        );
      }
      const digest = await hashFile(filePath, signal);
      if (digest !== payload.sha256) {
        throw new ToolDistributionError(
          "integrity",
          `Cached payload checksum changed: ${payload.relativePath}`,
        );
      }
    }
    const receiptKey = this.payloadPathKey(receiptName);
    for (const [key, filePath] of actualByPath) {
      if (key !== receiptKey && !expectedByPath.has(key)) {
        throw new ToolDistributionError(
          "cache",
          `Cached version contains an undeclared payload: ${path.relative(readyPath, filePath)}`,
        );
      }
    }
    const persisted: PersistedExecutable[] = [];
    for (const entry of receipt.executables) {
      const executablePath = path.resolve(readyPath, ...entry.relativePath.split("/"));
      if (!isContained(readyPath, executablePath)) {
        throw new ToolDistributionError(
          "cache",
          `Cached executable path escaped its version: ${entry.name}`,
        );
      }
      const architectures = await inspectExecutableArchitectures(executablePath);
      if (!architectures.includes(this.platform.arch)) {
        throw new ToolDistributionError(
          "unsupported-platform",
          `Cached executable architecture does not match ${this.platform.key}: ${entry.name}`,
        );
      }
      persisted.push(entry);
    }
    await this.verifyExecutablesFromRoot(
      readyPath,
      persisted,
      receipt.versionProbe,
      signal,
    );
    return {
      installed: installedVersion(receipt, installKey, readyPath),
    };
  }

  private payloadPathKey(relativePath: string): string {
    const normalized = relativePath.normalize("NFC");
    return this.platform.platform === "win32"
      ? normalized.toLowerCase()
      : normalized;
  }

  private descriptorIsCompatible(
    manifest: ToolManifest,
    descriptor: ToolDescriptor,
  ): boolean {
    const current = findTool(manifest, descriptor.id);
    if (current.version === descriptor.version) return true;
    if (!descriptor.rollbackCompatible) return false;
    const currentNames = [...current.requiredExecutables].sort();
    const candidateNames = [...descriptor.requiredExecutables].sort();
    return currentNames.length === candidateNames.length
      && currentNames.every((name, index) => name === candidateNames[index]);
  }

  private async verifyActiveCache(
    toolId: string,
    signal?: AbortSignal,
  ): Promise<VerifyCacheResult> {
    try {
      const manifest = await this.manifest();
      const state = await this.readState(toolId);
      if (state.current === undefined) {
        return {
          verified: false,
          diagnostic: `${toolId} has no active cached version.`,
          paths: [],
        };
      }
      const verified = await this.readAndVerifyVersion(
        toolId,
        state.current,
        signal,
      );
      const descriptor = manifest.tools.find((candidate) =>
        candidate.id === toolId
        && candidate.version === verified.installed.version);
      if (
        descriptor === undefined
        || !this.descriptorIsCompatible(manifest, descriptor)
        || !this.assetMatchesDescriptor(descriptor, verified.installed)
      ) {
        throw new ToolDistributionError(
          "cache",
          `Active cache version ${verified.installed.version} is not a registered compatible version in the current fixed manifest.`,
        );
      }
      return this.verifiedCacheResult(verified.installed);
    } catch (error) {
      return {
        verified: false,
        diagnostic: error instanceof Error ? error.message : String(error),
        paths: [],
      };
    }
  }

  private async verifyCacheForTool(
    descriptor: ToolDescriptor,
    signal?: AbortSignal,
  ): Promise<VerifyCacheResult> {
    const state = await this.readState(descriptor.id);
    if (state.current === undefined) {
      return {
        verified: false,
        diagnostic: `${descriptor.displayName} has no active cached version.`,
        paths: [],
      };
    }
    try {
      const verified = await this.readAndVerifyVersion(
        descriptor.id,
        state.current,
        signal,
      );
      if (verified.installed.version !== descriptor.version) {
        throw new ToolDistributionError(
          "cache",
          `Active cache version ${verified.installed.version} does not match requested ${descriptor.version}.`,
        );
      }
      if (!this.assetMatchesDescriptor(descriptor, verified.installed)) {
        throw new ToolDistributionError(
          "cache",
          `Active cache asset is not in the current fixed manifest for ${descriptor.id} ${descriptor.version}.`,
        );
      }
      return this.verifiedCacheResult(verified.installed);
    } catch (error) {
      return {
        verified: false,
        diagnostic: error instanceof Error ? error.message : String(error),
        paths: [],
      };
    }
  }

  private async verifyExecutablesFromRoot(
    readyRoot: string,
    executables: readonly PersistedExecutable[],
    probe: ToolVersionProbe,
    signal?: AbortSignal,
  ): Promise<void> {
    const runner = new ToolRunner();
    try {
      for (const executable of executables) {
        const executablePath = path.resolve(
          readyRoot,
          ...executable.relativePath.split("/"),
        );
        if (!isContained(readyRoot, executablePath)) {
          throw new ToolDistributionError(
            "cache",
            `Cached executable path escaped its version: ${executable.name}`,
          );
        }
        let result;
        try {
          result = await runner.run({
            executable: executablePath,
            args: probe.args,
            timeoutMs: this.versionProbeTimeoutMs ?? probe.timeoutMs,
            maxOutputBytes: VERSION_OUTPUT_LIMIT,
            ...(signal === undefined ? {} : { signal }),
          });
        } catch (error) {
          if (signal?.aborted) {
            throw abortError();
          }
          throw new ToolDistributionError(
            "validation",
            `Cached ${executable.name} failed its version probe.`,
            error,
          );
        }
        if (!`${result.stdout}\n${result.stderr}`.includes(probe.contains)) {
          throw new ToolDistributionError(
            "validation",
            `Cached ${executable.name} does not report ${probe.contains}.`,
          );
        }
      }
    } finally {
      runner.dispose();
    }
  }

  private assetMatchesDescriptor(
    descriptor: ToolDescriptor,
    installed: InstalledToolVersion,
  ): boolean {
    return descriptor.platformAssets.some((candidate) =>
      candidate.sha256 === installed.assetSha256
      && candidate.platform === this.platform.platform
      && candidate.arch === this.platform.arch
      && (
        this.platform.platform !== "linux"
        || candidate.libc === undefined
        || candidate.libc === this.platform.linuxLibc
      ));
  }

  private verifiedCacheResult(installed: InstalledToolVersion): VerifyCacheResult {
    return {
      verified: true,
      installed,
      paths: installed.executables.map((entry) => entry.path),
    };
  }

  private async removeTreeIfPresent(target: string): Promise<boolean> {
    try {
      await lstat(target);
    } catch (error) {
      if (isNodeError(error, "ENOENT")) {
        return true;
      }
      return false;
    }
    try {
      await rm(target, { recursive: true, force: true });
      return true;
    } catch {
      return false;
    }
  }

  private async withStorageLock<T>(
    signal: AbortSignal | undefined,
    operation: () => Promise<T>,
  ): Promise<T> {
    const release = await this.acquireStorageLock(signal);
    try {
      await this.cleanupOwnedTemporaryDirectories();
      return await operation();
    } finally {
      await release();
    }
  }

  private async acquireStorageLock(
    signal?: AbortSignal,
  ): Promise<() => Promise<void>> {
    const lockRoot = path.join(this.storageRoot, "locks");
    const lockPath = path.join(lockRoot, "installer.lock");
    const token = randomUUID();
    await mkdir(lockRoot, { recursive: true });
    const deadline = Date.now() + LOCK_WAIT_TIMEOUT_MS;
    while (true) {
      throwIfAborted(signal);
      let handle: Awaited<ReturnType<typeof open>> | undefined;
      try {
        handle = await open(lockPath, "wx", 0o600);
        await handle.writeFile(`${JSON.stringify({
          token,
          pid: process.pid,
          createdAt: new Date().toISOString(),
        } satisfies StorageLockOwner, null, 2)}\n`, "utf8");
        await handle.sync();
        await handle.close();
        handle = undefined;
        return async () => {
          try {
            const owner = await this.readLockOwner(lockPath);
            if (owner?.token === token) {
              await unlink(lockPath).catch(() => undefined);
            }
          } catch {
            // A missing or replaced lock is no longer owned by this task.
          }
        };
      } catch (error) {
        const ownedLock = handle !== undefined;
        await handle?.close().catch(() => undefined);
        if (ownedLock) {
          await unlink(lockPath).catch(() => undefined);
        }
        if (!isNodeError(error, "EEXIST")) {
          throw new ToolDistributionError(
            "filesystem",
            "Unable to acquire the shared tool storage lock.",
            error,
          );
        }
      }
      if (await this.storageLockIsStale(lockPath)) {
        const quarantine = `${lockPath}.stale-${randomUUID()}`;
        try {
          await rename(lockPath, quarantine);
          await unlink(quarantine).catch(() => undefined);
          continue;
        } catch {
          // Another process may have released or replaced the lock.
        }
      }
      if (Date.now() >= deadline) {
        throw new ToolDistributionError(
          "filesystem",
          "Timed out waiting for the shared tool storage lock.",
        );
      }
      await waitForLock(signal);
    }
  }

  private async readLockOwner(lockPath: string): Promise<StorageLockOwner | undefined> {
    try {
      const parsed = JSON.parse(await readFile(lockPath, "utf8")) as unknown;
      if (
        typeof parsed !== "object"
        || parsed === null
        || !("token" in parsed)
        || typeof parsed.token !== "string"
        || !("pid" in parsed)
        || !Number.isSafeInteger(parsed.pid)
        || !("createdAt" in parsed)
        || typeof parsed.createdAt !== "string"
      ) {
        return undefined;
      }
      return parsed as StorageLockOwner;
    } catch {
      return undefined;
    }
  }

  private async storageLockIsStale(lockPath: string): Promise<boolean> {
    let ageMs: number;
    try {
      ageMs = Date.now() - (await stat(lockPath)).mtimeMs;
    } catch {
      return false;
    }
    const owner = await this.readLockOwner(lockPath);
    if (owner === undefined) {
      return ageMs >= INVALID_LOCK_STALE_MS;
    }
    return ageMs >= DEAD_OWNER_GRACE_MS && !processIsAlive(owner.pid);
  }

  private async cleanupOwnedTemporaryDirectories(): Promise<void> {
    const temporaryRoot = path.join(this.storageRoot, "tmp");
    let entries: Dirent[];
    try {
      entries = await readdir(temporaryRoot, { withFileTypes: true });
    } catch (error) {
      if (isNodeError(error, "ENOENT")) return;
      throw error;
    }
    for (const entry of entries) {
      if (
        entry.isFile()
        && entry.name.startsWith("install-")
        && entry.name.endsWith(WORK_OWNER_SUFFIX)
      ) {
        const ownerPath = path.join(temporaryRoot, entry.name);
        const workRoot = ownerPath.slice(0, -WORK_OWNER_SUFFIX.length);
        try {
          await lstat(workRoot);
        } catch (error) {
          if (!isNodeError(error, "ENOENT")) continue;
          const owner = await this.readWorkOwner(ownerPath, workRoot);
          if (owner !== undefined && !processIsAlive(owner.pid)) {
            await unlink(ownerPath).catch(() => undefined);
          }
        }
        continue;
      }
      if (!entry.isDirectory() || !entry.name.startsWith("install-")) continue;
      const workRoot = path.join(temporaryRoot, entry.name);
      const ownerPath = `${workRoot}${WORK_OWNER_SUFFIX}`;
      const owner = await this.readWorkOwner(ownerPath, workRoot);
      if (
        owner !== undefined
        && !processIsAlive(owner.pid)
        && isContained(temporaryRoot, workRoot)
      ) {
        await rm(workRoot, { recursive: true, force: true });
        await unlink(ownerPath).catch(() => undefined);
      }
    }
  }

  private async readWorkOwner(
    ownerPath: string,
    workRoot: string,
  ): Promise<WorkOwner | undefined> {
    try {
      const parsed = JSON.parse(await readFile(ownerPath, "utf8")) as unknown;
      if (
        typeof parsed === "object"
        && parsed !== null
        && "workRoot" in parsed
        && parsed.workRoot === workRoot
        && "pid" in parsed
        && Number.isSafeInteger(parsed.pid)
        && "token" in parsed
        && typeof parsed.token === "string"
        && "createdAt" in parsed
        && typeof parsed.createdAt === "string"
      ) {
        return parsed as WorkOwner;
      }
    } catch {
      return undefined;
    }
    return undefined;
  }

  private async pruneUnreferencedVersions(toolId: string): Promise<void> {
    const state = await this.readState(toolId);
    const retained = new Set([
      ...(state.current === undefined ? [] : [state.current]),
      ...state.history,
    ]);
    const versionDirectory = path.join(
      this.storageRoot,
      "versions",
      safeSegment(toolId),
      safeSegment(this.platform.key),
    );
    let entries: Dirent[];
    try {
      entries = await readdir(versionDirectory, { withFileTypes: true });
    } catch (error) {
      if (isNodeError(error, "ENOENT")) return;
      return;
    }
    for (const entry of entries) {
      if (
        !entry.isDirectory()
        || retained.has(entry.name)
        || safeSegment(entry.name) !== entry.name
      ) {
        continue;
      }
      const candidate = path.join(versionDirectory, entry.name);
      if (!isContained(versionDirectory, candidate)) continue;
      try {
        const info = await lstat(candidate);
        if (!info.isDirectory() || info.isSymbolicLink()) continue;
        const { receipt } = await readReceipt(path.join(candidate, "ready"));
        if (
          receipt.toolId !== toolId
          || receipt.platformKey !== this.platform.key
          || receipt.platform !== this.platform.platform
          || receipt.arch !== this.platform.arch
        ) {
          continue;
        }
        await rm(candidate, { recursive: true, force: true });
      } catch {
        // Unknown or damaged directories are left for explicit diagnosis.
      }
    }
  }

  private async enqueueMutation<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.mutationTail.then(operation, operation);
    this.mutationTail = result.then(
      () => undefined,
      () => undefined,
    );
    return await result;
  }
}
