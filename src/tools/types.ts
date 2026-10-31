import type { ToolResolution } from "../core/ToolResolver";

export type ToolArchiveFormat = "zip" | "tar.gz";
export type LinuxLibc = "gnu" | "musl";

export interface ToolVersionProbe {
  readonly args: readonly string[];
  readonly contains: string;
  readonly timeoutMs: number;
}

export interface ToolPlatformAsset {
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly libc?: LinuxLibc;
  readonly format: ToolArchiveFormat;
  readonly url: string;
  readonly sha256: string;
  readonly sizeBytes?: number;
}

export interface ToolDescriptor {
  readonly id: string;
  readonly displayName: string;
  readonly version: string;
  readonly repository: string;
  readonly license: string;
  readonly rollbackCompatible: boolean;
  readonly requiredExecutables: readonly string[];
  readonly versionProbe: ToolVersionProbe;
  readonly platformAssets: readonly ToolPlatformAsset[];
}

export interface ToolManifest {
  readonly schemaVersion: 1;
  readonly tools: readonly ToolDescriptor[];
}

export interface PlatformSelection {
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly linuxLibc?: LinuxLibc;
}

export interface ResolvedPlatform extends PlatformSelection {
  readonly key: string;
}

export interface ArchiveLimits {
  readonly maxArchiveBytes: number;
  readonly maxEntries: number;
  readonly maxTotalUncompressedBytes: number;
  readonly maxFileBytes: number;
  readonly maxCompressionRatio: number;
}

export interface ToolInstallerOptions {
  readonly manifestPath: string;
  readonly storageRoot: string;
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
  readonly linuxLibc?: LinuxLibc;
  readonly fetch?: typeof globalThis.fetch;
  readonly archiveLimits?: Partial<ArchiveLimits>;
  readonly versionProbeTimeoutMs?: number;
  readonly maxRollbackEntries?: number;
}

export interface InstallToolOptions {
  readonly version?: string;
  readonly archivePath?: string;
  readonly offline?: boolean;
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: ToolInstallProgress) => void;
}

export type ToolInstallPhase =
  | "checking-cache"
  | "downloading"
  | "verifying"
  | "extracting"
  | "validating"
  | "activating"
  | "complete";

export interface ToolInstallProgress {
  readonly phase: ToolInstallPhase;
  readonly toolId: string;
  readonly platformKey: string;
  readonly downloadedBytes?: number;
  readonly totalBytes?: number;
}

export interface InstalledExecutable {
  readonly name: string;
  readonly path: string;
  readonly sha256: string;
  readonly sizeBytes: number;
}

export interface InstalledToolVersion {
  readonly installKey: string;
  readonly toolId: string;
  readonly version: string;
  readonly platformKey: string;
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly assetSha256: string;
  readonly installedAt: string;
  readonly readyPath: string;
  readonly executables: readonly InstalledExecutable[];
}

export interface ToolInstallResult {
  readonly changed: boolean;
  readonly installed: InstalledToolVersion;
}

export interface ToolStatus {
  readonly toolId: string;
  readonly displayName: string;
  readonly requestedVersion?: string;
  readonly platformKey: string;
  readonly asset?: ToolPlatformAsset;
  readonly active?: InstalledToolVersion;
  readonly verified: boolean;
  readonly rollbackAvailable: boolean;
  readonly diagnostic?: string;
}

export interface RollbackToolOptions {
  readonly signal?: AbortSignal;
}

export interface ToolRollbackResult {
  readonly rolledBack: boolean;
  readonly from?: InstalledToolVersion;
  readonly installed?: InstalledToolVersion;
  readonly diagnostic?: string;
}

export interface ResolveInstalledToolOptions {
  readonly toolId: string;
  readonly executableName?: string;
  readonly explicitDirectory?: string;
  readonly environment?: NodeJS.ProcessEnv;
}

export type VerifyCacheResult =
  | {
      readonly verified: true;
      readonly installed: InstalledToolVersion;
      readonly paths: readonly string[];
    }
  | {
      readonly verified: false;
      readonly diagnostic: string;
      readonly paths: readonly [];
    };

export interface ToolResolverAdapter {
  readonly verifiedCachedPaths: (
    toolId: string,
    executableName?: string,
  ) => Promise<readonly string[]>;
  readonly resolveExecutable: (
    options: ResolveInstalledToolOptions,
  ) => Promise<ToolResolution>;
}

export type ToolDistributionErrorCode =
  | "aborted"
  | "archive"
  | "cache"
  | "download"
  | "filesystem"
  | "integrity"
  | "manifest"
  | "offline"
  | "rollback"
  | "unsupported-platform"
  | "validation";

export class ToolDistributionError extends Error {
  public override readonly name = "ToolDistributionError";

  public constructor(
    public readonly code: ToolDistributionErrorCode,
    message: string,
    public readonly cause?: unknown,
  ) {
    super(message);
  }
}
