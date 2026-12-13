const vscode = require("vscode");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {
  activateExtensionFromRoot,
} = require("../host/assert-extension-root.cjs");

const delay = (milliseconds) =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

async function waitFor(probe, label, timeout = 20_000) {
  const deadline = Date.now() + timeout;
  let value;
  while (Date.now() < deadline) {
    value = await probe();
    if (value) return value;
    await delay(100);
  }
  assert.fail(`Timed out: ${label}; last=${JSON.stringify(value)}`);
}

function folderUriString(folderPath) {
  return vscode.Uri.file(folderPath).toString();
}

exports.run = async function run() {
  const extensionRoot = process.env.HDL_VIVADO_PROJECT_EXTENSION_ROOT;
  const workspacePath = process.env.HDL_VIVADO_PROJECT_WORKSPACE;
  const projectRoot = process.env.HDL_VIVADO_PROJECT_SOURCE;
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
    assert.ok(projectRoot, "HDL_VIVADO_PROJECT_SOURCE is required");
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
        .some((folder) => folder.uri.fsPath === projectRoot),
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
      sources.map((source) => path.relative(projectRoot, source.path)).sort(),
      ["rtl/child.v", "rtl/top.sv"],
    );
    assert.ok(sources.every((source) => source.origin === "vivado-project"));
    checks.push("explicit HDL sources are bound");

    const context = api.projects.compilationContext(xprUri);
    assert.ok(context);
    assert.equal(context.root, projectRoot);
    assert.deepEqual(
      context.orderedSources.map((source) => path.relative(projectRoot, source.path)).sort(),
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
    assert.deepEqual(database.files.map((file) => path.relative(projectRoot, file.path)), [
      "rtl/top.sv",
      "rtl/child.v",
    ]);
    assert.deepEqual(database.includeDirectories, [path.join(projectRoot, "rtl", "include")]);
    assert.deepEqual(database.defines, ["WIDTH=8", "DEBUG"]);
    checks.push("the read-only compile database preserves xpr order, top, includes and defines");

    const projectReport = api.projects.reports()
      .find((item) => item.root === folderUriString(projectRoot));
    assert.ok(projectReport);
    assert.equal(projectReport.status, "ready");
    await waitFor(() => /module\|top\|/u.test(
      api.projects.reports().find((item) => item.root === folderUriString(projectRoot))
        ?.topDeclarationId ?? "",
    ), "Vivado TopModule applied to the hierarchy");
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
      await renameInstance("u_live", "u_changed");
      assert.equal(topDoc.isDirty, true);
      assert.match(fs.readFileSync(topDoc.uri.fsPath, "utf8"), /u_child/u);
    } finally {
      await vscode.commands.executeCommand("workbench.action.files.revert");
    }
    await waitFor(() => liveChild().startsWith("u_child"), "restore saved hierarchy");
    checks.push("Rust tracks unsaved instances and reverts without modifying project sources");

    await api.projects.clearVivadoProject(xprUri);
    await waitFor(
      () => !api.projects.sources(xprUri).some((source) => source.origin === "vivado-project"),
      "Vivado binding cleared",
    );
    const rescanned = api.projects.sources(xprUri);
    assert.ok(rescanned.some((source) => path.relative(projectRoot, source.path) === "rtl/top.sv"));
    checks.push("clearing the binding restores native discovery");

    const addedIndex = (vscode.workspace.workspaceFolders ?? [])
      .findIndex((folder) => folder.uri.fsPath === projectRoot);
    if (addedIndex >= 0) {
      assert.equal(vscode.workspace.updateWorkspaceFolders(addedIndex, 1), true);
    }
    await waitFor(
      () => (vscode.workspace.workspaceFolders ?? []).some((folder) => folder.uri.toString() === initialRoot),
      "initial workspace root preserved",
    );
    checks.push("the added folder can be removed without touching project files");
    report = { ...report, passed: true };
  } catch (error) {
    report = { ...report, error: error instanceof Error ? error.stack ?? error.message : String(error) };
    throw error;
  } finally {
    fs.writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`);
  }
};
