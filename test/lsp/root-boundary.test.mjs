import assert from "node:assert/strict";
import { test } from "node:test";
import { filterWorkspaceFiles, checkRenameBoundary } from "../../dist/lsp/RootBoundary.js";

const a = "file:///root-a/";
const b = "file:///root-b/";
const owns = (uri) => uri.startsWith(a);
const textEdit = { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, newText: "renamed" };

test("file operations retain owned create/delete entries and drop empty messages", () => {
  for (const method of ["willCreateFiles", "didCreateFiles", "willDeleteFiles", "didDeleteFiles"]) {
    assert.deepEqual(filterWorkspaceFiles(`workspace/${method}`, { files: [{ uri: `${b}foreign.vhd` }, { uri: `${a}own.vhd` }] }, owns), { files: [{ uri: `${a}own.vhd` }] });
    assert.equal(filterWorkspaceFiles(`workspace/${method}`, { files: [{ uri: `${b}foreign.vhd` }] }, owns), undefined);
  }
});

test("rename events preserve entering and leaving moves and discard foreign pairs", () => {
  for (const method of ["willRenameFiles", "didRenameFiles"]) {
    const leaving = { oldUri: `${a}old.vhd`, newUri: `${b}new.vhd` };
    const entering = { oldUri: `${b}old.vhd`, newUri: `${a}new.vhd` };
    const foreign = { oldUri: `${b}old.vhd`, newUri: `${b}new.vhd` };
    assert.deepEqual(filterWorkspaceFiles(`workspace/${method}`, { files: [leaving, foreign, entering] }, owns), { files: [leaving, entering] });
    assert.equal(filterWorkspaceFiles(`workspace/${method}`, { files: [foreign] }, owns), undefined);
  }
});

test("global file watchers also filter foreign changes without changing types", () => {
  const change = { uri: `${a}changed.vhd`, type: 2 };
  assert.deepEqual(filterWorkspaceFiles("workspace/didChangeWatchedFiles", { changes: [{ uri: `${b}foreign.vhd`, type: 3 }, change] }, owns), { changes: [change] });
  assert.equal(filterWorkspaceFiles("workspace/didChangeWatchedFiles", { changes: [{ uri: `${b}foreign.vhd`, type: 1 }] }, owns), undefined);
  const notification = { textDocument: { uri: `${a}source.vhd` } };
  assert.equal(filterWorkspaceFiles("textDocument/didOpen", notification, owns), notification);
});

test("rename policy accepts local text edits but rejects all mixed-root results", () => {
  assert.equal(checkRenameBoundary({ changes: { [`${a}one.vhd`]: [textEdit] } }, owns).allowed, true);
  assert.equal(checkRenameBoundary({ documentChanges: [{ textDocument: { uri: `${a}one.vhd`, version: 1 }, edits: [textEdit] }] }, owns).allowed, true);
  assert.equal(checkRenameBoundary({ changes: { [`${a}one.vhd`]: [textEdit], [`${b}shared.vhd`]: [textEdit] } }, owns).allowed, false);
  assert.equal(checkRenameBoundary({ documentChanges: [{ textDocument: { uri: `${b}shared.vhd`, version: null }, edits: [textEdit] }] }, owns).allowed, false);
});

test("rename policy rejects create/rename/delete resource operations even inside root", () => {
  for (const operation of [
    { kind: "create", uri: `${a}new.vhd` },
    { kind: "delete", uri: `${a}old.vhd` },
    { kind: "rename", oldUri: `${a}old.vhd`, newUri: `${a}new.vhd` },
  ]) {
    const result = checkRenameBoundary({ changes: { [`${a}source.vhd`]: [textEdit] }, documentChanges: [operation] }, owns);
    assert.equal(result.allowed, false);
    assert.equal(result.resourceOperations, true);
  }
});
