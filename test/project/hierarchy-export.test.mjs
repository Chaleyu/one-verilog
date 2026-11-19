import assert from "node:assert/strict";
import { test } from "node:test";

import {
  renderDot,
  renderHierarchyMarkdown,
  renderMermaid,
  renderPortTable,
} from "../../dist/project/HierarchyExport.js";

function span() {
  return {
    start: { offset: 0, byteOffset: 0, line: 0, column: 0 },
    end: { offset: 1, byteOffset: 1, line: 0, column: 1 },
  };
}

function node(key, label, state = "resolved", children = []) {
  return { key, label, state, children };
}

function port(name, overrides = {}) {
  return {
    name,
    nameSpan: span(),
    packedDimensions: [],
    unpackedDimensions: [],
    declarationText: name,
    declarationSpan: span(),
    inherited: false,
    ...overrides,
  };
}

function dimension(text) {
  return { ...span(), text, expressions: [] };
}

function declaration(id, name, kind, language, ports = [], filePath = `/root/${id}.sv`) {
  return {
    id,
    name,
    kind,
    language,
    filePath,
    nameSpan: span(),
    declarationSpan: span(),
    parameters: [],
    ports,
    instances: [],
    unresolved: [],
  };
}

function mermaidNodeLines(output) {
  return output.split("\n").filter((line) => /^  n\d+\["/.test(line));
}

function mermaidEdgeLines(output) {
  return output.split("\n").filter((line) => line.includes(" --> "));
}

function mermaidClassLines(output) {
  return output.split("\n").filter((line) => /^  class n\d+ /.test(line));
}

function dotNodeLines(output) {
  return output.split("\n").filter((line) => /^  n\d+ \[label="/.test(line));
}

function dotEdgeLines(output) {
  return output.split("\n").filter((line) => /^  n\d+ -> n\d+;/.test(line));
}

test("empty hierarchy renders an empty diagram and document without inventing nodes", () => {
  const mermaid = renderMermaid([]);
  assert.match(mermaid, /^flowchart TD\n/);
  assert.equal(mermaidNodeLines(mermaid).length, 0);
  assert.equal(mermaidEdgeLines(mermaid).length, 0);
  assert.equal(mermaidClassLines(mermaid).length, 0);
  assert.match(mermaid, /%% No hierarchy nodes were exported\./);
  assert.match(mermaid, /classDef resolved /);
  assert.match(mermaid, /classDef unresolved /);
  assert.match(mermaid, /classDef ambiguous /);
  assert.match(mermaid, /classDef cycle /);
  assert.doesNotMatch(mermaid, /\bn\d+\b/);

  const dot = renderDot([]);
  assert.match(dot, /^digraph hierarchy \{\n/);
  assert.equal(dotNodeLines(dot).length, 0);
  assert.equal(dotEdgeLines(dot).length, 0);
  assert.match(dot, /\/\/ No hierarchy nodes were exported\./);

  const markdown = renderHierarchyMarkdown([], []);
  assert.match(markdown, /^# Design Hierarchy\n/);
  assert.match(markdown, /\| Nodes \| 0 \|/);
  assert.match(markdown, /\| Resolved \| 0 \|/);
  assert.match(markdown, /\| Unresolved \| 0 \|/);
  assert.match(markdown, /\| Ambiguous \| 0 \|/);
  assert.match(markdown, /\| Cycle \| 0 \|/);
  assert.match(markdown, /## Hierarchy/);
  assert.match(markdown, /```mermaid/);
  assert.match(markdown, /No ports were found in the supplied declarations\./);
});

test("renders a nested hierarchy in deterministic pre-order with stable ids", () => {
  const tree = [
    node("declaration:top", "top", "resolved", [
      node("declaration:top/0:u_a", "u_a : child_a", "resolved", [
        node("declaration:top/0:u_a/0:u_leaf", "u_leaf : leaf"),
      ]),
      node("declaration:top/1:u_b", "u_b : child_b"),
    ]),
  ];

  const mermaid = renderMermaid(tree);
  assert.deepEqual(
    mermaidNodeLines(mermaid),
    [
      '  n0["top"]',
      '  n1["u_a : child_a"]',
      '  n2["u_leaf : leaf"]',
      '  n3["u_b : child_b"]',
    ],
  );
  assert.deepEqual(mermaidEdgeLines(mermaid), [
    "  n0 --> n1",
    "  n1 --> n2",
    "  n0 --> n3",
  ]);
  assert.deepEqual(mermaidClassLines(mermaid), [
    "  class n0 resolved",
    "  class n1 resolved",
    "  class n2 resolved",
    "  class n3 resolved",
  ]);

  const dot = renderDot(tree);
  assert.deepEqual(
    dotNodeLines(dot),
    [
      '  n0 [label="top"];',
      '  n1 [label="u_a : child_a"];',
      '  n2 [label="u_leaf : leaf"];',
      '  n3 [label="u_b : child_b"];',
    ],
  );
  assert.deepEqual(dotEdgeLines(dot), [
    "  n0 -> n1;",
    "  n1 -> n2;",
    "  n0 -> n3;",
  ]);

  // Ids come from traversal order, never from input keys.
  const otherKeys = [
    node('declaration:"top/[0]', "top", "resolved", [
      node("weird key one", "u_a : child_a", "resolved", [
        node("weird key two", "u_leaf : leaf"),
      ]),
      node("weird key three", "u_b : child_b"),
    ]),
  ];
  assert.equal(renderMermaid(otherKeys), mermaid);
  assert.equal(renderDot(otherKeys), dot);
});

test("maxDepth limits rendered levels and 0 renders everything", () => {
  const tree = [
    node("top", "top", "resolved", [
      node("a", "a", "resolved", [node("leaf", "leaf")]),
      node("b", "b"),
    ]),
  ];

  const rootsOnly = renderMermaid(tree, { maxDepth: 1 });
  assert.deepEqual(mermaidNodeLines(rootsOnly), ['  n0["top"]']);
  assert.equal(mermaidEdgeLines(rootsOnly).length, 0);

  const twoLevels = renderMermaid(tree, { maxDepth: 2 });
  assert.deepEqual(
    mermaidNodeLines(twoLevels).map((line) => line.match(/n\d+/)[0]),
    ["n0", "n1", "n2"],
  );
  assert.deepEqual(mermaidEdgeLines(twoLevels), ["  n0 --> n1", "  n0 --> n2"]);

  const unlimited = renderMermaid(tree);
  assert.equal(mermaidNodeLines(unlimited).length, 4);
  assert.equal(renderMermaid(tree, { maxDepth: 0 }), unlimited);
  assert.equal(renderMermaid(tree, { maxDepth: Number.POSITIVE_INFINITY }), unlimited);
  assert.equal(renderDot(tree, { maxDepth: 1 }), renderDot(tree, { maxDepth: 1 }));

  // Depth-limited summaries report what the diagram actually shows.
  const markdown = renderHierarchyMarkdown(tree, [], { maxDepth: 1 });
  assert.match(markdown, /\| Nodes \| 1 \|/);
  assert.match(markdown, /\| Resolved \| 1 \|/);
});

test("unresolved, ambiguous, and cycle nodes are annotated and never expanded", () => {
  const hidden = node("hidden", "must_not_render");
  const tree = [
    node("top", "top", "resolved", [
      node("u_missing", "u_missing : missing", "unresolved", [hidden]),
      node("u_amb", "u_amb : dup", "ambiguous", [hidden]),
      node("u_cycle", "u_cycle : top [cycle]", "cycle", [hidden]),
    ]),
  ];

  const mermaid = renderMermaid(tree);
  assert.deepEqual(
    mermaidNodeLines(mermaid).map((line) => line.match(/n\d+/)[0]),
    ["n0", "n1", "n2", "n3"],
  );
  assert.doesNotMatch(mermaid, /must_not_render/);
  assert.equal(mermaidEdgeLines(mermaid).length, 3);
  assert.deepEqual(mermaidClassLines(mermaid), [
    "  class n0 resolved",
    "  class n1 unresolved",
    "  class n2 ambiguous",
    "  class n3 cycle",
  ]);

  const dot = renderDot(tree);
  assert.equal(dotNodeLines(dot).length, 4);
  assert.doesNotMatch(dot, /must_not_render/);
  assert.match(dot, /n1 \[label="u_missing : missing", style="dashed", color="#c62828"/);
  assert.match(dot, /n2 \[label="u_amb : dup", style="dashed", color="#f9a825"/);
  assert.match(dot, /n3 \[label="u_cycle : top \[cycle\]", style="bold", color="#ad1457"/);
  assert.doesNotMatch(dot, /n0 \[label="top", style=/);

  const markdown = renderHierarchyMarkdown(tree, []);
  assert.match(markdown, /\| Nodes \| 4 \|/);
  assert.match(markdown, /\| Resolved \| 1 \|/);
  assert.match(markdown, /\| Unresolved \| 1 \|/);
  assert.match(markdown, /\| Ambiguous \| 1 \|/);
  assert.match(markdown, /\| Cycle \| 1 \|/);
  assert.doesNotMatch(markdown, /must_not_render/);
});

test("escapes Mermaid labels, comments, and titles", () => {
  const tree = [
    node("top", 'top "quoted" & <tag> #1\nsecond\tpart'),
  ];
  const mermaid = renderMermaid(tree);
  assert.match(
    mermaid,
    /^  n0\["top &quot;quoted&quot; &amp; &lt;tag&gt; &num;1 second part"\]$/m,
  );
  const labelLine = mermaidNodeLines(mermaid)[0];
  assert.equal(labelLine.split('"').length, 3);

  const titled = renderMermaid(tree, { title: "My\nDesign" });
  assert.match(titled, /%% title: My Design/);
});

test("escapes Graphviz DOT labels with quoted, brace, backslash, and newline text", () => {
  const tree = [node("top", 'a "q" {b} \\ slash\nline')];
  const dot = renderDot(tree);
  assert.ok(
    dot.includes('  n0 [label="a \\"q\\" {b} \\\\ slash\\nline"];'),
    dot,
  );
  assert.equal(dotNodeLines(dot).length, 1);

  const titled = renderDot(tree, { title: 'T "1"' });
  assert.ok(titled.includes('label="T \\"1\\""'));
});

test("port table lists module, direction, name, type/width, language, and source", () => {
  const top = declaration("top", "top", "module", "systemverilog", [
    port("clk", { direction: "input", typeText: "logic" }),
    port("data", {
      direction: "input",
      netType: "logic",
      packedDimensions: [dimension("[7:0]")],
    }),
    port("mem", {
      direction: "inout",
      netType: "logic",
      packedDimensions: [dimension("[3:0]")],
      unpackedDimensions: [dimension("[0:15]")],
    }),
    port("dout", { direction: "output", typeText: "logic [7:0]" }),
    port("io"),
  ], "/root/rtl/top.sv");
  const core = declaration("core", "core", "entity", "vhdl", [
    port("a", { direction: "input", typeText: "std_logic" }),
    port("nasty", { direction: "inout", typeText: "logic | wire" }),
  ], "/root/rtl/vhdl/core.vhd");

  const absolute = renderPortTable([top, core]);
  const lines = absolute.trimEnd().split("\n");
  assert.equal(
    lines[0],
    "| Module / Entity | Direction | Name | Type / Width | Language | Source |",
  );
  assert.equal(lines[1], "| --- | --- | --- | --- | --- | --- |");
  assert.ok(lines.includes("| top | input | clk | logic | systemverilog | /root/rtl/top.sv |"));
  assert.ok(lines.includes("| top | input | data | logic [7:0] | systemverilog | /root/rtl/top.sv |"));
  assert.ok(lines.includes("| top | inout | mem | logic [3:0] [0:15] | systemverilog | /root/rtl/top.sv |"));
  assert.ok(lines.includes("| top | output | dout | logic [7:0] | systemverilog | /root/rtl/top.sv |"));
  assert.ok(lines.includes("| top | — | io | — | systemverilog | /root/rtl/top.sv |"));
  assert.ok(lines.includes("| core | input | a | std_logic | vhdl | /root/rtl/vhdl/core.vhd |"));
  assert.ok(lines.includes("| core | inout | nasty | logic \\| wire | vhdl | /root/rtl/vhdl/core.vhd |"));

  const relative = renderPortTable([top, core], { root: "/root" });
  assert.ok(relative.includes("| top | input | clk | logic | systemverilog | rtl/top.sv |"));
  assert.ok(relative.includes("| core | input | a | std_logic | vhdl | rtl/vhdl/core.vhd |"));
  assert.equal(
    renderPortTable([top], { root: "/root", absolutePaths: true }),
    renderPortTable([top]),
  );

  const empty = renderPortTable([]);
  assert.deepEqual(empty.trimEnd().split("\n"), [
    "| Module / Entity | Direction | Name | Type / Width | Language | Source |",
    "| --- | --- | --- | --- | --- | --- |",
  ]);
});

test("hierarchy Markdown combines summary, Mermaid diagram, and ports", () => {
  const tree = [
    node("top", "top", "resolved", [
      node("child", "u_child : child"),
      node("unres", "u_missing : missing", "unresolved"),
      node("amb", "u_dup : dup", "ambiguous"),
    ]),
  ];
  const declarations = [
    declaration("top", "top", "module", "systemverilog", [
      port("clk", { direction: "input", typeText: "logic" }),
      port("dout", { direction: "output", typeText: "logic [7:0]" }),
    ], "/root/rtl/top.sv"),
  ];

  const markdown = renderHierarchyMarkdown(tree, declarations, {
    title: "  Static Top  ",
    root: "/root",
  });
  assert.match(markdown, /^# Static Top\n/);
  assert.match(markdown, /\| Nodes \| 4 \|/);
  assert.match(markdown, /\| Resolved \| 2 \|/);
  assert.match(markdown, /\| Unresolved \| 1 \|/);
  assert.match(markdown, /\| Ambiguous \| 1 \|/);
  assert.match(markdown, /\| Cycle \| 0 \|/);
  assert.match(markdown, /\| Declarations \| 1 \|/);
  assert.match(markdown, /\| Ports \| 2 \|/);
  assert.match(markdown, /## Hierarchy\n\n```mermaid\nflowchart TD/);
  assert.match(markdown, /class n3 ambiguous/);
  assert.match(markdown, /## Ports/);
  assert.ok(markdown.includes("| top | input | clk | logic | systemverilog | rtl/top.sv |"));
  assert.ok(markdown.includes("| top | output | dout | logic [7:0] | systemverilog | rtl/top.sv |"));

  const withoutPorts = renderHierarchyMarkdown(tree, declarations, {
    includePorts: false,
  });
  assert.doesNotMatch(withoutPorts, /## Ports/);
  assert.doesNotMatch(withoutPorts, /Module \/ Entity/);
  assert.match(withoutPorts, /\| Ports \| 2 \|/);
});

test("repeated rendering is byte-identical for the same snapshot", () => {
  const tree = [
    node("top", "top", "resolved", [
      node("a", "u_a : a", "unresolved"),
      node("b", "u_b : b", "ambiguous"),
      node("c", "u_c : c", "cycle"),
    ]),
  ];
  const declarations = [
    declaration("top", "top", "module", "verilog", [
      port("clk", { direction: "input", typeText: "wire" }),
    ], "/root/top.v"),
  ];
  const options = { title: "Determinism", maxDepth: 0, root: "/root" };

  assert.equal(renderMermaid(tree, options), renderMermaid(tree, options));
  assert.equal(renderDot(tree, options), renderDot(tree, options));
  assert.equal(renderPortTable(declarations, options), renderPortTable(declarations, options));
  assert.equal(
    renderHierarchyMarkdown(tree, declarations, options),
    renderHierarchyMarkdown(tree, declarations, options),
  );
});
