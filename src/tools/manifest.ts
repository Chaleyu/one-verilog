import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import * as path from "node:path";

import type {
  LinuxLibc,
  PlatformSelection,
  ResolvedPlatform,
  ToolArchiveFormat,
  ToolDescriptor,
  ToolManifest,
  ToolPlatformAsset,
} from "./types";
import { ToolDistributionError } from "./types";

export const OFFICIAL_TOOL_DOWNLOAD_ALLOWLIST = [
  "https://github.com/chipsalliance/verible/releases/download/",
  "https://github.com/MikePopoloski/slang/releases/download/",
  "https://github.com/hudson-trading/slang-server/releases/download/",
  "https://github.com/VHDL-LS/rust_hdl/releases/download/",
  "https://objects.githubusercontent.com/github-production-release-asset-",
  "https://release-assets.githubusercontent.com/github-production-release-asset-",
  "https://release-assets.githubusercontent.com/github-production-release-asset/",
] as const;

export const TOOL_MANIFEST_RELATIVE_PATH = "resources/tools/manifest.json";

const SHA256_PATTERN = /^[a-f0-9]{64}$/u;
const TOOL_ID_PATTERN = /^[a-z0-9][a-z0-9._-]*$/u;
const ARCH_PATTERN = /^[a-z0-9][a-z0-9_-]*$/u;
const SHELL_META_ARGUMENT = /[;&|`$<>\u0000\r\n]/u;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireString(
  value: unknown,
  location: string,
): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new ToolDistributionError(
      "manifest",
      `${location} must be a non-empty string.`,
    );
  }
  return value;
}

function requirePositiveInteger(
  value: unknown,
  location: string,
): number {
  if (!Number.isSafeInteger(value) || (value as number) <= 0) {
    throw new ToolDistributionError(
      "manifest",
      `${location} must be a positive safe integer.`,
    );
  }
  return value as number;
}

function requirePlatform(value: unknown, location: string): NodeJS.Platform {
  const platform = requireString(value, location);
  if (!["darwin", "linux", "win32"].includes(platform)) {
    throw new ToolDistributionError(
      "manifest",
      `${location} contains an unsupported platform: ${platform}`,
    );
  }
  return platform as NodeJS.Platform;
}

function parseAsset(value: unknown, location: string): ToolPlatformAsset {
  if (!isObject(value)) {
    throw new ToolDistributionError("manifest", `${location} must be an object.`);
  }
  const format = requireString(value.format, `${location}.format`);
  if (format !== "zip" && format !== "tar.gz") {
    throw new ToolDistributionError(
      "manifest",
      `${location}.format must be zip or tar.gz.`,
    );
  }
  const arch = requireString(value.arch, `${location}.arch`);
  if (!ARCH_PATTERN.test(arch)) {
    throw new ToolDistributionError(
      "manifest",
      `${location}.arch contains unsupported characters.`,
    );
  }
  const libc = value.libc;
  if (libc !== undefined && libc !== "gnu" && libc !== "musl") {
    throw new ToolDistributionError(
      "manifest",
      `${location}.libc must be gnu or musl when present.`,
    );
  }
  const sha256 = requireString(value.sha256, `${location}.sha256`).toLowerCase();
  if (!SHA256_PATTERN.test(sha256)) {
    throw new ToolDistributionError(
      "manifest",
      `${location}.sha256 must contain exactly 64 hexadecimal characters.`,
    );
  }
  const sizeBytes =
    value.sizeBytes === undefined
      ? undefined
      : requirePositiveInteger(value.sizeBytes, `${location}.sizeBytes`);
  return {
    platform: requirePlatform(value.platform, `${location}.platform`),
    arch,
    ...(libc === undefined ? {} : { libc: libc as LinuxLibc }),
    format: format as ToolArchiveFormat,
    url: requireString(value.url, `${location}.url`),
    sha256,
    ...(sizeBytes === undefined ? {} : { sizeBytes }),
  };
}

function parseTool(value: unknown, location: string): ToolDescriptor {
  if (!isObject(value)) {
    throw new ToolDistributionError("manifest", `${location} must be an object.`);
  }
  const id = requireString(value.id, `${location}.id`);
  if (!TOOL_ID_PATTERN.test(id)) {
    throw new ToolDistributionError(
      "manifest",
      `${location}.id contains unsupported characters.`,
    );
  }
  if (!Array.isArray(value.requiredExecutables) || value.requiredExecutables.length === 0) {
    throw new ToolDistributionError(
      "manifest",
      `${location}.requiredExecutables must be a non-empty array.`,
    );
  }
  const requiredExecutables = value.requiredExecutables.map((entry, index) => {
    const name = requireString(entry, `${location}.requiredExecutables[${String(index)}]`);
    if (path.basename(name) !== name || /[\\/]/u.test(name)) {
      throw new ToolDistributionError(
        "manifest",
        `${location}.requiredExecutables[${String(index)}] must be a file name.`,
      );
    }
    return name;
  });
  if (new Set(requiredExecutables).size !== requiredExecutables.length) {
    throw new ToolDistributionError(
      "manifest",
      `${location}.requiredExecutables contains duplicates.`,
    );
  }

  if (!isObject(value.versionProbe)) {
    throw new ToolDistributionError(
      "manifest",
      `${location}.versionProbe must be an object.`,
    );
  }
  if (typeof value.rollbackCompatible !== "boolean") {
    throw new ToolDistributionError(
      "manifest",
      `${location}.rollbackCompatible must be an explicit boolean.`,
    );
  }
  if (!Array.isArray(value.versionProbe.args)) {
    throw new ToolDistributionError(
      "manifest",
      `${location}.versionProbe.args must be an array.`,
    );
  }
  const args = value.versionProbe.args.map((entry, index) => {
    const argument = requireString(
      entry,
      `${location}.versionProbe.args[${String(index)}]`,
    );
    if (SHELL_META_ARGUMENT.test(argument)) {
      throw new ToolDistributionError(
        "manifest",
        `${location}.versionProbe.args contains shell-like syntax.`,
      );
    }
    return argument;
  });
  if (!Array.isArray(value.platformAssets) || value.platformAssets.length === 0) {
    throw new ToolDistributionError(
      "manifest",
      `${location}.platformAssets must be a non-empty array.`,
    );
  }
  const platformAssets = value.platformAssets.map((asset, index) =>
    parseAsset(asset, `${location}.platformAssets[${String(index)}]`));
  const targetKeys = new Set<string>();
  for (const asset of platformAssets) {
    const key = assetTargetKey(asset);
    if (targetKeys.has(key)) {
      throw new ToolDistributionError(
        "manifest",
        `${location}.platformAssets contains duplicate target ${key}.`,
      );
    }
    targetKeys.add(key);
  }

  return {
    id,
    displayName: requireString(value.displayName, `${location}.displayName`),
    version: requireString(value.version, `${location}.version`),
    repository: requireString(value.repository, `${location}.repository`),
    license: requireString(value.license, `${location}.license`),
    rollbackCompatible: value.rollbackCompatible,
    requiredExecutables,
    versionProbe: {
      args,
      contains: requireString(value.versionProbe.contains, `${location}.versionProbe.contains`),
      timeoutMs: requirePositiveInteger(
        value.versionProbe.timeoutMs,
        `${location}.versionProbe.timeoutMs`,
      ),
    },
    platformAssets,
  };
}

export function parseToolManifest(value: unknown): ToolManifest {
  if (!isObject(value) || value.schemaVersion !== 1) {
    throw new ToolDistributionError(
      "manifest",
      "Tool manifest schemaVersion must be 1.",
    );
  }
  if (!Array.isArray(value.tools) || value.tools.length === 0) {
    throw new ToolDistributionError(
      "manifest",
      "Tool manifest must contain at least one tool.",
    );
  }
  const tools = value.tools.map((tool, index) =>
    parseTool(tool, `tools[${String(index)}]`));
  if (
    new Set(tools.map((tool) => `${tool.id}\u0000${tool.version}`)).size
    !== tools.length
  ) {
    throw new ToolDistributionError(
      "manifest",
      "Tool ID/version pairs must be unique.",
    );
  }
  for (const tool of tools) {
    if (new Set(tool.platformAssets.map((asset) =>
      `${tool.version}\u0000${assetTargetKey(asset)}`)).size
      !== tool.platformAssets.length) {
      throw new ToolDistributionError(
        "manifest",
        `Duplicate version/platform asset mapping for ${tool.id}.`,
      );
    }
  }
  return { schemaVersion: 1, tools };
}

export async function loadToolManifest(manifestPath: string): Promise<ToolManifest> {
  let raw: string;
  try {
    raw = await readFile(manifestPath, "utf8");
  } catch (error) {
    throw new ToolDistributionError(
      "manifest",
      `Unable to read fixed tool manifest: ${manifestPath}`,
      error,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (error) {
    throw new ToolDistributionError(
      "manifest",
      "Fixed tool manifest is not valid JSON.",
      error,
    );
  }
  return parseToolManifest(parsed);
}

export function validateOfficialAssetUrls(
  manifest: ToolManifest,
  allowlist: readonly string[],
): void {
  if (allowlist.length === 0) {
    throw new ToolDistributionError(
      "manifest",
      "The HTTPS download allowlist must not be empty.",
    );
  }
  for (const tool of manifest.tools) {
    for (const asset of tool.platformAssets) {
      let url: URL;
      try {
        url = new URL(asset.url);
      } catch (error) {
        throw new ToolDistributionError(
          "manifest",
          `Invalid asset URL for ${tool.id}: ${asset.url}`,
          error,
        );
      }
      if (
        url.protocol !== "https:"
        || url.username !== ""
        || url.password !== ""
        || url.port !== ""
        || url.hash !== ""
      ) {
        throw new ToolDistributionError(
          "manifest",
          `Asset URL for ${tool.id} must be canonical HTTPS without credentials or fragments.`,
        );
      }
      if (!allowlist.some((prefix) => url.href.startsWith(prefix))) {
        throw new ToolDistributionError(
          "manifest",
          `Asset URL is outside the trusted download allowlist: ${asset.url}`,
        );
      }
    }
  }
}

function assetTargetKey(asset: ToolPlatformAsset): string {
  return [
    asset.platform,
    asset.arch,
    ...(asset.libc === undefined ? [] : [asset.libc]),
  ].join("-");
}

export function detectLinuxLibc(arch: string): LinuxLibc | undefined {
  const report = process.report?.getReport() as
    | { header?: { glibcVersionRuntime?: unknown } }
    | undefined;
  if (typeof report?.header?.glibcVersionRuntime === "string") {
    return "gnu";
  }
  const muslLoader = arch === "x64"
    ? "/lib/ld-musl-x86_64.so.1"
    : arch === "arm64"
      ? "/lib/ld-musl-aarch64.so.1"
      : undefined;
  if (muslLoader !== undefined && existsSync(muslLoader)) {
    return "musl";
  }
  return undefined;
}

export function resolvePlatform(
  selection: PlatformSelection,
): ResolvedPlatform {
  if (!["darwin", "linux", "win32"].includes(selection.platform)) {
    throw new ToolDistributionError(
      "unsupported-platform",
      `Unsupported platform: ${selection.platform}`,
    );
  }
  const arch = selection.arch.trim().toLowerCase();
  if (!ARCH_PATTERN.test(arch)) {
    throw new ToolDistributionError(
      "unsupported-platform",
      `Unsupported architecture: ${selection.arch}`,
    );
  }
  const linuxLibc = selection.platform === "linux"
    ? selection.linuxLibc ?? detectLinuxLibc(arch)
    : undefined;
  return {
    platform: selection.platform,
    arch,
    ...(linuxLibc === undefined ? {} : { linuxLibc }),
    key: [
      selection.platform,
      arch,
      ...(linuxLibc === undefined ? [] : [linuxLibc]),
    ].join("-"),
  };
}

export function selectPlatformAsset(
  tool: ToolDescriptor,
  selection: PlatformSelection,
): ToolPlatformAsset {
  const resolved = resolvePlatform(selection);
  const matches = tool.platformAssets.filter((asset) => {
    if (asset.platform !== resolved.platform || asset.arch !== resolved.arch) {
      return false;
    }
    if (resolved.platform !== "linux") {
      return asset.libc === undefined;
    }
    if (asset.libc === undefined) {
      return true;
    }
    return asset.libc === resolved.linuxLibc;
  });
  if (matches.length === 1) {
    return matches[0]!;
  }
  if (matches.length > 1) {
    throw new ToolDistributionError(
      "unsupported-platform",
      resolved.platform === "linux" && resolved.linuxLibc === undefined
        ? `Linux libc could not be determined; refusing to guess between ${matches
          .map((asset) => asset.url)
          .join(", ")}`
        : `Multiple fixed assets match ${tool.id} on ${resolved.key}.`,
    );
  }
  throw new ToolDistributionError(
    "unsupported-platform",
    `${tool.id} ${tool.version} has no official asset for ${resolved.key}.`,
  );
}

export function findTool(
  manifest: ToolManifest,
  toolId: string,
  version?: string,
): ToolDescriptor {
  const candidates = manifest.tools.filter((tool) => tool.id === toolId);
  if (candidates.length === 0) {
    throw new ToolDistributionError(
      "manifest",
      `Tool ${toolId} is not present in the fixed manifest.`,
    );
  }
  if (version === undefined) {
    return candidates[0]!;
  }
  const selected = candidates.find((tool) => tool.version === version);
  if (selected === undefined) {
    throw new ToolDistributionError(
      "manifest",
      `Tool ${toolId} version ${version} is not present in the fixed manifest.`,
    );
  }
  return selected;
}
