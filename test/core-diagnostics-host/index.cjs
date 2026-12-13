const assert = require("node:assert/strict");
const vscode = require("vscode");

exports.run = async () => {
  const api = await vscode.extensions.getExtension("chale.one-hdl").activate();
  const docs = await Promise.all(vscode.workspace.workspaceFolders.slice(0,2).map(root =>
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
  if (process.env.ONE_HDL_TEST_COMPILERS === "1") {
    const root = vscode.workspace.workspaceFolders[0].uri;
    const checked = [];
    for (const [file,tool,fix] of [["chip.vhdl","ghdl","1"],["Chip.bsv","bsc","True"]]) {
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.joinPath(root,file));
      const editor = await vscode.window.showTextDocument(doc,{preview:false});
      await vscode.commands.executeCommand("OneHDL.core.checkProject");
      await wait(doc,1);
      const [item] = messages(doc);
      assert.equal(item.source,"one-hdl/"+tool);
      assert.match(item.message,/missing/iu);
      const pos = doc.positionAt(doc.getText().indexOf("missing"));
      assert.ok(item.range.start.isEqual(pos));
      const change = async (from,to) => {
        assert.ok(await editor.edit(e => e.replace(new vscode.Range(pos,pos.translate(0,from.length)),to)));
      };
      await change("missing","dirty_name");
      await wait(doc,0);
      await vscode.commands.executeCommand("OneHDL.core.checkProject");
      await wait(doc,1);
      assert.match(messages(doc)[0].message,/dirty_name/iu);
      await change("dirty_name",fix);
      await wait(doc,0);
      assert.ok(await doc.save());
      await change(fix,"missing");
      assert.ok(await doc.save());
      await wait(doc,1);
      checked.push(doc);
    }
    for (const doc of checked) await wait(doc,1);
    console.log("GHDL and BSC diagnostics verified");
    await wait(b,2);
  }
  if (process.env.ONE_HDL_TEST_DESIGN === "1") {
    const root = vscode.workspace.workspaceFolders.find(f => f.name === "mixed").uri;
    const design = await api.projects.coreDesign(root);
    assert.equal(design.top,"top");
    assert.equal(design.interfaceStatus,"partial");
    assert.equal(design.bsvRtl[0].status,"missing");
    assert.equal(design.interfaceChecks.filter(c => c.status==="matched").length,3);
    const top = await vscode.workspace.openTextDocument(vscode.Uri.joinPath(root,"rtl","top.sv"));
    const topEditor = await vscode.window.showTextDocument(top,{preview:false});
    const pos = top.getText().indexOf(".clk(")+1;
    const selection = new vscode.Range(top.positionAt(pos),top.positionAt(pos+3));
    assert.ok(await topEditor.edit(e => e.replace(selection,"bad")));
    const invalid = await api.projects.coreDesign(root);
    assert.equal(invalid.interfaceStatus,"mismatch");
    const bad = invalid.interfaceDiagnostics.find(d => d.code==="unknown-port");
    assert.equal(invalid.sourceUris[bad.source],top.uri.toString());
    assert.equal(bad.range.start.character,selection.start.character);
    assert.ok(await topEditor.edit(e => e.replace(selection,"clk")));
    assert.equal((await api.projects.coreDesign(root)).interfaceStatus,"partial");
    console.log("Mixed interface checks verified");
    assert.equal(design.edges.filter(e => e.crossLanguage).length,4);
    assert.equal((await api.projects.coreDesign(root,"simulation")).top,"tb");
    assert.ok((await vscode.commands.getCommands()).includes("OneHDL.core.designHierarchy"));
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.joinPath(root,"rtl","Wrapper.bsv"));
    const editor = await vscode.window.showTextDocument(doc,{preview:false});
    const i = doc.getText().indexOf("synthesize");
    assert.ok(await editor.edit(e => e.replace(new vscode.Range(doc.positionAt(i),doc.positionAt(i+10)),"other")));
    const dirty = await api.projects.coreDesign(root);
    assert.notEqual(dirty.snapshotDigest,design.snapshotDigest);
    assert.equal(dirty.edges.find(e => e.target === "mkWrapper").state,"unresolved");
    assert.ok(await doc.save());
    console.log("Mixed hierarchy verified");
  }
  console.log("One HDL diagnostics host passed");
};
