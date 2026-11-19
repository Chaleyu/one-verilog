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
import { resolveAcceptedFixture } from "../host/accepted-vsix-fixture.mjs";

const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const acceptedFixture = resolveAcceptedFixture();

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
  const fixture = await firstExisting([acceptedFixture.path]);
  if (!fixture) {
    if (acceptedFixture.explicit) {
      throw new Error(
        `Explicit VSIX fixture is unavailable: ${acceptedFixture.path}`,
      );
    }
    t.skip("No fixed VSIX fixture is available for artifact consistency.");
    return;
  }
  const root = await temporaryRoot(t);
  const source = path.join(root, "source.vsix");
  const pinnedPath = path.join(root, "pinned.vsix");
  await copyFile(fixture, source);

  const pinned = await pinVsixFile(source, pinnedPath);
  assert.equal(pinned.sha256, acceptedFixture.sha256);
  await writeFile(source, "source replaced after pinning", "utf8");
  assert.notEqual(sha256(await readFile(source)), pinned.sha256);
  assert.equal(sha256(await readFile(pinned.path)), pinned.sha256);

  const inspection = await inspectExtensionPackageBytes(
    pinned.bytes,
    "chale.one-verilog",
    acceptedFixture.version,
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
  assert.equal(`${packageJson.publisher}.${packageJson.name}`, "chale.one-verilog");
  assert.equal(packageJson.version, acceptedFixture.version);
  await access(path.join(destination, "dist", "validation", "index.js"));
  assert.equal(extraction.extractedFiles, acceptedFixture.extractedFiles);
});
