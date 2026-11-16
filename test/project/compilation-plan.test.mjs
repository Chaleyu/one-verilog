import assert from "node:assert/strict";
import {
  chmod,
  mkdir,
  mkdtemp,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import { discoverProjectSources } from "../../dist/project/FileDiscovery.js";
import { loadNativeProjectConfiguration } from "../../dist/project/NativeProjectConfiguration.js";

let tempRoot;

before(async () => {
  tempRoot = await mkdtemp(path.join(tmpdir(), "hdl-compilation-plan-"));
});

after(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

async function projectRoot(name) {
  const root = path.join(tempRoot, name);
  await mkdir(root, { recursive: true });
  return root;
}

async function writeProjectFile(root, relativePath, content = "") {
  const filePath = path.join(root, relativePath);
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, content);
  return filePath;
}

function relativePaths(root, files) {
  return files.map((file) =>
    path.relative(root, typeof file === "string" ? file : file.path)
      .replaceAll(path.sep, "/"));
}

test("does not treat deep per-component filelists as project roots", async () => {
  const root = await projectRoot("nested-component-filelists");
  await writeProjectFile(root, "rtl/root.sv", "module root; endmodule\n");
  await writeProjectFile(root, "component/rtl/child.sv", "module child; endmodule\n");
  await writeProjectFile(root, "component/rtl/parts.f", "rtl/root.sv\n");

  const configuration = await loadNativeProjectConfiguration({ root });
  const discovered = await discoverProjectSources({ root, configuration });

  assert.deepEqual(configuration.compilerFilelists, []);
  assert.deepEqual(
    relativePaths(root, discovered.orderedSources).sort(),
    ["component/rtl/child.sv", "rtl/root.sv"],
  );
});

test("expands nested filelists in textual position without reordering sources", async () => {
  const root = await projectRoot("ordered-nested");
  const compileFilelist = await writeProjectFile(root, "compile.f", [
    "rtl/z_package.sv",
    '-F "lists/nested filelist.f"',
    "rtl/root.v",
  ].join("\n"));
  const nestedFilelist = await writeProjectFile(
    root,
    "lists/nested filelist.f",
    "../rtl/b_child.sv\n../rtl/a_child.v\n",
  );
  await writeProjectFile(root, "rtl/z_package.sv", "package z_package; endpackage\n");
  await writeProjectFile(root, "rtl/b_child.sv", "module b_child; endmodule\n");
  await writeProjectFile(root, "rtl/a_child.v", "module a_child; endmodule\n");
  await writeProjectFile(root, "rtl/root.v", "module root; endmodule\n");

  const configuration = await loadNativeProjectConfiguration({ root });
  const discovered = await discoverProjectSources({ root, configuration });

  assert.deepEqual(
    configuration.compilerFilelists.map((filelist) =>
      path.relative(root, filelist.path).replaceAll(path.sep, "/")),
    ["compile.f", "lists/nested filelist.f"],
  );
  assert.deepEqual(configuration.compilerFilelists[0].orderedEntries, [
    {
      kind: "source",
      path: path.join(root, "rtl", "z_package.sv"),
      line: 1,
    },
    {
      kind: "nested-filelist",
      path: nestedFilelist,
      line: 2,
      option: "-F",
    },
    {
      kind: "source",
      path: path.join(root, "rtl", "root.v"),
      line: 3,
    },
  ]);
  assert.deepEqual(
    relativePaths(root, discovered.orderedSources),
    ["rtl/z_package.sv", "rtl/b_child.sv", "rtl/a_child.v", "rtl/root.v"],
  );
  assert.equal(discovered.sources, discovered.orderedSources);
  assert.equal(discovered.compilerFilelists, configuration.compilerFilelists);
  assert.equal(discovered.root, root);
  assert.ok(discovered.orderedSources.every((source) =>
    source.origin === "compiler-filelist"));
  assert.equal(compileFilelist, configuration.compilerFilelists[0].path);
});

test("aggregates include directories and defines in traversal order and validates includes", async () => {
  const root = await projectRoot("compiler-metadata");
  await writeProjectFile(root, "compile.f", [
    "+incdir+inc/a",
    "-f lists/nested.f",
    "+define+ROOT=1",
    "-I inc/b",
    "+incdir+missing-root",
    "rtl/root.sv",
  ].join("\n"));
  await writeProjectFile(root, "lists/nested.f", [
    "+incdir+../inc/nested",
    "+define+NESTED=1",
    "+incdir+../missing-nested",
    "rtl/nested.sv",
  ].join("\n"));
  await writeProjectFile(root, "rtl/root.sv", "module root; endmodule\n");
  await writeProjectFile(root, "rtl/nested.sv", "module nested; endmodule\n");
  for (const directory of ["inc/a", "inc/b", "inc/nested"]) {
    await mkdir(path.join(root, directory), { recursive: true });
  }

  const configuration = await loadNativeProjectConfiguration({ root });
  const discovered = await discoverProjectSources({ root, configuration });

  assert.deepEqual(configuration.includeDirectories, [
    path.join(root, "inc", "a"),
    path.join(root, "lists", "..", "inc", "nested"),
    path.join(root, "lists", "..", "missing-nested"),
    path.join(root, "inc", "b"),
    path.join(root, "missing-root"),
  ]);
  assert.deepEqual(configuration.defines, ["NESTED=1", "ROOT=1"]);
  assert.equal(discovered.includeDirectories, configuration.includeDirectories);
  assert.equal(discovered.defines, configuration.defines);
  assert.deepEqual(configuration.compilerFilelists[0].includeDirectories, [
    path.join(root, "inc", "a"),
    path.join(root, "inc", "b"),
    path.join(root, "missing-root"),
  ]);
  assert.deepEqual(
    discovered.diagnostics
      .filter((diagnostic) => diagnostic.code === "unresolved-include")
      .map((diagnostic) => diagnostic.filePath),
    [path.join(root, "lists", "..", "missing-nested"), path.join(root, "missing-root")],
  );
  assert.ok(discovered.diagnostics
    .filter((diagnostic) => diagnostic.code === "unresolved-include")
    .every((diagnostic) => diagnostic.message.includes(diagnostic.filePath)));
});

test("preserves VHDL library and file order while sorting each wildcard match", async () => {
  const root = await projectRoot("ordered-vhdl");
  await writeProjectFile(root, "vhdl_ls.toml", [
    "[libraries]",
    'zeta.files = ["lib/z*.vhd", "lib/a*.vhd"]',
    'work.files = ["work/*.vhdl", "work/*.vhd"]',
  ].join("\n"));
  for (const file of ["lib/z_two.vhd", "lib/z_one.vhd", "lib/a_two.vhd", "lib/a_one.vhd"]) {
    await writeProjectFile(root, file, "entity sample is end entity;\n");
  }
  for (const file of ["work/c.vhd", "work/a.vhdl", "work/b.vhd"]) {
    await writeProjectFile(root, file, "entity sample is end entity;\n");
  }

  const configuration = await loadNativeProjectConfiguration({ root });
  const discovered = await discoverProjectSources({ root, configuration });

  assert.deepEqual(configuration.vhdlLibraries.map((library) => library.name), [
    "zeta",
    "work",
  ]);
  assert.equal(discovered.vhdlLibraries, configuration.vhdlLibraries);
  assert.deepEqual(
    relativePaths(root, configuration.vhdlLibraries[0].files),
    ["lib/z_one.vhd", "lib/z_two.vhd", "lib/a_one.vhd", "lib/a_two.vhd"],
  );
  assert.deepEqual(
    relativePaths(root, configuration.vhdlLibraries[1].files),
    ["work/a.vhdl", "work/b.vhd", "work/c.vhd"],
  );
  assert.deepEqual(
    relativePaths(root, discovered.orderedSources),
    [
      "lib/z_one.vhd",
      "lib/z_two.vhd",
      "lib/a_one.vhd",
      "lib/a_two.vhd",
      "work/a.vhdl",
      "work/b.vhd",
      "work/c.vhd",
    ],
  );
  assert.ok(discovered.orderedSources.every((source) =>
    source.origin === "vhdl-library"));
});

test("enforces eight nested filelist levels cumulatively and protects cycles", async () => {
  const root = await projectRoot("depth-cycle");
  await writeProjectFile(root, "root.f", "-f d1.f\n");
  for (let index = 1; index < 8; index += 1) {
    await writeProjectFile(root, `d${index}.f`, `-f d${index + 1}.f\n`);
  }
  await writeProjectFile(root, "d8.f", "rtl/allowed.sv\n-f d9.f\n");
  await writeProjectFile(root, "d9.f", "rtl/too-deep.sv\n");
  await writeProjectFile(root, "rtl/allowed.sv", "module allowed; endmodule\n");
  await writeProjectFile(root, "rtl/too-deep.sv", "module too_deep; endmodule\n");
  await writeProjectFile(root, "cycle-a.f", "-f cycle-b.f\n");
  await writeProjectFile(root, "cycle-b.f", "-f cycle-a.f\nrtl/cycle.sv\n");
  await writeProjectFile(root, "rtl/cycle.sv", "module cycle_sample; endmodule\n");

  const configuration = await loadNativeProjectConfiguration({ root });
  const discovered = await discoverProjectSources({ root, configuration });
  const sourcePaths = relativePaths(root, discovered.orderedSources);

  assert.ok(sourcePaths.includes("rtl/allowed.sv"));
  assert.ok(sourcePaths.includes("rtl/cycle.sv"));
  assert.equal(sourcePaths.includes("rtl/too-deep.sv"), false);
  assert.equal(configuration.compilerFilelists.some((filelist) =>
    filelist.path.endsWith("d9.f")), false);
  assert.ok(configuration.diagnostics.some((diagnostic) =>
    diagnostic.code === "limit"
      && diagnostic.message.includes("Nested filelist depth exceeded 8")));
  assert.ok(configuration.diagnostics.some((diagnostic) =>
    diagnostic.code === "compiler-filelist"
      && diagnostic.message.includes("cycle or duplicate")));
  assert.ok(configuration.diagnostics.every((diagnostic) =>
    discovered.diagnostics.includes(diagnostic)));
});

test("implicit scans ignore junctions and honor excludes and default ignored directories", async (t) => {
  const root = await projectRoot("implicit-links");
  const outside = path.join(tempRoot, "implicit-outside");
  await mkdir(outside, { recursive: true });
  await writeProjectFile(outside, "outside.f", "outside.sv\n");
  await writeProjectFile(outside, "outside.sv", "module outside; endmodule\n");
  await writeProjectFile(root, "selected.f", "rtl/picked.sv\n");
  await writeProjectFile(root, "rtl/picked.sv", "module picked; endmodule\n");
  await writeProjectFile(root, "generated.f", "rtl/generated.sv\n");
  await writeProjectFile(root, "rtl/generated.sv", "module generated; endmodule\n");
  await writeProjectFile(root, "ignored/ignored.f", "rtl/ignored.sv\n");
  await writeProjectFile(root, "rtl/ignored.sv", "module ignored; endmodule\n");

  let junctionCreated = false;
  try {
    await symlink(outside, path.join(root, "linked"), process.platform === "win32" ? "junction" : "dir");
    junctionCreated = true;
  } catch (error) {
    t.diagnostic(`Junction/symlink creation unavailable: ${error instanceof Error ? error.message : String(error)}`);
  }

  const configuration = await loadNativeProjectConfiguration({
    root,
    exclude: ["generated.f", "ignored/**"],
  });
  const discovered = await discoverProjectSources({
    root,
    configuration,
    exclude: ["generated.f", "ignored/**"],
  });

  assert.deepEqual(
    configuration.compilerFilelists.map((filelist) =>
      path.basename(filelist.path)),
    ["selected.f"],
  );
  assert.deepEqual(relativePaths(root, discovered.orderedSources), ["rtl/picked.sv"]);
  assert.equal(discovered.orderedSources.some((source) =>
    source.path.includes("outside")), false);
  if (junctionCreated) {
    assert.equal(discovered.orderedSources.some((source) =>
      source.path.includes("linked")), false);
  }

  const fallbackRoot = await projectRoot("fallback-links");
  await writeProjectFile(fallbackRoot, "zeta/z.sv", "module z; endmodule\n");
  await writeProjectFile(fallbackRoot, "alpha.sv", "module alpha; endmodule\n");
  await writeProjectFile(fallbackRoot, "build/skip.sv", "module built; endmodule\n");
  try {
    await symlink(outside, path.join(fallbackRoot, "linked"), process.platform === "win32" ? "junction" : "dir");
  } catch (error) {
    t.diagnostic(`Fallback junction/symlink creation unavailable: ${error instanceof Error ? error.message : String(error)}`);
  }
  const fallbackConfiguration = await loadNativeProjectConfiguration({ root: fallbackRoot });
  const fallback = await discoverProjectSources({
    root: fallbackRoot,
    configuration: fallbackConfiguration,
  });
  assert.deepEqual(
    relativePaths(fallbackRoot, fallback.orderedSources),
    ["alpha.sv", "zeta/z.sv"],
  );
});

test("loads explicit external files and filelists with outside-root diagnostics", async () => {
  const root = await projectRoot("external-root");
  const external = await projectRoot("external-files");
  await writeProjectFile(root, "main.f", [
    "-f ../external-files/nested.f",
    "../external-files/direct.sv",
  ].join("\n"));
  await writeProjectFile(external, "nested.f", "nested.sv\n");
  await writeProjectFile(external, "nested.sv", "module nested; endmodule\n");
  await writeProjectFile(external, "direct.sv", "module direct; endmodule\n");

  const configuration = await loadNativeProjectConfiguration({ root });
  const discovered = await discoverProjectSources({ root, configuration });

  assert.deepEqual(
    relativePaths(root, discovered.orderedSources),
    ["../external-files/nested.sv", "../external-files/direct.sv"],
  );
  assert.ok(configuration.compilerFilelists.some((filelist) =>
    filelist.path === path.join(external, "nested.f")));
  assert.ok(discovered.diagnostics.some((diagnostic) =>
    diagnostic.code === "outside-root"
      && diagnostic.message.includes("nested compiler filelist")
      && diagnostic.filePath === path.join(external, "nested.f")));
  assert.ok(discovered.diagnostics.some((diagnostic) =>
    diagnostic.code === "outside-root"
      && diagnostic.message.includes("compiler source")
      && diagnostic.filePath === path.join(external, "direct.sv")));
});

test("preserves verible and compiler group order deterministically without fallback sorting", async () => {
  const root = await projectRoot("mixed-explicit");
  await writeProjectFile(root, "verible.filelist", "z_verible.sv\nverible_child.v\n");
  await writeProjectFile(root, "compile.f", "z_compile.sv\ncompile_child.v\n");
  for (const file of [
    "z_verible.sv",
    "verible_child.v",
    "z_compile.sv",
    "compile_child.v",
    "stray.sv",
  ]) {
    await writeProjectFile(root, file, "module sample; endmodule\n");
  }

  const configuration = await loadNativeProjectConfiguration({ root });
  const discovered = await discoverProjectSources({ root, configuration });

  assert.deepEqual(configuration.veribleFiles, [
    path.join(root, "z_verible.sv"),
    path.join(root, "verible_child.v"),
  ]);
  assert.deepEqual(
    relativePaths(root, discovered.orderedSources),
    ["z_verible.sv", "verible_child.v", "z_compile.sv", "compile_child.v"],
  );
  assert.deepEqual(
    discovered.orderedSources.map((source) => source.origin),
    ["verible-filelist", "verible-filelist", "compiler-filelist", "compiler-filelist"],
  );
  assert.equal(discovered.orderedSources.some((source) =>
    source.path.endsWith("stray.sv")), false);
});

test("uses a deterministic sorted scan only when no explicit selection exists", async () => {
  const root = await projectRoot("scan-fallback");
  await writeProjectFile(root, "zeta/z.sv", "module z; endmodule\n");
  await writeProjectFile(root, "alpha.sv", "module alpha; endmodule\n");
  await writeProjectFile(root, "middle.v", "module middle; endmodule\n");
  await writeProjectFile(root, "build/skip.sv", "module skip; endmodule\n");
  await writeProjectFile(root, "ignored/skip.v", "module skip; endmodule\n");

  const configuration = await loadNativeProjectConfiguration({ root });
  const discovered = await discoverProjectSources({
    root,
    configuration,
    exclude: ["ignored/**"],
  });

  assert.equal(configuration.veribleFilelist, undefined);
  assert.equal(configuration.vhdlConfiguration, undefined);
  assert.deepEqual(configuration.diagnostics, []);
  assert.deepEqual(
    relativePaths(root, discovered.orderedSources),
    ["alpha.sv", "middle.v", "zeta/z.sv"],
  );
  assert.ok(discovered.orderedSources.every((source) => source.origin === "scan"));
});

test("diagnostics-only vhdl_ls.toml does not suppress deterministic scan fallback", async () => {
  const root = await projectRoot("vhdl-diagnostics-only");
  await writeProjectFile(root, "vhdl_ls.toml", "[diagnostics]\n");
  await writeProjectFile(root, "zeta/top.sv", "module top; endmodule\n");
  await writeProjectFile(root, "alpha.sv", "module alpha; endmodule\n");

  const configuration = await loadNativeProjectConfiguration({ root });
  const discovered = await discoverProjectSources({ root, configuration });

  assert.equal(configuration.vhdlConfiguration, path.join(root, "vhdl_ls.toml"));
  assert.deepEqual(configuration.vhdlLibraries, []);
  assert.deepEqual(configuration.diagnostics, []);
  assert.deepEqual(
    relativePaths(root, discovered.orderedSources),
    ["alpha.sv", "zeta/top.sv"],
  );
  assert.ok(discovered.orderedSources.every((source) => source.origin === "scan"));
});

test("invalid vhdl_ls.toml retains diagnostics and permits scan fallback", async () => {
  const root = await projectRoot("vhdl-invalid-fallback");
  const configurationPath = await writeProjectFile(root, "vhdl_ls.toml", [
    "[libraries]",
    'work.files = ["unterminated]',
  ].join("\n"));
  await writeProjectFile(root, "top.sv", "module top; endmodule\n");

  const configuration = await loadNativeProjectConfiguration({ root });
  const discovered = await discoverProjectSources({ root, configuration });

  assert.ok(configuration.diagnostics.some((diagnostic) =>
    diagnostic.code === "vhdl-library" && diagnostic.filePath === configurationPath));
  assert.ok(discovered.diagnostics.some((diagnostic) =>
    diagnostic.code === "vhdl-library" && diagnostic.filePath === configurationPath));
  assert.deepEqual(relativePaths(root, discovered.orderedSources), ["top.sv"]);
  assert.equal(discovered.orderedSources[0].origin, "scan");
});

test("non-regular vhdl_ls.toml retains diagnostics and permits scan fallback", async () => {
  const root = await projectRoot("vhdl-nonregular-fallback");
  const configurationPath = path.join(root, "vhdl_ls.toml");
  await mkdir(configurationPath);
  await writeProjectFile(root, "top.vhd", "entity top is end entity;\n");

  const configuration = await loadNativeProjectConfiguration({ root });
  const discovered = await discoverProjectSources({ root, configuration });

  assert.equal(configuration.vhdlConfiguration, configurationPath);
  assert.ok(configuration.diagnostics.some((diagnostic) =>
    diagnostic.code === "parse-error" && diagnostic.filePath === configurationPath));
  assert.ok(discovered.diagnostics.some((diagnostic) =>
    diagnostic.code === "parse-error" && diagnostic.filePath === configurationPath));
  assert.deepEqual(relativePaths(root, discovered.orderedSources), ["top.vhd"]);
  assert.equal(discovered.orderedSources[0].origin, "scan");
});

test("real VHDL library file selection suppresses unrelated scan fallback", async () => {
  const root = await projectRoot("vhdl-library-selection");
  await writeProjectFile(root, "vhdl_ls.toml", [
    "[libraries]",
    'work.files = ["lib/selected.vhd"]',
  ].join("\n"));
  await writeProjectFile(root, "lib/selected.vhd", "entity selected is end entity;\n");
  await writeProjectFile(root, "unrelated.sv", "module unrelated; endmodule\n");

  const configuration = await loadNativeProjectConfiguration({ root });
  const discovered = await discoverProjectSources({ root, configuration });

  assert.deepEqual(relativePaths(root, discovered.orderedSources), ["lib/selected.vhd"]);
  assert.equal(discovered.orderedSources[0].origin, "vhdl-library");
  assert.equal(discovered.orderedSources.some((source) =>
    source.path.endsWith("unrelated.sv")), false);
});

test("empty VHDL library file entries do not count as source selection", async () => {
  const root = await projectRoot("vhdl-empty-library");
  await writeProjectFile(root, "vhdl_ls.toml", [
    "[libraries]",
    "work.files = []",
  ].join("\n"));
  await writeProjectFile(root, "top.sv", "module top; endmodule\n");

  const configuration = await loadNativeProjectConfiguration({ root });
  const discovered = await discoverProjectSources({ root, configuration });

  assert.deepEqual(configuration.vhdlLibraries.map((library) => library.name), ["work"]);
  assert.deepEqual(configuration.vhdlLibraries[0].files, []);
  assert.deepEqual(relativePaths(root, discovered.orderedSources), ["top.sv"]);
  assert.equal(discovered.orderedSources[0].origin, "scan");
});

test("distinguishes missing, non-regular, unreadable, and invalid native configuration", async (t) => {
  const missingRoot = await projectRoot("missing-config");
  const missing = await loadNativeProjectConfiguration({ root: missingRoot });
  assert.equal(missing.veribleFilelist, undefined);
  assert.equal(missing.vhdlConfiguration, undefined);
  assert.deepEqual(missing.diagnostics, []);

  const invalidRoot = await projectRoot("invalid-config");
  await mkdir(path.join(invalidRoot, "verible.filelist"));
  await writeProjectFile(invalidRoot, "vhdl_ls.toml", [
    "[libraries]",
    'work.files = ["unterminated]',
  ].join("\n"));
  const invalid = await loadNativeProjectConfiguration({ root: invalidRoot });
  assert.equal(invalid.veribleFilelist, path.join(invalidRoot, "verible.filelist"));
  assert.equal(invalid.vhdlConfiguration, path.join(invalidRoot, "vhdl_ls.toml"));
  assert.ok(invalid.diagnostics.some((diagnostic) =>
    diagnostic.code === "parse-error"
      && diagnostic.filePath === path.join(invalidRoot, "verible.filelist")));
  assert.ok(invalid.diagnostics.some((diagnostic) =>
    diagnostic.code === "vhdl-library"
      && diagnostic.filePath === path.join(invalidRoot, "vhdl_ls.toml")));

  const syntaxRoot = await projectRoot("invalid-syntax");
  await writeProjectFile(syntaxRoot, "verible.filelist", '"unterminated.sv\n+unknown\n');
  const syntax = await loadNativeProjectConfiguration({ root: syntaxRoot });
  assert.ok(syntax.diagnostics.some((diagnostic) =>
    diagnostic.code === "parse-error"
      && diagnostic.filePath === path.join(syntaxRoot, "verible.filelist")));
  assert.ok(syntax.diagnostics.some((diagnostic) =>
    diagnostic.code === "unsupported-option"
      && diagnostic.filePath === path.join(syntaxRoot, "verible.filelist")));

  if (process.platform === "win32") {
    t.diagnostic("Unreadable-file permission probing is not reliable on this Windows host.");
    return;
  }
  const unreadableRoot = await projectRoot("unreadable-config");
  const unreadableFile = await writeProjectFile(
    unreadableRoot,
    "verible.filelist",
    "rtl/top.sv\n",
  );
  await chmod(unreadableFile, 0o000);
  try {
    const unreadable = await loadNativeProjectConfiguration({ root: unreadableRoot });
    assert.ok(unreadable.diagnostics.some((diagnostic) =>
      diagnostic.code === "read-error" && diagnostic.filePath === unreadableFile));
  } finally {
    await chmod(unreadableFile, 0o600);
  }
});

test("reports unknown compiler options without treating them as sources", async () => {
  const root = await projectRoot("unknown-options");
  const filelist = await writeProjectFile(root, "compile.f", [
    "--coverage",
    "-y vendor",
    "-s scripts/build.tcl",
    "+unknown",
    "rtl/valid.sv",
  ].join("\n"));
  await writeProjectFile(root, "rtl/valid.sv", "module valid; endmodule\n");

  const configuration = await loadNativeProjectConfiguration({ root });
  const discovered = await discoverProjectSources({ root, configuration });
  const parsed = configuration.compilerFilelists[0];

  assert.deepEqual(parsed.files, [path.join(root, "rtl", "valid.sv")]);
  assert.deepEqual(parsed.orderedEntries, [{
    kind: "source",
    path: path.join(root, "rtl", "valid.sv"),
    line: 5,
  }]);
  assert.deepEqual(
    parsed.diagnostics
      .filter((diagnostic) => diagnostic.code === "unsupported-option")
      .map((diagnostic) => diagnostic.filePath),
    [filelist, filelist, filelist, filelist],
  );
  assert.equal(parsed.files.some((filePath) =>
    filePath.includes("vendor") || filePath.includes("build.tcl")), false);
  assert.deepEqual(relativePaths(root, discovered.orderedSources), ["rtl/valid.sv"]);
});

test("honors cancellation before native loading and implicit discovery", async () => {
  const root = await projectRoot("cancel");
  const controller = new AbortController();
  controller.abort();

  await assert.rejects(
    loadNativeProjectConfiguration({ root, signal: controller.signal }),
    /cancelled/i,
  );
  const configuration = {
    root,
    compilerFilelists: [],
    vhdlLibraries: [],
    diagnostics: [],
  };
  await assert.rejects(
    discoverProjectSources({
      root,
      configuration,
      signal: controller.signal,
    }),
    /cancelled/i,
  );
});
