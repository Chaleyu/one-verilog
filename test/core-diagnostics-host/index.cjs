const assert = require("node:assert/strict");
const vscode = require("vscode");

exports.run = async () => {
  const api = await vscode.extensions.getExtension("chale.one-hdl").activate();
  const docs = await Promise.all(vscode.workspace.workspaceFolders.map(root =>
    vscode.workspace.openTextDocument(vscode.Uri.joinPath(root.uri,"chip.sv"))));
  const [a,b] = docs;
  const messages = doc => vscode.languages.getDiagnostics(doc.uri)
    .filter(d => d.source?.startsWith("one-hdl/"));
  const wait = async (doc, count) => {
    for (let i = 0; i < 120; i++) {
      if (new Set(messages(doc).map(d => d.source)).size === count) return;
      await new Promise(r=>setTimeout(r,100));
    }
    console.log("Core diagnostics",messages(doc), api.projects.coreStatus(),
      await api.projects.coreProject(doc.uri).then(r => [r.issues, r.sources,r.openVersions], String));
    assert.fail("Unexpected number of compilers for " + doc.fileName);
  };
  for (const doc of docs) {
    await vscode.window.showTextDocument(doc,{preview:false});
    await api.projects.refresh(doc.uri);
    await vscode.commands.executeCommand("OneHDL.core.checkProject");
    await wait(doc,2);
    const slang = messages(doc).filter(d => d.source==="one-hdl/slang");
    assert.equal(slang.length,1);
    assert.equal(slang[0].range.start.character,doc.getText().indexOf("bad"));
  }
  const replace = async (from,to) => {
    const edit = new vscode.WorkspaceEdit();
    const start = a.getText().indexOf(from);
    edit.replace(a.uri,new vscode.Range(a.positionAt(start),a.positionAt(start+from.length)),to);
    assert.ok(await vscode.workspace.applyEdit(edit));
  };
  await replace("bad","1'b0");
  await wait(a,0);
  await wait(b,2);
  assert.ok(await a.save());
  await new Promise(r => setTimeout(r,900));
  await wait(a,0);
  await replace("1'b0","bad");
  assert.ok(await a.save());
  await wait(a,2);
  await wait(b,2);
  console.log("One HDL diagnostics host passed");
};
