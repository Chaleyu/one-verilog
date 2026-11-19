import assert from "node:assert/strict";
import { test } from "node:test";

import {
  ImpactAnalysis,
  analyzeImpact,
} from "../../dist/project/ImpactAnalysis.js";

function declaration(
  id,
  name,
  kind,
  language,
  instances = [],
  filePath = `/root/rtl/${name}.sv`,
  extra = {},
) {
  return {
    id,
    name,
    kind,
    language,
    filePath,
    instances,
    ...extra,
  };
}

function instance(name, typeName) {
  return { name, typeName };
}

function chainIds(affected) {
  return affected.chain.map((entry) => entry.declarationId);
}

function affectedIds(affected) {
  return affected.map((entry) => entry.declarationId);
}

test("builds forward instance edges, reverse dependents, roots, and affected testbenches", () => {
  const analysis = analyzeImpact([
    declaration("tb_top", "tb_top", "module", "systemverilog", [
      instance("u_top", "top"),
    ], "/root/tb/tb_top.sv"),
    declaration("top", "top", "module", "systemverilog", [
      instance("u_leaf", "leaf"),
    ]),
    declaration("leaf", "leaf", "module", "verilog", [], "/root/rtl/leaf.v"),
  ]);

  assert.deepEqual(
    analysis.edges.map((edge) => [
      edge.parentDeclarationId,
      edge.instanceName,
      edge.typeName,
      edge.outcome,
      edge.childDeclarationId,
    ]),
    [
      ["tb_top", "u_top", "top", "resolved", "top"],
      ["top", "u_leaf", "leaf", "resolved", "leaf"],
    ],
  );
  assert.deepEqual(analysis.dependentsOf("top"), ["tb_top"]);
  assert.deepEqual(analysis.dependentsOf("leaf"), ["top"]);
  assert.deepEqual(analysis.dependentsOf("tb_top"), []);
  assert.deepEqual(analysis.roots.map((node) => node.declarationId), ["tb_top"]);
  assert.deepEqual(
    analysis.testbenches.map((node) => node.declarationId),
    ["tb_top"],
  );

  const affected = analysis.affectedTestbenches({ declarationId: "leaf" });
  assert.deepEqual(affectedIds(affected), ["tb_top"]);
  assert.equal(affected[0].name, "tb_top");
  assert.equal(affected[0].filePath, "/root/tb/tb_top.sv");
  assert.equal(affected[0].root, true);
  assert.deepEqual(affected[0].testbenchReasons, ["name", "path"]);
  assert.deepEqual(chainIds(affected[0]), ["tb_top", "top", "leaf"]);
  assert.equal(affected[0].chainText, "tb_top -> top -> leaf");

  assert.deepEqual(
    chainIds(analysis.affectedTestbenchesByDeclaration("top")[0]),
    ["tb_top", "top"],
  );
  // A testbench change is itself an affected testbench, so the command can run it.
  assert.deepEqual(
    chainIds(analysis.affectedTestbenchesByDeclaration("tb_top")[0]),
    ["tb_top"],
  );
});

test("keeps unresolved and ambiguous edges out of resolved dependents", () => {
  const analysis = ImpactAnalysis.build([
    declaration("tb_top", "tb_top", "module", "systemverilog", [
      instance("u_top", "top"),
    ], "/root/tb/tb_top.sv"),
    declaration("top", "top", "module", "systemverilog", [
      instance("u_missing", "missing"),
      instance("u_dup", "dup"),
      instance("u_no_type", ""),
      instance("u_leaf", "leaf"),
    ]),
    declaration("dup_a", "dup", "module", "verilog", [], "/root/rtl/dup_a.sv"),
    declaration("dup_b", "dup", "module", "verilog", [], "/root/rtl/dup_b.sv"),
    declaration("leaf", "leaf", "module", "verilog", [], "/root/rtl/leaf.sv"),
  ]);

  const edges = new Map(analysis.edges.map((edge) => [
    `${edge.parentDeclarationId}:${edge.instanceName}`,
    edge,
  ]));
  const missing = edges.get("top:u_missing");
  assert.equal(missing.outcome, "unresolved");
  assert.equal(missing.childDeclarationId, undefined);
  assert.equal(missing.candidateDeclarationIds, undefined);
  assert.match(missing.detail, /No module\/interface declaration named missing/);

  const noType = edges.get("top:u_no_type");
  assert.equal(noType.outcome, "unresolved");
  assert.match(noType.detail, /does not expose an explicit instance type/);

  const ambiguous = edges.get("top:u_dup");
  assert.equal(ambiguous.outcome, "ambiguous");
  assert.equal(ambiguous.childDeclarationId, undefined);
  assert.deepEqual(ambiguous.candidateDeclarationIds, ["dup_a", "dup_b"]);
  assert.match(ambiguous.detail, /2 candidate declarations/);

  // Neither ambiguous candidate becomes a resolved child of `top`.
  assert.deepEqual(analysis.dependentsOf("dup_a"), []);
  assert.deepEqual(analysis.dependentsOf("dup_b"), []);
  assert.deepEqual(analysis.affectedTestbenchesByDeclaration("dup_a"), []);
  assert.deepEqual(analysis.affectedTestbenchesByDeclaration("dup_b"), []);

  // A resolved sibling edge still contributes, even next to unresolved ones.
  assert.deepEqual(analysis.dependentsOf("leaf"), ["top"]);
  assert.deepEqual(
    affectedIds(analysis.affectedTestbenchesByDeclaration("leaf")),
    ["tb_top"],
  );

  // Ambiguous candidates are not confidently top-level, so they are not roots.
  assert.deepEqual(analysis.roots.map((node) => node.declarationId), ["tb_top"]);
});

test("orders duplicate-name candidates deterministically regardless of input order", () => {
  const top = declaration("top", "top", "module", "systemverilog", [
    instance("u_dup", "dup"),
  ]);
  const dupA = declaration("dup_a", "dup", "module", "verilog", [], "/root/rtl/dup_a.sv");
  const dupB = declaration("dup_b", "dup", "module", "verilog", [], "/root/rtl/dup_b.sv");

  const forward = ImpactAnalysis.build([top, dupA, dupB]);
  const reversed = ImpactAnalysis.build([dupB, top, dupA]);

  assert.deepEqual(forward.edges, reversed.edges);
  assert.deepEqual(forward.nodes, reversed.nodes);
  assert.deepEqual(forward.roots, reversed.roots);
  assert.equal(forward.edges.length, 1);
  assert.deepEqual(
    forward.edges[0].candidateDeclarationIds,
    ["dup_a", "dup_b"],
  );
});

test("traverses reverse edges safely through cycles", () => {
  const analysis = ImpactAnalysis.build([
    declaration("tb_a", "tb_a", "module", "systemverilog", [
      instance("u_a", "a"),
    ], "/root/tb/tb_a.sv"),
    declaration("a", "a", "module", "systemverilog", [
      instance("u_b", "b"),
    ]),
    declaration("b", "b", "module", "systemverilog", [
      instance("u_a", "a"),
      instance("u_self", "b"),
    ]),
  ]);

  assert.deepEqual(analysis.dependentsOf("a"), ["b", "tb_a"]);
  assert.deepEqual(analysis.dependentsOf("b"), ["a", "b"]);
  assert.deepEqual(analysis.roots.map((node) => node.declarationId), ["tb_a"]);
  assert.deepEqual(
    chainIds(analysis.affectedTestbenchesByDeclaration("a")[0]),
    ["tb_a", "a"],
  );
  assert.deepEqual(
    chainIds(analysis.affectedTestbenchesByDeclaration("b")[0]),
    ["tb_a", "a", "b"],
  );
});

test("maps a changed file to affected testbenches with dedupe", () => {
  const analysis = ImpactAnalysis.build([
    declaration("leaf_one", "leaf_one", "module", "verilog", [], "/root/rtl/leaf.sv"),
    declaration("leaf_two", "leaf_two", "module", "verilog", [], "/root/rtl/leaf.sv"),
    declaration("top", "top", "module", "systemverilog", [
      instance("u_one", "leaf_one"),
      instance("u_two", "leaf_two"),
    ]),
    declaration("tb_top", "tb_top", "module", "systemverilog", [
      instance("u_top", "top"),
    ], "/root/tb/tb_top.sv"),
  ]);

  assert.deepEqual(
    analysis.declarationsInFile("/root/rtl/leaf.sv").map((node) => node.declarationId),
    ["leaf_one", "leaf_two"],
  );

  const affected = analysis.affectedTestbenches({ filePath: "/root/rtl/leaf.sv" });
  // Both changed declarations reach the same testbench; one shortest chain wins.
  assert.deepEqual(affectedIds(affected), ["tb_top"]);
  assert.deepEqual(chainIds(affected[0]), ["tb_top", "top", "leaf_one"]);

  assert.deepEqual(
    chainIds(analysis.affectedTestbenchesByFile("/root/rtl/top.sv")[0]),
    ["tb_top", "top"],
  );
  assert.deepEqual(analysis.affectedTestbenches({ filePath: "/root/rtl/unknown.sv" }), []);
});

test("detects roots and testbenches with conservative name and path heuristics", () => {
  const analysis = ImpactAnalysis.build([
    declaration("tb_uart", "tb_uart", "module", "systemverilog", [], "/root/rtl/tb_uart.sv"),
    declaration("test_dma", "test_dma", "module", "systemverilog", [], "/root/rtl/test_dma.sv"),
    declaration("memory_test", "memory_test", "module", "systemverilog", [], "/root/rtl/mem_check.sv"),
    declaration("soc_tb", "soc_tb", "module", "systemverilog", [], "/root/rtl/soc_tb.sv"),
    declaration("foo_testbench", "foo_testbench", "module", "systemverilog", [], "/root/rtl/foo_testbench.sv"),
    declaration("top", "top", "module", "systemverilog", [], "/root/testbench/top.sv"),
    declaration("stimulus", "stimulus", "module", "verilog", [], "/root/tb/stimulus.sv"),
    declaration("helper", "helper", "module", "verilog", [], "/root/rtl/helper.sv"),
    declaration("test", "test", "module", "verilog", [], "/root/rtl/test.sv"),
  ]);

  assert.deepEqual(
    analysis.testbenches.map((node) => node.declarationId),
    [
      "foo_testbench",
      "memory_test",
      "soc_tb",
      "stimulus",
      "tb_uart",
      "test_dma",
      "top",
    ],
  );
  const byId = new Map(analysis.nodes.map((node) => [node.declarationId, node]));
  assert.deepEqual(byId.get("tb_uart").testbenchReasons, ["name", "path"]);
  assert.deepEqual(byId.get("memory_test").testbenchReasons, ["name"]);
  assert.deepEqual(byId.get("foo_testbench").testbenchReasons, ["name", "path"]);
  assert.deepEqual(byId.get("top").testbenchReasons, ["path"]);
  assert.deepEqual(byId.get("stimulus").testbenchReasons, ["path"]);
  // A bare `test` module and a helper in a normal source directory are not testbenches.
  assert.equal(byId.get("test").testbench, false);
  assert.equal(byId.get("helper").testbench, false);
  // With no instance edges every module/entity declaration is a root.
  assert.equal(analysis.roots.length, 9);
  assert.deepEqual(analysis.roots.map((node) => node.declarationId), analysis.nodes
    .filter((node) => node.kind === "module" || node.kind === "entity")
    .map((node) => node.declarationId));
});

test("reports no affected testbenches for designs without testbenches", () => {
  const analysis = ImpactAnalysis.build([
    declaration("top", "top", "module", "systemverilog", [
      instance("u_leaf", "leaf"),
    ]),
    declaration("leaf", "leaf", "module", "verilog", [], "/root/rtl/leaf.v"),
  ]);

  assert.deepEqual(analysis.testbenches, []);
  assert.deepEqual(analysis.affectedTestbenchesByDeclaration("leaf"), []);
  assert.deepEqual(analysis.roots.map((node) => node.declarationId), ["top"]);

  const empty = ImpactAnalysis.build([]);
  assert.deepEqual(empty.nodes, []);
  assert.deepEqual(empty.edges, []);
  assert.deepEqual(empty.roots, []);
  assert.deepEqual(empty.testbenches, []);
  assert.deepEqual(empty.dependentsOf("anything"), []);
  assert.deepEqual(empty.affectedTestbenches({ declarationId: "anything" }), []);
  assert.deepEqual(empty.affectedTestbenches({ filePath: "/root/none.v" }), []);
  assert.deepEqual(
    analysis.affectedTestbenches({ declarationId: "not_indexed" }),
    [],
  );
});

test("links VHDL architectures to their entity for testbench chains", () => {
  const analysis = ImpactAnalysis.build([
    declaration("entity_leaf", "leaf", "entity", "vhdl", [], "/root/rtl/leaf.vhd"),
    declaration(
      "arch_leaf",
      "behavioral",
      "architecture",
      "vhdl",
      [],
      "/root/rtl/leaf.vhd",
      { entityName: "leaf" },
    ),
    declaration("entity_dut", "dut", "entity", "vhdl", [], "/root/rtl/dut.vhd"),
    declaration(
      "arch_dut",
      "rtl",
      "architecture",
      "vhdl",
      [instance("u_leaf", "leaf")],
      "/root/rtl/dut.vhd",
      { entityName: "dut" },
    ),
    declaration("entity_tb", "tb_dut", "entity", "vhdl", [], "/root/tb/tb_dut.vhd"),
    declaration(
      "arch_tb",
      "sim",
      "architecture",
      "vhdl",
      [instance("u_dut", "dut")],
      "/root/tb/tb_dut.vhd",
      { entityName: "tb_dut" },
    ),
  ]);

  // Instantiation binds to the VHDL entity, not to an architecture.
  assert.deepEqual(analysis.dependentsOf("entity_leaf"), ["arch_dut"]);
  assert.deepEqual(analysis.dependentsOf("entity_dut"), ["arch_tb"]);
  assert.deepEqual(analysis.testbenches.map((node) => node.declarationId), ["entity_tb"]);
  assert.deepEqual(analysis.roots.map((node) => node.declarationId), ["entity_tb"]);

  const affected = analysis.affectedTestbenchesByDeclaration("entity_leaf");
  assert.deepEqual(affectedIds(affected), ["entity_tb"]);
  assert.deepEqual(
    chainIds(affected[0]),
    ["entity_tb", "arch_tb", "entity_dut", "arch_dut", "entity_leaf"],
  );
  assert.equal(affected[0].chainText, "tb_dut -> sim -> dut -> rtl -> leaf");

  // An architecture change maps to its owning entity, with the architecture at
  // the end of the chain so callers can see the actual changed declaration.
  const architectureAffected = analysis.affectedTestbenchesByDeclaration("arch_leaf");
  assert.deepEqual(affectedIds(architectureAffected), ["entity_tb"]);
  assert.deepEqual(
    chainIds(architectureAffected[0]),
    [
      "entity_tb",
      "arch_tb",
      "entity_dut",
      "arch_dut",
      "entity_leaf",
      "arch_leaf",
    ],
  );
  assert.equal(
    architectureAffected[0].chainText,
    "tb_dut -> sim -> dut -> rtl -> leaf -> behavioral",
  );
});
