import * as vscode from "vscode";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { readFile, realpath } from "node:fs/promises";
import { canonicalPath, isWithinRoot } from "../project/PathUtils";
import type { CoreReport } from "../project/CoreProject";
import { checkBuffers, readProof, writableFile, type Proof } from "../project/SlangEvidence";
import type { RenameFileEdits, RenamePreview } from "../refactor/RenamePlanner";

export interface EditContext {
  folder: vscode.WorkspaceFolder;
  current: () => boolean;
  compiler: () => Promise<string>;
  report: () => Promise<CoreReport>;
  signal: AbortSignal;
}

function sourceUri(folder: vscode.WorkspaceFolder, file: string) {
  return folder.uri.with({ path: vscode.Uri.file(file).path });
}

function checkRoot(ctx: EditContext) {
  ctx.signal.throwIfAborted();
  if (
    !vscode.workspace.isTrusted ||
    !ctx.current() ||
    !vscode.workspace.fs.isWritableFileSystem(ctx.folder.uri.scheme)
  )
    throw new Error("A trusted, writable, current workspace is required. Refresh and preview again.");
}

function verifyReferences(proof: Proof, rename: RenamePreview, ctx: EditContext) {
  if (!["module", "interface"].includes(rename.target.kind.toLowerCase())) return;
  if (rename.oldName === proof.inputs.top) throw new Error("Change the configured top before renaming it.");
  const expected = new Set<string>();
  const actual = new Set<string>();
  const index = (file: string, offset: number) => JSON.stringify([canonicalPath(file), offset]);
  const defs = proof.inputs.declarations.filter((d) => d.name === rename.oldName);
  if (
    defs.length !== 1 ||
    canonicalPath(fileURLToPath(defs[0].uri)) !== canonicalPath(vscode.Uri.parse(rename.target.uri).fsPath)
  )
    throw new Error("Ambiguous or missing Core definition");
  for (const ref of proof.inputs.referenceCandidates ?? []) {
    if (ref.name !== rename.oldName) continue;
    if (ref.state !== "resolved" || ref.targets.length !== 1 || ref.targets[0].uri !== defs[0].uri)
      throw new Error("Unresolved or shadowed Core reference");
    const file = fileURLToPath(ref.uri);
    const text = proof.files.get(path.relative(ctx.folder.uri.fsPath, file).split(path.sep).join("/"));
    if (text === undefined) throw new Error("Reference outside verified input");
    const { line, character } = ref.range.start;
    const offset =
      text
        .split("\n")
        .slice(0, line)
        .reduce((sum, row) => sum + row.length + 1, 0) + character;
    if (text.slice(offset, offset + ref.name.length) !== ref.name)
      throw new Error("Stale Core source position");
    expected.add(index(file, offset));
  }
  for (const file of rename.files)
    for (const edit of file.edits) {
      if (edit.kind === "reference") actual.add(index(vscode.Uri.parse(file.uri).fsPath, edit.start));
    }
  if (expected.size !== actual.size || [...expected].some((key) => !actual.has(key)))
    throw new Error("Core and the rename planner disagree on instance sites.");
}

// Keep both sides of the transaction in memory. A preview never writes project files.
export async function verifyEdit(
  ctx: EditContext,
  files: readonly RenameFileEdits[],
  rename?: RenamePreview,
) {
  checkRoot(ctx);
  const { folder, signal } = ctx;
  const root = folder.uri.fsPath;
  const report = await ctx.report();
  const proof = await readProof(root, report, await ctx.compiler(), signal);
  if (rename) verifyReferences(proof, rename, ctx);
  const after = new Map(proof.files);
  const byUri = new Map(
    [...proof.files.keys()].map((name) => [sourceUri(folder, path.resolve(root, name)).toString(), name]),
  );
  const versions = new Map<string, number>();
  const documents = new Map<string, vscode.TextDocument>();
  for (const file of files) {
    const uri = vscode.Uri.parse(file.uri);
    const name = byUri.get(file.uri);
    if (
      !name ||
      documents.has(file.uri) ||
      vscode.workspace.getWorkspaceFolder(uri)?.uri.toString() !== folder.uri.toString()
    )
      throw new Error("Edit outside verified sources or duplicate edit");
    await writableFile(uri.fsPath);
    const doc = await vscode.workspace.openTextDocument(uri);
    documents.set(file.uri, doc);
    const text = proof.files.get(name)!;
    let result = "",
      offset = 0;
    for (const e of file.edits) {
      if (
        e.start < offset ||
        e.end < e.start ||
        e.end > text.length ||
        text.slice(e.start, e.end) !== e.oldText
      )
        throw new Error("Stale or overlapping edit");
      result += text.slice(offset, e.start) + e.newText;
      offset = e.end;
    }
    after.set(name, result + text.slice(offset));
  }
  function match(expected: ReadonlyMap<string, string>, capture = false) {
    checkRoot(ctx);
    for (const doc of vscode.workspace.textDocuments) {
      const key = doc.uri.toString();
      if (vscode.workspace.getWorkspaceFolder(doc.uri)?.uri.toString() !== folder.uri.toString()) continue;
      const name = byUri.get(key);
      if (!name) {
        if (doc.isDirty && /\.(s?vh?|vl|xpr|f|fl)$/iu.test(doc.fileName))
          throw new Error("Save changed project inputs first.");
        continue;
      }
      if (
        doc.getText() !== expected.get(name) ||
        (!capture && versions.has(key) && versions.get(key) !== doc.version)
      )
        throw new Error("Source or version changed since review: " + name);
      if (capture) versions.set(key, doc.version);
    }
    for (const [key, doc] of documents)
      if (doc.isClosed || doc.getText() !== expected.get(byUri.get(key)!))
        throw new Error("Reviewed editor closed or changed");
  }
  async function recheck(expected: ReadonlyMap<string, string>) {
    match(expected);
    const base = await realpath(root);
    for (const [key, name] of byUri) {
      const uri = vscode.Uri.parse(key);
      if (
        vscode.workspace.getWorkspaceFolder(uri)?.uri.toString() !== folder.uri.toString() ||
        !isWithinRoot(base, await realpath(uri.fsPath)) ||
        canonicalPath(await realpath(uri.fsPath)) !== canonicalPath(path.resolve(base, name)) ||
        (await readFile(uri.fsPath, "utf8")) !== proof.files.get(name)
      )
        throw new Error("Source moved or changed: " + name);
      if (documents.has(key)) await writableFile(uri.fsPath);
    }
    const latest = await readProof(root, await ctx.report(), await ctx.compiler(), signal);
    if (latest.id !== proof.id) throw new Error("Compiler or project inputs changed. Review again.");
    match(expected);
  }
  match(proof.files, true);
  await checkBuffers(proof, proof.files, signal);
  await checkBuffers(proof, after, signal);
  await recheck(proof.files);
  let applied = false;
  async function apply(undo = false) {
    if (undo !== applied) throw new Error("Review has already been consumed");
    const before = undo ? after : proof.files;
    const target = undo ? proof.files : after;
    await recheck(before);
    const edit = new vscode.WorkspaceEdit();
    for (const file of files) {
      const doc = documents.get(file.uri)!;
      if (undo) {
        const original = target.get(byUri.get(file.uri)!)!;
        edit.replace(
          doc.uri,
          new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length)),
          original,
        );
      } else
        for (const e of file.edits)
          edit.replace(doc.uri, new vscode.Range(doc.positionAt(e.start), doc.positionAt(e.end)), e.newText);
    }
    if (!(await vscode.workspace.applyEdit(edit))) throw new Error("VS Code declined the workspace edit.");
    applied = !undo;
    try {
      match(target, true);
      const observed = new Map(target);
      for (const [uri, doc] of documents) observed.set(byUri.get(uri)!, doc.getText());
      await checkBuffers(proof, observed, signal);
      match(target);
    } catch (error) {
      throw new Error(
        "VS Code applied the edit but verification failed. Review the buffers or use editor Undo. " +
          String(error),
      );
    }
  }
  return { id: proof.id, version: proof.version, apply };
}
