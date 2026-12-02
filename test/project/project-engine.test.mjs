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
  const own = path.join(root, "own.sv");
  const shared = path.join(nested, "shared.sv");
  await writeFile(own, "module own; endmodule\n");
  await writeFile(shared, "module shared; endmodule\n");
  const ownsScanPath = (candidate) => candidate !== nested && !candidate.startsWith(nested + path.sep);
  let configuration = await loadNativeProjectConfiguration({ root, ownsScanPath });
  let discovered = await discoverProjectSources({ root, configuration, ownsScanPath });
  assert.deepEqual(discovered.sources.map(item => item.path), [own]);
  await writeFile(path.join(nested, "compile.f"), "shared.sv\n");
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
      path: "/root/project/rtl/file with spaces.v",
      language: "verilog",
      origin: "scan",
    },
  ]);
  assert.equal(previews.length, 1);
  const verible = previews.find((preview) => preview.fileName === "verible.filelist");
  assert.ok(verible);
  assert.match(verible.content, /"rtl\/file with spaces\.v"/);
  assert.match(verible.content, /rtl\/top\.sv/);
  assert.ok(previews.every((preview) => preview.writesFile === false));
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
    declaration("spare-b", "spare_b", "module", "verilog"),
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

test("binds Verilog and SystemVerilog as one family and diagnoses cross-extension duplicates", () => {
  const verilogTop = declaration("verilog-top", "verilog_top", "module", "verilog", [
    instance("u_sv", "sv_child"),
  ], "/root/verilog-top.v");
  const systemVerilogTop = declaration(
    "systemverilog-top",
    "systemverilog_top",
    "module",
    "systemverilog",
    [instance("u_verilog", "verilog_child"), instance("u_missing", "missing_child")],
    "/root/systemverilog-top.sv",
  );
  const declarations = [
    verilogTop,
    systemVerilogTop,
    declaration("verilog-child", "verilog_child", "module", "verilog", [], "/root/child.v"),
    declaration("sv-child", "sv_child", "module", "systemverilog", [], "/root/child.sv"),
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

test("publishes one compilation context and preserves it through incremental changes", async () => {
  const root = path.join(tempRoot, "compilation-context");
  await mkdir(path.join(root, "rtl"), { recursive: true });
  await mkdir(path.join(root, "inc"), { recursive: true });
  const files = {
    zVerible: path.join(root, "rtl", "z_verible.sv"),
    aVerible: path.join(root, "rtl", "a_verible.v"),
    compile: path.join(root, "rtl", "compile.sv"),
  };
  await Promise.all([
    writeFile(files.zVerible, "module z_verible; endmodule\n"),
    writeFile(files.aVerible, "module a_verible; endmodule\n"),
    writeFile(files.compile, "module compile_source; endmodule\n"),
    writeFile(path.join(root, "verible.filelist"), "rtl/z_verible.sv\nrtl/a_verible.v\n"),
    writeFile(path.join(root, "compile.f"), "+incdir+inc\n+define+FEATURE=1\nrtl/compile.sv\n"),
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
      ],
    );
    assert.deepEqual(
      context.orderedSources.map((source) => source.origin),
      ["verible-filelist", "verible-filelist", "compiler-filelist"],
    );
    assert.strictEqual(context.compilerFilelists, configuration.compilerFilelists);
    assert.deepEqual(context.includeDirectories, configuration.includeDirectories);
    assert.deepEqual(context.defines, configuration.defines);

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
    assert.deepEqual(indexedFileCounts, [3, 1, 1]);
  } finally {
    manager.dispose();
  }
});

test("does not duplicate configuration diagnostics in the project snapshot", async () => {
  const root = path.join(tempRoot, "configuration-diagnostic-context");
  await mkdir(root);
  await writeFile(path.join(root, "top.sv"), "module top; endmodule\n");
  await writeFile(
    path.join(root, "verible.filelist"),
    '"unterminated.sv\n',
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
        diagnostic.code === "parse-error").length,
      configuration.diagnostics.filter((diagnostic) =>
        diagnostic.code === "parse-error").length,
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
