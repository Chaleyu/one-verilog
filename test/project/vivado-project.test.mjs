import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";

import {
  applyVivadoProjectConfiguration,
  isVivadoProjectPath,
  parseVivadoProject,
} from "../../dist/project/VivadoProject.js";
import { hierarchyTreeDescription } from "../../dist/project/HierarchyPresentation.js";

const projectDirectory = path.resolve("/tmp/vivado-example");
const xprPath = path.join(projectDirectory, "blinky.xpr");

function projectXml(files) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<Project Version="7" Minor="60" Path="${xprPath}">
  <Configuration>
    <Option Name="Part" Val="xc7a35tcpg236-1"/>
  </Configuration>
  <FileSets>
    <FileSet Name="sources_1" Type="DesignSrcs" RelSrcDir="$PSRCDIR/sources_1">
      <Config>
        <Option Name="TopModule" Val="top"/>
        <Option Name="IncludePath" Val="$PPRDIR/rtl/include"/>
        <Option Name="VerilogDefines" Val="WIDTH=8 DEBUG"/>
        <Option Name="Library" Val="work_a"/>
      </Config>
      <File Path="$PPRDIR/rtl/top.sv"/>
      <File Path="$PPRDIR/rtl/child.v"><FileInfo><Attr Name="UsedIn" Val="synthesis"/></FileInfo></File>
      <File Path="$PPRDIR/rtl/notes.txt"/>
      <File Path="$PPRDIR/rtl/top.sv"/>
    </FileSet>
    <FileSet Name="sim_1" Type="SimulationSrcs">
      <Config>
        <Option Name="TopModule" Val="tb_top"/>
        <Option Name="Library" Val="work_a"/>
      </Config>
      <File Path="$PPRDIR/tb/tb_top.vhd"/>
    </FileSet>
    <FileSet Name="constrs_1" Type="Constrs">
      <File Path="$PPRDIR/constrs/pins.xdc"/>
    </FileSet>
  </FileSets>
</Project>
${files ?? ""}`;
}

test("parses Vivado design, simulation, VHDL and constraint entries", () => {
  const model = parseVivadoProject(projectXml(), xprPath);
  assert.equal(model.projectDirectory, projectDirectory);
  assert.equal(model.projectName, "blinky");
  assert.equal(model.part, "xc7a35tcpg236-1");
  assert.equal(model.top, "top");
  assert.deepEqual(model.sources.map((source) => path.relative(projectDirectory, source.path)), [
    "rtl/top.sv",
    "rtl/child.v",
    "tb/tb_top.vhd",
  ]);
  assert.deepEqual(model.sources.map((source) => source.language), [
    "systemverilog",
    "verilog",
    "vhdl",
  ]);
  assert.equal(model.sources[2].library, "work_a");
  assert.deepEqual(model.constraintFiles, [path.join(projectDirectory, "constrs", "pins.xdc")]);
  assert.deepEqual(model.includeDirectories, [path.join(projectDirectory, "rtl", "include")]);
  assert.deepEqual(model.defines, ["WIDTH=8", "DEBUG"]);
  assert.deepEqual(model.diagnostics, []);
});

test("recognizes IP, block design and generated sources", () => {
  const xml = projectXml(`<FileSet Name="sources_1" Type="DesignSrcs">
    <File Path="$PPRDIR/ip/fifo.xci"/>
    <File Path="$PPRDIR/bd/system.bd"/>
    <File Path="$PGENDIR/sources_1/ip/fifo/synth/fifo.v"/>
  </FileSet>`);
  const model = parseVivadoProject(xml, xprPath);
  assert.deepEqual(model.ipFiles?.map((file) => path.relative(projectDirectory, file.path)), [
    "ip/fifo.xci",
  ]);
  assert.deepEqual(model.blockDesignFiles?.map((file) => path.relative(projectDirectory, file.path)), [
    "bd/system.bd",
  ]);
  assert.ok(model.sources.some((source) =>
    source.path.endsWith("blinky.gen/sources_1/ip/fifo/synth/fifo.v")
    && source.generated === true));
  assert.ok(model.sources.every((source) =>
    !source.path.endsWith("fifo.xci") && !source.path.endsWith("system.bd")));
});

test("resolves PSRCDIR and reports unresolved variables without dropping other sources", () => {
  const xml = projectXml().replace(
    '<File Path="$PPRDIR/rtl/child.v">',
    '<File Path="$PSRCDIR/sources_1/child.v"><FileInfo></FileInfo></File><File Path="$UNKNOWN/file.v">',
  );
  const model = parseVivadoProject(xml, xprPath);
  assert.ok(model.sources.some((source) =>
    source.path === path.join(projectDirectory, "blinky.srcs", "sources_1", "child.v")));
  assert.ok(model.diagnostics.some((item) =>
    item.message.includes("Unresolved file path variable")));
});

test("reports a project without HDL sources", () => {
  const model = parseVivadoProject(
    '<Project><FileSets><FileSet Name="constrs_1" Type="Constrs"><File Path="$PPRDIR/pins.xdc"/></FileSet></FileSets></Project>',
    xprPath,
  );
  assert.equal(model.sources.length, 0);
  assert.ok(model.diagnostics.some((item) => item.code === "vivado-project"));
});

test("rejects malformed XML without throwing", () => {
  const model = parseVivadoProject(
    '<Project><FileSet Name="sources_1"><File Path="$PPRDIR/top.v">',
    xprPath,
  );
  assert.equal(model.sources.length, 1);
  assert.ok(model.diagnostics.some((item) => item.code === "parse-error"));
});

test("overlays explicit Vivado sources on a native project configuration", () => {
  const model = parseVivadoProject(projectXml(), xprPath);
  const base = {
    root: projectDirectory,
    veribleFilelist: path.join(projectDirectory, "verible.filelist"),
    veribleFiles: [path.join(projectDirectory, "unrelated.v")],
    includeDirectories: [path.join(projectDirectory, "base-inc")],
    defines: ["BASE=1"],
    compilerFilelists: [],
    vhdlLibraries: [],
    diagnostics: [],
  };
  const merged = applyVivadoProjectConfiguration(base, model);
  assert.equal(merged.veribleFilelist, undefined);
  assert.equal(merged.veribleFiles, undefined);
  assert.equal(merged.explicitSources?.length, 3);
  assert.ok(merged.explicitSources.every((source) => source.origin === "vivado-project"));
  assert.deepEqual(merged.includeDirectories, [
    path.join(projectDirectory, "base-inc"),
    path.join(projectDirectory, "rtl", "include"),
  ]);
  assert.deepEqual(merged.defines, ["BASE=1", "WIDTH=8", "DEBUG"]);
  assert.equal(merged.vhdlLibraries.length, 1);
  assert.equal(merged.vhdlLibraries[0].name, "work_a");
});

test("recognizes only .xpr project paths", () => {
  assert.equal(isVivadoProjectPath("/tmp/a.xpr"), true);
  assert.equal(isVivadoProjectPath("/tmp/a.XPR"), true);
  assert.equal(isVivadoProjectPath("/tmp/a.xdc"), false);
});

test("shows the source file next to a hierarchy node", () => {
  assert.equal(
    hierarchyTreeDescription("resolved", "module · verilog", "/project/top.sv"),
    "module · verilog · top.sv",
  );
  assert.equal(
    hierarchyTreeDescription("resolved", undefined, "/project/child.v"),
    "child.v",
  );
  assert.equal(hierarchyTreeDescription("unresolved", "ambiguous"), "unresolved");
});
