import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import { discoverProjectSources } from "../../dist/project/FileDiscovery.js";
import {
  loadNativeProjectConfiguration,
  parseCompilerFilelist,
  parseVhdlConfiguration,
} from "../../dist/project/NativeProjectConfiguration.js";
import { ProjectManager } from "../../dist/project/ProjectManager.js";
import { createProjectInitializationPreviews } from "../../dist/project/ProjectInitialization.js";
import {
  buildHierarchy,
  indexDiagnostics,
  resolveHistoricalTop,
  resolveTopDeclaration,
} from "../../dist/project/StaticProjectIndex.js";
import { VeribleStaticIndexer } from "../../dist/project/VeribleStaticIndexer.js";
import {
  linkVhdlArchitectures,
  parseVhdlDesignFile,
} from "../../dist/project/VhdlProjectModel.js";

let tempRoot;
const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const realVeribleDirectory = process.env.VERIBLE_SYNTAX_DIRECTORY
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

async function waitForCondition(probe, timeout = 5_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (probe()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Timed out waiting for test condition.");
}

function span() {
  return {
    start: { offset: 0, byteOffset: 0, line: 0, column: 0 },
    end: { offset: 1, byteOffset: 1, line: 0, column: 1 },
  };
}

function instance(name, typeName, overrides = {}) {
  return {
    name,
    typeName,
    filePath: "/root/top.sv",
    declarationSpan: span(),
    nameSpan: span(),
    typeSpan: span(),
    parameterBindings: [],
    connections: [],
    elaboration: "explicit",
    origin: "explicit",
    unresolved: [],
    ...overrides,
  };
}

function declaration(id, name, kind, language, instances = [], filePath = `/root/${id}.sv`) {
  return {
    id,
    name,
    kind,
    language,
    filePath,
    nameSpan: span(),
    declarationSpan: span(),
    parameters: [],
    ports: [],
    instances,
    unresolved: [],
  };
}

before(async () => {
  tempRoot = await mkdtemp(path.join(tmpdir(), "hdl-project-engine-"));
});

after(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

test("scan ownership excludes nested roots but preserves explicit shared sources", async () => {
  const root = path.join(tempRoot, "owned-project");
  const nested = path.join(root, "nested");
  await mkdir(nested, { recursive: true });
  const own = path.join(root, "own.vhd");
  const shared = path.join(nested, "shared.vhd");
  await writeFile(own, "entity own is end entity;\n");
  await writeFile(shared, "entity shared is end entity;\n");
  const ownsScanPath = (candidate) => candidate !== nested && !candidate.startsWith(nested + path.sep);
  let configuration = await loadNativeProjectConfiguration({ root, ownsScanPath });
  let discovered = await discoverProjectSources({ root, configuration, ownsScanPath });
  assert.deepEqual(discovered.sources.map(item => item.path), [own]);
  await writeFile(path.join(nested, "compile.f"), "shared.vhd\n");
  configuration = await loadNativeProjectConfiguration({ root, ownsScanPath });
  assert.equal(configuration.compilerFilelists.length, 0);
  await writeFile(path.join(root, "compile.f"), "-f nested/compile.f\n");
  configuration = await loadNativeProjectConfiguration({ root, ownsScanPath });
  discovered = await discoverProjectSources({ root, configuration, ownsScanPath });
  assert.deepEqual(discovered.sources.map(item => item.path), [shared]);
});

test("parses compiler filelists conservatively without executing options", () => {
  const filelist = path.join(tempRoot, "compile.f");
  const parsed = parseCompilerFilelist([
    'rtl/a.sv',
    '-f "lists/nested files.f"',
    '+incdir+inc+generated/inc',
    '+define+FEATURE=1+SANITY',
    '-DCACHE_BITS=4',
    '-y vendor',
  ].join("\n"), filelist, { root: tempRoot });

  assert.deepEqual(parsed.files, [path.join(tempRoot, "rtl/a.sv")]);
  assert.deepEqual(parsed.nestedFilelists, [path.join(tempRoot, "lists/nested files.f")]);
  assert.deepEqual(parsed.includeDirectories, [
    path.join(tempRoot, "inc"),
    path.join(tempRoot, "generated/inc"),
  ]);
  assert.deepEqual(parsed.defines, ["FEATURE=1", "SANITY", "CACHE_BITS=4"]);
  assert.ok(parsed.diagnostics.some((item) => item.code === "macro-unresolved"));
  assert.ok(parsed.diagnostics.some((item) =>
    item.code === "unsupported-option" && item.message.includes("-y")));
});

test("generates native configuration previews without writing or overwriting", () => {
  const previews = createProjectInitializationPreviews("/root/project", [
    {
      path: "/root/project/rtl/top.sv",
      language: "systemverilog",
      origin: "scan",
    },
    {
      path: "/root/project/rtl/child.vhd",
      language: "vhdl",
      origin: "scan",
    },
    {
      path: "/root/project/rtl/file with spaces.v",
      language: "verilog",
      origin: "scan",
    },
  ]);
  assert.equal(previews.length, 2);
  const verible = previews.find((preview) => preview.fileName === "verible.filelist");
  const vhdl = previews.find((preview) => preview.fileName === "vhdl_ls.toml");
  assert.ok(verible);
  assert.ok(vhdl);
  assert.match(verible.content, /"rtl\/file with spaces\.v"/);
  assert.match(verible.content, /rtl\/top\.sv/);
  assert.match(vhdl.content, /defaultlib\.files = \["rtl\/child\.vhd"\]/);
  assert.ok(previews.every((preview) => preview.writesFile === false));
});

test("initialization VHDL paths with spaces and hashes round-trip to real files", async () => {
  const root = path.join(tempRoot, "initialization paths");
  await mkdir(root, { recursive: true });
  const names = ["child with spaces.vhd", "端口 #1.vhd"];
  const files = names.map((name) => path.join(root, name));
  for (const file of files) await writeFile(file, "entity child is end entity;\n");
  const [preview] = createProjectInitializationPreviews(root,
    files.map((file) => ({ path: file, language: "vhdl", origin: "scan" })));
  const parsed = parseVhdlConfiguration(preview.content, preview.targetPath);
  assert.deepEqual(parsed.libraries[0].files.sort(), [...files].sort());
  await writeFile(preview.targetPath, preview.content);
  const loaded = await loadNativeProjectConfiguration({ root });
  assert.deepEqual(loaded.vhdlLibraries[0].files.sort(), [...files].sort());
});

test("parses native VHDL library globs without treating them as elaboration", async () => {
  const root = path.join(tempRoot, "vhdl-config");
  await mkdir(path.join(root, "lib"), { recursive: true });
  await writeFile(path.join(root, "lib", "types.vhd"), "package types is end package;\n");
  const config = [
    "[libraries]",
    'work.files = ["*.vhd"]',
    'vendor.files = ["lib/*.vhd"]',
    'vendor.depend = ["work"]',
    "[diagnostics]",
    'syntax = "error"',
  ].join("\n");
  const parsed = parseVhdlConfiguration(config, path.join(root, "vhdl_ls.toml"));
  assert.equal(parsed.libraries.find((item) => item.name === "work").files[0],
    path.join(root, "*.vhd"));
  assert.deepEqual(parsed.libraries.find((item) => item.name === "vendor").dependencies, ["work"]);
  assert.equal(parsed.diagnostics.length, 0);

  await writeFile(path.join(root, "vhdl_ls.toml"), config);
  const native = await loadNativeProjectConfiguration({ root });
  assert.equal(native.vhdlLibraries.find((item) => item.name === "vendor").files.length, 1);
});

test("expands recursive VHDL globs from their fixed prefix and rejects junction escapes", async () => {
  const root = path.join(tempRoot, "vhdl-glob");
  const outside = path.join(tempRoot, "vhdl-outside");
  await mkdir(path.join(root, "rtl", "deep"), { recursive: true });
  await mkdir(outside, { recursive: true });
  await writeFile(path.join(root, "rtl", "deep", "inside.vhd"), "entity inside is end entity;\n");
  await writeFile(path.join(outside, "leak.vhd"), "entity leak is end entity;\n");
  let linkCreated = false;
  try {
    await symlink(
      outside,
      path.join(root, "lib"),
      process.platform === "win32" ? "junction" : "dir",
    );
    linkCreated = true;
  } catch {
    // The recursive-prefix behavior remains covered without symlink privileges.
  }
  await writeFile(path.join(root, "vhdl_ls.toml"), [
    "[libraries]",
    'work.files = ["rtl/**/*.vhd"]',
    'vendor.files = ["lib/*.vhd"]',
  ].join("\n"));
  const configuration = await loadNativeProjectConfiguration({ root });
  const work = configuration.vhdlLibraries.find((library) => library.name === "work");
  assert.deepEqual(work.files, [path.join(root, "rtl", "deep", "inside.vhd")]);
  const vendor = configuration.vhdlLibraries.find((library) => library.name === "vendor");
  assert.equal(vendor.files.some((file) => file.endsWith("leak.vhd")), false);
  assert.equal(configuration.diagnostics.some((item) => item.message.includes("ENOENT")), false);
  if (linkCreated) {
    assert.ok(configuration.diagnostics.some((item) =>
      item.message.includes("symbolic link")));
  }
});

test("scans excludes, built-in ignored directories, and does not follow symlinks", async () => {
  const root = path.join(tempRoot, "scan");
  const outside = path.join(tempRoot, "outside");
  await mkdir(path.join(root, "rtl"), { recursive: true });
  await mkdir(path.join(root, "build"), { recursive: true });
  await mkdir(path.join(root, "ignored"), { recursive: true });
  await mkdir(outside, { recursive: true });
  await writeFile(path.join(root, "rtl", "top.sv"), "module top; endmodule\n");
  await writeFile(path.join(root, "build", "generated.sv"), "module generated; endmodule\n");
  await writeFile(path.join(root, "ignored", "skip.vhd"), "entity skip is end entity;\n");
  await writeFile(path.join(outside, "external.sv"), "module external; endmodule\n");
  let symlinkCreated = false;
  try {
    await symlink(outside, path.join(root, "linked"), process.platform === "win32" ? "junction" : "dir");
    symlinkCreated = true;
  } catch {
    // Windows may not grant symlink privileges; the no-follow path is still covered on supported hosts.
  }

  const configuration = await loadNativeProjectConfiguration({ root });
  const discovered = await discoverProjectSources({
    root,
    configuration,
    exclude: ["ignored/**"],
  });
  assert.deepEqual(discovered.sources.map((item) =>
    path.relative(root, item.path).replaceAll(path.sep, "/")), [
    "rtl/top.sv",
  ]);
  assert.equal(discovered.sources.some((item) => item.path.includes("external")), false);
  if (symlinkCreated) {
    assert.equal(discovered.sources.some((item) => item.path.includes("linked")), false);
  }
});

test("shows explicit hierarchy, duplicate ambiguity, cycles, and generate candidates", () => {
  const declarations = [
    declaration("top", "top", "module", "systemverilog", [
      instance("u_child", "child"),
      instance("u_gen", "child", {
        origin: "generate",
        elaboration: "conditional",
        unresolved: [{
          code: "conditional-generate",
          message: "Generate branch is not elaborated.",
        }],
      }),
      instance("u_cycle", "cycle_a"),
      instance("u_dup", "duplicate"),
    ]),
    declaration("child", "child", "module", "systemverilog"),
    declaration("cycle-a", "cycle_a", "module", "systemverilog", [
      instance("u_back", "top"),
    ]),
    declaration("dup-a", "duplicate", "module", "systemverilog", [], "/root/dup-a.sv"),
    declaration("dup-b", "duplicate", "module", "systemverilog", [], "/root/dup-b.sv"),
  ];
  const hierarchy = buildHierarchy(declarations, "top");
  assert.equal(hierarchy.nodes[0].label, "top");
  assert.equal(hierarchy.nodes[0].children[0].state, "resolved");
  assert.equal(hierarchy.nodes[0].children[1].state, "resolved");
  assert.equal(hierarchy.nodes[0].children[1].instance.origin, "generate");
  assert.equal(hierarchy.nodes[0].children[2].children[0].state, "cycle");
  assert.equal(hierarchy.nodes[0].children[3].state, "ambiguous");
  assert.ok(hierarchy.diagnostics.some((item) => item.code === "cycle"));
  assert.ok(hierarchy.diagnostics.some((item) => item.code === "ambiguous-instance"));
});

test("keeps every uninstantiated top module while putting the selected top first", () => {
  const declarations = [
    declaration("top", "top", "module", "verilog", [instance("u_child", "child")]),
    declaration("child", "child", "module", "verilog"),
    declaration("spare-a", "spare_a", "module", "verilog"),
    declaration("spare-b", "spare_b", "entity", "vhdl"),
  ];
  const hierarchy = buildHierarchy(declarations, "top");
  assert.deepEqual(hierarchy.nodes.map((node) => node.label), [
    "top",
    "spare_a",
    "spare_b",
  ]);
  assert.equal(hierarchy.nodes[0].children[0].instance?.typeName, "child");
});

test("models SystemVerilog interfaces and keeps interface instances out of the module tree", () => {
  const declarations = [
    declaration("iface", "taxi_axis_if", "interface", "systemverilog"),
    declaration("top", "top", "module", "systemverilog", [
      instance("u_if", "taxi_axis_if"),
      instance("u_child", "child"),
    ]),
    declaration("child", "child", "module", "systemverilog"),
  ];
  const hierarchy = buildHierarchy(declarations, "top");
  assert.deepEqual(hierarchy.nodes[0].children.map((node) => node.instance?.name), [
    "u_child",
  ]);
  assert.ok(!hierarchy.diagnostics.some((item) => item.code === "unresolved-instance"));
  assert.equal(declarations[0].kind, "interface");
});

test("does not bind an instance across SV and VHDL languages", () => {
  const hierarchy = buildHierarchy([
    declaration("sv-top", "top", "module", "systemverilog", [
      instance("u_cross", "shared"),
    ]),
    declaration("vhdl-shared", "shared", "entity", "vhdl", [], "/root/shared.vhd"),
  ], "sv-top");
  assert.equal(hierarchy.nodes[0].children[0].state, "unresolved");
});

test("binds Verilog and SystemVerilog as one family and diagnoses cross-extension duplicates", () => {
  const verilogTop = declaration("verilog-top", "verilog_top", "module", "verilog", [
    instance("u_sv", "sv_child"),
  ], "/root/verilog-top.v");
  const systemVerilogTop = declaration(
    "systemverilog-top",
    "systemverilog_top",
    "module",
    "systemverilog",
    [instance("u_verilog", "verilog_child"), instance("u_vhdl", "vhdl_only")],
    "/root/systemverilog-top.sv",
  );
  const declarations = [
    verilogTop,
    systemVerilogTop,
    declaration("verilog-child", "verilog_child", "module", "verilog", [], "/root/child.v"),
    declaration("sv-child", "sv_child", "module", "systemverilog", [], "/root/child.sv"),
    declaration("vhdl-child", "vhdl_only", "entity", "vhdl", [], "/root/child.vhd"),
  ];
  const verilogHierarchy = buildHierarchy(declarations, verilogTop.id);
  const systemVerilogHierarchy = buildHierarchy(declarations, systemVerilogTop.id);
  assert.equal(verilogHierarchy.nodes[0].children[0].state, "resolved");
  assert.equal(verilogHierarchy.nodes[0].children[0].declarationId, "sv-child");
  assert.equal(systemVerilogHierarchy.nodes[0].children[0].state, "resolved");
  assert.equal(systemVerilogHierarchy.nodes[0].children[0].declarationId, "verilog-child");
  assert.equal(systemVerilogHierarchy.nodes[0].children[1].state, "unresolved");

  const files = [
    {
      filePath: "/root/shared.v",
      language: "verilog",
      declarations: [
        declaration("shared-v", "shared", "module", "verilog", [], "/root/shared.v"),
      ],
      diagnostics: [],
    },
    {
      filePath: "/root/shared.sv",
      language: "systemverilog",
      declarations: [
        declaration("shared-sv", "shared", "module", "systemverilog", [], "/root/shared.sv"),
      ],
      diagnostics: [],
    },
    {
      filePath: "/root/shared.vhd",
      language: "vhdl",
      declarations: [
        declaration("shared-vhdl", "shared", "entity", "vhdl", [], "/root/shared.vhd"),
      ],
      diagnostics: [],
    },
  ];
  const duplicates = indexDiagnostics(files).filter((diagnostic) =>
    diagnostic.code === "duplicate-declaration");
  assert.deepEqual(
    duplicates.map((diagnostic) => path.basename(diagnostic.filePath)).sort(),
    ["shared.sv", "shared.v"],
  );
});

test("never resolves an ambiguous top name to the first declaration", () => {
  const first = declaration(
    "first",
    "duplicate_top",
    "module",
    "systemverilog",
    [],
    "/root/first.sv",
  );
  const second = declaration(
    "second",
    "duplicate_top",
    "module",
    "systemverilog",
    [],
    "/root/second.sv",
  );
  assert.throws(
    () => resolveTopDeclaration([first, second], "duplicate_top"),
    /ambiguous.*first\.sv.*second\.sv/i,
  );
  assert.equal(resolveTopDeclaration([first, second], "second").id, "second");
});

test("migrates a historical top only when exactly one candidate remains", () => {
  const original = declaration(
    "old-id",
    "selected_top",
    "module",
    "systemverilog",
    [],
    "/root/old.sv",
  );
  const moved = declaration(
    "moved-id",
    "selected_top",
    "module",
    "systemverilog",
    [],
    "/root/moved.sv",
  );
  const reference = {
    id: original.id,
    name: original.name,
    kind: original.kind,
    language: original.language,
    filePath: original.filePath,
  };
  const migrated = resolveHistoricalTop([moved], reference);
  assert.equal(migrated.migrated, true);
  assert.equal(migrated.declaration.id, moved.id);

  const duplicate = declaration(
    "duplicate-id",
    "selected_top",
    "module",
    "systemverilog",
    [],
    "/root/duplicate.sv",
  );
  const ambiguous = resolveHistoricalTop([moved, duplicate], reference);
  assert.equal(ambiguous.declaration, undefined);
  assert.match(ambiguous.staleMessage, /ambiguous \(2 candidates\)/);

  const missing = resolveHistoricalTop([], reference);
  assert.equal(missing.declaration, undefined);
  assert.match(missing.staleMessage, /missing/);
  assert.equal(resolveHistoricalTop([original, moved], reference).declaration.id, original.id);
});

test("adapts typed VHDL entities and explicit entity instances with UTF-16 positions", () => {
  const source = [
    "-- 中文说明",
    "entity child is",
    "  port (data_i : in std_logic);",
    "end entity;",
    "entity top is end entity;",
    "architecture rtl of top is",
    "begin",
    "  u_child : entity work.child;",
    "end architecture;",
  ].join("\n");
  const parsed = linkVhdlArchitectures([
    parseVhdlDesignFile(source, "/root/top.vhd"),
  ])[0];
  const top = parsed.declarations.find((item) =>
    item.kind === "entity" && item.name === "top");
  const child = parsed.declarations.find((item) =>
    item.kind === "entity" && item.name === "child");
  assert.ok(top);
  assert.ok(child);
  assert.equal(child.nameSpan.start.line, 1);
  assert.equal(child.ports[0].nameSpan.start.line, 2);
  assert.equal(top.instances.length, 0);
  const architecture = parsed.declarations.find((item) =>
    item.kind === "architecture" && item.name === "rtl");
  assert.ok(architecture);
  assert.equal(architecture.instances[0].name, "u_child");
  assert.equal(architecture.instances[0].typeName, "child");
  assert.equal(architecture.instances[0].nameSpan.start.line, 7);

  const hierarchy = buildHierarchy(parsed.declarations, top.id);
  assert.equal(hierarchy.nodes[0].children[0].state, "resolved");
  assert.equal(hierarchy.nodes[0].children[0].label, "u_child : child");
});

test("associates VHDL architectures across files without selecting configuration", () => {
  const entityFile = parseVhdlDesignFile([
    "entity leaf is",
    "  port (value_i : in bit);",
    "end entity;",
    "entity top is end entity;",
  ].join("\n"), "/root/entities.vhd");
  const architectureFile = parseVhdlDesignFile([
    "architecture rtl of top is",
    "begin",
    "  u_leaf : entity work.LEAF;",
    "end architecture;",
  ].join("\n"), "/root/top_rtl.vhd");
  const parsed = linkVhdlArchitectures([entityFile, architectureFile]);
  const top = parsed.flatMap((file) => file.declarations).find((item) =>
    item.kind === "entity" && item.name === "top");
  assert.ok(top);
  assert.equal(top.instances.length, 0);
  const architecture = parsed.flatMap((file) => file.declarations).find((item) =>
    item.kind === "architecture" && item.name === "rtl");
  assert.equal(architecture.instances[0].typeName, "LEAF");
  const hierarchy = buildHierarchy(
    parsed.flatMap((file) => file.declarations),
    top.id,
  );
  assert.equal(hierarchy.nodes[0].children[0].state, "resolved");

  const secondArchitecture = parseVhdlDesignFile(
    "architecture gate of top is begin end architecture;\n",
    "/root/top_gate.vhd",
  );
  const ambiguous = linkVhdlArchitectures([
    entityFile,
    architectureFile,
    secondArchitecture,
  ]);
  const ambiguousTop = ambiguous.flatMap((file) => file.declarations).find((item) =>
    item.kind === "entity" && item.name === "top");
  assert.equal(ambiguousTop.instances.length, 0);
  const ambiguousHierarchy = buildHierarchy(
    ambiguous.flatMap((file) => file.declarations),
    ambiguousTop.id,
  );
  assert.equal(ambiguousHierarchy.nodes[0].state, "unresolved");
  assert.match(ambiguousHierarchy.nodes[0].detail, /2 architectures/);
});

test("keeps VHDL extended entity names case-sensitive and architecture IDs entity-scoped", () => {
  const parsed = parseVhdlDesignFile(
    String.raw`entity \A\ is end; architecture rtl of \A\ is begin end; entity top is end; architecture rtl of top is begin u: entity work.\a\; end;`,
    "/root/extended.vhd",
  );
  const top = parsed.declarations.find((item) =>
    item.kind === "entity" && item.name === "top");
  const architectures = parsed.declarations.filter((item) =>
    item.kind === "architecture" && item.name === "rtl");
  assert.ok(top);
  assert.equal(architectures.length, 2);
  assert.equal(new Set(architectures.map((item) => item.id)).size, 2);
  assert.deepEqual(
    architectures.map((item) => item.entityName).sort(),
    ["\\A\\", "top"],
  );

  const duplicates = indexDiagnostics([parsed]).filter((diagnostic) =>
    diagnostic.code === "duplicate-declaration");
  assert.deepEqual(duplicates, []);

  const hierarchy = buildHierarchy(parsed.declarations, top.id);
  assert.equal(hierarchy.nodes[0].children[0].state, "unresolved");
  assert.doesNotMatch(
    hierarchy.nodes[0].children[0].detail ?? "",
    /architecture rtl/i,
  );
});

test("uses case-insensitive VHDL basic identifiers without merging extended identifiers", () => {
  const parsed = parseVhdlDesignFile(String.raw`
entity MiXeD is end;
architecture rtl of MiXeD is begin end;
entity \MiXeD\ is end;
architecture rtl of \MiXeD\ is begin end;
entity top is end;
architecture rtl of top is begin u: entity work.mixed; end;
`.trimStart(), "/root/basic-extended.vhd");
  const basic = parsed.declarations.find((item) =>
    item.kind === "entity" && item.name === "MiXeD");
  const extended = parsed.declarations.find((item) =>
    item.kind === "entity" && item.name === "\\MiXeD\\");
  const top = parsed.declarations.find((item) =>
    item.kind === "entity" && item.name === "top");
  assert.ok(basic);
  assert.ok(extended);
  assert.ok(top);
  assert.equal(resolveTopDeclaration(parsed.declarations, "mixed").id, basic.id);
  assert.equal(
    resolveTopDeclaration(parsed.declarations, "\\MiXeD\\").id,
    extended.id,
  );
  assert.throws(
    () => resolveTopDeclaration(parsed.declarations, "\\mixed\\"),
    /No top declaration named/,
  );

  const historical = resolveHistoricalTop(parsed.declarations, {
    id: "missing-basic-id",
    name: "mixed",
    kind: "entity",
    language: "vhdl",
    filePath: "/root/old.vhd",
  });
  assert.equal(historical.declaration?.id, basic.id);

  const hierarchy = buildHierarchy(parsed.declarations, top.id);
  assert.equal(hierarchy.nodes[0].children[0].state, "resolved");
  assert.equal(hierarchy.nodes[0].children[0].declarationId, basic.id);
  assert.deepEqual(
    indexDiagnostics([parsed]).filter((diagnostic) =>
      diagnostic.code === "duplicate-declaration"),
    [],
  );
});

test("diagnoses duplicate VHDL basic names without folding extended identifiers", () => {
  const parsed = parseVhdlDesignFile(String.raw`
entity Shared is end;
entity sHARED is end;
entity \Shared\ is end;
entity \sHared\ is end;
`.trimStart(), "/root/duplicate-identifiers.vhd");
  const diagnostics = indexDiagnostics([parsed]).filter((diagnostic) =>
    diagnostic.code === "duplicate-declaration");
  assert.equal(diagnostics.length, 2);
  assert.deepEqual(
    diagnostics.map((diagnostic) => diagnostic.span?.start.offset).sort((left, right) =>
      left - right),
    parsed.declarations
      .filter((declaration) => declaration.name === "Shared" || declaration.name === "sHARED")
      .map((declaration) => declaration.nameSpan.start.offset)
      .sort((left, right) => left - right),
  );
});

test("applies VHDL identity rules to libraries and architecture selectors", () => {
  const basicChild = parseVhdlDesignFile(
    "entity child is end; architecture RTL of child is begin end;",
    "/basic/child.vhd",
  );
  const basicTop = parseVhdlDesignFile(
    "entity top is end; architecture rtl of top is begin u: entity basiclib.child(rtl); end;",
    "/basic/top.vhd",
  );
  const basicFiles = linkVhdlArchitectures([
    { ...basicChild, libraryNames: ["BasicLib"] },
    { ...basicTop, libraryNames: ["BasicLib"] },
  ]);
  const basicTopEntity = basicFiles.flatMap((file) => file.declarations).find((item) =>
    item.kind === "entity" && item.name === "top");
  assert.ok(basicTopEntity);
  const basicHierarchy = buildHierarchy(
    basicFiles.flatMap((file) => file.declarations),
    basicTopEntity.id,
  );
  assert.equal(basicHierarchy.nodes[0].children[0].state, "resolved");

  const extendedChild = parseVhdlDesignFile(
    String.raw`entity child is end; architecture \RTL\ of child is begin end;`,
    "/extended/child.vhd",
  );
  const extendedTop = parseVhdlDesignFile(
    String.raw`entity top is end; architecture rtl of top is begin u: entity work.child(\rtl\); end;`,
    "/extended/top.vhd",
  );
  const extendedTopEntity = extendedTop.declarations.find((item) =>
    item.kind === "entity" && item.name === "top");
  assert.ok(extendedTopEntity);
  const extendedHierarchy = buildHierarchy(
    [...extendedChild.declarations, ...extendedTop.declarations],
    extendedTopEntity.id,
  );
  assert.equal(extendedHierarchy.nodes[0].children[0].state, "unresolved");

  const libraryChild = parseVhdlDesignFile(
    "entity lib_child is end; architecture rtl of lib_child is begin end;",
    "/library/child.vhd",
  );
  const exactLibraryTop = parseVhdlDesignFile(
    String.raw`entity top is end; architecture rtl of top is begin u: entity \Lib\.lib_child; end;`,
    "/library/exact.vhd",
  );
  const exactLibraryTopEntity = exactLibraryTop.declarations.find((item) =>
    item.kind === "entity" && item.name === "top");
  assert.ok(exactLibraryTopEntity);
  const exactLibraryHierarchy = buildHierarchy(
    [
      ...linkVhdlArchitectures([
        { ...libraryChild, libraryNames: ["\\Lib\\"] },
      ])[0].declarations,
      ...linkVhdlArchitectures([
        { ...exactLibraryTop, libraryNames: ["\\Lib\\"] },
      ])[0].declarations,
    ],
    exactLibraryTopEntity.id,
  );
  assert.equal(exactLibraryHierarchy.nodes[0].children[0].state, "resolved");

  const wrongCaseLibraryTop = parseVhdlDesignFile(
    String.raw`entity top is end; architecture rtl of top is begin u: entity \lib\.lib_child; end;`,
    "/library/wrong-case.vhd",
  );
  const wrongCaseTopEntity = wrongCaseLibraryTop.declarations.find((item) =>
    item.kind === "entity" && item.name === "top");
  assert.ok(wrongCaseTopEntity);
  const wrongCaseHierarchy = buildHierarchy(
    [
      ...linkVhdlArchitectures([
        { ...libraryChild, libraryNames: ["\\Lib\\"] },
      ])[0].declarations,
      ...linkVhdlArchitectures([
        { ...wrongCaseLibraryTop, libraryNames: ["\\Lib\\"] },
      ])[0].declarations,
    ],
    wrongCaseTopEntity.id,
  );
  assert.equal(wrongCaseHierarchy.nodes[0].children[0].state, "unresolved");
});

test("uses an explicit VHDL architecture and library without guessing among alternatives", () => {
  const entityFile = parseVhdlDesignFile(
    "entity child is end entity;\n",
    "/lib-a/child.vhd",
  );
  const rtlFile = parseVhdlDesignFile([
    "architecture rtl of child is",
    "begin",
  ].join("\n"), "/lib-a/rtl.vhd");
  const fastFile = parseVhdlDesignFile([
    "architecture fast of child is",
    "begin",
  ].join("\n"), "/lib-a/fast.vhd");
  const parentFile = parseVhdlDesignFile([
    "entity parent is end entity;",
    "architecture rtl of parent is",
    "begin",
    "  u_child : entity lib_a.child(fast);",
    "end architecture;",
  ].join("\n"), "/lib-a/parent.vhd");
  const unselectedParentFile = parseVhdlDesignFile([
    "entity unselected_parent is end entity;",
    "architecture rtl of unselected_parent is",
    "begin",
    "  u_child : entity lib_a.child;",
    "end architecture;",
  ].join("\n"), "/lib-a/unselected_parent.vhd");
  const files = [
    { ...entityFile, libraryNames: ["lib_a"] },
    { ...rtlFile, libraryNames: ["lib_a"] },
    { ...fastFile, libraryNames: ["lib_a"] },
    { ...parentFile, libraryNames: ["lib_a"] },
    { ...unselectedParentFile, libraryNames: ["lib_a"] },
  ];
  const parsed = linkVhdlArchitectures(files);
  const all = parsed.flatMap((file) => file.declarations);
  const parent = all.find((item) => item.kind === "entity" && item.name === "parent");
  assert.ok(parent);
  assert.equal(parent.instances.length, 0);
  const hierarchy = buildHierarchy(all, parent.id);
  assert.equal(hierarchy.nodes[0].children[0].instance.library, "lib_a");
  assert.equal(hierarchy.nodes[0].children[0].instance.architecture, "fast");
  assert.match(hierarchy.nodes[0].children[0].label, /\(fast\)/);

  const unselectedParent = all.find((item) =>
    item.kind === "entity" && item.name === "unselected_parent");
  assert.ok(unselectedParent);
  const unselected = buildHierarchy(all, unselectedParent.id);
  assert.equal(unselected.nodes[0].children[0].state, "unresolved");
  assert.match(unselected.nodes[0].children[0].detail, /no architecture is selected/i);
  const childRoot = buildHierarchy(all, all.find((item) =>
    item.kind === "entity" && item.name === "child").id);
  assert.equal(childRoot.nodes[0].state, "unresolved");
  assert.match(childRoot.nodes[0].detail, /no architecture is selected/i);
});

test("resolves VHDL work in the current design unit library and limits root architectures", () => {
  const childEntity = parseVhdlDesignFile(
    "entity child is end entity;\n",
    "/lib-a/child.vhd",
  );
  const childArchitecture = parseVhdlDesignFile(
    "architecture rtl of child is begin end architecture;\n",
    "/lib-a/child_rtl.vhd",
  );
  const topEntity = parseVhdlDesignFile(
    "entity top is end entity;\n",
    "/lib-a/top.vhd",
  );
  const topArchitecture = parseVhdlDesignFile([
    "architecture rtl of top is",
    "begin",
    "  u_child : entity work.child;",
    "end architecture;",
  ].join("\n"), "/lib-a/top_rtl.vhd");
  const decoyEntity = parseVhdlDesignFile(
    "entity child is end entity;\n",
    "/lib-b/child.vhd",
  );
  const decoyArchitecture = parseVhdlDesignFile([
    "architecture rtl of child is",
    "begin",
    "  u_wrong : entity lib_b.child;",
    "end architecture;",
  ].join("\n"), "/lib-b/child_rtl.vhd");
  const otherTopArchitecture = parseVhdlDesignFile(
    "architecture gate of top is begin end architecture;\n",
    "/lib-b/top_gate.vhd",
  );
  const files = [
    { ...childEntity, libraryNames: ["lib_a"] },
    { ...childArchitecture, libraryNames: ["lib_a"] },
    { ...topEntity, libraryNames: ["lib_a"] },
    { ...topArchitecture, libraryNames: ["lib_a"] },
    { ...decoyEntity, libraryNames: ["lib_b"] },
    { ...decoyArchitecture, libraryNames: ["lib_b"] },
    { ...otherTopArchitecture, libraryNames: ["lib_b"] },
  ];
  const parsed = linkVhdlArchitectures(files);
  const declarations = parsed.flatMap((file) => file.declarations);
  const top = declarations.find((item) =>
    item.kind === "entity" && item.name === "top");
  const child = declarations.find((item) =>
    item.kind === "entity" && item.name === "child" && item.libraryNames?.includes("lib_a"));
  assert.ok(top);
  assert.ok(child);
  const hierarchy = buildHierarchy(declarations, top.id);
  assert.equal(hierarchy.nodes[0].state, "resolved");
  assert.match(hierarchy.nodes[0].detail, /architecture rtl/);
  assert.equal(hierarchy.nodes[0].children[0].state, "resolved");
  assert.equal(hierarchy.nodes[0].children[0].declarationId, child.id);
  assert.equal(hierarchy.nodes[0].children[0].instance.library, "work");
});

test("keeps multi-library VHDL design units conservatively ambiguous", () => {
  const entity = parseVhdlDesignFile(
    "entity multi is end entity;\n",
    "/multi/entity.vhd",
  );
  const rtlArchitecture = parseVhdlDesignFile(
    "architecture rtl of multi is begin end architecture;\n",
    "/multi/rtl.vhd",
  );
  const gateArchitecture = parseVhdlDesignFile(
    "architecture gate of multi is begin end architecture;\n",
    "/multi/gate.vhd",
  );
  const parsed = linkVhdlArchitectures([
    { ...entity, libraryNames: ["lib_a", "lib_b"] },
    { ...rtlArchitecture, libraryNames: ["lib_a"] },
    { ...gateArchitecture, libraryNames: ["lib_b"] },
  ]);
  const declarations = parsed.flatMap((file) => file.declarations);
  const multi = declarations.find((item) =>
    item.kind === "entity" && item.name === "multi");
  assert.ok(multi);
  const hierarchy = buildHierarchy(declarations, multi.id);
  assert.equal(hierarchy.nodes[0].state, "unresolved");
  assert.match(hierarchy.nodes[0].detail, /2 architectures/);
});

test("publishes one compilation context and preserves it through incremental changes", async () => {
  const root = path.join(tempRoot, "compilation-context");
  await mkdir(path.join(root, "rtl"), { recursive: true });
  await mkdir(path.join(root, "vhd"), { recursive: true });
  await mkdir(path.join(root, "inc"), { recursive: true });
  const files = {
    zVerible: path.join(root, "rtl", "z_verible.sv"),
    aVerible: path.join(root, "rtl", "a_verible.v"),
    compile: path.join(root, "rtl", "compile.sv"),
    vhdl: path.join(root, "vhd", "child.vhd"),
  };
  await Promise.all([
    writeFile(files.zVerible, "module z_verible; endmodule\n"),
    writeFile(files.aVerible, "module a_verible; endmodule\n"),
    writeFile(files.compile, "module compile_source; endmodule\n"),
    writeFile(files.vhdl, "entity child is end entity;\n"),
    writeFile(path.join(root, "verible.filelist"), "rtl/z_verible.sv\nrtl/a_verible.v\n"),
    writeFile(path.join(root, "compile.f"), "+incdir+inc\n+define+FEATURE=1\nrtl/compile.sv\n"),
    writeFile(path.join(root, "vhdl_ls.toml"), "[libraries]\nliba.files = [\"vhd/child.vhd\"]\n"),
  ]);
  const configuration = await loadNativeProjectConfiguration({ root });
  let configurationCalls = 0;
  const indexedFileCounts = [];
  const manager = new ProjectManager({
    root,
    configuration: async (signal) => {
      configurationCalls += 1;
      assert.ok(signal instanceof AbortSignal);
      return configuration;
    },
    exclude: () => [],
    explicitVeribleDirectory: () => "",
    timeoutMs: () => 1000,
    nativeToolsAllowed: () => true,
    indexer: {
      async indexFiles(indexedFiles) {
        indexedFileCounts.push(indexedFiles.length);
        return {
          files: indexedFiles.map((file) => ({
            filePath: file.path,
            language: file.language,
            declarations: [declaration(
              file.path,
              path.basename(file.path, path.extname(file.path)),
              file.language === "vhdl" ? "entity" : "module",
              file.language,
              [],
              file.path,
            )],
            diagnostics: [],
          })),
          diagnostics: [],
          truncated: false,
        };
      },
      dispose() {},
    },
    getTopDeclarationId: () => undefined,
  });
  try {
    await manager.refresh();
    const context = manager.compilationContext();
    assert.ok(context);
    assert.strictEqual(manager.configuration(), configuration);
    assert.strictEqual(context.sources, context.orderedSources);
    assert.deepEqual(
      context.orderedSources.map((source) =>
        path.relative(root, source.path).replaceAll(path.sep, "/")),
      [
        "rtl/z_verible.sv",
        "rtl/a_verible.v",
        "rtl/compile.sv",
        "vhd/child.vhd",
      ],
    );
    assert.deepEqual(
      context.orderedSources.map((source) => source.origin),
      ["verible-filelist", "verible-filelist", "compiler-filelist", "vhdl-library"],
    );
    assert.strictEqual(context.compilerFilelists, configuration.compilerFilelists);
    assert.deepEqual(context.includeDirectories, configuration.includeDirectories);
    assert.deepEqual(context.defines, configuration.defines);
    assert.strictEqual(context.vhdlLibraries, configuration.vhdlLibraries);

    const renamedPath = path.join(root, "rtl", "renamed_verible.sv");
    await rename(files.zVerible, renamedPath);
    await manager.applyChange({
      kind: "rename",
      filePath: renamedPath,
      oldFilePath: files.zVerible,
    });
    assert.equal(configurationCalls, 1);
    const renamedContext = manager.compilationContext();
    assert.ok(renamedContext);
    assert.strictEqual(renamedContext.sources, renamedContext.orderedSources);
    assert.equal(renamedContext.orderedSources[0].path, renamedPath);

    await unlink(files.compile);
    await manager.applyChange({ kind: "delete", filePath: files.compile });
    assert.equal(configurationCalls, 1);
    assert.equal(
      manager.compilationContext().orderedSources
        .some((source) => source.path === files.compile),
      false,
    );

    await manager.applyChange({ kind: "configuration", filePath: path.join(root, "compile.f") });
    assert.equal(configurationCalls, 2);
    assert.deepEqual(indexedFileCounts, [4, 1, 2]);
  } finally {
    manager.dispose();
  }
});

test("does not duplicate configuration diagnostics in the project snapshot", async () => {
  const root = path.join(tempRoot, "configuration-diagnostic-context");
  await mkdir(root);
  await writeFile(path.join(root, "top.sv"), "module top; endmodule\n");
  await writeFile(
    path.join(root, "vhdl_ls.toml"),
    "[libraries]\nwork.files = [\"unterminated]\n",
  );
  const configuration = await loadNativeProjectConfiguration({ root });
  assert.ok(configuration.diagnostics.length > 0);
  const manager = new ProjectManager({
    root,
    configuration: async () => configuration,
    exclude: () => [],
    explicitVeribleDirectory: () => "",
    timeoutMs: () => 1000,
    nativeToolsAllowed: () => true,
    indexer: {
      async indexFiles() {
        return { files: [], diagnostics: [], truncated: false };
      },
      dispose() {},
    },
    getTopDeclarationId: () => undefined,
  });
  try {
    await manager.refresh();
    assert.equal(
      manager.snapshot().diagnostics.filter((diagnostic) =>
        diagnostic.code === "vhdl-library").length,
      configuration.diagnostics.filter((diagnostic) =>
        diagnostic.code === "vhdl-library").length,
    );
  } finally {
    manager.dispose();
  }
});

test("keeps the last complete compilation context when refresh fails", async () => {
  const root = path.join(tempRoot, "failed-context-refresh");
  await mkdir(root);
  await writeFile(path.join(root, "top.sv"), "module top; endmodule\n");
  const configuration = await loadNativeProjectConfiguration({ root });
  let fail = false;
  const manager = new ProjectManager({
    root,
    configuration: async () => {
      if (fail) throw new Error("configuration failed");
      return configuration;
    },
    exclude: () => [],
    explicitVeribleDirectory: () => "",
    timeoutMs: () => 1000,
    nativeToolsAllowed: () => true,
    indexer: {
      async indexFiles(files) {
        return {
          files: files.map((file) => ({
            filePath: file.path,
            language: file.language,
            declarations: [declaration("top", "top", "module", file.language, [], file.path)],
            diagnostics: [],
          })),
          diagnostics: [],
          truncated: false,
        };
      },
      dispose() {},
    },
    getTopDeclarationId: () => undefined,
  });
  try {
    await manager.refresh();
    const completedContext = manager.compilationContext();
    const completedConfiguration = manager.configuration();
    assert.ok(completedContext);
    assert.ok(completedConfiguration);
    fail = true;
    await manager.refresh();
    assert.equal(manager.snapshot().status, "failed");
    assert.strictEqual(manager.compilationContext(), completedContext);
    assert.strictEqual(manager.configuration(), completedConfiguration);
  } finally {
    manager.dispose();
  }
});

test("keeps ProjectManagers and same-named declarations isolated per root", async () => {
  const rootA = path.join(tempRoot, "root-a");
  const rootB = path.join(tempRoot, "root-b");
  await mkdir(rootA);
  await mkdir(rootB);
  await writeFile(path.join(rootA, "top.sv"), "module same_name; endmodule\n");
  await writeFile(path.join(rootB, "top.sv"), "module same_name; endmodule\n");

  const makeManager = (root) => {
    const configuration = {
      root,
      compilerFilelists: [],
      vhdlLibraries: [],
      diagnostics: [],
    };
    return new ProjectManager({
      root,
      configuration: async () => configuration,
      exclude: () => [],
      explicitVeribleDirectory: () => "",
      timeoutMs: () => 1000,
      nativeToolsAllowed: () => true,
      indexer: {
        async indexFiles(files) {
          return {
            files: files.map((file) => ({
              filePath: file.path,
              language: file.language,
              declarations: [declaration("same", "same_name", "module", file.language, [], file.path)],
              diagnostics: [],
            })),
            diagnostics: [],
            truncated: false,
          };
        },
        dispose() {},
      },
      getTopDeclarationId: () => undefined,
    });
  };
  const managerA = makeManager(rootA);
  const managerB = makeManager(rootB);
  await Promise.all([managerA.refresh(), managerB.refresh()]);
  assert.equal(managerA.snapshot().declarations.length, 1);
  assert.equal(managerB.snapshot().declarations.length, 1);
  assert.notEqual(
    managerA.snapshot().declarations[0].filePath,
    managerB.snapshot().declarations[0].filePath,
  );
  managerA.dispose();
  managerB.dispose();
});

test("cancels an in-flight index and publishes only the newer generation", async () => {
  const root = path.join(tempRoot, "cancel");
  await mkdir(root);
  await writeFile(path.join(root, "top.sv"), "module top; endmodule\n");
  let calls = 0;
  let observedAbort;
  const manager = new ProjectManager({
    root,
    configuration: async () => ({
      root,
      compilerFilelists: [],
      vhdlLibraries: [],
      diagnostics: [],
    }),
    exclude: () => [],
    explicitVeribleDirectory: () => "",
    timeoutMs: () => 1000,
    nativeToolsAllowed: () => true,
    indexer: {
      async indexFiles(files, context) {
        calls += 1;
        if (calls === 1) {
          await new Promise((resolve) => {
            context.signal.addEventListener("abort", () => {
              observedAbort = true;
              resolve();
            }, { once: true });
          });
        }
        if (context.signal.aborted) throw new Error("cancelled");
        return {
          files: files.map((file) => ({
            filePath: file.path,
            language: file.language,
            declarations: [declaration("new", "new_top", "module", file.language, [], file.path)],
            diagnostics: [],
          })),
          diagnostics: [],
          truncated: false,
        };
      },
      dispose() {},
    },
    getTopDeclarationId: () => undefined,
  });
  const first = manager.refresh("slow");
  await new Promise((resolve) => setTimeout(resolve, 20));
  const second = manager.refresh("new");
  await Promise.all([first, second]);
  assert.equal(observedAbort, true);
  assert.equal(manager.snapshot().generation, 2);
  assert.equal(manager.snapshot().status, "ready");
  assert.deepEqual(manager.snapshot().declarations.map((item) => item.name), ["new_top"]);
  manager.dispose();
});

test("a ready change supersedes an in-flight full refresh and rebuilds after cancellation", async () => {
  const root = path.join(tempRoot, "change-supersedes-refresh");
  await mkdir(root);
  const aPath = path.join(root, "a.sv");
  const bPath = path.join(root, "b.sv");
  await Promise.all([
    writeFile(aPath, "module old_a; endmodule\n"),
    writeFile(bPath, "module old_b; endmodule\n"),
  ]);
  let indexCalls = 0;
  let changed = false;
  const manager = new ProjectManager({
    root,
    configuration: async () => ({
      root,
      compilerFilelists: [],
      vhdlLibraries: [],
      diagnostics: [],
    }),
    exclude: () => [],
    explicitVeribleDirectory: () => "",
    timeoutMs: () => 1000,
    nativeToolsAllowed: () => true,
    indexer: {
      async indexFiles(files, context) {
        indexCalls += 1;
        if (indexCalls === 2) {
          await new Promise((resolve) => {
            context.signal.addEventListener("abort", resolve, { once: true });
          });
        }
        if (context.signal.aborted) throw new Error("cancelled");
        return {
          files: files.map((file) => ({
            filePath: file.path,
            language: file.language,
            declarations: [declaration(
              file.path,
              path.basename(file.path) === "a.sv"
                ? (changed ? "new_a" : "old_a")
                : "old_b",
              "module",
              file.language,
              [],
              file.path,
            )],
            diagnostics: [],
          })),
          diagnostics: [],
          truncated: false,
        };
      },
      dispose() {},
    },
    getTopDeclarationId: () => undefined,
  });
  try {
    await manager.refresh();
    const fullRefresh = manager.refresh("slow full refresh");
    await waitForCondition(() => indexCalls === 2);
    changed = true;
    const change = manager.applyChange({ kind: "change", filePath: aPath });
    await Promise.all([fullRefresh, change]);
    assert.equal(indexCalls, 3);
    assert.equal(manager.snapshot().status, "ready");
    assert.deepEqual(
      manager.snapshot().declarations.map((item) => item.name).sort(),
      ["new_a", "old_b"],
    );
  } finally {
    manager.dispose();
  }
});

test("incremental changes index one file and manager completion notifies the TreeView", async () => {
  const root = path.join(tempRoot, "incremental");
  await mkdir(root);
  const paths = ["a.sv", "b.sv", "c.sv"].map((name) => path.join(root, name));
  await Promise.all(paths.map((filePath) => writeFile(filePath, "module sample; endmodule\n")));
  const indexedFileCounts = [];
  const updates = [];
  const manager = new ProjectManager({
    root,
    configuration: async () => ({
      root,
      compilerFilelists: [],
      vhdlLibraries: [],
      diagnostics: [],
    }),
    exclude: () => [],
    explicitVeribleDirectory: () => "",
    timeoutMs: () => 1000,
    nativeToolsAllowed: () => true,
    indexer: {
      async indexFiles(files) {
        indexedFileCounts.push(files.length);
        return {
          files: files.map((file) => ({
            filePath: file.path,
            language: file.language,
            declarations: [declaration(
              `declaration-${file.path}`,
              path.basename(file.path, path.extname(file.path)),
              "module",
              file.language,
              [],
              file.path,
            )],
            diagnostics: [],
          })),
          diagnostics: [],
          truncated: false,
        };
      },
      dispose() {},
    },
    getTopDeclarationId: () => undefined,
    onDidUpdate: (snapshot) => updates.push(snapshot.status),
  });
  await manager.refresh();
  await manager.applyChange({ kind: "change", filePath: paths[0] });
  assert.deepEqual(indexedFileCounts, [3, 1]);
  assert.ok(updates.includes("indexing"));
  assert.ok(updates.filter((status) => status === "ready").length >= 2);
  manager.dispose();
});

test("queues rapid real-Verible changes without dropping an earlier ready update", async () => {
  const root = path.join(tempRoot, "rapid-real-verible");
  await mkdir(root);
  const files = {
    a: path.join(root, "a.sv"),
    b: path.join(root, "b.sv"),
    c: path.join(root, "c.sv"),
    d: path.join(root, "d.sv"),
  };
  await Promise.all([
    writeFile(files.a, "module old_a; endmodule\n"),
    writeFile(files.b, "module old_b; endmodule\n"),
    writeFile(files.c, "module old_c; endmodule\n"),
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
    explicitVeribleDirectory: () => realVeribleDirectory,
    timeoutMs: () => 10_000,
    nativeToolsAllowed: () => true,
    indexer: new VeribleStaticIndexer(),
    getTopDeclarationId: () => undefined,
  });
  try {
    await manager.refresh();
    assert.deepEqual(
      manager.snapshot().declarations.map((item) => item.name),
      ["old_a", "old_b", "old_c"],
    );

    await Promise.all([
      writeFile(files.a, "module new_a; endmodule\n"),
      writeFile(files.b, "module new_b; endmodule\n"),
    ]);
    await Promise.all([
      manager.applyChange({ kind: "change", filePath: files.a }),
      manager.applyChange({ kind: "change", filePath: files.b }),
    ]);
    assert.deepEqual(
      manager.snapshot().declarations.map((item) => item.name),
      ["new_a", "new_b", "old_c"],
    );

    await writeFile(files.c, "module new_c; endmodule\n");
    await manager.applyChange({ kind: "change", filePath: files.c });
    assert.deepEqual(
      manager.snapshot().declarations.map((item) => item.name),
      ["new_a", "new_b", "new_c"],
    );

    await rename(files.a, files.d);
    await unlink(files.b);
    await Promise.all([
      manager.applyChange({
        kind: "rename",
        filePath: files.d,
        oldFilePath: files.a,
      }),
      manager.applyChange({ kind: "delete", filePath: files.b }),
    ]);
    assert.deepEqual(
      manager.snapshot().declarations.map((item) => item.name).sort(),
      ["new_a", "new_c"],
    );
  } finally {
    manager.dispose();
  }
});

test("enforces cumulative nested filelist depth and detects cycles", async () => {
  const root = path.join(tempRoot, "filelist-depth");
  await mkdir(root);
  for (let index = 0; index <= 9; index += 1) {
    await writeFile(
      path.join(root, `level${index}.f`),
      index < 9 ? `-f level${index + 1}.f\n` : "rtl/deep.sv\n",
    );
  }
  const configuration = await loadNativeProjectConfiguration({ root });
  const discovered = await discoverProjectSources({ root, configuration });
  assert.ok(discovered.diagnostics.some((item) =>
    item.message.includes("Nested filelist depth exceeded")));
  assert.equal(
    discovered.sources.some((item) => item.path.endsWith("deep.sv")),
    false,
  );

  const cycleRoot = path.join(tempRoot, "filelist-cycle");
  await mkdir(cycleRoot);
  await writeFile(path.join(cycleRoot, "main.f"), "-f a.f\n");
  await writeFile(path.join(cycleRoot, "a.f"), "-f main.f\n");
  const cycleConfiguration = await loadNativeProjectConfiguration({ root: cycleRoot });
  const cycle = await discoverProjectSources({
    root: cycleRoot,
    configuration: cycleConfiguration,
  });
  assert.ok(cycle.diagnostics.some((item) => item.message.includes("cycle")));
});
