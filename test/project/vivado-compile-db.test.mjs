import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import {
  buildVivadoCompileArgvFragments,
  buildVivadoCompileDatabase,
  renderVivadoCompileFilelist,
} from "../../dist/project/VivadoCompileDatabase.js";
import { parseVivadoProject } from "../../dist/project/VivadoProject.js";

let tempRoot;

before(async () => {
  tempRoot = await mkdtemp(path.join(tmpdir(), "hdl-vivado-compile-db-"));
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

function relativePath(root, filePath) {
  return path.relative(root, filePath).replaceAll(path.sep, "/");
}

function projectXml(root) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<Project Version="7" Minor="60" Path="${path.join(root, "blinky.xpr")}">
  <Configuration>
    <Option Name="Part" Val="xc7a35tcpg236-1"/>
  </Configuration>
  <FileSets>
    <FileSet Name="sources_1" Type="DesignSrcs">
      <Config>
        <Option Name="TopModule" Val="top"/>
        <Option Name="IncludePath" Val="$PPRDIR/rtl/include"/>
        <Option Name="VerilogDefines" Val="WIDTH=8 DEBUG"/>
      </Config>
      <File Path="$PPRDIR/rtl/child.v"/>
      <File Path="$PPRDIR/rtl/top.sv"/>
    </FileSet>
    <FileSet Name="sim_1" Type="SimulationSrcs">
      <Config>
        <Option Name="Library" Val="sim_lib"/>
      </Config>
      <File Path="$PPRDIR/tb/tb_top.sv"/>
    </FileSet>
    <FileSet Name="constrs_1" Type="Constrs">
      <File Path="$PPRDIR/constrs/pins.xdc"/>
    </FileSet>
  </FileSets>
</Project>`;
}

async function parsedProject(root, xprXml) {
  await mkdir(path.join(root, "rtl", "include"), { recursive: true });
  await mkdir(path.join(root, "tb"), { recursive: true });
  await mkdir(path.join(root, "constrs"), { recursive: true });
  const top = await writeProjectFile(root, "rtl/top.sv", "module top; endmodule\n");
  const child = await writeProjectFile(root, "rtl/child.v", "module child; endmodule\n");
  const tb = await writeProjectFile(root, "tb/tb_top.sv", "module tb_top; endmodule\n");
  const pins = await writeProjectFile(root, "constrs/pins.xdc", "create_clock -period 10 [get_ports clk]\n");
  return {
    top,
    child,
    tb,
    pins,
    model: parseVivadoProject(xprXml, path.join(root, "blinky.xpr")),
  };
}

test("builds ordered compile database and never emits constraints as sources", async () => {
  const root = await projectRoot("ordered");
  const fixture = await parsedProject(root, projectXml(root));

  const database = buildVivadoCompileDatabase(fixture.model);

  assert.equal(database.schema, "one-verilog.vivado-compile-database");
  assert.equal(database.schemaVersion, 1);
  assert.equal(database.xprPath, path.join(root, "blinky.xpr"));
  assert.equal(database.projectDirectory, root);
  assert.equal(database.projectName, "blinky");
  assert.equal(database.root, root);
  assert.equal(database.part, "xc7a35tcpg236-1");
  assert.equal(database.top, "top");
  assert.deepEqual(
    database.files.map((file) => ({
      relativePath: file.relativePath,
      language: file.language,
      fileSet: file.fileSet,
      fileSetType: file.fileSetType,
      library: file.library,
    })),
    [
      {
        relativePath: "rtl/child.v",
        language: "verilog",
        fileSet: "sources_1",
        fileSetType: "DesignSrcs",
        library: undefined,
      },
      {
        relativePath: "rtl/top.sv",
        language: "systemverilog",
        fileSet: "sources_1",
        fileSetType: "DesignSrcs",
        library: undefined,
      },
      {
        relativePath: "tb/tb_top.sv",
        language: "systemverilog",
        fileSet: "sim_1",
        fileSetType: "SimulationSrcs",
        library: undefined,
      },
    ],
  );
  assert.equal(
    database.files.some((file) => file.relativePath.endsWith(".xdc")),
    false,
  );
  assert.deepEqual(database.exclusions, [{
    path: fixture.pins,
    reason: "constraint",
  }]);
  assert.deepEqual(database.includeDirectories, [path.join(root, "rtl", "include")]);
  assert.deepEqual(database.relativeIncludeDirectories, ["rtl/include"]);
  assert.deepEqual(database.defines, ["WIDTH=8", "DEBUG"]);
  assert.deepEqual(database.diagnostics, []);
});

test("renders a deterministic Verible/Slang filelist", async () => {
  const root = await projectRoot("filelist");
  const fixture = await parsedProject(root, projectXml(root));
  const database = buildVivadoCompileDatabase(fixture.model);

  assert.equal(
    renderVivadoCompileFilelist(database),
    "rtl/child.v\nrtl/top.sv\ntb/tb_top.sv\n",
  );
  assert.equal(
    renderVivadoCompileFilelist(database, { absolute: true }),
    `${fixture.child}\n${fixture.top}\n${fixture.tb}\n`,
  );
  assert.equal(
    renderVivadoCompileFilelist(database, { absolute: true, newline: "\r\n" }),
    `${fixture.child}\r\n${fixture.top}\r\n${fixture.tb}\r\n`,
  );
  assert.equal(
    renderVivadoCompileFilelist(database, {
      languages: ["verilog", "systemverilog"],
    }),
    "rtl/child.v\nrtl/top.sv\ntb/tb_top.sv\n",
  );
  assert.equal(
    renderVivadoCompileFilelist(database),
    renderVivadoCompileFilelist(database),
  );
});

test("builds Slang-compatible include, define and top argv fragments", async () => {
  const root = await projectRoot("argv");
  const fixture = await parsedProject(root, projectXml(root));
  const database = buildVivadoCompileDatabase(fixture.model);

  assert.deepEqual(buildVivadoCompileArgvFragments(database), {
    files: [fixture.child, fixture.top, fixture.tb],
    includeArgs: ["-I", path.join(root, "rtl", "include")],
    defineArgs: ["-D", "WIDTH=8", "-D", "DEBUG"],
    topArgs: ["--top", "top"],
  });
  assert.deepEqual(buildVivadoCompileArgvFragments(database, { absolute: false }), {
    files: ["rtl/child.v", "rtl/top.sv", "tb/tb_top.sv"],
    includeArgs: ["-I", path.join(root, "rtl", "include")],
    defineArgs: ["-D", "WIDTH=8", "-D", "DEBUG"],
    topArgs: ["--top", "top"],
  });
  assert.deepEqual(
    buildVivadoCompileArgvFragments(database, {
      languages: ["verilog"],
    }).files,
    [fixture.child],
  );
});

test("refuses mislabeled constraint, IP and block-design entries as sources", async () => {
  const root = await projectRoot("defensive");
  const topSv = path.join(root, "rtl", "top.sv");
  const xdc = path.join(root, "constrs", "pins.xdc");
  const xci = path.join(root, "ip", "core.xci");
  const bd = path.join(root, "bd", "design.bd");
  const model = {
    projectDirectory: root,
    part: "xc7a35tcpg236-1",
    top: "top",
    sources: [
      { path: topSv, language: "systemverilog", fileSet: "sources_1" },
      { path: topSv, language: "systemverilog", fileSet: "sources_1" },
      { path: xdc, language: "verilog", fileSet: "constrs_1" },
      { path: xci, language: "verilog", fileSet: "sources_1" },
      { path: bd, language: "systemverilog", fileSet: "sources_1" },
    ],
    constraintFiles: [xdc],
  };

  const database = buildVivadoCompileDatabase(model);

  assert.deepEqual(database.files.map((file) => file.relativePath), ["rtl/top.sv"]);
  assert.deepEqual(database.exclusions.map((exclusion) => ({
    relativePath: relativePath(root, exclusion.path),
    reason: exclusion.reason,
  })), [
    { relativePath: "rtl/top.sv", reason: "duplicate" },
    { relativePath: "constrs/pins.xdc", reason: "non-hdl" },
    { relativePath: "ip/core.xci", reason: "non-hdl" },
    { relativePath: "bd/design.bd", reason: "non-hdl" },
  ]);
  assert.equal(renderVivadoCompileFilelist(database), "rtl/top.sv\n");
});

test("resolves relative model paths against the project directory", async () => {
  const root = await projectRoot("relative-model");
  const model = {
    projectDirectory: root,
    sources: [
      { path: "rtl/top.sv", language: "systemverilog", fileSet: "sources_1" },
    ],
    includeDirectories: ["rtl/include"],
    defines: ["A=1", "A=1", " B=2 "],
  };

  const database = buildVivadoCompileDatabase(model);

  assert.equal(database.files[0].path, path.join(root, "rtl", "top.sv"));
  assert.equal(database.files[0].relativePath, "rtl/top.sv");
  assert.deepEqual(database.includeDirectories, [path.join(root, "rtl", "include")]);
  assert.deepEqual(database.defines, ["A=1", "B=2"]);
});

test("handles an empty project deterministically", async () => {
  const root = await projectRoot("empty");
  const model = { projectDirectory: root, sources: [] };

  const first = buildVivadoCompileDatabase(model);
  const second = buildVivadoCompileDatabase(model);

  assert.deepEqual(first, second);
  assert.deepEqual(first.files, []);
  assert.deepEqual(first.includeDirectories, []);
  assert.deepEqual(first.relativeIncludeDirectories, []);
  assert.deepEqual(first.defines, []);
  assert.deepEqual(first.exclusions, []);
  assert.deepEqual(first.diagnostics, []);
  assert.equal(first.part, undefined);
  assert.equal(first.top, undefined);
  assert.equal(renderVivadoCompileFilelist(first), "");
  assert.deepEqual(buildVivadoCompileArgvFragments(first), {
    files: [],
    includeArgs: [],
    defineArgs: [],
    topArgs: [],
  });
});
