const assert = require("node:assert/strict");
const vscode = require("vscode");

exports.run = async () => {
  const extension = vscode.extensions.getExtension("chale.one-hdl");
  await extension.activate();
  assert.ok(vscode.workspace.isTrusted);
  const execute = (name, ...args) => vscode.commands.executeCommand("vscode." + name, ...args);
  const open = async (folder, name) => {
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.joinPath(folder.uri, name));
    await vscode.window.showTextDocument(doc, { preview: false });
    return doc;
  };
  const find = (doc, text) => {
    const index = doc.getText().indexOf(text);
    assert.ok(index >= 0, text);
    return doc.positionAt(index);
  };
  const sbt = !!process.env.ONE_HDL_SBT;
  const folders = sbt ? ["chisel", "spinalhdl"].map(name => ({
    name, uri: vscode.Uri.joinPath(vscode.workspace.workspaceFolders[0].uri, name),
  })) : vscode.workspace.workspaceFolders;
  const src = folder => sbt ? { uri: vscode.Uri.joinPath(folder.uri, "src/main/scala") } : folder;
  const hardware = (doc, name) => vscode.commands.executeCommand("OneHDL.scala.hierarchy",
    doc.uri, find(doc, "class " + name).translate(0, 6));
  if (process.env.ONE_HDL_METALS_VSIX) {
    const ordinary = await open(src(folders[sbt ? 1 : 0]), "Ordinary.scala");
    assert.equal(ordinary.languageId, "scala");
    const metals = vscode.extensions.getExtension("scalameta.metals");
    assert.ok(metals, "Metals missing from isolated host");
    await metals.activate();
    const deadline = Date.now() + (sbt ? 240000 : 90000);
    const flatten = items => (items ?? []).flatMap(item => [item, ...flatten(item.children)]);
    let symbols;
    do {
      symbols = flatten(await execute("executeDocumentSymbolProvider", ordinary.uri));
      if (symbols?.some(s => s.name === "Ordinary")) break;
      await new Promise(resolve => setTimeout(resolve, 500));
    } while (Date.now() < deadline);
    assert.equal(symbols?.filter(s => s.name === "Ordinary").length, 1, JSON.stringify(symbols));
    if (sbt) {
      // A presentation compiler may answer before the workspace finishes
      // indexing. Wait for both subprojects before testing semantic features.
      const fs = require("node:fs");
      const log = vscode.Uri.joinPath(vscode.workspace.workspaceFolders[0].uri, ".metals/metals.log").fsPath;
      const until = Date.now() + 300000;
      const compiled = () => fs.existsSync(log) &&
        folders.every(f => fs.readFileSync(log, "utf8").includes("compiled " + f.name + " in "));
      while (!compiled() && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 1000));
      assert.ok(compiled(), "Metals did not compile both sbt projects");
      let hover;
      do {
        const hits = await execute("executeHoverProvider", ordinary.uri, find(ordinary, "config").translate(0, 2));
        hover = hits.flatMap(hit => hit.contents).map(c => typeof c === "string" ? c : c.value).join("\n");
        if (/config:\s+SpinalConfig/.test(hover)) break;
        await new Promise(resolve => setTimeout(resolve, 1500));
      } while (Date.now() < until);
      assert.match(hover, /config:\s+SpinalConfig/);
      console.log("sbt dependency resolved");
    }
    assert.equal(vscode.languages.getDiagnostics(ordinary.uri).length, 0);
    assert.equal(await vscode.commands.executeCommand("OneHDL.scala.hierarchy", ordinary.uri, find(ordinary, "msg")), undefined);
    console.log("Metals coexistence passed", metals.packageJSON.version);
  }
  for (const folder of folders) {
    const spinal = folder.name === "spinalhdl";
    const top = await open(src(folder), "Top.scala");
    const symbols = await execute("executeDocumentSymbolProvider", top.uri);
    assert.ok(symbols.some(s => s.name === "Top" && s.children?.length >= 2), JSON.stringify(symbols));
    const ctor = find(top, "Counter(8)");
    const defs = await execute("executeDefinitionProvider", top.uri, ctor);
    assert.ok(defs.some(d => d.uri.path === src(folder).uri.path + "/Counter.scala"), JSON.stringify(defs));
    const references = await execute("executeReferenceProvider", top.uri, ctor);
    assert.equal(references.filter(r => r.uri.path === top.uri.path).length, 2);
    const [parent] = await execute("prepareCallHierarchy", top.uri, find(top, "class Top").translate(0, 6));
    assert.equal(parent?.name, "Top", "No built-in call hierarchy for " + folder.name);
    if (process.env.ONE_HDL_METALS_VSIX) {
      assert.equal(parent.kind, vscode.SymbolKind.Class, "Metals should own Scala call hierarchy");
    } else {
      assert.equal(parent.kind, vscode.SymbolKind.Module);
      const outgoing = await execute("provideOutgoingCalls", parent);
      assert.equal(outgoing[0]?.to.name, "Counter", JSON.stringify(outgoing));
      assert.equal(outgoing[0].fromRanges.length, 2);
    }
    const tree = await hardware(top, "Top");
    assert.equal(tree.root.kind, vscode.SymbolKind.Module);
    assert.equal(tree.outgoing.length, 1);
    const child = tree.outgoing[0];
    assert.equal(child.target.name, "Counter");
    assert.equal(child.target.uri.path, src(folder).uri.path + "/Counter.scala");
    assert.deepEqual(child.spans.map(r => top.getText(r)), ["Counter", "Counter"]);
    assert.notEqual(child.spans[0].start.line, child.spans[1].start.line);
    const instances = spinal ? ["first", "second"] : ["counter", "another"];
    assert.ok(symbols.some(s => s.name === "Top" &&
      instances.every(name => s.children?.some(child => child.name === name && child.detail?.includes("Counter")))),
      JSON.stringify(symbols));
    const member = find(top, "io.count").translate(0, 3);
    const completion = await execute("executeCompletionItemProvider", top.uri, member);
    assert.ok(completion.items.some(i => i.label === "enable"));
    assert.ok((await execute("executeHoverProvider", top.uri, member)).length > 0);
    const counter = await open(src(folder), "Counter.scala");
    const parents = (await hardware(counter, "Counter")).incoming;
    assert.equal(parents.length, 1);
    assert.equal(parents[0].target.uri.toString(), top.uri.toString());
    assert.deepEqual(parents[0].spans, child.spans);
    const source = find(counter, spinal ? "count := count" : "val count = RegInit");
    const forward = await execute("executeImplementationProvider", counter.uri, source);
    const output = (sbt ? "rtl/" : "") + (spinal ? "Top.v" : "Counter.sv");
    const rtl = await open(folder, output);
    const lines = locations => locations.map(l => l.range.start.line + 1).sort((a, b) => a - b);
    const annotated = (doc, pattern) => doc.getText().split("\n")
      .flatMap((text, i) => pattern.test(text) ? [i + 1] : []);
    // CIRCT may add a preamble or randomization code. Check the actual
    // annotated lines, including compressed locations, without editing RTL.
    const expected = sbt ? annotated(rtl, spinal ? /\/\/ @ Counter\.scala l13\s*$/ :
      /\/\/ .*Counter\.scala:(?:\d+:\d+, :)*15:\d+/) : spinal ? [51] : [7, 10];
    assert.ok(expected.length >= (spinal ? 1 : 2));
    assert.deepEqual(lines(forward), expected);
    assert.ok(forward.every(l => l.uri.path === rtl.uri.path), JSON.stringify(forward));
    const assignment = find(rtl, spinal ? "count <= (count" : "count <= count");
    const back = await execute("executeImplementationProvider", rtl.uri, assignment);
    assert.ok(back.every(l => l.uri.toString() === counter.uri.toString()), JSON.stringify(back));
    assert.deepEqual(lines(back), spinal ? [13] : [15, 17]);
    if (sbt) {
      const topRtl = spinal ? rtl : await open(folder, "rtl/Top.sv");
      const topLine = spinal ? 14 : 4;
      const expectedTop = annotated(topRtl, spinal ? /\/\/ @ Top\.scala l14\s*$/ : /\/\/ .*Top\.scala:4:\d+/);
      assert.ok(expectedTop.length > 0);
      const targets = await execute("executeImplementationProvider", top.uri, new vscode.Position(topLine - 1, 0));
      assert.deepEqual(lines(targets), expectedTop);
      for (const hit of targets) {
        assert.equal(hit.uri.path, topRtl.uri.path);
        const reverse = await execute("executeImplementationProvider", hit.uri, hit.range.start);
        assert.deepEqual(lines(reverse), [topLine]);
        assert.equal(reverse[0].uri.path, top.uri.path);
      }
      console.log("Generated RTL round trip", folder.name, expected, expectedTop);
    }
    const editor = await vscode.window.showTextDocument(counter);
    assert.ok(await editor.edit(edit => edit.insert(new vscode.Position(0, 0), "// changed\n")));
    const stale = await execute("executeImplementationProvider", rtl.uri, assignment);
    assert.equal(stale.length, 0);
    await vscode.commands.executeCommand("undo");
  }
  console.log("One HDL Scala host passed");
};
