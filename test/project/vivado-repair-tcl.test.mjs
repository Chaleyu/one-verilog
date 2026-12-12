import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";

import {
  buildVivadoRepairTcl,
  quoteTclWord,
  VIVADO_REPAIR_TCL_SCHEMA,
} from "../../dist/project/VivadoRepairTcl.js";
import { auditVivadoProject } from "../../dist/project/VivadoProjectAudit.js";

const PROJECT = "/virtual/blinky";

function entry(entryPath, options = {}) {
  const {
    kind = "hdl",
    fileSet = "sources_1",
    language = "verilog",
    generated = false,
    exists = true,
    fileKind,
    insideRoot = true,
  } = options;
  return {
    path: entryPath,
    kind,
    fileSet,
    ...(language === undefined ? {} : { language }),
    ...(generated ? { generated: true } : {}),
    exists,
    fileKind: fileKind ?? (exists ? "file" : "missing"),
    insideRoot,
  };
}

function input(entries, extra = {}) {
  return {
    projectDirectory: PROJECT,
    xprPath: `${PROJECT}/blinky.xpr`,
    projectName: "blinky",
    top: "top",
    entries,
    ...extra,
  };
}

function planFor(entries, options = {}, extra = {}) {
  return buildVivadoRepairTcl(input(entries, extra), options);
}

test("default plan is empty, non-destructive, and explains why", () => {
  const plan = planFor([entry(`${PROJECT}/rtl/top.v`)]);

  assert.equal(plan.schema, VIVADO_REPAIR_TCL_SCHEMA);
  assert.equal(plan.schemaVersion, 1);
  assert.equal(plan.empty, true);
  assert.equal(plan.destructive, false);
  assert.deepEqual(plan.commands, []);
  assert.match(plan.explanation, /No repair options were enabled/u);
  assert.match(plan.script, /review-only/u);
  assert.match(plan.script, /# No commands: /u);
  assert.doesNotMatch(plan.script, /^add_files |^remove_files |^set_property |^update_compile_order /mu);
  assert.equal(plan.root, path.resolve(PROJECT));
  assert.equal(plan.xprPath, `${PROJECT}/blinky.xpr`);
});

test("default plan reports recorded drift as blocked without touching it", () => {
  const plan = planFor([
    entry(`${PROJECT}/rtl/missing.v`, { exists: false }),
    entry("/virtual/outside/shared.v", { insideRoot: false }),
    entry(`${PROJECT}/blinky.gen/wrapper.v`, { generated: true }),
  ]);

  assert.equal(plan.commands.length, 0);
  const reasons = new Map(plan.blocked.map((item) => [item.reason, item.path]));
  assert.equal(reasons.get("missing"), `${PROJECT}/rtl/missing.v`);
  assert.equal(reasons.get("outside-root"), "/virtual/outside/shared.v");
  assert.equal(reasons.get("generated"), `${PROJECT}/blinky.gen/wrapper.v`);
  assert.deepEqual(
    plan.blocked.map((item) => item.path),
    [...plan.blocked.map((item) => item.path)].sort(),
  );
});

test("add and remove are opt-in only", () => {
  const topFile = `${PROJECT}/rtl/top.v`;
  const defaultPlan = planFor([entry(topFile)]);
  assert.equal(defaultPlan.commands.length, 0);

  const addPlan = planFor([], {
    addFileSet: "sources_1",
    addFiles: [`${PROJECT}/rtl/new file.v`],
  });
  assert.equal(addPlan.commands.length, 1);
  assert.equal(addPlan.commands[0].kind, "add_files");
  assert.equal(addPlan.commands[0].line, "add_files -fileset sources_1 -norecurse {/virtual/blinky/rtl/new file.v}");
  assert.equal(addPlan.commands[0].fileSet, "sources_1");
  assert.match(addPlan.commands[0].rationale, /Add an explicitly requested HDL source/u);
  assert.match(addPlan.script, /^# Add an explicitly requested HDL source/mu);
  assert.equal(addPlan.destructive, false);

  const removePlan = planFor([entry(topFile)], { removeFiles: [topFile] });
  assert.equal(removePlan.commands.length, 1);
  assert.equal(removePlan.commands[0].kind, "remove_files");
  assert.equal(removePlan.commands[0].line, "remove_files [get_files -quiet /virtual/blinky/rtl/top.v]");
  assert.equal(removePlan.destructive, true);
});

test("addFiles without addFileSet is blocked and explained", () => {
  const plan = planFor([], { addFiles: [`${PROJECT}/rtl/a.v`] });

  assert.equal(plan.commands.length, 0);
  assert.equal(plan.blocked.length, 1);
  assert.equal(plan.blocked[0].reason, "no-file-set");
  assert.match(plan.notes.join("\n"), /without addFileSet/u);
  assert.match(plan.explanation, /every requested change was blocked/u);
});

test("add opt-in blocks outside-root, non-HDL, missing, and generated paths", () => {
  const plan = planFor(
    [
      entry(`${PROJECT}/rtl/missing.v`, { exists: false }),
      entry(`${PROJECT}/blinky.gen/gen.v`, { generated: true }),
    ],
    {
      addFileSet: "sources_1",
      addFiles: [
        "/virtual/outside/shared.v",
        `${PROJECT}/constraints/pins.xdc`,
        `${PROJECT}/rtl/missing.v`,
        `${PROJECT}/blinky.gen/gen.v`,
        `${PROJECT}/rtl/ok.v`,
      ],
    },
  );

  assert.equal(plan.commands.length, 1);
  assert.match(plan.commands[0].line, /rtl\/ok\.v$/u);
  const reasons = plan.blocked.map((item) => `${item.reason}:${item.path}`);
  assert.ok(reasons.includes("outside-root:/virtual/outside/shared.v"), reasons.join("\n"));
  assert.ok(reasons.includes(`non-hdl:${PROJECT}/constraints/pins.xdc`), reasons.join("\n"));
  assert.ok(reasons.includes(`missing:${PROJECT}/rtl/missing.v`), reasons.join("\n"));
  assert.ok(reasons.includes(`generated:${PROJECT}/blinky.gen/gen.v`), reasons.join("\n"));
});

test("remove opt-in blocks not-recorded, outside-root, generated, and non-HDL records", () => {
  const outside = "/virtual/outside/shared.v";
  const generated = `${PROJECT}/blinky.gen/gen.v`;
  const constraint = `${PROJECT}/constraints/pins.xdc`;
  const plan = planFor(
    [
      entry(outside, { insideRoot: false }),
      entry(generated, { generated: true }),
      entry(constraint, { kind: "constraint", language: undefined }),
    ],
    { removeFiles: [`${PROJECT}/rtl/never-recorded.v`, outside, generated, constraint] },
  );

  assert.equal(plan.commands.length, 0);
  assert.equal(plan.destructive, false);
  const reasons = plan.blocked.map((item) => `${item.reason}:${item.path}`);
  assert.ok(reasons.includes(`not-recorded:${PROJECT}/rtl/never-recorded.v`), reasons.join("\n"));
  assert.ok(reasons.includes(`outside-root:${outside}`), reasons.join("\n"));
  assert.ok(reasons.includes(`generated:${generated}`), reasons.join("\n"));
  assert.ok(reasons.includes(`non-hdl:${constraint}`), reasons.join("\n"));
});

test("removing a missing recorded path is allowed and suppresses its blocked entry", () => {
  const missing = `${PROJECT}/rtl/stale.v`;
  const plan = planFor([entry(missing, { exists: false })], { removeFiles: [missing] });

  assert.equal(plan.commands.length, 1);
  assert.equal(plan.commands[0].kind, "remove_files");
  assert.equal(plan.blocked.length, 0);
});

test("setTop and updateCompileOrder are opt-in and target a recorded file set", () => {
  const plan = planFor(
    [entry(`${PROJECT}/rtl/top.v`, { fileSet: "sources_1" })],
    { setTop: true, updateCompileOrder: true },
    { top: "top level" },
  );

  assert.equal(plan.commands.length, 2);
  assert.deepEqual(plan.commands.map((command) => command.kind), [
    "set_property",
    "update_compile_order",
  ]);
  assert.equal(plan.commands[0].line, "set_property top {top level} [current_fileset]");
  assert.equal(plan.commands[0].top, "top level");
  assert.equal(plan.commands[1].line, "update_compile_order -fileset sources_1");
  assert.equal(plan.commands[1].fileSet, "sources_1");

  const defaultPlan = planFor([entry(`${PROJECT}/rtl/top.v`)]);
  assert.equal(defaultPlan.commands.length, 0);
});

test("escapes Tcl words so paths and names cannot change command structure", () => {
  assert.equal(quoteTclWord(""), "{}");
  assert.equal(quoteTclWord("/virtual/blinky/rtl/top.v"), "/virtual/blinky/rtl/top.v");
  assert.equal(quoteTclWord("/virtual/my file.v"), "{/virtual/my file.v}");
  assert.equal(quoteTclWord("/virtual/a$b.v"), "{/virtual/a$b.v}");
  assert.equal(quoteTclWord("/virtual/a[b].v"), "{/virtual/a[b].v}");
  assert.equal(quoteTclWord('/virtual/a"b.v'), '{/virtual/a"b.v}');
  assert.equal(quoteTclWord("/virtual/a{b}.v"), '"/virtual/a{b}.v"');
  assert.equal(quoteTclWord("/virtual/a\\b.v"), '"/virtual/a\\\\b.v"');

  const hostile = `/virtual/blinky/rtl/a"$[exec rm -rf /]{}.v`;
  const plan = planFor([], { addFileSet: "sources_1", addFiles: [hostile] });
  assert.equal(plan.commands.length, 1);
  assert.equal(
    plan.commands[0].line,
    'add_files -fileset sources_1 -norecurse "/virtual/blinky/rtl/a\\"\\$\\[exec rm -rf /\\]{}.v"',
  );
});

test("emits additions in sorted order and is deterministic", () => {
  const options = {
    addFileSet: "sources_1",
    addFiles: [`${PROJECT}/rtl/z.v`, `${PROJECT}/rtl/a.v`, `${PROJECT}/rtl/m.v`],
  };
  const first = planFor([], options);
  const second = planFor([], options);

  assert.deepEqual(first.commands.map((command) => command.filePath), [
    `${PROJECT}/rtl/a.v`,
    `${PROJECT}/rtl/m.v`,
    `${PROJECT}/rtl/z.v`,
  ]);
  assert.deepEqual(first, second);
});

test("accepts a real audit report as input", () => {
  const audited = "/virtual/audited";
  const model = {
    projectDirectory: audited,
    xprPath: `${audited}/design.xpr`,
    top: "top",
    sources: [
      { path: `${audited}/rtl/top.v`, language: "verilog", fileSet: "sources_1" },
      { path: `${audited}/rtl/missing.v`, language: "verilog", fileSet: "sources_1" },
      { path: "/virtual/outside/shared.v", language: "verilog", fileSet: "sources_1" },
      { path: `${audited}/design.gen/wrapper.v`, language: "verilog", fileSet: "sources_1", generated: true },
    ],
  };
  const present = new Set([path.join(audited, "rtl", "top.v")]);
  const report = auditVivadoProject(model, {
    probe: {
      stat(candidate) {
        return present.has(candidate) ? "file" : "missing";
      },
      readDirectory() {
        return [];
      },
    },
    scanUntracked: false,
  });

  const plan = buildVivadoRepairTcl(report);
  assert.equal(plan.projectDirectory, path.resolve(audited));
  assert.equal(plan.xprPath, `${audited}/design.xpr`);
  assert.equal(plan.commands.length, 0);
  assert.ok(plan.blocked.some((item) => item.reason === "missing" && item.path === `${audited}/rtl/missing.v`));
  assert.ok(plan.blocked.some((item) => item.reason === "outside-root" && item.path === "/virtual/outside/shared.v"));
  assert.ok(plan.blocked.some((item) => item.reason === "generated" && item.path === `${audited}/design.gen/wrapper.v`));

  const withDiagnostics = buildVivadoRepairTcl({
    projectDirectory: audited,
    entries: [],
    diagnostics: [{ message: "parser warning" }],
  });
  assert.match(withDiagnostics.notes.join("\n"), /reported 1 diagnostic\(s\)/u);
});
