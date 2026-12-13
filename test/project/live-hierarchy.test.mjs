import assert from "node:assert/strict";
import { test } from "node:test";
import path from "node:path";
import { readFileSync } from "node:fs";
import { coreInput, nativeUri, sameFile, checkReport } from "../../dist/project/CoreProject.js";
import { parseVivadoProject } from "../../dist/project/VivadoProject.js";
import { liveFile, projectLiveTree } from "../../dist/project/LiveHierarchy.js";

const root = path.resolve("design");
const file = path.join(root, "top.sv");
const lines = ["// header", "/* 中文🚥 */ module top; child u_new(); endmodule"];
const text = lines.join("\r\n");
function span(word) {
  const character = lines[1].indexOf(word);
  return { start: { line: 1, character }, end: { line: 1, character: character + word.length } };
}
const structure = {
  schema: 1, version: 2, uri: "file:///top.sv", hasErrors: false,
  modules: [{
    name: "top", selection: span("top"),
    range: { start: span("module").start, end: span("endmodule").end },
    instances: [{ target: "child", name: "u_new", generated: true,
      targetRange: span("child"), range: span("child u_new();"), selection: span("u_new") }],
  }],
};
const parse = (options = {}, source = text) =>
  liveFile(root, file, "systemverilog", true, source, { ...structure, ...options });

test("structure positions retain UTF-16 offsets and UTF-8 byte offsets across CRLF", () => {
  const item = parse().modules[0].instances[0];
  assert.equal(item.origin, "generate");
  assert.equal(item.nameSpan.start.offset, text.indexOf("u_new"));
  assert.equal(item.nameSpan.start.byteOffset, Buffer.byteLength(text.split("u_new")[0]));
  assert.equal(item.nameSpan.end.column, lines[1].indexOf("u_new") + 5);
});

test("incomplete syntax, unsupported schemas and macros keep the saved hierarchy", () => {
  assert.equal(parse({ hasErrors: true }), undefined);
  assert.equal(parse({ schema: 2 }), undefined);
  for (const directive of ["ifdef FLAG", "ifndef FLAG", "include \"x.svh\"", "define X 1"]) {
    assert.equal(parse({}, text + "\n  `" + directive), undefined);
  }
});

test("live hierarchy respects source membership, workspace boundaries and a selected top", () => {
  const live = parse();
  const top = { ...live.modules[0], id: "saved-top", instances: [] };
  const child = { ...top, id: "saved-child", name: "child", filePath: path.join(root, "child.v") };
  const saved = { root, declarations: [top, child], sources: [{ path: file }, { path: child.filePath }] };
  const view = buffer => projectLiveTree(saved, top.id, [buffer]);
  assert.equal(view({ ...live, dirty: false }), undefined);
  assert.equal(view({ ...live, root: path.resolve("another") }), undefined);
  assert.equal(view({ ...live, file: path.join(root, "omitted.sv") }), undefined);
  const projected = view(live);
  assert.equal(projected.nodes[0].declarationId, top.id);
  assert.equal(projected.nodes[0].children[0].instance.name, "u_new");
  assert.deepEqual(saved.declarations[0].instances, []);
  assert.deepEqual(view(parse({ modules: [] })).declarations, [child]);
});

test("the Rust v1 corpus decodes in the host, including valid empty results", () => {
  const cases = JSON.parse(readFileSync(new URL("../../core/fixtures/structure/responses.json", import.meta.url), "utf8"));
  assert.ok(cases.length >= 5);
  for (const { source, result } of cases) {
    const live = parse({ ...result, futureOptional: true }, source);
    if (result.hasErrors) {
      assert.equal(live, undefined);
      continue;
    }
    assert.deepEqual(live.modules.map(m => m.name), result.modules.map(m => m.name));
    for (const [i, mod] of live.modules.entries()) {
      assert.deepEqual(mod.instances.map(item => source.slice(item.nameSpan.start.offset, item.nameSpan.end.offset)),
        result.modules[i].instances.map(item => item.name));
    }
  }
});

test("malformed data, invalid names, reversed ranges and split surrogate pairs fail closed", () => {
  const mod = structure.modules[0];
  const item = mod.instances[0];
  for (const modules of [null, [{}], [{ ...mod, name: "other" }],
    [{ ...mod, range: { start: mod.range.end, end: mod.range.start } }],
    [{ ...mod, range: { ...mod.range, start: { line: 1, character: lines[1].indexOf("🚥") + 1 } } }],
    [{ ...mod, instances: [{ ...item, selection: span("top") }] }],
    [{ ...mod, instances: [{ ...item, generated: 0 }] }]]) {
    assert.equal(parse({ modules }), undefined);
  }
});

test("XPR input preserves source order and excludes simulation-only options from design", () => {
  const project = parseVivadoProject(`<Project><FileSets>
    <FileSet Name="sources_1" Type="DesignSrcs"><Config>
      <Option Name="TopModule" Val="top"/><Option Name="VerilogDefines" Val="WIDTH=8"/>
    </Config><File Path="$PPRDIR/top.sv"/></FileSet>
    <FileSet Name="sim_1" Type="SimulationSrcs"><Config>
      <Option Name="TopModule" Val="tb"/><Option Name="VerilogDefines" Val="WIDTH=8 SIM"/>
      <Option Name="IncludePath" Val="$PPRDIR/sim"/>
    </Config><File Path="$PPRDIR/tb.sv"/></FileSet>
    </FileSets></Project>`, path.join(root, "demo.xpr"));
  const saved = { root, status: "ready", diagnostics: [], sources: [] };
  const context = { diagnostics: [], orderedSources: project.sources.map(s => ({ ...s, origin: "vivado-project", libraryNames: ["work"] })),
    includeDirectories: project.includeDirectories, defines: project.defines };
  const design = coreInput(saved, context, project, "design", undefined, 1);
  assert.deepEqual(design.sources.map(s => [s.path, s.library]), [["top.sv", "work"]]);
  assert.deepEqual(design.defines, ["WIDTH=8"]);
  assert.deepEqual(design.includeDirs, []);
  assert.equal(design.top, "top");
  const sim = coreInput(saved, context, project, "simulation", undefined, 2);
  assert.deepEqual(sim.sources.map(s => s.path), ["top.sv", "tb.sv"]);
  assert.deepEqual(sim.defines, ["WIDTH=8", "SIM"]);
  assert.deepEqual(sim.includeDirs, ["sim"]);
  assert.equal(sim.top, "tb");
});

test("project responses must match the exact root, target, revision and source boundary", () => {
  const uri = nativeUri(path.join(root, "空 格.sv"));
  assert.ok(sameFile(uri, uri.replace("%20", " ")));
  assert.ok(!sameFile(uri, uri + "#stale"));
  assert.ok(!sameFile("vscode-remote://a/rtl/top.sv", "vscode-remote://b/rtl/top.sv"));
  const input = { schema: 1, revision: 4, target: "design", sources: [{ path: "空 格.sv" }] };
  const report = { ...input, issues: [], declarations: [], edges: [], openVersions: { [uri]: 4 },
    rootUri: nativeUri(root), inputDigest: "b".repeat(64), completeness: "complete" };
  assert.equal(checkReport(report, root, input), report);
  for (const override of [{ revision: 3 }, { rootUri: nativeUri(path.dirname(root)) }, { schema: 2 },
    { target: "simulation" }, { sources: [{ path: "../x.sv" }] }, { openVersions: { [uri]: -1 } },
    { inputDigest: "" }, { openVersions: null }]) {
    assert.throws(() => checkReport({ ...report, ...override }, root, input));
  }
});

test("Core root and overlay URIs use Rust drive spelling without folding file names", () => {
  if (process.platform === "win32") {
    assert.equal(nativeUri("d:\\Design\\My Top.sv"), "file:///D:/Design/My%20Top.sv");
    assert.equal(nativeUri("D:\\Design"), nativeUri("d:\\Design"));
  } else {
    assert.equal(nativeUri("/d:/Design/My Top.sv"), "file:///d:/Design/My%20Top.sv");
  }
});

test("Core can diagnose files with CST errors while malformed project inputs stay blocked", () => {
  const issue = filePath => ({filePath, severity:"error", code:"parse-error", message:"invalid"});
  const saved = {root, status:"ready", sources:[], diagnostics:[issue("chip.sv")]};
  assert.deepEqual(coreInput(saved, undefined, undefined, "design", undefined, 1).issues, []);
  const broken = {...saved, diagnostics:[issue("files.f")]};
  assert.deepEqual(coreInput(broken, undefined, undefined, "design", undefined, 2).issues, ["parse-error"]);
});
