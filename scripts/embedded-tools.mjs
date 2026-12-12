import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  findTool, OFFICIAL_TOOL_DOWNLOAD_ALLOWLIST, parseToolManifest, resolvePlatform,
  selectPlatformAsset, validateOfficialAssetUrls,
} from "../dist/tools/manifest.js";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
export const targets = ["darwin-arm64", "win32-x64", "linux-x64"];
export const manifestPath = join(root, "resources/tools/manifest.json");
export const embeddedRoot = join(root, "resources/embedded-tools");
export const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));

export function releaseName(target, tag) {
  assert.ok(targets.includes(target), "Unsupported offline target");
  if (tag !== undefined) assert.equal(tag, "v" + pkg.version, "Release tag must match package.json");
  return [pkg.name, pkg.version, target].join("-") + ".vsix";
}

export function platformTools(target) {
  assert.ok(targets.includes(target), "Unsupported offline target");
  const [platform, arch] = target.split("-");
  const host = resolvePlatform({ platform, arch, linuxLibc: "gnu" });
  const manifest = parseToolManifest(JSON.parse(readFileSync(manifestPath, "utf8")));
  validateOfficialAssetUrls(manifest, OFFICIAL_TOOL_DOWNLOAD_ALLOWLIST);
  return ["verible", "slang", "slang-server"].map(id => {
    const tool = findTool(manifest, id);
    const asset = selectPlatformAsset(tool, host);
    const licenseFile = "LICENSE." + id + ".txt";
    assert.ok(readFileSync(join(embeddedRoot, licenseFile), "utf8").includes("Copyright"));
    return {
      id, version: tool.version, platformKey: host.key,
      archive: host.key + "/" + id + "." + asset.format,
      sha256: asset.sha256, source: asset.url, license: tool.license, licenseFile,
    };
  });
}

export function checkArchive(tool, data) {
  assert.equal(createHash("sha256").update(data).digest("hex"), tool.sha256,
    "Unexpected archive digest for " + tool.id);
}
