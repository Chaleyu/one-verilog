import assert from "node:assert/strict";
import { test } from "node:test";

import { parseNavigationSource } from "../../dist/navigation/NavigationIndex.js";
import { planRename } from "../../dist/refactor/RenamePlanner.js";

const parse = (text, uri = "file:///project/top.sv", language = "systemverilog") =>
  parseNavigationSource(uri, text, language);

const fileEdits = (preview, uri) => preview.files.find((file) => file.uri === uri)?.edits ?? [];

const apply = (source, edits) => {
  let result = "";
  let cursor = 0;
  for (const edit of [...edits].sort((left, right) => left.start - right.start)) {
    assert.ok(edit.start >= cursor, `overlapping edit at ${edit.start}`);
    result += source.text.slice(cursor, edit.start) + edit.newText;
    cursor = edit.end;
  }
  return result + source.text.slice(cursor);
};

const expectOk = (plan) => {
  assert.equal(plan.ok, true, plan.ok ? "" : plan.refusal.message);
  return plan.preview;
};

const expectRefusal = (plan) => {
  assert.equal(plan.ok, false);
  assert.equal("preview" in plan, false);
  return plan.refusal;
};

test("renames a module definition and its instance type references across files", () => {
  const child = parse("module child(input logic clk); endmodule", "file:///project/child.sv");
  const top = parse(
    "module top; child u_child(.clk(clock)); assign out = u_child.clk; endmodule",
    "file:///project/top.sv",
  );
  const preview = expectOk(planRename({
    sources: [top, child],
    target: { uri: child.uri, name: "child" },
    newName: "gate",
  }));
  assert.equal(preview.fileCount, 2);
  assert.equal(preview.editCount, 2);
  assert.equal(preview.declarationCount, 1);
  assert.equal(preview.referenceCount, 1);
  assert.equal(preview.summary, 'Rename "child" to "gate": 2 edits in 2 files (1 declaration, 1 reference).');
  assert.deepEqual(preview.files.map((file) => file.uri), [child.uri, top.uri]);
  assert.deepEqual(fileEdits(preview, child.uri).map((edit) => edit.kind), ["declaration"]);
  assert.deepEqual(fileEdits(preview, top.uri).map((edit) => edit.kind), ["reference"]);
  assert.equal(apply(child, fileEdits(preview, child.uri)), "module gate(input logic clk); endmodule");
  assert.equal(
    apply(top, fileEdits(preview, top.uri)),
    "module top; gate u_child(.clk(clock)); assign out = u_child.clk; endmodule",
  );
  // Deterministic preview: input order must not change any edit or count.
  assert.deepEqual(
    planRename({ sources: [child, top], target: { uri: child.uri, name: "child" }, newName: "gate" }),
    planRename({ sources: [top, child], target: { uri: child.uri, name: "child" }, newName: "gate" }),
  );
});

test("renames a port declaration, named connections and member accesses", () => {
  const child = parse("module child(input logic clk); endmodule", "file:///project/child.sv");
  const top = parse(
    "module top; logic clock; child u_child(.clk(clock)); assign out = u_child.clk; endmodule",
    "file:///project/top.sv",
  );
  const preview = expectOk(planRename({
    sources: [top, child],
    target: { uri: child.uri, name: "clk" },
    newName: "clk_i",
  }));
  assert.equal(preview.editCount, 3);
  assert.deepEqual(fileEdits(preview, top.uri).map((edit) => edit.oldText), ["clk", "clk"]);
  assert.equal(apply(child, fileEdits(preview, child.uri)), "module child(input logic clk_i); endmodule");
  const topText = apply(top, fileEdits(preview, top.uri));
  assert.match(topText, /\.clk_i\(clock\)/u);
  assert.match(topText, /u_child\.clk_i/u);
});

test("port rename leaves a same-name local signal at the call site untouched", () => {
  const child = parse("module child(input logic clk); endmodule", "file:///project/child.sv");
  const top = parse("module top; logic clk; child u_child(.clk(clk)); endmodule", "file:///project/top.sv");
  const preview = expectOk(planRename({
    sources: [top, child],
    target: { uri: child.uri, name: "clk" },
    newName: "clk_i",
  }));
  assert.equal(preview.editCount, 2);
  const topText = apply(top, fileEdits(preview, top.uri));
  assert.match(topText, /logic clk;/u);
  assert.match(topText, /\.clk_i\(clk\)/u);
});

test("same-name signals in different scopes are renamed independently", () => {
  const text = "module top;\n  logic value;\n  initial begin logic value; value = 1; end\n"
    + "  initial begin value = 0; end\nendmodule";
  const file = parse(text);
  const outerOffset = text.indexOf("value");
  const innerOffset = text.indexOf("value", outerOffset + 1);

  const outerPreview = expectOk(planRename({
    sources: [file],
    target: { uri: file.uri, name: "value", offset: outerOffset },
    newName: "outer_value",
  }));
  assert.equal(outerPreview.editCount, 2);
  const outerText = apply(file, fileEdits(outerPreview, file.uri));
  assert.match(outerText, /logic outer_value;/u);
  assert.match(outerText, /initial begin logic value; value = 1; end/u);
  assert.match(outerText, /initial begin outer_value = 0; end/u);

  const innerPreview = expectOk(planRename({
    sources: [file],
    target: { uri: file.uri, name: "value", offset: innerOffset },
    newName: "inner_value",
  }));
  assert.equal(innerPreview.editCount, 2);
  const innerText = apply(file, fileEdits(innerPreview, file.uri));
  assert.match(innerText, /module top;\n {2}logic value;/u);
  assert.match(innerText, /initial begin logic inner_value; inner_value = 1; end/u);
  assert.match(innerText, /initial begin value = 0; end/u);

  // The optional scope hint selects the same declaration as the offset.
  const innerSymbol = file.symbols.find((symbol) => symbol.start === innerOffset);
  assert.deepEqual(
    planRename({
      sources: [file],
      target: { uri: file.uri, name: "value", scope: innerSymbol.scope },
      newName: "inner_value",
    }),
    { ok: true, preview: innerPreview },
  );
});

test("ambiguous targets are rejected without planning edits", () => {
  const text = "module top;\n  logic value;\n  initial begin logic value; value = 1; end\nendmodule";
  const file = parse(text);
  const refusal = expectRefusal(planRename({
    sources: [file],
    target: { uri: file.uri, name: "value" },
    newName: "renamed",
  }));
  assert.equal(refusal.code, "target-ambiguous");
  assert.equal(refusal.candidates.length, 2);
  assert.deepEqual(refusal.candidates.map((candidate) => candidate.kind), ["variable", "variable"]);
  assert.deepEqual(refusal.candidates.map((candidate) => candidate.offset).sort((a, b) => a - b), [
    text.indexOf("value"),
    text.indexOf("value", text.indexOf("value") + 1),
  ]);
});

test("ambiguous cross-package references block an otherwise resolvable rename", () => {
  const first = parse("package first; parameter WIDTH=8; endpackage", "file:///project/first.sv");
  const second = parse("package second; parameter WIDTH=16; endpackage", "file:///project/second.sv");
  const top = parse(
    "module top; import first::*; import second::*; localparam SIZE=WIDTH; endmodule",
    "file:///project/top.sv",
  );
  const refusal = expectRefusal(planRename({
    sources: [top, first, second],
    target: { uri: first.uri, name: "WIDTH" },
    newName: "WIDTH_BITS",
  }));
  assert.equal(refusal.code, "ambiguous-reference");
  assert.equal(refusal.location.uri, top.uri);
  assert.equal(refusal.candidates.length, 2);
});

test("renames package and interface definitions with their direct type references", () => {
  const pkg = parse("package settings_pkg; typedef logic [7:0] byte_t; endpackage", "file:///project/settings.sv");
  const pkgUser = parse("module one; settings_pkg::byte_t value; endmodule", "file:///project/one.sv");
  const pkgPreview = expectOk(planRename({
    sources: [pkgUser, pkg],
    target: { uri: pkg.uri, name: "settings_pkg" },
    newName: "cfg_pkg",
  }));
  assert.equal(pkgPreview.editCount, 2);
  assert.match(apply(pkgUser, fileEdits(pkgPreview, pkgUser.uri)), /cfg_pkg::byte_t/u);

  const iface = parse("interface child_bus; logic valid; endinterface", "file:///project/iface.sv");
  const user = parse(
    "module top; child_bus bus(); virtual child_bus vif; endmodule",
    "file:///project/top.sv",
  );
  const ifacePreview = expectOk(planRename({
    sources: [user, iface],
    target: { uri: iface.uri, name: "child_bus" },
    newName: "payload_bus",
  }));
  assert.equal(ifacePreview.editCount, 3);
  const userText = apply(user, fileEdits(ifacePreview, user.uri));
  assert.match(userText, /payload_bus bus\(\)/u);
  assert.match(userText, /virtual payload_bus vif/u);
});

test("comments and strings are never rewritten", () => {
  const child = parse("module child; endmodule", "file:///project/child.sv");
  const top = parse(
    "module top;\n  // child stays in a comment\n  initial $display(\"child\");\n  child u_child();\nendmodule",
    "file:///project/top.sv",
  );
  const preview = expectOk(planRename({
    sources: [top, child],
    target: { uri: child.uri, name: "child" },
    newName: "gate",
  }));
  assert.equal(preview.editCount, 2);
  const topText = apply(top, fileEdits(preview, top.uri));
  assert.match(topText, /\/\/ child stays in a comment/u);
  assert.match(topText, /\$display\("child"\)/u);
  assert.match(topText, /gate u_child\(\)/u);
});

test("unknown declarations and invalid new names refuse with no edits", () => {
  const file = parse("module top; logic ready; endmodule");
  const missing = expectRefusal(planRename({
    sources: [file],
    target: { uri: file.uri, name: "absent" },
    newName: "renamed",
  }));
  assert.equal(missing.code, "target-missing");

  const keyword = expectRefusal(planRename({
    sources: [file],
    target: { uri: file.uri, name: "ready" },
    newName: "module",
  }));
  assert.equal(keyword.code, "invalid-new-name");
  assert.match(keyword.message, /reserved Verilog keyword/u);

  const unchanged = expectRefusal(planRename({
    sources: [file],
    target: { uri: file.uri, name: "ready" },
    newName: "ready",
  }));
  assert.equal(unchanged.code, "invalid-new-name");
});

test("a declaration without references still previews exactly one edit", () => {
  const lonely = parse("module lonely; endmodule", "file:///project/lonely.sv");
  const preview = expectOk(planRename({
    sources: [lonely],
    target: { uri: lonely.uri, name: "lonely" },
    newName: "solo",
  }));
  assert.equal(preview.editCount, 1);
  assert.equal(preview.referenceCount, 0);
  assert.deepEqual(preview.files.map((file) => file.uri), [lonely.uri]);
  assert.equal(preview.files[0].edits[0].kind, "declaration");
  assert.equal(preview.files[0].edits[0].newText, "solo");
});

test("macro-generated text blocks the plan instead of guessing", () => {
  const file = parse("module top;\n  logic ready;\n  `WRAP(ready)\nendmodule", "file:///project/top.sv");
  const refusal = expectRefusal(planRename({
    sources: [file],
    target: { uri: file.uri, name: "ready" },
    newName: "ready_q",
  }));
  assert.equal(refusal.code, "macro-generated");
  assert.equal(refusal.location.line, 3);
});

test("assignment-pattern member names block the plan", () => {
  const text = "module top; logic data; typedef struct packed { logic value; } pkt_t; "
    + "pkt_t p; assign p = '{data: data}; endmodule";
  const file = parse(text);
  const refusal = expectRefusal(planRename({
    sources: [file],
    target: { uri: file.uri, name: "data", offset: text.indexOf("data") },
    newName: "payload",
  }));
  assert.equal(refusal.code, "unsupported-construct");
  assert.match(refusal.message, /assignment-pattern/u);
});

test("refuses capture by a spelling used in another file", () => {
  const mod = parse("module leaf; endmodule");
  const consumer = parse("module top; wire occupied; leaf u(); endmodule","file:///project/user.sv");
  const plan = planRename({sources:[mod,consumer],target:{ uri:mod.uri,name:"leaf" }, newName:"occupied"});
  assert.equal(plan.refusal.code,"name-collision");
});

test("a single inverse restores all buffers after multiple length-changing edits", async () => {
  const { inverseRename } = await import("../../dist/refactor/RenamePlanner.js");
  const mod = parse("module leaf; endmodule");
  const consumer = parse("// 🌳\r\nmodule top; leaf u(); leaf v(); endmodule","file:///project/user.sv");
  const sources = [mod,consumer];
  const preview = expectOk(planRename({sources,target:{uri:mod.uri,name:"leaf"},newName:"long_leaf"}));
  const texts = new Map(sources.map(s=>[s.uri,s.text]));
  const undo = inverseRename(preview,texts);
  assert.equal(undo.files.length,2);
  for (const source of sources) {
    const post = apply(source,fileEdits(preview,source.uri));
    assert.equal(undo.expected.get(source.uri),post);
    assert.equal(apply({text:post},fileEdits(undo,source.uri)),source.text);
  }
  texts.set(consumer.uri,"changed");
  assert.throws(()=>inverseRename(preview,texts),/Stale/);
});

test("implicit and wildcard connections cannot become silent partial port renames", () => {
  const leaf = parse("module leaf(input wire clk); endmodule");
  for (const connection of [".clk",".*"]) {
    const top = parse(`module top; wire clk; leaf u(${connection}); endmodule`,"file:///project/user.sv");
    const plan = planRename({sources:[leaf,top],target:{uri:leaf.uri,name:"clk"},newName:"clock_i"});
    assert.equal(plan.refusal.code,"unsupported-construct");
  }
});

test("preview and undo share UTF-16 range and stale-text checks", async () => {
  const { projectEdits } = await import("../../dist/refactor/RenamePlanner.js");
  const text = "🚀abc";
  const edit = { start: 2, end: 3, oldText: "a", newText: "alpha", kind: "reference" };
  const project = (source, edits) => projectEdits(source, { uri: "file:///top.sv", edits });
  const { text: changed, inverse } = project(text, [edit, { ...edit, start: 5, end: 5, oldText: "" }]);
  assert.equal(changed, "🚀alphabcalpha");
  assert.equal(project(changed, inverse).text, text);
  for (const bad of [{ start: 2.5 }, { end: 1 }, { start: -1 }, { end: 9 }, { oldText: "b" }])
    assert.throws(() => project(text, [{ ...edit, ...bad }]), /Stale/);
  assert.throws(() => project(text, [edit, edit]), /overlapping/);
});
