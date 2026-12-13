// Only local, checked-in metadata and previously staged archives. No network fallback.
import assert from "node:assert/strict";
import { spawnSync, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { readFileSync, writeFileSync, mkdtempSync, rmSync, mkdirSync } from "node:fs";
import { platformTools, embeddedRoot, pkg, manifestPath, checkArchive } from "./embedded-tools.mjs";
import { ToolInstaller } from "../dist/tools/installer.js";

const target = process.platform + "-" + process.arch;
const output = process.argv[2];
assert.ok(output, "Choose a platform report path");
const read = (file) => JSON.parse(readFileSync(file, "utf8"));
const sha = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
const native = "resources/one-hdl";
const core = read(join(native, "manifest.json"));
assert.equal(core.version, pkg.version);
assert.equal(sha(join(native, core.file)), core.sha256);
assert.equal(sha(join(native, "LICENSES.txt")), core.licenseSha256);
const capabilities = JSON.parse(
  execFileSync(join(native, core.file), ["--capabilities"], { timeout: 5000, encoding: "utf8" }),
);
assert.deepEqual(capabilities, core.capabilities);
const storageRoot = mkdtempSync(join(tmpdir(), "one-hdl-offline-"));
try {
  const installer = new ToolInstaller({ manifestPath, storageRoot });
  const tools = [];
  for (const tool of platformTools(target)) {
    const archivePath = join(embeddedRoot, tool.archive);
    checkArchive(tool, readFileSync(archivePath));
    const { installed } = await installer.install(tool.id, { offline: true, archivePath });
    assert.equal(installed.assetSha256, tool.sha256);
    const probes = [];
    for (const entry of installed.executables) {
      const child = spawnSync(entry.path, ["--version"], {
        encoding: "utf8",
        timeout: 10000,
        windowsHide: true,
      });
      assert.equal(child.status, 0, entry.name);
      const version = tool.version.replace(/^v/, "");
      assert.ok((child.stdout + "\n" + child.stderr).includes(version), "Version mismatch for " + entry.name);
      probes.push({
        name: entry.name,
        version: tool.version,
        sha256: sha(entry.path),
        exitCode: child.status,
      });
    }
    assert.ok(probes.length > 0);
    tools.push({ ...tool, licenseSha256: sha(join(embeddedRoot, tool.licenseFile)), probes });
  }
  const vsix = process.argv[3];
  const report = {
    schema: 1,
    target,
    version: pkg.version,
    core,
    tools,
    revision: execFileSync("git", ["-C", "core", "rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
    ...(vsix ? { vsixSha256: sha(vsix) } : {}),
  };
  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(output, JSON.stringify(report, null, 2) + "\n");
  console.log(target, pkg.version, tools.map((t) => t.id + " " + t.version).join(", "));
} finally {
  rmSync(storageRoot, { recursive: true, force: true });
}
