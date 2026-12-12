import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { checkArchive, embeddedRoot, pkg, platformTools, releaseName, targets } from "../../scripts/embedded-tools.mjs";

test("only matching version tags and supported platform packages are accepted", () => {
  assert.throws(() => releaseName("win32-x64", "v0.0.0"), /tag/);
  assert.throws(() => releaseName("darwin-x64"), /Unsupported/);
  assert.deepEqual(targets, ["darwin-arm64", "win32-x64", "linux-x64"]);
  for (const target of targets) {
    const expected = pkg.name + "-" + pkg.version + "-" + target + ".vsix";
    assert.equal(releaseName(target, "v" + pkg.version), expected);
    assert.equal(releaseName(target), expected);
    const tools = platformTools(target);
    const key = target === "linux-x64" ? target + "-gnu" : target;
    const extension = target === "win32-x64" ? ".zip" : ".tar.gz";
    assert.deepEqual(tools.map(tool => tool.id), ["verible", "slang", "slang-server"]);
    for (const tool of tools) {
      assert.equal(tool.platformKey, key);
      assert.equal(tool.archive, key + "/" + tool.id + extension);
      assert.match(tool.sha256, /^[a-f0-9]{64}$/);
      assert.throws(() => checkArchive(tool, Buffer.from("changed")), /digest/);
    }
  }
});

const provenance = join(embeddedRoot, "provenance.json");
test("staged archives match the fixed manifest", {
  skip: !process.env.GITHUB_ACTIONS && !existsSync(provenance),
}, () => {
  const tools = platformTools(process.platform + "-" + process.arch);
  assert.deepEqual(JSON.parse(readFileSync(provenance, "utf8")), { version: 1, tools });
  for (const tool of tools) checkArchive(tool, readFileSync(join(embeddedRoot, tool.archive)));
});
