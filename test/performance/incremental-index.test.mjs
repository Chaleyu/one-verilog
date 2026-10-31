import assert from "node:assert/strict";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const veribleDirectory = process.env.VERIBLE_SYNTAX_DIRECTORY
  ? path.resolve(process.env.VERIBLE_SYNTAX_DIRECTORY)
  : process.platform === "win32"
    ? path.join(
      repositoryRoot,
      ".research",
      "tools",
      "verible",
      "verible-v0.0-4298-g085eef05-win64",
    )
    : path.join(
      repositoryRoot,
      ".research",
      "tools",
      "verible-linux",
      "verible-v0.0-4298-g085eef05",
      "bin",
    );

test("runs one small real ProjectManager incremental change", async () => {
  await access(path.join(
    veribleDirectory,
    process.platform === "win32"
      ? "verible-verilog-syntax.exe"
      : "verible-verilog-syntax",
  ));
  const { ProjectManager } = await import(
    "../../dist/project/ProjectManager.js"
  );
  const { VeribleStaticIndexer } = await import(
    "../../dist/project/VeribleStaticIndexer.js"
  );
  const root = await mkdtemp(path.join(tmpdir(), "one-verilog-incremental-"));
  const changedPath = path.join(root, "changed.v");
  await Promise.all([
    writeFile(changedPath, "module changed_old; endmodule\n"),
    writeFile(path.join(root, "stable_a.v"), "module stable_a; endmodule\n"),
    writeFile(path.join(root, "stable_b.v"), "module stable_b; endmodule\n"),
  ]);
  const manager = new ProjectManager({
    root,
    configuration: async () => ({
      root,
      compilerFilelists: [],
      vhdlLibraries: [],
      diagnostics: [],
    }),
    exclude: () => [],
    explicitVeribleDirectory: () => veribleDirectory,
    timeoutMs: () => 10_000,
    nativeToolsAllowed: () => true,
    indexer: new VeribleStaticIndexer(),
    getTopDeclarationId: () => undefined,
    maxFiles: 10_000,
  });
  try {
    await manager.refresh("small incremental performance protocol");
    assert.equal(manager.snapshot().status, "ready");
    assert.equal(manager.snapshot().sources.length, 3);
    const generation = manager.snapshot().generation;

    await writeFile(changedPath, "module changed_new; endmodule\n");
    await manager.applyChange({ kind: "change", filePath: changedPath });
    const snapshot = manager.snapshot();
    assert.equal(snapshot.status, "ready");
    assert.ok(snapshot.generation > generation);
    assert.equal(snapshot.sources.length, 3);
    assert.deepEqual(
      snapshot.declarations.map((declaration) => declaration.name).sort(),
      ["changed_new", "stable_a", "stable_b"],
    );
    assert.equal(
      snapshot.diagnostics.filter(
        (diagnostic) => diagnostic.severity === "error",
      ).length,
      0,
    );
  } finally {
    manager.dispose();
    await rm(root, { recursive: true, force: true });
  }
});
