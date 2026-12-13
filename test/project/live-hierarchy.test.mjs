import assert from "node:assert/strict";
import { test } from "node:test";
import path from "node:path";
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
