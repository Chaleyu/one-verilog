import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import { auditVivadoProject } from "../../dist/project/VivadoProjectAudit.js";
import { parseVivadoProject } from "../../dist/project/VivadoProject.js";

let tempRoot;

before(async () => {
  tempRoot = await mkdtemp(path.join(tmpdir(), "hdl-vivado-audit-"));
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

function projectXml(root, options = {}) {
  const {
    part = "xc7a35tcpg236-1",
    top = "top",
    design = "",
    simulation = "",
    constraints = "",
  } = options;
  return `<?xml version="1.0" encoding="UTF-8"?>
<Project Version="7" Minor="60" Path="${path.join(root, "blinky.xpr")}">
  <Configuration>
    <Option Name="Part" Val="${part}"/>
  </Configuration>
  <FileSets>
    <FileSet Name="sources_1" Type="DesignSrcs">
      <Config>
        <Option Name="TopModule" Val="${top}"/>
        <Option Name="IncludePath" Val="$PPRDIR/rtl/include"/>
        <Option Name="VerilogDefines" Val="WIDTH=8 DEBUG"/>
      </Config>
      ${design}
    </FileSet>
    <FileSet Name="sim_1" Type="SimulationSrcs">
      <Config>
        <Option Name="Library" Val="sim_lib"/>
      </Config>
      ${simulation}
    </FileSet>
    <FileSet Name="constrs_1" Type="Constrs">
      ${constraints}
    </FileSet>
  </FileSets>
</Project>`;
}

function parseProject(root, xml) {
  return parseVivadoProject(xml, path.join(root, "blinky.xpr"));
}

test("reports recorded entries with existence, kind and metadata", async () => {
  const root = await projectRoot("metadata");
  await writeProjectFile(root, "rtl/top.sv", "module top; endmodule\n");
  await writeProjectFile(root, "rtl/child.v", "module child; endmodule\n");
  await writeProjectFile(root, "tb/tb_top.vhd", "entity tb_top is end entity;\n");
  await writeProjectFile(root, "constrs/pins.xdc", "create_clock -period 10 [get_ports clk]\n");

  const model = parseProject(root, projectXml(root, {
    design: `
      <File Path="$PPRDIR/rtl/top.sv"/>
      <File Path="$PPRDIR/rtl/child.v"/>`,
    simulation: `
      <File Path="$PPRDIR/tb/tb_top.vhd"/>`,
    constraints: `
      <File Path="$PPRDIR/constrs/pins.xdc"/>`,
  }));
  const report = auditVivadoProject(model);

  assert.equal(report.projectDirectory, root);
  assert.equal(report.root, root);
  assert.equal(report.xprPath, path.join(root, "blinky.xpr"));
  assert.equal(report.projectName, "blinky");
  assert.equal(report.part, "xc7a35tcpg236-1");
  assert.equal(report.top, "top");
  assert.deepEqual(
    report.entries.map((entry) => ({
      relativePath: relativePath(root, entry.path),
      kind: entry.kind,
      fileSet: entry.fileSet,
      language: entry.language,
      library: entry.library,
      exists: entry.exists,
      fileKind: entry.fileKind,
      insideRoot: entry.insideRoot,
    })),
    [
      {
        relativePath: "rtl/top.sv",
        kind: "hdl",
        fileSet: "sources_1",
        language: "systemverilog",
        library: undefined,
        exists: true,
        fileKind: "file",
        insideRoot: true,
      },
      {
        relativePath: "rtl/child.v",
        kind: "hdl",
        fileSet: "sources_1",
        language: "verilog",
        library: undefined,
        exists: true,
        fileKind: "file",
        insideRoot: true,
      },
      {
        relativePath: "tb/tb_top.vhd",
        kind: "hdl",
        fileSet: "sim_1",
        language: "vhdl",
        library: "sim_lib",
        exists: true,
        fileKind: "file",
        insideRoot: true,
      },
      {
        relativePath: "constrs/pins.xdc",
        kind: "constraint",
        fileSet: undefined,
        language: undefined,
        library: undefined,
        exists: true,
        fileKind: "file",
        insideRoot: true,
      },
    ],
  );
  assert.deepEqual(report.missing, []);
  assert.deepEqual(report.outsideRoot, []);
  assert.deepEqual(report.untracked, []);
  assert.deepEqual(report.duplicates, []);
  assert.deepEqual(report.caseConflicts, []);
  assert.deepEqual(report.diagnostics, []);
  assert.deepEqual(report.counts, {
    recorded: 4,
    hdl: 3,
    constraints: 1,
    ip: 0,
    blockDesign: 0,
    missing: 0,
    outsideRoot: 0,
    untracked: 0,
    duplicateGroups: 0,
    caseConflictGroups: 0,
  });
  assert.equal(report.truncated, false);
});

test("reports missing recorded sources and constraints by diagnostic code", async () => {
  const root = await projectRoot("missing");
  await writeProjectFile(root, "rtl/top.sv", "module top; endmodule\n");

  const model = parseProject(root, projectXml(root, {
    design: `
      <File Path="$PPRDIR/rtl/top.sv"/>
      <File Path="$PPRDIR/rtl/child.v"/>`,
    constraints: `
      <File Path="$PPRDIR/constrs/pins.xdc"/>`,
  }));
  const report = auditVivadoProject(model);

  assert.deepEqual(
    report.missing.map((entry) => relativePath(root, entry.path)),
    ["constrs/pins.xdc", "rtl/child.v"],
  );
  assert.ok(report.missing.every((entry) => entry.fileKind === "missing"));
  assert.ok(report.missing.every((entry) => entry.exists === false));
  assert.equal(report.counts.missing, 2);
  assert.deepEqual(
    report.diagnostics
      .filter((diagnostic) => diagnostic.code === "missing")
      .map((diagnostic) => path.basename(diagnostic.filePath)),
    ["child.v", "pins.xdc"],
  );
  assert.equal(report.counts.untracked, 0);
});

test("reports entries outside the project root without scanning them", async () => {
  const root = await projectRoot("outside-root");
  await writeProjectFile(root, "rtl/top.sv", "module top; endmodule\n");
  const outsideFile = await writeProjectFile(root, "../shared/extra.v", "module extra; endmodule\n");

  const model = parseProject(root, projectXml(root, {
    design: `
      <File Path="$PPRDIR/rtl/top.sv"/>
      <File Path="$PPRDIR/../shared/extra.v"/>`,
  }));
  const report = auditVivadoProject(model);

  assert.equal(path.resolve(outsideFile), report.outsideRoot[0].path);
  assert.equal(report.outsideRoot.length, 1);
  assert.equal(report.outsideRoot[0].kind, "hdl");
  assert.equal(report.outsideRoot[0].exists, true);
  assert.equal(report.outsideRoot[0].insideRoot, false);
  assert.equal(report.outsideRoot[0].relativePath, undefined);
  assert.equal(report.counts.outsideRoot, 1);
  assert.ok(report.diagnostics.some((diagnostic) =>
    diagnostic.code === "outside-root"
    && diagnostic.filePath === path.resolve(outsideFile)));
  assert.deepEqual(report.untracked, []);
});

test("reports untracked HDL files and respects project excludes", async () => {
  const root = await projectRoot("untracked");
  await writeProjectFile(root, "rtl/top.sv", "module top; endmodule\n");
  const unlisted = await writeProjectFile(root, "unlisted.sv", "module unlisted; endmodule\n");
  const unlistedVhdl = await writeProjectFile(root, "rtl/extra.vhd", "entity extra is end entity;\n");
  await writeProjectFile(root, "docs/notes.txt", "not HDL\n");
  await writeProjectFile(root, "ignored/ignored.sv", "module ignored; endmodule\n");
  await writeProjectFile(root, "blinky.gen/rtl/generated_wrapper.sv", "module generated_wrapper; endmodule\n");
  await writeProjectFile(root, "node_modules/vendor/vendor.sv", "module vendor; endmodule\n");

  const model = parseProject(root, projectXml(root, {
    design: `
      <File Path="$PPRDIR/rtl/top.sv"/>`,
  }));
  const report = auditVivadoProject(model, { exclude: ["ignored/**"] });

  assert.deepEqual(
    report.untracked.map((filePath) => relativePath(root, filePath)),
    ["rtl/extra.vhd", "unlisted.sv"],
  );
  assert.deepEqual(
    [unlisted, unlistedVhdl].map((filePath) => path.resolve(filePath)).sort(),
    [...report.untracked].sort(),
  );
  assert.equal(report.counts.untracked, 2);
  assert.equal(report.truncated, false);
});

test("detects duplicate recorded paths and case-only path conflicts", async () => {
  const root = await projectRoot("duplicates");
  const topSv = path.join(root, "rtl", "top.sv");
  const upperV = path.join(root, "rtl", "TOP.v");
  const lowerV = path.join(root, "rtl", "top.v");
  const model = {
    projectDirectory: root,
    sources: [
      { path: topSv, language: "systemverilog", fileSet: "sources_1" },
      { path: topSv, language: "systemverilog", fileSet: "sources_1" },
      { path: upperV, language: "verilog", fileSet: "sim_1" },
      { path: lowerV, language: "verilog", fileSet: "sim_1" },
    ],
  };

  const report = auditVivadoProject(model, { scanUntracked: false });

  assert.deepEqual(report.duplicates, [[topSv]]);
  assert.deepEqual(report.caseConflicts, [[upperV, lowerV]]);
  assert.equal(report.counts.duplicateGroups, 1);
  assert.equal(report.counts.caseConflictGroups, 1);
  assert.deepEqual(
    report.diagnostics
      .filter((diagnostic) => diagnostic.code === "duplicate" || diagnostic.code === "case-conflict")
      .map((diagnostic) => diagnostic.code),
    ["duplicate", "case-conflict"],
  );
  assert.deepEqual(
    report.diagnostics.find((diagnostic) => diagnostic.code === "case-conflict")?.relatedFiles,
    [upperV, lowerV],
  );
});

test("reports unknown entries and probe failures without throwing", async () => {
  const root = await projectRoot("unknown");
  const notes = await writeProjectFile(root, "docs/notes.txt", "not HDL\n");
  const directoryAsSource = path.join(root, "rtl");
  await mkdir(directoryAsSource, { recursive: true });

  const realReport = auditVivadoProject({
    projectDirectory: root,
    sources: [
      { path: notes, language: "verilog", fileSet: "sources_1" },
      { path: directoryAsSource, language: "verilog", fileSet: "sources_1" },
    ],
  }, { scanUntracked: false });
  assert.deepEqual(
    realReport.entries.map((entry) => entry.fileKind),
    ["file", "directory"],
  );
  assert.ok(realReport.diagnostics.filter((diagnostic) =>
    diagnostic.code === "unknown").length >= 2);

  const failedReport = auditVivadoProject({
    projectDirectory: root,
    sources: [{ path: notes, language: "verilog", fileSet: "sources_1" }],
  }, {
    probe: {
      stat: () => "error",
      readDirectory: () => {
        throw new Error("permission denied");
      },
    },
  });
  assert.equal(failedReport.entries[0].exists, false);
  assert.equal(failedReport.entries[0].fileKind, "error");
  assert.ok(failedReport.diagnostics.some((diagnostic) =>
    diagnostic.code === "unreadable" && diagnostic.filePath === notes));
  assert.ok(failedReport.diagnostics.some((diagnostic) =>
    diagnostic.code === "unreadable" && diagnostic.filePath === root));
  assert.equal(failedReport.counts.missing, 0);
});

test("reports IP, block-design and generated metadata", async () => {
  const root = await projectRoot("artifacts");
  const ip = await writeProjectFile(root, "ip/core.xci", "");
  const bd = await writeProjectFile(root, "bd/design.bd", "");
  const wrapper = await writeProjectFile(root, "blinky.gen/rtl/wrapper.sv", "module wrapper; endmodule\n");
  const model = {
    projectDirectory: root,
    sources: [
      { path: wrapper, language: "systemverilog", fileSet: "sources_1", generated: true },
    ],
    ipFiles: [{ path: ip, fileSet: "sources_1" }],
    blockDesignFiles: [bd],
  };

  const report = auditVivadoProject(model);

  assert.deepEqual(
    report.entries.map((entry) => ({
      relativePath: relativePath(root, entry.path),
      kind: entry.kind,
      fileSet: entry.fileSet,
      generated: entry.generated,
      exists: entry.exists,
    })),
    [
      {
        relativePath: "blinky.gen/rtl/wrapper.sv",
        kind: "hdl",
        fileSet: "sources_1",
        generated: true,
        exists: true,
      },
      {
        relativePath: "ip/core.xci",
        kind: "ip",
        fileSet: "sources_1",
        generated: undefined,
        exists: true,
      },
      {
        relativePath: "bd/design.bd",
        kind: "block-design",
        fileSet: undefined,
        generated: undefined,
        exists: true,
      },
    ],
  );
  assert.equal(report.counts.ip, 1);
  assert.equal(report.counts.blockDesign, 1);
  assert.deepEqual(report.untracked, []);
});

test("stops the untracked scan at the injected file safety limit", async () => {
  const root = await projectRoot("scan-limit");
  const probe = {
    stat: () => "file",
    readDirectory: (directory) => directory === root
      ? [
        { name: "c.sv", kind: "file" },
        { name: "a.sv", kind: "file" },
        { name: "nested", kind: "directory" },
        { name: "b.sv", kind: "file" },
      ]
      : [],
  };

  const report = auditVivadoProject({ projectDirectory: root, sources: [] }, {
    probe,
    maxUntrackedFiles: 2,
  });

  assert.equal(report.truncated, true);
  assert.deepEqual(
    report.untracked.map((filePath) => path.basename(filePath)),
    ["a.sv", "b.sv"],
  );
  assert.ok(report.diagnostics.some((diagnostic) =>
    diagnostic.code === "limit" && diagnostic.filePath === root));
});

test("handles an empty project deterministically", async () => {
  const root = await projectRoot("empty");
  const model = { projectDirectory: root, sources: [] };

  const first = auditVivadoProject(model);
  const second = auditVivadoProject(model);

  assert.deepEqual(first, second);
  assert.deepEqual(first.entries, []);
  assert.deepEqual(first.missing, []);
  assert.deepEqual(first.outsideRoot, []);
  assert.deepEqual(first.untracked, []);
  assert.deepEqual(first.duplicates, []);
  assert.deepEqual(first.caseConflicts, []);
  assert.deepEqual(first.diagnostics, []);
  assert.deepEqual(first.projectDiagnostics, []);
  assert.deepEqual(first.counts, {
    recorded: 0,
    hdl: 0,
    constraints: 0,
    ip: 0,
    blockDesign: 0,
    missing: 0,
    outsideRoot: 0,
    untracked: 0,
    duplicateGroups: 0,
    caseConflictGroups: 0,
  });
  assert.equal(first.truncated, false);
  assert.equal(first.part, undefined);
  assert.equal(first.top, undefined);
});
