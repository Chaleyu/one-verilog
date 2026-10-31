import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdtemp,
  rename,
  rm,
  truncate,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { sha256File } from "../../dist/validation/workspace.js";

function expectedSha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

test("hashes every chunk of a file larger than the stream high-water mark", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "validation-hash-large-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const filePath = path.join(root, "large.sv");
  const content = Buffer.alloc(3 * 1024 * 1024 + 137);
  for (let index = 0; index < content.length; index += 1) {
    content[index] = (index * 31 + 17) & 0xff;
  }
  await writeFile(filePath, content);

  assert.equal(await sha256File(filePath), expectedSha256(content));
});

test("closes file resources on completion, errors, and abort", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "validation-hash-resources-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const completePath = path.join(root, "complete.sv");
  await writeFile(completePath, Buffer.alloc(128 * 1024, 0x5a));
  await sha256File(completePath);
  const renamedPath = path.join(root, "renamed.sv");
  await rename(completePath, renamedPath);

  await assert.rejects(
    sha256File(path.join(root, "missing.sv")),
    (error) => error?.code === "ENOENT",
  );

  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(
    sha256File(renamedPath, preAborted.signal),
    (error) => error?.name === "AbortError",
  );

  const activePath = path.join(root, "active.sv");
  await writeFile(activePath, "");
  await truncate(activePath, 128 * 1024 * 1024);
  const controller = new AbortController();
  const abortTimer = setTimeout(() => controller.abort(), 5);
  try {
    await assert.rejects(
      sha256File(activePath, controller.signal),
      (error) => error?.name === "AbortError",
    );
  } finally {
    clearTimeout(abortTimer);
  }
  await rename(activePath, path.join(root, "aborted-renamed.sv"));
});
