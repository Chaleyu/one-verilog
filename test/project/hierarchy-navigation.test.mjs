import assert from "node:assert/strict";
import { test } from "node:test";

import {
  buildHierarchyNavigation,
  childTargets,
  cycleTarget,
  findCurrentDeclaration,
  parentTargets,
} from "../../dist/project/HierarchyNavigation.js";

function location(offset, line, column) {
  return { offset, line, column };
}

function span(start, end, line, column) {
  return {
    start: location(start, line, column),
    end: location(end, line, column + (end - start)),
  };
}

/** Build a declaration whose nameSpan lands on the real `name` text. */
function declaration({
  id,
  name,
  text,
  filePath,
  kind = "module",
  language = "systemverilog",
  instances = [],
  entityName,
  libraryNames,
}) {
  const nameOffset = text.indexOf(name);
  assert.notEqual(nameOffset, -1, `fixture text must contain ${name}`);
  const prefix = text.slice(0, nameOffset);
  const line = prefix.split("\n").length - 1;
  const column = nameOffset - (prefix.lastIndexOf("\n") + 1);
  return {
    id,
    name,
    kind,
    language,
    filePath,
    nameSpan: span(nameOffset, nameOffset + name.length, line, column),
    declarationSpan: span(0, text.length, 0, 0),
    instances,
    ...(entityName === undefined ? {} : { entityName }),
    ...(libraryNames === undefined ? {} : { libraryNames }),
  };
}

/** Build an instance whose nameSpan lands on the real `name` text. */
function instance({ name, typeName, text, library }) {
  const nameOffset = text.indexOf(name);
  assert.notEqual(nameOffset, -1, `fixture text must contain ${name}`);
  const prefix = text.slice(0, nameOffset);
  const line = prefix.split("\n").length - 1;
  const column = nameOffset - (prefix.lastIndexOf("\n") + 1);
  return {
    name,
    typeName,
    nameSpan: span(nameOffset, nameOffset + name.length, line, column),
    ...(library === undefined ? {} : { library }),
  };
}

const topText = "module top;\n  mid u_mid();\nendmodule\n";
const midText = "module mid;\n  leaf u_leaf();\nendmodule\n";
const leafText = "module leaf;\nendmodule\n";

function design() {
  const top = declaration({
    id: "top",
    name: "top",
    filePath: "/root/src/top.sv",
    text: topText,
    instances: [instance({ name: "u_mid", typeName: "mid", text: topText })],
  });
  const mid = declaration({
    id: "mid",
    name: "mid",
    filePath: "/root/src/mid.sv",
    text: midText,
    instances: [instance({ name: "u_leaf", typeName: "leaf", text: midText })],
  });
  const leaf = declaration({ id: "leaf", name: "leaf", filePath: "/root/src/leaf.sv", text: leafText });
  return { top, mid, leaf, declarations: [top, mid, leaf] };
}

test("parent and child targets resolve across files with declaration and instance positions", () => {
  const { top, mid, leaf, declarations } = design();

  const parents = parentTargets(declarations, mid);
  assert.equal(parents.length, 1);
  assert.equal(parents[0].direction, "parent");
  assert.equal(parents[0].declarationId, "top");
  assert.equal(parents[0].declarationName, "top");
  assert.equal(parents[0].filePath, "/root/src/top.sv");
  assert.equal(parents[0].line, 0);
  assert.equal(parents[0].column, 7);
  assert.equal(parents[0].instanceName, "u_mid");
  assert.equal(parents[0].typeName, "mid");
  assert.equal(parents[0].instanceFilePath, "/root/src/top.sv");
  assert.equal(parents[0].instanceLine, 1);
  assert.equal(parents[0].instanceColumn, 6);
  assert.equal(parents[0].outcome, "resolved");

  const children = childTargets(declarations, mid);
  assert.equal(children.length, 1);
  assert.equal(children[0].direction, "child");
  assert.equal(children[0].declarationId, "leaf");
  assert.equal(children[0].declarationName, "leaf");
  assert.equal(children[0].filePath, "/root/src/leaf.sv");
  assert.equal(children[0].line, 0);
  assert.equal(children[0].column, 7);
  assert.equal(children[0].instanceName, "u_leaf");
  assert.equal(children[0].instanceFilePath, "/root/src/mid.sv");
  assert.equal(children[0].instanceLine, 1);
  assert.equal(children[0].instanceColumn, 7);

  assert.deepEqual(parentTargets(declarations, top), []);
  assert.deepEqual(childTargets(declarations, leaf), []);

  const index = buildHierarchyNavigation(declarations);
  assert.equal(index.declarationById("mid"), mid);
  assert.equal(index.parentTargets(mid)[0].declarationId, "top");
  assert.equal(index.childTargets(mid)[0].declarationId, "leaf");
});

test("findCurrentDeclaration resolves cursors anywhere in a declaration body and name", () => {
  const { declarations } = design();

  assert.equal(findCurrentDeclaration(declarations, "/root/src/top.sv", 0)?.id, "top");
  assert.equal(findCurrentDeclaration(declarations, "/root/src/top.sv", topText.indexOf("top"))?.id, "top");
  assert.equal(findCurrentDeclaration(declarations, "/root/src/top.sv", topText.indexOf("u_mid"))?.id, "top");
  assert.equal(findCurrentDeclaration(declarations, "/root/src/mid.sv", midText.indexOf("u_leaf"))?.id, "mid");
  assert.equal(findCurrentDeclaration(declarations, "/root/src/mid.sv", midText.indexOf("leaf"))?.id, "mid");
  assert.equal(findCurrentDeclaration(declarations, "/root/src/missing.sv", 1), undefined);
  assert.equal(findCurrentDeclaration(declarations, "/root/src/top.sv", topText.length + 1), undefined);
  assert.equal(findCurrentDeclaration(declarations, "/root/src/top.sv", -1), undefined);
  assert.equal(
    buildHierarchyNavigation(declarations).declarationAt("/root/src/top.sv", topText.indexOf("u_mid"))?.id,
    "top",
  );
});

test("duplicate declarations and multiple parent instances stay deterministic", () => {
  const leafA = declaration({
    id: "leaf-a",
    name: "leaf",
    filePath: "/root/a/leaf.sv",
    text: leafText,
  });
  const leafB = declaration({
    id: "leaf-b",
    name: "leaf",
    filePath: "/root/b/leaf.sv",
    text: leafText,
  });
  const holderText = "module holder;\n  leaf u_leaf();\nendmodule\n";
  const holder = declaration({
    id: "holder",
    name: "holder",
    filePath: "/root/src/holder.sv",
    text: holderText,
    instances: [instance({ name: "u_leaf", typeName: "leaf", text: holderText })],
  });

  const childrenA = childTargets([holder, leafB, leafA], holder);
  const childrenB = childTargets([leafA, holder, leafB], holder);
  assert.deepEqual(childrenA.map((target) => target.declarationId), ["leaf-a", "leaf-b"]);
  assert.deepEqual(childrenA, childrenB);
  assert.ok(childrenA.every((target) => target.outcome === "ambiguous"));

  const parentAText = "module parent_a;\n  mid u_mid();\nendmodule\n";
  const parentBText = "module parent_b;\n  mid u_mid();\nendmodule\n";
  const parentA = declaration({
    id: "parent-a",
    name: "parent_a",
    filePath: "/root/a/parent_a.sv",
    text: parentAText,
    instances: [instance({ name: "u_mid", typeName: "mid", text: parentAText })],
  });
  const parentB = declaration({
    id: "parent-b",
    name: "parent_b",
    filePath: "/root/b/parent_b.sv",
    text: parentBText,
    instances: [instance({ name: "u_mid", typeName: "mid", text: parentBText })],
  });
  const mid = declaration({
    id: "mid",
    name: "mid",
    filePath: "/root/src/mid.sv",
    text: midText,
    instances: [instance({ name: "u_leaf", typeName: "leaf", text: midText })],
  });

  const parentsA = parentTargets([parentB, mid, parentA], mid);
  const parentsB = parentTargets([parentA, parentB, mid], mid);
  assert.deepEqual(parentsA.map((target) => target.declarationId), ["parent-a", "parent-b"]);
  assert.deepEqual(parentsA, parentsB);
  assert.ok(parentsA.every((target) => target.outcome === "resolved"));
  assert.ok(parentsA.every((target) => target.instanceName === "u_mid"));

  const twiceText = "module twice;\n  mid u_one();\n  mid u_two();\nendmodule\n";
  const twice = declaration({
    id: "twice",
    name: "twice",
    filePath: "/root/src/twice.sv",
    text: twiceText,
    instances: [
      instance({ name: "u_one", typeName: "mid", text: twiceText }),
      instance({ name: "u_two", typeName: "mid", text: twiceText }),
    ],
  });
  const twiceParents = parentTargets([twice, mid], mid);
  assert.deepEqual(
    twiceParents.map((target) => [target.instanceName, target.instanceLine]),
    [["u_one", 1], ["u_two", 2]],
  );
});

test("unresolved instances and empty type names produce no child target", () => {
  const ghostTopText = "module top;\n  ghost u_ghost();\nendmodule\n";
  const top = declaration({
    id: "top",
    name: "top",
    filePath: "/root/src/top.sv",
    text: ghostTopText,
    instances: [instance({ name: "u_ghost", typeName: "ghost", text: ghostTopText })],
  });
  const unknownText = "module unknown;\n  ghost u_ghost();\nendmodule\n";
  const unknown = declaration({
    id: "unknown",
    name: "unknown",
    filePath: "/root/src/unknown.sv",
    text: unknownText,
    instances: [instance({ name: "u_ghost", typeName: "ghost", text: unknownText })],
  });
  const leaf = declaration({ id: "leaf", name: "leaf", filePath: "/root/src/leaf.sv", text: leafText });

  assert.deepEqual(childTargets([top], top), []);
  assert.deepEqual(childTargets([unknown], unknown), []);
  assert.deepEqual(parentTargets([top, unknown, leaf], leaf), []);
  assert.deepEqual(parentTargets([top], leaf), []);

  const emptyTypeText = "module empty;\n  u_empty u_empty();\nendmodule\n";
  const empty = declaration({
    id: "empty",
    name: "empty",
    filePath: "/root/src/empty.sv",
    text: emptyTypeText,
    instances: [instance({ name: "u_empty", typeName: "", text: emptyTypeText })],
  });
  assert.deepEqual(childTargets([empty], empty), []);
});

test("cycles are suppressed by default and reported deterministically by cycleTarget", () => {
  const aText = "module a;\n  b u_b();\nendmodule\n";
  const bText = "module b;\n  a u_a();\nendmodule\n";
  const a = declaration({
    id: "a",
    name: "a",
    filePath: "/root/src/a.sv",
    text: aText,
    instances: [instance({ name: "u_b", typeName: "b", text: aText })],
  });
  const b = declaration({
    id: "b",
    name: "b",
    filePath: "/root/src/b.sv",
    text: bText,
    instances: [instance({ name: "u_a", typeName: "a", text: bText })],
  });

  assert.deepEqual(childTargets([a, b], a).map((target) => target.declarationId), ["b"]);
  assert.deepEqual(parentTargets([a, b], a).map((target) => target.declarationId), ["b"]);

  // Navigating a -> b -> a must stop at the visited declaration.
  assert.deepEqual(childTargets([a, b], a, { visited: ["b"] }), []);
  assert.deepEqual(parentTargets([a, b], b, { visited: ["a"] }), []);
  assert.equal(cycleTarget([a, b], b, "parent", { visited: ["a"] })?.declarationId, "a");
  assert.equal(cycleTarget([a, b], b, "child", { visited: ["a"] })?.declarationId, "a");

  // Without a visited path the target itself proves the cycle: a -> b -> a.
  const cycleStep = cycleTarget([a, b], a, "child");
  assert.equal(cycleStep?.declarationId, "b");
  assert.equal(cycleStep?.declarationName, "b");
  assert.equal(cycleStep?.filePath, "/root/src/b.sv");
  assert.equal(cycleStep?.line, 0);
  assert.equal(cycleStep?.column, 7);
  assert.equal(cycleStep?.instanceName, "u_b");
  assert.equal(cycleTarget([a, b], b, "child")?.declarationId, "a");
  assert.equal(cycleTarget([a, b], a, "parent")?.declarationId, "b");
  assert.equal(cycleTarget([a, b], b, "parent")?.declarationId, "a");

  // A finite chain has no cycle, even though it has children and parents.
  const chainMidText = "module chain_mid;\n  chain_leaf u_leaf();\nendmodule\n";
  const chainMid = declaration({
    id: "chain-mid",
    name: "chain_mid",
    filePath: "/root/src/chain_mid.sv",
    text: chainMidText,
    instances: [instance({ name: "u_leaf", typeName: "chain_leaf", text: chainMidText })],
  });
  const chainTopText = "module chain_top;\n  chain_mid u_mid();\nendmodule\n";
  const chainTop = declaration({
    id: "chain-top",
    name: "chain_top",
    filePath: "/root/src/chain_top.sv",
    text: chainTopText,
    instances: [instance({ name: "u_mid", typeName: "chain_mid", text: chainTopText })],
  });
  const chainLeaf = declaration({
    id: "chain-leaf",
    name: "chain_leaf",
    filePath: "/root/src/chain_leaf.sv",
    text: "module chain_leaf;\nendmodule\n",
  });
  assert.equal(cycleTarget([chainTop, chainMid, chainLeaf], chainTop, "child"), undefined);
  assert.equal(cycleTarget([chainTop, chainMid, chainLeaf], chainLeaf, "parent"), undefined);

  // A three-node cycle yields the deterministic next step in each direction.
  const ringTexts = {
    x: "module x;\n  y u_y();\nendmodule\n",
    y: "module y;\n  z u_z();\nendmodule\n",
    z: "module z;\n  x u_x();\nendmodule\n",
  };
  const ringNext = { x: "y", y: "z", z: "x" };
  const ringInstances = { x: "u_y", y: "u_z", z: "u_x" };
  const ring = Object.entries(ringTexts).map(([name, text]) => declaration({
    id: `ring-${name}`,
    name,
    filePath: `/root/src/${name}.sv`,
    text,
    instances: [
      instance({ name: ringInstances[name], typeName: ringNext[name], text }),
    ],
  }));
  const [ringX, ringY, ringZ] = ring;
  assert.equal(cycleTarget(ring, ringX, "child")?.declarationId, "ring-y");
  assert.equal(cycleTarget(ring, ringY, "child")?.declarationId, "ring-z");
  assert.equal(cycleTarget(ring, ringZ, "child")?.declarationId, "ring-x");
  assert.equal(cycleTarget(ring, ringX, "parent")?.declarationId, "ring-z");
  assert.equal(cycleTarget(ring, ringY, "parent")?.declarationId, "ring-x");

  const loopText = "module loop;\n  loop u_loop();\nendmodule\n";
  const loop = declaration({
    id: "loop",
    name: "loop",
    filePath: "/root/src/loop.sv",
    text: loopText,
    instances: [instance({ name: "u_loop", typeName: "loop", text: loopText })],
  });
  assert.deepEqual(childTargets([loop], loop), []);
  assert.deepEqual(parentTargets([loop], loop), []);
  assert.equal(cycleTarget([loop], loop, "child")?.declarationId, "loop");
  assert.equal(cycleTarget([loop], loop, "child")?.instanceName, "u_loop");
  assert.equal(cycleTarget([loop], loop, "parent")?.declarationId, "loop");
  assert.equal(parentTargets([loop], loop, { includeCycles: true }).length, 1);
  assert.equal(childTargets([loop], loop, { includeCycles: true }).length, 1);
});

test("VHDL entities match case-insensitively and architectures can be parents", () => {
  const entityText = "entity counter is\nend entity counter;\n";
  const architectureText = [
    "architecture rtl of counter is",
    "begin",
    "  COUNTER u0: entity work.counter;",
    "end architecture rtl;",
  ].join("\n");
  const entity = declaration({
    id: "counter",
    name: "counter",
    kind: "entity",
    language: "vhdl",
    filePath: "/root/counter.vhd",
    text: entityText,
  });
  const architecture = declaration({
    id: "rtl",
    name: "rtl",
    kind: "architecture",
    language: "vhdl",
    filePath: "/root/counter.vhd",
    text: architectureText,
    entityName: "counter",
    instances: [instance({ name: "u0", typeName: "COUNTER", text: architectureText, library: "work" })],
  });

  const children = childTargets([entity, architecture], architecture);
  assert.equal(children.length, 1);
  assert.equal(children[0].declarationId, "counter");
  assert.equal(children[0].declarationName, "counter");
  assert.equal(children[0].typeName, "COUNTER");

  const parents = parentTargets([entity, architecture], entity);
  assert.equal(parents.length, 1);
  assert.equal(parents[0].declarationId, "rtl");
  assert.equal(parents[0].declarationKind, "architecture");
  assert.equal(parents[0].instanceName, "u0");
});
