import assert from "node:assert/strict";
import {
  access,
  copyFile,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  extractVsixExtension,
  inspectExtensionPackageBytes,
  pinVsixFile,
  sha256,
} from "../../scripts/wsl-host/artifacts.mjs";

const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const fixtureCandidates = [
  process.env.REMOTE_ARTIFACT_VSIX,
  path.join(
    repositoryRoot,
    ".research",
    "acceptance-c3c9921",
    "one-verilog-0.6.0.vsix",
  ),
].filter(Boolean);
const expectedFixtureSha256 =
  process.env.REMOTE_ARTIFACT_SHA256
  ?? "7fba4b9461235c6fc5848a79b4d45e8f5dc6de5e20ab98b66eea885a7d344d93";
const expectedFixtureFiles =
  Number(process.env.REMOTE_ARTIFACT_FILES ?? "142");

async function firstExisting(paths) {
  for (const candidate of paths) {
    try {
      await access(candidate);
      return candidate;
    } catch {
      continue;
    }
  }
  return undefined;
}

async function temporaryRoot(t) {
  const root = await mkdtemp(
    path.join(tmpdir(), "one-verilog-artifact-consistency-"),
  );
  t.after(async () => {
    const resolved = path.resolve(root);
    const temp = path.resolve(tmpdir());
    const relative = path.relative(temp, resolved);
    assert.ok(
      relative !== ""
        && relative !== ".."
        && !relative.startsWith(`..${path.sep}`)
        && !path.isAbsolute(relative),
      `Refusing to clean ${resolved} outside ${temp}.`,
    );
    await rm(resolved, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    });
  });
  return root;
}

test("pinned VSIX bytes remain authoritative after the source file is replaced", async (t) => {
  const fixture = await firstExisting(fixtureCandidates);
  if (!fixture) {
    t.skip("No fixed VSIX fixture is available for artifact consistency.");
    return;
  }
  const root = await temporaryRoot(t);
  const source = path.join(root, "source.vsix");
  const pinnedPath = path.join(root, "pinned.vsix");
  await copyFile(fixture, source);

  const pinned = await pinVsixFile(source, pinnedPath);
  assert.equal(pinned.sha256, expectedFixtureSha256);
  await writeFile(source, "source replaced after pinning", "utf8");
  assert.notEqual(sha256(await readFile(source)), pinned.sha256);
  assert.equal(sha256(await readFile(pinned.path)), pinned.sha256);

  const inspection = await inspectExtensionPackageBytes(
    pinned.bytes,
    "local.one-verilog",
    "0.6.0",
  );
  assert.equal(inspection.sha256, pinned.sha256);
  const destination = path.join(root, "extracted-product");
  const extraction = await extractVsixExtension(
    pinned.bytes,
    destination,
    pinned.sha256,
  );
  assert.equal(extraction.sha256, pinned.sha256);
  const packageJson = JSON.parse(
    await readFile(path.join(destination, "package.json"), "utf8"),
  );
  assert.equal(`${packageJson.publisher}.${packageJson.name}`, "local.one-verilog");
  assert.equal(packageJson.version, "0.6.0");
  await access(path.join(destination, "dist", "validation", "index.js"));
  assert.equal(extraction.extractedFiles, expectedFixtureFiles);
});
