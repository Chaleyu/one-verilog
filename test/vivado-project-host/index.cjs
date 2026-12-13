const vscode = require("vscode");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {
  activateExtensionFromRoot,
} = require("../host/assert-extension-root.cjs");

const delay = (milliseconds) =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

async function waitFor(probe, label, timeout = 20_000, interval = 100) {
  const deadline = Date.now() + timeout;
  let value;
  while (Date.now() < deadline) {
    value = await probe();
    if (value) return value;
    await delay(interval);
  }
  assert.fail(`Timed out: ${label}; last=${JSON.stringify(value)}`);
}

function folderUriString(folderPath) {
  return vscode.Uri.file(folderPath).toString();
}

// Exercise startup failures without modifying an installed binary or user configuration.
async function startupFaults(extensionRoot, workspacePath) {
  const { LiveHierarchyController } = require(path.join(extensionRoot, "dist/features/LiveHierarchyController.js"));
  const fixtures = path.join(workspacePath, "faults");
  fs.mkdirSync(fixtures);
  const manifest = path.join(fixtures, "manifest.json");
  const context = {
    asAbsolutePath: () => fixtures,
    extension: { packageJSON: require(path.join(extensionRoot, "package.json")) },
  };
  const start = () => new LiveHierarchyController(context, () => {}, () => {});
  for (const reason of ["missing", "manifest", "integrity"]) {
    if (reason === "manifest") fs.writeFileSync(manifest, "{");
    if (reason === "integrity") {
      const file = process.platform === "win32" ? "one-hdl-lsp.exe" : "one-hdl-lsp";
      fs.writeFileSync(path.join(fixtures, file), "broken");
      fs.writeFileSync(manifest, JSON.stringify({ file, version: context.extension.packageJSON.version, sha256: "bad" }));
    }
    const controller = start();
    try {
      await waitFor(() => controller.status().state === "unavailable", reason);
      assert.equal(controller.status().reason, reason);
      assert.equal(controller.status().attempts, 0);
      assert.equal(controller.status().pid, undefined);
    } finally {
      controller.dispose();
    }
  }
  const validContext = {
    ...context,
    asAbsolutePath: name => path.join(extensionRoot, name),
    globalStorageUri: vscode.Uri.file(fixtures),
  };
  const disposed = Array.from({ length: 20 }, () => {
    const controller = new LiveHierarchyController(validContext, () => assert.fail("late publish"), () => {});
    assert.equal(controller.status().state, "starting");
    controller.dispose();
    return controller;
  });
  await delay(300);
  for (const controller of disposed) {
    assert.equal(controller.status().state, "disposed");
    assert.equal(controller.status().pid, undefined);
    assert.equal(controller.status().pending, 0);
  }
}

async function verifiedEditHost(api, extensionRoot, folder, topDoc) {
  const load = name => require(path.join(extensionRoot,"dist",name+".js"));
  const { verifyEdit } = load("features/VerifiedEdit");
  const { planRename } = load("refactor/RenamePlanner");
  const { parseNavigationSource } = load("navigation/NavigationIndex");
  const child = await vscode.workspace.openTextDocument(vscode.Uri.joinPath(folder.uri,"rtl","child.v"));
  const original = [child,topDoc].map(d=>d.getText());
  const ctx = {folder,signal:new AbortController().signal,current:()=>true,
    report:()=>api.projects.coreProject(folder.uri,"simulation"),compiler:async()=>process.env.HDL_SLANG_CLI};
  const plan=planRename({sources:[child,topDoc].map(d=>parseNavigationSource(d.uri.toString(),d.getText(),d.languageId)),
    target:{uri:child.uri.toString(),name:"child",offset:original[0].indexOf("child")},newName:"leaf_unit"});
  assert.ok(plan.ok,JSON.stringify(plan));
  const prepare=()=>verifyEdit(ctx,plan.preview.files,plan.preview);
  const mutate=async()=>{
    const edit=new vscode.WorkspaceEdit();
    edit.insert(topDoc.uri,new vscode.Position(0,0),"// after preview\n");
    assert.ok(await vscode.workspace.applyEdit(edit));
  };
  const reset=async()=>{
    for(const doc of [child,topDoc])if(doc.isDirty){
      await vscode.window.showTextDocument(doc);
      await vscode.commands.executeCommand("workbench.action.files.revert");
    }
    await vscode.window.showTextDocument(topDoc);
    await delay(200);
  };
  try {
    const baseline=await ctx.report();
    await assert.rejects(verifyEdit({...ctx,report:async()=>({...baseline,completeness:"partial"})},
      plan.preview.files,plan.preview),/complete Core/);
    await assert.rejects(verifyEdit({...ctx,report:async()=>({...baseline,referenceCandidates:[]})},
      plan.preview.files,plan.preview),/disagree/);
    assert.equal(child.getText(),original[0]);
    const stale=await prepare();
    await mutate();
    await assert.rejects(stale.apply(),/changed/);
    assert.equal(child.getText(),original[0]);
    await reset();
    const tx=await prepare();
    await tx.apply();
    assert.ok([child,topDoc].every(d=>d.getText().includes("leaf_unit")));
    await tx.apply(true);
    assert.deepEqual([child,topDoc].map(d=>d.getText()),original);
    await reset();
    const next=await prepare();
    await next.apply();
    await mutate();
    await assert.rejects(next.apply(true),/changed/);
    assert.ok(child.getText().includes("leaf_unit"));
    await reset();
    const offset=original[0].indexOf(";");
    const port=await verifyEdit(ctx,[{uri:child.uri.toString(),edits:[{
      start:offset,end:offset,oldText:"",newText:"(input wire ready)",kind:"declaration"}]}]);
    await port.apply();
    assert.ok(child.getText().includes("input wire ready"));
  } finally { await reset(); }
  for(const [i,doc] of [child,topDoc].entries())assert.equal(fs.readFileSync(doc.uri.fsPath,"utf8"),original[i]);
}

async function stress(api, root, extra) {
  const projects = api.projects;
  const uri = vscode.Uri.joinPath(root, "bench.sv");
  await waitFor(() => projects.sources(uri).length === 500 && projects.reports()
    .some(r => r.root === root.toString() && r.status === "ready"), "500 sources", 70000);
  const doc = await vscode.workspace.openTextDocument(uri);
  await vscode.window.showTextDocument(doc);
  const child = () => projects.hierarchy(uri).find(n => n.label === "bench")?.children[0]?.instance?.name;
  const status = () => projects.coreStatus();
  await waitFor(() => status().state === "ready" && child() === "u000", "bench hierarchy");
  const times = [];
  const rss = [];
  const stopped = pid => {
    try { process.kill(pid, 0); return false; }
    catch (error) { if (error.code !== "ESRCH") throw error; return true; }
  };
  try {
    const offset = doc.getText().indexOf("u000");
    const range = new vscode.Range(doc.positionAt(offset), doc.positionAt(offset + 4));
    for (let i = 1; i <= 110; i++) {
      const next = "u" + String(i).padStart(3, "0");
      const edit = new vscode.WorkspaceEdit();
      edit.replace(uri, range, next);
      const start = performance.now();
      assert.ok(await vscode.workspace.applyEdit(edit));
      await waitFor(() => child() === next, next, 5000, 5);
      if (i > 10) times.push(performance.now() - start);
    }
    if (process.platform !== "win32") {
      const pid = status().pid;
      assert.ok(Number.isSafeInteger(pid) && pid > 1);
      process.kill(pid, "SIGSTOP");
      try {
        const edit = new vscode.WorkspaceEdit();
        edit.replace(uri, range, "u111");
        assert.ok(await vscode.workspace.applyEdit(edit));
        await waitFor(() => status().fallback.some(f => f.reason === "structure-timeout") &&
          status().pending === 0 && child() === "u000", "isolated document timeout", 10000);
        assert.equal(status().pid, pid);
      } finally {
        process.kill(pid, "SIGCONT");
      }
      const restore = new vscode.WorkspaceEdit();
      restore.replace(uri, range, "u110");
      assert.ok(await vscode.workspace.applyEdit(restore));
      await waitFor(() => child() === "u110" && !status().fallback.length, "resume after timeout");
    }
    const oversized = new vscode.WorkspaceEdit();
    const end = doc.positionAt(doc.getText().length);
    const padding = "//" + "测".repeat(710000);
    oversized.insert(uri, end, padding);
    assert.ok(await vscode.workspace.applyEdit(oversized));
    await waitFor(() => status().fallback.some(f => f.reason === "oversize") && child() === "u000",
      "UTF-8 byte limit");
    const shrink = new vscode.WorkspaceEdit();
    shrink.delete(uri, new vscode.Range(end, doc.positionAt(doc.getText().length)));
    assert.ok(await vscode.workspace.applyEdit(shrink));
    await waitFor(() => child() === "u110" && !status().fallback.length, "reopen smaller buffer");
    const recovered = async previous => {
      await waitFor(() => status().state === "ready" && status().pid !== previous &&
        stopped(previous) && child() === "u110", "replay latest document after restart", 10000, 30);
    };
    for (let i = 0; i < 20; i++) {
      const pid = status().pid;
      assert.ok(Number.isSafeInteger(pid) && pid > 1);
      process.kill(pid, "SIGTERM");
      await recovered(pid);
      const beforeAdd = status().pid;
      assert.ok(vscode.workspace.updateWorkspaceFolders(1, 0, { uri: extra }));
      await recovered(beforeAdd);
      const other = await vscode.workspace.openTextDocument(vscode.Uri.joinPath(extra, "rtl", "child.v"));
      await vscode.window.showTextDocument(other);
      await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
      const beforeRemove = status().pid;
      assert.ok(vscode.workspace.updateWorkspaceFolders(1, 1));
      await recovered(beforeRemove);
      rss.push(Math.round(process.memoryUsage().rss / 1048576));
    }
    times.sort((a, b) => a - b);
    return { files: 500, edits: times.length, p95Ms: times[94], maxMs: times[99], hostRssMiB: rss };
  } finally {
    await vscode.window.showTextDocument(doc);
    await vscode.commands.executeCommand("workbench.action.files.revert");
    assert.equal(doc.isDirty, false);
  }
}

exports.run = async function run() {
  const extensionRoot = process.env.HDL_VIVADO_PROJECT_EXTENSION_ROOT;
  const workspacePath = process.env.HDL_VIVADO_PROJECT_WORKSPACE;
  const projectSource = process.env.HDL_VIVADO_PROJECT_SOURCE;
  const output = process.env.HDL_VIVADO_PROJECT_OUTPUT;
  const checks = [];
  let report = {
    passed: false,
    vscodeVersion: vscode.version,
    workspaceTrusted: vscode.workspace.isTrusted,
    checks,
  };
  try {
    assert.ok(extensionRoot, "HDL_VIVADO_PROJECT_EXTENSION_ROOT is required");
    assert.ok(workspacePath, "HDL_VIVADO_PROJECT_WORKSPACE is required");
    assert.ok(projectSource, "HDL_VIVADO_PROJECT_SOURCE is required");
    // VS Code normalizes Windows drive letters. Keep the same canonical root
    // throughout and compare host paths using the native path implementation.
    const projectRoot = vscode.Uri.file(projectSource).fsPath;
    const inProject = (folder) => folder.uri.scheme === "file" && path.relative(projectRoot, folder.uri.fsPath) === "";
    const relativeSource = (file) => path.relative(projectRoot, file).split(path.sep).join("/");
    assert.ok(output, "HDL_VIVADO_PROJECT_OUTPUT is required");
    assert.equal(vscode.workspace.isTrusted, true, "The Vivado host suite needs a trusted workspace");
    const extension = await activateExtensionFromRoot({
      extensionId: "chale.one-hdl",
      extensionRoot,
    });
    const api = extension.api;
    assert.ok(api?.projects, "Project API is missing");
    checks.push("installed extension activation and project API");

    const workspaceFile = path.join(workspacePath, "vivado-host.code-workspace");
    const workspaceFolders = vscode.workspace.workspaceFolders ?? [];
    assert.equal(workspaceFolders.length, 1);
    const initialRoot = workspaceFolders[0].uri.toString();

    const xprUri = vscode.Uri.file(path.join(projectRoot, "demo.xpr"));
    const document = await vscode.workspace.openTextDocument(xprUri);
    await vscode.window.showTextDocument(document);

    await waitFor(
      () => (vscode.workspace.workspaceFolders ?? [])
        .some(inProject),
      "Vivado folder added to the workspace",
    );
    checks.push("opening the .xpr adds its containing folder");

    try {
      await waitFor(() => {
        const projectReport = api.projects.reports()
          .find((item) => item.root === folderUriString(projectRoot));
        const sources = api.projects.sources(xprUri);
        return projectReport?.status === "ready" && sources.length === 2;
      }, "Vivado sources indexed");
    } catch (error) {
      report = {
        ...report,
        debug: {
          projects: api.projects.reports(),
          sources: api.projects.sources(xprUri),
          verible: await api.tools.status("verible"),
        },
      };
      throw error;
    }

    const sources = api.projects.sources(xprUri);
    assert.deepEqual(
      sources.map((source) => relativeSource(source.path)).sort(),
      ["rtl/child.v", "rtl/top.sv"],
    );
    assert.ok(sources.every((source) => source.origin === "vivado-project"));
    checks.push("explicit HDL sources are bound");

    const context = api.projects.compilationContext(xprUri);
    assert.ok(context);
    assert.equal(path.relative(projectRoot, context.root), "");
    assert.deepEqual(
      context.orderedSources.map((source) => relativeSource(source.path)).sort(),
      ["rtl/child.v", "rtl/top.sv"],
    );
    assert.deepEqual(context.includeDirectories, [path.join(projectRoot, "rtl", "include")]);
    assert.deepEqual(context.defines, ["WIDTH=8", "DEBUG"]);
    checks.push("project include paths and defines reach the compilation context");

    const audit = await api.projects.auditVivadoProject(xprUri);
    assert.ok(audit, "Vivado drift audit is missing");
    assert.equal(audit.counts.recorded, 2);
    assert.equal(audit.counts.missing, 0);
    assert.equal(audit.counts.untracked, 0);
    assert.equal(audit.top, "top");
    checks.push("the read-only xpr drift audit sees the recorded sources and no untracked HDL");

    const database = await api.projects.showVivadoCompileDatabase(xprUri);
    assert.ok(database, "Vivado compile database is missing");
    assert.equal(database.top, "top");
    assert.deepEqual(database.files.map((file) => relativeSource(file.path)), [
      "rtl/top.sv",
      "rtl/child.v",
    ]);
    assert.deepEqual(database.includeDirectories, [path.join(projectRoot, "rtl", "include")]);
    assert.deepEqual(database.defines, ["WIDTH=8", "DEBUG"]);
    checks.push("the read-only compile database preserves xpr order, top, includes and defines");

    const projectReport = await waitFor(() => {
      const current = api.projects.reports().find((item) => item.root === folderUriString(projectRoot));
      return current?.status === "ready" && /module\|top\|/u.test(current.topDeclarationId ?? "") && current;
    }, "Vivado TopModule applied to the hierarchy");
    assert.match(projectReport.topDeclarationId ?? "", /module\|top\|/u);
    const explorer = extension.extension.packageJSON.contributes.views.explorer;
    assert.deepEqual(explorer.map(view => view.id), ["OneHDL.project"]);
    for (const mode of ["showFiles", "showStatic", "showHierarchy"]) {
      await vscode.commands.executeCommand("OneHDL.project." + mode);
    }
    checks.push("a single Explorer tree supports directory, static and design navigation");

    const hierarchy = api.projects.hierarchy(xprUri);
    assert.equal(hierarchy[0]?.label, "top");
    assert.match(hierarchy[0]?.children[0]?.label ?? "", /^u_child\b/u);
    assert.equal(hierarchy[0]?.children[0]?.instance?.typeName, "child");
    assert.ok(hierarchy.length >= 1, "The project-wide module tree must keep the top module");
    checks.push("the Vivado TopModule is the first root and the tree keeps the indexed Verilog modules");

    const { ProjectTreeDataProvider } = require(path.join(extensionRoot, "dist/features/ProjectTreeProvider.js"));
    const folder = vscode.workspace.getWorkspaceFolder(xprUri);
    const manager = {
      snapshot: () => ({ root: projectRoot, status: "ready", declarations: [], generation: 1 }),
      compilationContext: () => api.projects.compilationContext(xprUri),
      hierarchy: () => hierarchy,
      topDeclarationId: () => hierarchy[0].declarationId,
      declaration: () => undefined,
    };
    const tree = new ProjectTreeDataProvider();
    try {
      tree.setProjects([{ manager, folder }]);
      let refreshes = 0;
      const subscription = tree.onDidChangeTreeData(() => { refreshes++; });
      tree.setProjects([{ manager, folder }]);
      subscription.dispose();
      assert.equal(refreshes, 0, "Reading an unchanged project should not reset tree selection");
      const [section] = tree.getChildren();
      assert.equal(section.model.id, "section:design");
      const [top] = tree.getChildren(section);
      const [child] = tree.getChildren(top);
      assert.equal(child.label, "u_child : child");
      assert.equal(tree.getParent(child), top);
      assert.equal(tree.getParent(top), section);
      assert.equal(child.command.command, "OneHDL.openProjectLocation");
      assert.equal(child.command.arguments[1], 1);
      await vscode.commands.executeCommand(child.command.command, ...child.command.arguments);
      assert.equal(vscode.window.activeTextEditor.selection.active.line, 1);
      const compiled = { review: {}, label: "compiled" };
      tree.slang = { target: () => "design", getChildren: () => [compiled] };
      assert.deepEqual(tree.getChildren(tree.getChildren()[0]), [compiled]);
      tree.mode = "static";
      assert.equal(tree.getChildren(tree.getChildren()[0])[0].label, "top");
      tree.mode = "files";
      const [rtl] = tree.getChildren();
      assert.equal(rtl.label, "rtl");
      assert.deepEqual(tree.getChildren(rtl).map(item => item.label).sort(), ["child.v", "top.sv"]);
      tree.mode = "hierarchy";
      tree.slang = undefined;
      assert.equal(tree.getChildren(tree.getChildren()[0])[0].label, "top");
      checks.push("instance source lines, parent links, in-place Slang replacement and fallback");
    } finally {
      tree.dispose();
    }

    const repair = await api.projects.showVivadoRepairTcl(xprUri);
    assert.ok(repair, "Vivado repair preview is missing");
    assert.equal(repair.empty, true, "The default repair preview must be inert");
    assert.equal(repair.destructive, false);
    checks.push("the default repair Tcl preview is inert and never modifies the project");

    const blockDesigns = await api.projects.showBlockDesignSummaries(xprUri);
    assert.deepEqual(blockDesigns, []);
    checks.push("a project without .bd files reports an empty block-design summary");

    const hierarchyDocument = await api.projects.exportHierarchyDocumentation(xprUri);
    assert.match(hierarchyDocument ?? "", /flowchart TD/u);
    assert.match(hierarchyDocument ?? "", /## Ports/u);
    checks.push("hierarchy documentation renders Mermaid and the port table");

    const summary = await api.projects.showVivadoProjectSummary(xprUri);
    assert.equal(summary?.projectName, "demo");
    assert.deepEqual(summary?.blockDesignFiles, []);
    checks.push("the read-only project summary includes the recorded Vivado artifacts");

    const veribleStatus = await api.tools.status("verible");
    assert.equal(veribleStatus.verified, true, "Embedded Verible must be verified");
    assert.equal(veribleStatus.active?.version, "v0.0-4298-g085eef05");
    checks.push("the embedded Verible package is installed into the isolated tool cache on first use");

    const previews = await api.projects.initializePreviews(xprUri);
    assert.ok(previews.some((preview) => preview.content.includes("rtl/top.sv")));
    assert.ok(previews.every((preview) => preview.writesFile === false));
    checks.push("initialization previews use the Vivado source list without writing files");

    const topDoc = await vscode.workspace.openTextDocument(vscode.Uri.file(path.join(projectRoot, "rtl", "top.sv")));
    await vscode.window.showTextDocument(topDoc);
    const liveChild = () => api.projects.hierarchy(xprUri)[0]?.children[0]?.label ?? "";
    const renameInstance = async (before, after) => {
      const offset = topDoc.getText().indexOf(before);
      assert.ok(offset >= 0);
      const edit = new vscode.WorkspaceEdit();
      edit.replace(topDoc.uri, new vscode.Range(topDoc.positionAt(offset), topDoc.positionAt(offset + before.length)), after);
      assert.ok(await vscode.workspace.applyEdit(edit));
      await waitFor(() => liveChild().startsWith(after), "Rust live hierarchy " + after);
    };
    try {
      await renameInstance("u_child", "u_live");
      const status = () => api.projects.coreStatus();
      assert.equal(status().state, "ready");
      assert.equal(status().projectV1, true);
      const graph = await api.projects.coreProject(xprUri);
      assert.equal(graph.target, "design");
      assert.equal(graph.schema, 1);
      assert.ok(graph.edges.some(e => e.kind === "instance" && e.name === "child" && e.state === "resolved"),
        JSON.stringify({ edges: graph.edges, issues: graph.issues, open: graph.openVersions }));
      const topUri = new URL("rtl/top.sv", graph.rootUri.replace(/\/?$/u, "/")).href;
      assert.equal(graph.openVersions[topUri], topDoc.version);
      assert.deepEqual(graph.comparison, { savedOnly: [], coreOnly: [] });
      const editor = vscode.window.activeTextEditor;
      const cursor = topDoc.positionAt(topDoc.getText().indexOf("child") + 1);
      editor.selection = new vscode.Selection(cursor, cursor);
      try {
        await vscode.commands.executeCommand("OneHDL.core.definition");
        const target = vscode.window.activeTextEditor;
        assert.equal(relativeSource(target.document.uri.fsPath), "rtl/child.v");
        assert.equal(target.document.getText(target.selection), "child");
        checks.push("Core definition command navigates to the exact declaration");
      } finally {
        await vscode.window.showTextDocument(topDoc);
      }
      const original = status().pid;
      assert.ok(Number.isSafeInteger(original) && original > 1);
      process.kill(original, "SIGTERM");
      await waitFor(() => status().state === "ready" && status().pid !== original && liveChild().startsWith("u_live"),
        "restart after native process exit and replay dirty document");
      const recovered = status().pid;
      await vscode.commands.executeCommand("OneHDL.core.restart");
      await waitFor(() => status().state === "ready" && status().pid !== recovered && liveChild().startsWith("u_live"),
        "manual restart and rehydrate");
      checks.push("Core project graph, process recovery and manual restart with dirty overlay");
      await renameInstance("u_live", "u_changed");
      assert.equal(topDoc.isDirty, true);
      assert.match(fs.readFileSync(topDoc.uri.fsPath, "utf8"), /u_child/u);
    } finally {
      await vscode.commands.executeCommand("workbench.action.files.revert");
    }
    await waitFor(() => liveChild().startsWith("u_child"), "restore saved hierarchy");
    checks.push("Rust tracks unsaved instances and reverts without modifying project sources");

    if (process.env.HDL_SLANG_CLI) {
      await verifiedEditHost(api,extensionRoot,vscode.workspace.getWorkspaceFolder(xprUri),topDoc);
      checks.push("strict Slang verification, two-file edit, undo, stale preview and undo rejection, add port");
    }
    await api.projects.clearVivadoProject(xprUri);
    await waitFor(
      () => !api.projects.sources(xprUri).some((source) => source.origin === "vivado-project"),
      "Vivado binding cleared",
    );
    const rescanned = api.projects.sources(xprUri);
    assert.ok(rescanned.some((source) => relativeSource(source.path) === "rtl/top.sv"));
    checks.push("clearing the binding restores native discovery");

    const addedIndex = (vscode.workspace.workspaceFolders ?? [])
      .findIndex(inProject);
    assert.ok(addedIndex >= 0, "Vivado folder must still be present before removal");
    assert.equal(vscode.workspace.updateWorkspaceFolders(addedIndex, 1), true);
    await waitFor(
      () => vscode.workspace.workspaceFolders?.length === 1 && vscode.workspace.workspaceFolders[0].uri.toString() === initialRoot,
      "initial workspace root preserved",
    );
    checks.push("the added folder can be removed without touching project files");
    if (process.env.ONE_HDL_STRESS === "1") {
      await waitFor(() => vscode.workspace.workspaceFolders?.length === 1, "single remaining root");
      report.stress = await stress(api, workspaceFolders[0].uri, vscode.Uri.file(projectRoot));
      await startupFaults(extensionRoot, workspacePath);
      checks.push("missing, malformed and corrupt Core resources, disposal during startup");
    }
    report = { ...report, passed: true };
  } catch (error) {
    report = { ...report, error: error instanceof Error ? error.stack ?? error.message : String(error) };
    throw error;
  } finally {
    fs.writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`);
  }
};
