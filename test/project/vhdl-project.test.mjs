import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import { discoverProjectSources } from "../../dist/project/FileDiscovery.js";
import { canonicalPath } from "../../dist/project/PathUtils.js";
import { ProjectManager } from "../../dist/project/ProjectManager.js";
import { buildHierarchy } from "../../dist/project/StaticProjectIndex.js";
import { VeribleStaticIndexer } from "../../dist/project/VeribleStaticIndexer.js";
import {
  applyVivadoProjectConfiguration,
  parseVivadoProject,
} from "../../dist/project/VivadoProject.js";

let tempRoot;

before(async () => {
  tempRoot = await mkdtemp(path.join(tmpdir(), "one-verilog-vhdl-"));
});

after(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

function emptyConfiguration(root) {
  return {
    root,
    compilerFilelists: [],
    vhdlLibraries: [],
    diagnostics: [],
  };
}

async function writeDesign(root, files) {
  for (const [relative, content] of Object.entries(files)) {
    const target = path.join(root, relative);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, content);
  }
}

const childSource = [
  "entity child is",
  "  port (clk : in bit; data_o : out bit);",
  "end entity;",
  "architecture rtl of child is",
  "begin",
  "  data_o <= clk;",
  "end architecture;",
].join("\n");

const topSource = [
  "entity top is",
  "  port (clk : in bit; led : out bit);",
  "end entity;",
  "architecture rtl of top is",
  "begin",
  "  u_child : entity work.child;",
  "  led <= clk;",
  "end architecture;",
].join("\n");

test("discovers and statically indexes VHDL sources without a language server", async () => {
  const root = path.join(tempRoot, "vhdl-scan");
  await writeDesign(root, {
    "rtl/top.vhd": topSource,
    "rtl/child.vhdl": childSource,
    "rtl/ignore.sv": "module not_indexed; endmodule\n",
  });
  const discovered = await discoverProjectSources({
    root,
    configuration: emptyConfiguration(root),
  });
  assert.deepEqual(
    discovered.sources.map((source) => `${source.language}:${source.origin}:${path.relative(root, source.path).split(path.sep).join("/")}`),
    [
      "vhdl:scan:rtl/child.vhdl",
      "systemverilog:scan:rtl/ignore.sv",
      "vhdl:scan:rtl/top.vhd",
    ],
  );

  const vhdlOnly = discovered.sources.filter((source) => source.language === "vhdl");
  const indexer = new VeribleStaticIndexer();
  const observations = [];
  try {
    const result = await indexer.indexFiles(vhdlOnly, {
      root,
      explicitVeribleDirectory: path.join(root, "missing"),
      timeoutMs: 1_000,
      nativeToolsAllowed: false,
      onPhase: (observation) => observations.push(observation),
    });
    assert.equal(result.unavailable, undefined);
    assert.deepEqual(result.files.map((file) => path.basename(file.filePath)), [
      "child.vhdl",
      "top.vhd",
    ]);
    assert.deepEqual(
      result.files.flatMap((file) => file.declarations.map((declaration) =>
        `${declaration.kind}:${declaration.name}:${declaration.language}`)),
      [
        "entity:child:vhdl",
        "architecture:rtl:vhdl",
        "entity:top:vhdl",
        "architecture:rtl:vhdl",
      ],
    );
    assert.deepEqual(
      observations.filter((item) => item.phase === "vhdl-parse").map((item) => item.succeeded),
      [true, true],
    );
    const top = result.files.flatMap((file) => file.declarations)
      .find((declaration) => declaration.kind === "entity" && declaration.name === "top");
    assert.ok(top);
    assert.deepEqual(top.ports.map((port) => `${port.name}:${port.direction}`), [
      "clk:input",
      "led:output",
    ]);
    assert.equal(top.declarationSpan.start.line, 0);
    assert.equal(top.ports[0].nameSpan.start.line, 1);
  } finally {
    indexer.dispose();
  }
});

test("keeps VHDL declarations indexed when Verible is unavailable", async () => {
  const root = path.join(tempRoot, "vhdl-mixed");
  await writeDesign(root, {
    "rtl/top.vhd": topSource,
    "rtl/top.sv": "module sv_top; endmodule\n",
  });
  const discovered = await discoverProjectSources({
    root,
    configuration: emptyConfiguration(root),
  });
  assert.equal(discovered.sources.length, 2);
  const indexer = new VeribleStaticIndexer();
  try {
    const result = await indexer.indexFiles(discovered.sources, {
      root,
      explicitVeribleDirectory: path.join(root, "missing"),
      timeoutMs: 1_000,
      nativeToolsAllowed: false,
    });
    assert.equal(result.unavailable, true);
    assert.ok(result.diagnostics.some((item) => item.code === "missing-tool"));
    assert.deepEqual(result.files.map((file) => path.basename(file.filePath)), ["top.vhd"]);
    assert.equal(result.files[0].declarations[0].kind, "entity");
    assert.equal(result.files[0].declarations[0].name, "top");
  } finally {
    indexer.dispose();
  }
});

test("builds a VHDL entity hierarchy across files", async () => {
  const root = path.join(tempRoot, "vhdl-hierarchy");
  await writeDesign(root, {
    "rtl/top.vhd": topSource,
    "rtl/child.vhd": childSource,
  });
  const discovered = await discoverProjectSources({
    root,
    configuration: emptyConfiguration(root),
  });
  const indexer = new VeribleStaticIndexer();
  try {
    const indexed = await indexer.indexFiles(discovered.sources, {
      root,
      explicitVeribleDirectory: path.join(root, "missing"),
      timeoutMs: 1_000,
      nativeToolsAllowed: false,
    });
    const declarations = indexed.files.flatMap((file) => file.declarations);
    const top = declarations.find((declaration) =>
      declaration.kind === "entity" && declaration.name === "top");
    const child = declarations.find((declaration) =>
      declaration.kind === "entity" && declaration.name === "child");
    assert.ok(top);
    assert.ok(child);
    const hierarchy = buildHierarchy(declarations, top.id);
    assert.equal(hierarchy.nodes[0].state, "resolved");
    assert.equal(hierarchy.nodes[0].children.length, 1);
    assert.equal(hierarchy.nodes[0].children[0].state, "resolved");
    assert.equal(hierarchy.nodes[0].children[0].declarationId, child.id);
    assert.equal(hierarchy.nodes[0].children[0].instance.name, "u_child");
  } finally {
    indexer.dispose();
  }
});

test("binds VHDL XPR sources and libraries into project discovery", async () => {
  const projectDirectory = path.join(tempRoot, "vivado-vhdl");
  const xprPath = path.join(projectDirectory, "blinky.xpr");
  await writeDesign(projectDirectory, {
    "rtl/top.vhd": topSource,
    "rtl/child.vhd": childSource,
  });
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<Project Version="7" Minor="60" Path="${xprPath}">
  <FileSets>
    <FileSet Name="sources_1" Type="DesignSrcs">
      <Config><Option Name="TopModule" Val="top"/><Option Name="Library" Val="work_a"/></Config>
      <File Path="$PPRDIR/rtl/top.vhd"/>
      <File Path="$PPRDIR/rtl/child.vhd"/>
    </FileSet>
  </FileSets>
</Project>`;
  const model = parseVivadoProject(xml, xprPath);
  assert.deepEqual(model.sources.map((source) => `${source.language}:${source.library}:${path.basename(source.path)}`), [
    "vhdl:work_a:top.vhd",
    "vhdl:work_a:child.vhd",
  ]);
  const configuration = { ...applyVivadoProjectConfiguration(emptyConfiguration(projectDirectory), model) };
  const discovered = await discoverProjectSources({
    root: projectDirectory,
    configuration,
  });
  assert.deepEqual(discovered.sources.map((source) => path.basename(source.path)).sort(), [
    "child.vhd",
    "top.vhd",
  ]);
  assert.ok(discovered.sources.every((source) => source.language === "vhdl"));
  assert.ok(discovered.sources.every((source) => source.origin === "vivado-project"));
  assert.deepEqual(
    discovered.sources.map((source) => source.libraryNames).sort(),
    [["work_a"], ["work_a"]],
  );
  assert.deepEqual(discovered.vhdlLibraries.map((library) => library.name), ["work_a"]);
  assert.deepEqual(discovered.vhdlLibraries[0].files.map((file) => path.basename(file)).sort(), [
    "child.vhd",
    "top.vhd",
  ]);
});

test("ProjectManager publishes VHDL sources, declarations and hierarchy", async () => {
  const root = path.join(tempRoot, "vhdl-manager");
  await writeDesign(root, {
    "rtl/top.vhd": topSource,
    "rtl/child.vhd": childSource,
  });
  let topDeclarationId;
  const manager = new ProjectManager({
    root,
    configuration: async () => emptyConfiguration(root),
    exclude: () => [],
    explicitVeribleDirectory: () => path.join(root, "missing"),
    timeoutMs: () => 1_000,
    nativeToolsAllowed: () => false,
    indexer: new VeribleStaticIndexer(),
    getTopDeclarationId: () => topDeclarationId,
  });
  try {
    await manager.refresh();
    const snapshot = manager.snapshot();
    assert.equal(snapshot.status, "ready");
    assert.deepEqual(snapshot.sources.map((source) => path.basename(source.path)), [
      "child.vhd",
      "top.vhd",
    ]);
    const top = snapshot.declarations.find((declaration) =>
      declaration.kind === "entity" && declaration.name === "top");
    const child = snapshot.declarations.find((declaration) =>
      declaration.kind === "entity" && declaration.name === "child");
    assert.ok(top);
    assert.ok(child);
    assert.equal(top.id, `entity|${canonicalPath(path.join(root, "rtl/top.vhd"))}|top`);
    topDeclarationId = top.id;
    const hierarchy = manager.hierarchy();
    assert.equal(hierarchy[0].state, "resolved");
    assert.equal(hierarchy[0].children[0].state, "resolved");
    assert.equal(hierarchy[0].children[0].declarationId, child.id);
  } finally {
    manager.dispose();
  }
});
