import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { ToolResolver } from "../../dist/core/ToolResolver.js";

const executableName =
  process.platform === "win32" ? "fake-verible.exe" : "fake-verible";

async function writeExecutableFixture(filePath) {
  await writeFile(filePath, "");
  if (process.platform !== "win32") await chmod(filePath, 0o755);
}

test("ToolResolver resolves an explicit tool directory before PATH", async (t) => {
  const explicitDirectory = await mkdtemp(join(tmpdir(), "tool-resolver-explicit-"));
  const pathDirectory = await mkdtemp(join(tmpdir(), "tool-resolver-path-"));
  t.after(async () => {
    await rm(explicitDirectory, { recursive: true, force: true });
    await rm(pathDirectory, { recursive: true, force: true });
  });
  await writeExecutableFixture(join(explicitDirectory, executableName));
  await writeExecutableFixture(join(pathDirectory, executableName));

  const resolution = await new ToolResolver().resolve({
    name: "fake-verible",
    explicitDirectory,
    environment: { PATH: pathDirectory },
  });

  assert.equal(resolution.source, "explicit");
  assert.equal(resolution.executable, join(explicitDirectory, executableName));
});

test("ToolResolver does not fall back when an explicit directory is invalid", async (t) => {
  const pathDirectory = await mkdtemp(join(tmpdir(), "tool-resolver-invalid-"));
  t.after(() => rm(pathDirectory, { recursive: true, force: true }));
  await writeExecutableFixture(join(pathDirectory, executableName));

  const resolution = await new ToolResolver().resolve({
    name: "fake-verible",
    explicitDirectory: join(pathDirectory, "missing"),
    environment: { PATH: pathDirectory },
  });

  assert.equal(resolution.executable, undefined);
  assert.match(resolution.diagnostic, /not a readable directory/);
});

test("ToolResolver finds PATH tools and diagnoses a missing tool without downloading", async (t) => {
  const pathDirectory = await mkdtemp(join(tmpdir(), "tool-resolver-path-only-"));
  t.after(() => rm(pathDirectory, { recursive: true, force: true }));
  await writeExecutableFixture(join(pathDirectory, executableName));

  const resolver = new ToolResolver();
  const found = await resolver.resolve({
    name: "fake-verible",
    environment: { PATH: pathDirectory },
  });
  assert.equal(found.source, "path");
  assert.equal(found.executable, join(pathDirectory, executableName));

  const missing = await resolver.resolve({
    name: "definitely-not-installed",
    environment: { PATH: pathDirectory },
  });
  assert.equal(missing.executable, undefined);
  assert.match(missing.diagnostic, /No download was attempted/);
});
