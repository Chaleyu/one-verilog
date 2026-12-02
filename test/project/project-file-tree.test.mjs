import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import { discoverProjectSources } from "../../dist/project/FileDiscovery.js";
import { loadNativeProjectConfiguration } from "../../dist/project/NativeProjectConfiguration.js";
import { buildProjectFileTree } from "../../dist/project/ProjectFileTreeModel.js";

let tempRoot;

before(async () => {
  tempRoot = await mkdtemp(path.join(tmpdir(), "hdl-project-file-tree-"));
});

after(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

test("builds the project file tree from context order without rescanning", async () => {
  const root = path.join(tempRoot, "file-tree");
  await mkdir(path.join(root, "rtl", "nested"), { recursive: true });
  await mkdir(path.join(root, "ignored"), { recursive: true });
  await writeFile(
    path.join(root, "verible.filelist"),
    "rtl/z_top.sv\nrtl/nested/a_child.v\n",
  );
  await writeFile(path.join(root, "rtl", "z_top.sv"), "module z_top; endmodule\n");
  await writeFile(path.join(root, "rtl", "nested", "a_child.v"), "module a_child; endmodule\n");
  await writeFile(path.join(root, "rtl", "unlisted.sv"), "module unlisted; endmodule\n");
  await writeFile(path.join(root, "ignored", "ignored.sv"), "module ignored; endmodule\n");

  const configuration = await loadNativeProjectConfiguration({
    root,
    exclude: ["ignored/**"],
  });
  const context = await discoverProjectSources({
    root,
    configuration,
    exclude: ["ignored/**"],
  });
  const tree = buildProjectFileTree(root, context.orderedSources);

  assert.equal(tree.length, 1);
  const rtl = tree[0];
  assert.equal(rtl.kind, "directory");
  assert.equal(rtl.name, "rtl");
  assert.deepEqual(
    rtl.children.map((node) => node.name),
    ["z_top.sv", "nested"],
  );
  const top = rtl.children[0];
  assert.equal(top.kind, "source");
  assert.equal(top.source.origin, "verible-filelist");
  assert.equal(top.source.language, "systemverilog");
  const nested = rtl.children[1];
  assert.equal(nested.kind, "directory");
  assert.equal(nested.children[0].kind, "source");
  assert.equal(nested.children[0].source.origin, "verible-filelist");
  assert.equal(
    context.orderedSources.some((source) => source.path.includes("unlisted")),
    false,
  );
  assert.equal(
    context.orderedSources.some((source) => source.path.includes("ignored")),
    false,
  );
});

test("keeps scan fallback order and source metadata in separate root trees", async () => {
  const firstRoot = path.join(tempRoot, "first-root");
  const secondRoot = path.join(tempRoot, "second-root");
  await mkdir(firstRoot);
  await mkdir(secondRoot);
  await writeFile(path.join(firstRoot, "z.sv"), "module z; endmodule\n");
  await writeFile(path.join(firstRoot, "a.v"), "module a; endmodule\n");
  await writeFile(path.join(secondRoot, "only.sv"), "module only; endmodule\n");

  const firstConfiguration = await loadNativeProjectConfiguration({ root: firstRoot });
  const secondConfiguration = await loadNativeProjectConfiguration({ root: secondRoot });
  const [firstContext, secondContext] = await Promise.all([
    discoverProjectSources({ root: firstRoot, configuration: firstConfiguration }),
    discoverProjectSources({ root: secondRoot, configuration: secondConfiguration }),
  ]);
  const firstTree = buildProjectFileTree(firstRoot, firstContext.orderedSources);
  const secondTree = buildProjectFileTree(secondRoot, secondContext.orderedSources);

  assert.deepEqual(
    firstTree.map((node) => node.name),
    ["a.v", "z.sv"],
  );
  assert.ok(firstTree.every((node) =>
    node.kind === "source" && node.source.origin === "scan"));
  assert.deepEqual(
    secondTree.map((node) => node.name),
    ["only.sv"],
  );
  assert.equal(secondTree[0].kind, "source");
  assert.equal(secondTree[0].source.language, "systemverilog");
});
