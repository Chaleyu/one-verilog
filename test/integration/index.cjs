const vscode = require("vscode");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {
  activateExtensionFromRoot,
} = require("../host/assert-extension-root.cjs");

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function replaceDocumentText(document, text) {
  const edit = new vscode.WorkspaceEdit();
  edit.replace(
    document.uri,
    new vscode.Range(document.positionAt(0), document.positionAt(document.getText().length)),
    text,
  );
  return vscode.workspace.applyEdit(edit);
}
async function waitFor(probe, label, timeout = 20_000) {
  const end = Date.now() + timeout;
  let value;
  while (Date.now() < end) {
    value = await probe();
    if (value) return value;
    await delay(100);
  }
  throw new Error(`Timed out: ${label}; last=${JSON.stringify(value)}`);
}
const samePath = (left, right) =>
  path.normalize(left).toLowerCase() === path.normalize(right).toLowerCase();
const summarizeRootReport = (report) => report && ({
  root: report.root,
  name: report.name,
  status: report.status,
  generation: report.generation,
  declarations: report.declarations,
  sources: report.sources,
  topDeclarationId: report.topDeclarationId,
});
const summarizeRootReports = (reports) => reports.map(summarizeRootReport);

function createMemoryWorkspaceState() {
  const values = new Map();
  return {
    get(key, defaultValue) {
      return values.has(key) ? values.get(key) : defaultValue;
    },
    async update(key, value) {
      if (value === undefined) values.delete(key);
      else values.set(key, value);
    },
    keys() {
      return [...values.keys()];
    },
  };
}

function writeFailureReport(output, report) {
  if (!output) {
    console.error(`Integration failure before output path was available: ${JSON.stringify(report)}`);
    return;
  }
  try {
    fs.mkdirSync(path.dirname(output), { recursive: true });
    fs.writeFileSync(output, JSON.stringify(report, null, 2));
  } catch (error) {
    console.error(
      `Unable to write integration failure report: ${String(error)}\n${JSON.stringify(report, null, 2)}`,
    );
  }
}

function writeCheckpoint(checkpoint, phase, details = {}) {
  if (!checkpoint) return;
  try {
    fs.mkdirSync(path.dirname(checkpoint), { recursive: true });
    fs.appendFileSync(checkpoint, `${JSON.stringify({
      timestamp: new Date().toISOString(),
      pid: process.pid,
      phase,
      workspaceFolders: vscode.workspace.workspaceFolders?.map(
        (folder) => folder.uri.toString(),
      ) ?? [],
      ...details,
    })}\n`);
  } catch (error) {
    console.error(`Unable to append integration checkpoint: ${String(error)}`);
  }
}

exports.run = async function run() {
  let phase = "environment";
  const root = process.env.HDL_INTEGRATION_ROOT;
  const workspace = process.env.HDL_INTEGRATION_WORKSPACE;
  const expectedWorkspaceFile = process.env.HDL_INTEGRATION_WORKSPACE_FILE;
  const output = process.env.HDL_INTEGRATION_OUTPUT;
  const checkpoint = process.env.HDL_INTEGRATION_CHECKPOINT;
  const setPhase = (next, details = {}) => {
    phase = next;
    writeCheckpoint(checkpoint, phase, details);
  };
  let checksProject;
  let api;
  let projectProbeDiagnostics = {
    stage: "not-started",
    reports: [],
    compilationContext: null,
  };

  try {
    setPhase("environment", {
      vscodeVersion: vscode.version,
      root,
      workspace,
      output,
      expectedWorkspaceFile,
      actualWorkspaceFile: vscode.workspace.workspaceFile?.fsPath ?? null,
      workspaceFolderCount: vscode.workspace.workspaceFolders?.length ?? 0,
    });
    assert.ok(root, "HDL_INTEGRATION_ROOT is required");
    assert.ok(workspace, "HDL_INTEGRATION_WORKSPACE is required");
    assert.ok(
      expectedWorkspaceFile,
      "HDL_INTEGRATION_WORKSPACE_FILE is required",
    );
    assert.ok(output, "HDL_INTEGRATION_OUTPUT is required");
    assert.ok(vscode.workspace.workspaceFile, "Workspace file was not opened");
    assert.equal(
      samePath(vscode.workspace.workspaceFile.fsPath, expectedWorkspaceFile),
      true,
      "Workspace file must match the run-owned integration workspace",
    );
    assert.equal(
      vscode.workspace.workspaceFolders?.length,
      1,
      "Integration workspace must initially contain one folder",
    );
    setPhase("manifest");
    const manifest = JSON.parse(
      fs.readFileSync(path.join(root, "package.json"), "utf8"),
    );
    const extensionId = `${manifest.publisher}.${manifest.name}`;
    setPhase("extension-discovery");
    const extension = vscode.extensions.getExtension(extensionId);
    assert.ok(extension, `Development extension not found: ${extensionId}`);
    assert.equal(extension.id, "chale.one-verilog");
    assert.equal(extension.packageJSON.name, "one-verilog");
    assert.equal(extension.packageJSON.displayName, "one-verilog");
    assert.equal(
      samePath(extension.extensionPath, root),
      true,
      "Extension path must match HDL_INTEGRATION_ROOT before activation",
    );
    assert.equal(
      samePath(extension.extensionUri.fsPath, root),
      true,
      "Extension URI must match HDL_INTEGRATION_ROOT before activation",
    );
    setPhase("extension-activation");
    const installedRoot = process.env.HDL_INTEGRATION_EXPECTED_EXTENSION_ROOT;
    if (installedRoot) {
      await activateExtensionFromRoot({
        extensionId,
        extensionRoot: installedRoot,
      });
    } else {
      await extension.activate();
    }
    assert.equal(extension.isActive, true, "Extension did not activate");
    const veribleDirectory = process.env.HDL_INTEGRATION_VERIBLE_DIR;
    assert.ok(veribleDirectory, "HDL_INTEGRATION_VERIBLE_DIR is required");
    setPhase("configuration");
    const hdlConfiguration = vscode.workspace.getConfiguration("hdlToolkit");
    await hdlConfiguration.update(
      "verible.path",
      veribleDirectory,
      vscode.ConfigurationTarget.Global,
    );
    await hdlConfiguration.update(
      "tools.timeoutMs",
      10_000,
      vscode.ConfigurationTarget.Global,
    );

    setPhase("integration-checks");
    const probeRootPath = path.join(path.dirname(workspace), "project-probe-root");
    fs.mkdirSync(probeRootPath, { recursive: true });
    const probeTopFile = path.join(workspace, "persistence-top.sv");
    const probeChildFile = path.join(workspace, "persistence-child.sv");
    const probeOtherFile = path.join(probeRootPath, "other-root.sv");
    fs.writeFileSync(
      probeTopFile,
      "module persistence_top; cross_root_child u_child(); endmodule\n",
    );
    fs.writeFileSync(probeChildFile, "module cross_root_child; endmodule\n");
    fs.writeFileSync(probeOtherFile, "module other_root_top; endmodule\n");
    const probeRootUri = vscode.Uri.file(probeRootPath);
    setPhase("before-workspace-folders-update", {
      workspaceFolderCount: vscode.workspace.workspaceFolders.length,
    });
    const workspaceFoldersUpdateReturned = vscode.workspace.updateWorkspaceFolders(
      vscode.workspace.workspaceFolders.length,
      0,
      { uri: probeRootUri, name: "project-probe-root" },
    );
    setPhase("after-workspace-folders-update-call", {
      returned: workspaceFoldersUpdateReturned,
      workspaceFolderCount: vscode.workspace.workspaceFolders?.length ?? 0,
    });
    assert.equal(workspaceFoldersUpdateReturned, true);
    await waitFor(() => vscode.workspace.workspaceFolders?.length === 2, "probe workspace roots");
    setPhase("after-workspace-folders-update-ready");

    const durable = createMemoryWorkspaceState();
    const probeChannel = vscode.window.createOutputChannel("HDL project persistence probe");
    const {
      ProjectWorkspaceController,
    } = require(path.join(root, "dist/features/ProjectWorkspaceController.js"));
    class ProbeProjectWorkspaceController extends ProjectWorkspaceController {
      registerCommands() {}
    }
    const makeProbeController = () => new ProbeProjectWorkspaceController(
      { workspaceState: durable, subscriptions: [] },
      probeChannel,
      () => {},
    );
    const probeFolder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(probeTopFile));
    const initialProbeController = makeProbeController();
    let restartedProbeController;
    try {
      await waitFor(() => {
        const report = initialProbeController.reports().find((candidate) =>
          candidate.root === probeFolder.uri.toString());
        return report?.status === "ready" && report.declarations >= 2;
      }, "project persistence probe initial index");
      projectProbeDiagnostics = {
        stage: "first-root-ready",
        reports: initialProbeController.reports(),
        compilationContext: initialProbeController.compilationContext(
          probeFolder.uri,
        ) ?? null,
      };
      assert.deepEqual(
        initialProbeController.declarations(probeFolder.uri)
          .map((declaration) => declaration.name)
          .sort(),
        ["cross_root_child", "persistence_top"],
      );
      assert.deepEqual(
        initialProbeController.sources(probeFolder.uri)
          .map((source) => path.basename(source.path))
          .sort(),
        ["persistence-child.sv", "persistence-top.sv"],
      );
      const initialContext = initialProbeController.compilationContext(probeFolder.uri);
      assert.ok(initialContext);
      assert.equal(initialContext.root, probeFolder.uri.fsPath);
      assert.equal(initialContext.sources, initialContext.orderedSources);
      assert.deepEqual(
        initialContext.orderedSources
          .map((source) => path.basename(source.path))
          .sort(),
        ["persistence-child.sv", "persistence-top.sv"],
      );
      assert.equal(
        initialProbeController.configuration(probeFolder.uri)?.root,
        probeFolder.uri.fsPath,
      );
      const {
        ProjectFileTreeDataProvider,
      } = require(path.join(root, "dist/features/ProjectFileTreeProvider.js"));
      const fileTree = new ProjectFileTreeDataProvider();
      const fileTreeManager = {
        snapshot: () => ({
          root: initialContext.root,
          generation: 1,
          status: "ready",
        }),
        compilationContext: () => initialContext,
      };
      const secondProbeFolder = vscode.workspace.getWorkspaceFolder(probeRootUri);
      assert.ok(secondProbeFolder);
      setPhase("waiting-second-project-root");
      let secondProbeContext;
      try {
        secondProbeContext = await waitFor(() => {
          const reports = initialProbeController.reports();
          const secondReport = reports.find((report) =>
            report.root === probeRootUri.toString());
          const context = secondReport?.status === "ready"
            ? initialProbeController.compilationContext(probeRootUri)
            : undefined;
          projectProbeDiagnostics = {
            stage: "waiting-second-root",
            reports,
            secondRootReport: secondReport ?? null,
            compilationContext: context ?? null,
            firstRootDeclarations: initialProbeController.declarations(
              probeFolder.uri,
            ),
            secondRootDeclarations: initialProbeController.declarations(
              probeRootUri,
            ),
            firstRootSources: initialProbeController.sources(probeFolder.uri),
            secondRootSources: initialProbeController.sources(probeRootUri),
          };
          return context;
        }, "second project root ready with compilation context");
        setPhase("second-project-root-ready", {
          secondRootReport: projectProbeDiagnostics.secondRootReport,
          compilationContext: projectProbeDiagnostics.compilationContext,
        });
      } catch (error) {
        throw new Error(
          `${error instanceof Error ? error.message : String(error)}; `
          + `actual=${JSON.stringify(projectProbeDiagnostics)}`,
          { cause: error },
        );
      }
      assert.ok(secondProbeContext);
      const secondFileTreeManager = {
        snapshot: () => ({
          root: secondProbeContext.root,
          generation: 1,
          status: "ready",
        }),
        compilationContext: () => secondProbeContext,
      };
      try {
        fileTree.setProjects([
          { manager: fileTreeManager, folder: probeFolder },
          { manager: secondFileTreeManager, folder: secondProbeFolder },
        ]);
        const fileRoots = fileTree.getChildren();
        assert.equal(fileRoots.length, 2);
        const firstFileRoot = fileRoots.find((item) =>
          item.folder.uri.toString() === probeFolder.uri.toString());
        assert.ok(firstFileRoot);
        const secondFileRoot = fileRoots.find((item) =>
          item.folder.uri.toString() === probeRootUri.toString());
        assert.ok(secondFileRoot);
        const fileItems = fileTree.getChildren(firstFileRoot);
        assert.deepEqual(
          fileItems.map((item) => item.label).sort(),
          ["persistence-child.sv", "persistence-top.sv"],
        );
        const sourceItem = fileItems.find((item) =>
          item.contextValue === "hdlToolkit.projectFilesSource");
        assert.ok(sourceItem);
        assert.equal(sourceItem.command?.command, "hdlToolkit.openProjectLocation");
        assert.equal(
          samePath(
            sourceItem.command.arguments[0].fsPath,
            sourceItem.resourceUri.fsPath,
          ),
          true,
        );
        assert.deepEqual(
          fileTree.getChildren(secondFileRoot).map((item) =>
            item.contextValue === "hdlToolkit.projectFilesSource"
              ? item.label
              : item.label),
          ["other-root.sv"],
        );
      } finally {
        fileTree.dispose();
      }
      await initialProbeController.setTop(probeFolder.uri, "persistence_top");
      const topStateKey = `hdlToolkit.project.top:${probeFolder.uri.toString()}`;
      const storedTop = durable.get(topStateKey);
      assert.equal(storedTop?.name, "persistence_top");
      initialProbeController.dispose();

      restartedProbeController = makeProbeController();
      restartedProbeController.reports();
      restartedProbeController.hierarchy(probeFolder.uri);
      assert.deepEqual(
        restartedProbeController.declarations(probeFolder.uri),
        [],
        "An idle controller must not expose stale declarations",
      );
      assert.deepEqual(
        restartedProbeController.sources(probeFolder.uri),
        [],
        "An idle controller must not expose stale sources",
      );
      assert.equal(restartedProbeController.compilationContext(probeFolder.uri), undefined);
      assert.equal(restartedProbeController.configuration(probeFolder.uri), undefined);
      assert.deepEqual(
        durable.get(topStateKey),
        storedTop,
        "An idle restarted controller must not clear the stored top",
      );
      await waitFor(() => {
        const report = restartedProbeController.reports().find((candidate) =>
          candidate.root === probeFolder.uri.toString());
        return report?.status === "ready"
          && report.topDeclarationId === storedTop.id;
      }, "stored top restored after controller restart");
      assert.equal(
        restartedProbeController.hierarchy(probeFolder.uri)[0]?.label,
        "persistence_top",
      );
      assert.ok(
        restartedProbeController.declarations(probeFolder.uri)
          .some((declaration) => declaration.name === "persistence_top"),
      );
      if (!vscode.window.activeTextEditor) {
        assert.deepEqual(
          restartedProbeController.declarations(),
          [],
          "A multi-root controller must not select the first root without a resource",
        );
        assert.deepEqual(
          restartedProbeController.sources(),
          [],
          "A multi-root controller must not select the first source root without a resource",
        );
        assert.equal(restartedProbeController.compilationContext(), undefined);
        assert.equal(restartedProbeController.configuration(), undefined);
      }

      const beforeCrossRootRename = await waitFor(() => {
        const reports = restartedProbeController.reports();
        const firstRoot = reports.find((report) =>
          report.root === probeFolder.uri.toString());
        const secondRoot = reports.find((report) =>
          report.root === probeRootUri.toString());
        return firstRoot?.status === "ready"
          && secondRoot?.status === "ready"
          && firstRoot.sources === 2
          && secondRoot.sources === 1
          ? reports
          : undefined;
      }, "both project roots ready before cross-root rename");
      const beforeFirstRoot = beforeCrossRootRename.find((report) =>
        report.root === probeFolder.uri.toString());
      const beforeSecondRoot = beforeCrossRootRename.find((report) =>
        report.root === probeRootUri.toString());
      assert.ok(beforeFirstRoot && beforeSecondRoot);
      const crossRootDestination = path.join(probeRootPath, "persistence-child.sv");
      const crossRootEdit = new vscode.WorkspaceEdit();
      crossRootEdit.renameFile(
        vscode.Uri.file(probeChildFile),
        vscode.Uri.file(crossRootDestination),
      );
      assert.equal(await vscode.workspace.applyEdit(crossRootEdit), true);
      let afterCrossRootRename;
      try {
        afterCrossRootRename = await waitFor(() => {
          const reports = restartedProbeController.reports();
          afterCrossRootRename = reports;
          const firstRoot = reports.find((report) =>
            report.root === probeFolder.uri.toString());
          const secondRoot = reports.find((report) =>
            report.root === probeRootUri.toString());
          return firstRoot?.status === "ready"
            && secondRoot?.status === "ready"
            && firstRoot.generation > beforeFirstRoot.generation
            && secondRoot.generation > beforeSecondRoot.generation
            && firstRoot.sources === beforeFirstRoot.sources - 1
            && secondRoot.sources === beforeSecondRoot.sources + 1
            ? reports
            : undefined;
        }, "cross-root rename updates both project roots");
      } catch (error) {
        throw new Error(
          `${error.message}\n`
          + `Before root reports: ${JSON.stringify(summarizeRootReports(beforeCrossRootRename))}\n`
          + `After root reports: ${JSON.stringify(summarizeRootReports(afterCrossRootRename ?? []))}`,
        );
      }
      const topAfterRename = restartedProbeController.hierarchy(probeFolder.uri)[0];
      assert.equal(topAfterRename?.label, "persistence_top");
      assert.equal(
        topAfterRename?.children.find((node) =>
          node.instance?.name === "u_child")?.state,
        "unresolved",
        "The source root must drop the declaration moved to another workspace root",
      );
      assert.ok(
        restartedProbeController.hierarchy(probeRootUri).some((node) =>
          node.label === "cross_root_child"),
        "The destination root must index the moved declaration",
      );
      assert.deepEqual(
        restartedProbeController.declarations(probeFolder.uri)
          .map((declaration) => declaration.name),
        ["persistence_top"],
      );
      assert.ok(
        restartedProbeController.declarations(probeRootUri)
          .some((declaration) => declaration.name === "cross_root_child"),
      );
      assert.deepEqual(
        restartedProbeController.sources(probeFolder.uri)
          .map((source) => path.basename(source.path)),
        ["persistence-top.sv"],
      );
      assert.deepEqual(
        restartedProbeController.sources(probeRootUri)
          .map((source) => path.basename(source.path))
          .sort(),
        ["other-root.sv", "persistence-child.sv"],
      );
      assert.deepEqual(
        restartedProbeController.compilationContext(probeRootUri)
          ?.orderedSources.map((source) => path.basename(source.path))
          .sort(),
        ["other-root.sv", "persistence-child.sv"],
      );

      const duplicateTopFile = path.join(workspace, "persistence-top-duplicate.sv");
      const renamedTopFile = path.join(workspace, "persistence-top-moved.sv");
      fs.writeFileSync(duplicateTopFile, "module persistence_top; endmodule\n");
      await waitFor(() => restartedProbeController
        .declarations(probeFolder.uri)
        .filter((declaration) => declaration.name === "persistence_top").length === 2,
      "duplicate top candidate index");
      const ambiguityRename = new vscode.WorkspaceEdit();
      ambiguityRename.renameFile(
        vscode.Uri.file(probeTopFile),
        vscode.Uri.file(renamedTopFile),
      );
      assert.equal(await vscode.workspace.applyEdit(ambiguityRename), true);
      await waitFor(() => {
        const report = restartedProbeController.reports().find((candidate) =>
          candidate.root === probeFolder.uri.toString());
        return report?.status === "ready"
          && report.topDeclarationId === undefined
          && durable.get(topStateKey) === undefined;
      }, "ready multi-candidate top cleanup");

      const topCandidates = restartedProbeController
        .declarations(probeFolder.uri)
        .filter((declaration) => declaration.name === "persistence_top");
      assert.equal(topCandidates.length, 2);
      const selectedTop = topCandidates.find((declaration) =>
        samePath(declaration.filePath, renamedTopFile));
      assert.ok(selectedTop);
      const otherTop = topCandidates.find((declaration) =>
        declaration.id !== selectedTop.id);
      assert.ok(otherTop);
      await restartedProbeController.setTop(probeFolder.uri, selectedTop.id);
      assert.equal(durable.get(topStateKey).id, selectedTop.id);

      const deleteOtherTop = new vscode.WorkspaceEdit();
      deleteOtherTop.deleteFile(vscode.Uri.file(otherTop.filePath));
      assert.equal(await vscode.workspace.applyEdit(deleteOtherTop), true);
      await waitFor(() => {
        const report = restartedProbeController.reports().find((candidate) =>
          candidate.root === probeFolder.uri.toString());
        return report?.status === "ready"
          && report.declarations === 1
          && report.topDeclarationId === selectedTop.id;
      }, "selected top remains after duplicate deletion");

      const deleteSelectedTop = new vscode.WorkspaceEdit();
      deleteSelectedTop.deleteFile(vscode.Uri.file(selectedTop.filePath));
      assert.equal(await vscode.workspace.applyEdit(deleteSelectedTop), true);
      await waitFor(() => {
        const report = restartedProbeController.reports().find((candidate) =>
          candidate.root === probeFolder.uri.toString());
        return report?.status === "ready"
          && report.declarations === 0
          && report.topDeclarationId === undefined
          && durable.get(topStateKey) === undefined;
      }, "ready missing top cleanup");
      checksProject = "dual project-file/static-hierarchy views, controller restart top persistence, declarations API, cross-root rename and ready top cleanup";
    } finally {
      initialProbeController.dispose();
      restartedProbeController?.dispose();
      probeChannel.dispose();
      fs.rmSync(probeTopFile, { force: true });
      fs.rmSync(path.join(workspace, "persistence-top-moved.sv"), { force: true });
      fs.rmSync(path.join(workspace, "persistence-top-duplicate.sv"), { force: true });
      fs.rmSync(probeChildFile, { force: true });
      fs.rmSync(path.join(probeRootPath, "persistence-child.sv"), { force: true });
      fs.rmSync(probeOtherFile, { force: true });
    }

    await vscode.commands.executeCommand("hdlToolkit.showLog");
    await vscode.commands.executeCommand("hdlToolkit.projectFiles.focus");
    await vscode.commands.executeCommand("hdlToolkit.project.focus");
    api = extension.exports;
    assert.equal(typeof api?.formatDocument, "function", "Formatting API missing");
    assert.equal(typeof api?.formatRange, "function", "Range formatting API missing");

    const doctor = await vscode.commands.executeCommand("hdlToolkit.doctor");
    assert.equal(doctor?.workspaceTrusted, true, "Integration workspace is not trusted");
    assert.equal(doctor?.verible?.status, "available", "Verible Doctor status");
    assert.equal(doctor?.verible?.version, "v0.0-4298-g085eef05");
    assert.equal(doctor?.vhdlFormatter?.status, "available", "VHDL formatter Doctor status");

    assert.equal(typeof api?.projects?.reports, "function", "Project API missing");
    const projectTopSource = [
      "// 中文 🚀 keeps source positions byte-accurate",
      "module child;",
      "endmodule",
      "module cycle_a;",
      "  top u_cycle();",
      "endmodule",
      "module top;",
      "  child u_child();",
      "  child u_ambiguous();",
      "  missing u_missing();",
      "  generate if (1) begin : g_live",
      "    child u_generated();",
      "  end",
      "  endgenerate",
      "  cycle_a u_cycle();",
      "endmodule",
      "",
    ].join("\n");
    const projectTopFile = path.join(workspace, "hierarchy-top.sv");
    const duplicateFile = path.join(workspace, "duplicate-child.sv");
    fs.writeFileSync(projectTopFile, projectTopSource);
    fs.writeFileSync(duplicateFile, "module child; endmodule\n");
    fs.mkdirSync(path.join(workspace, "build"), { recursive: true });
    fs.writeFileSync(path.join(workspace, "build", "ignored.sv"), "module must_not_be_indexed; endmodule\n");
    const folderForProject = vscode.workspace.workspaceFolders[0];
    await api.projects.refresh(folderForProject.uri);
    const readyProject = await waitFor(() => api.projects.reports().find((report) =>
      report.root === folderForProject.uri.toString()
      && report.status === "ready"
      && report.declarations >= 3), "initial project hierarchy index");
    assert.equal(readyProject.truncated, false);
    const initializationPreviews = await api.projects.initializePreviews(folderForProject.uri);
    const filelistPreview = initializationPreviews.find((preview) =>
      preview.fileName === "verible.filelist");
    assert.ok(filelistPreview, "Project initialization preview missing");
    assert.equal(filelistPreview.exists, false);
    assert.match(filelistPreview.content, /hierarchy-top\.sv/);
    assert.equal(
      fs.existsSync(filelistPreview.targetPath),
      false,
      "Project initialization must not write",
    );
    const projectSnapshotDeclarations = api.projects.hierarchy(folderForProject.uri);
    assert.ok(projectSnapshotDeclarations.length > 0, "Static hierarchy root missing");
    await api.projects.setTop(folderForProject.uri, "top");
    const topHierarchy = api.projects.hierarchy(folderForProject.uri);
    assert.equal(topHierarchy.length, 1);
    assert.equal(topHierarchy[0].label, "top");
    const generated = topHierarchy[0].children.find((node) => node.instance?.name === "u_generated");
    assert.equal(generated?.instance?.origin, "generate");
    assert.equal(generated?.instance?.elaboration, "conditional");
    const missing = topHierarchy[0].children.find((node) => node.instance?.name === "u_missing");
    assert.equal(missing?.state, "unresolved");
    const ambiguous = topHierarchy[0].children.find((node) => node.instance?.name === "u_ambiguous");
    assert.equal(ambiguous?.state, "ambiguous");
    const cycle = topHierarchy[0].children.find((node) => node.instance?.name === "u_cycle");
    assert.equal(cycle?.children[0]?.state, "cycle");
    assert.equal(topHierarchy[0].children.some((node) => node.label.includes("must_not_be_indexed")), false);
    const childDeclaration = topHierarchy[0].children.find((node) => node.instance?.name === "u_child");
    assert.equal(childDeclaration?.instance?.nameSpan.start.line, 7);
    await vscode.commands.executeCommand(
      "hdlToolkit.openProjectLocation",
      vscode.Uri.file(projectTopFile),
      childDeclaration.instance.nameSpan.start.line,
      childDeclaration.instance.nameSpan.start.column,
    );
    assert.equal(samePath(vscode.window.activeTextEditor.document.uri.fsPath, projectTopFile), true);
    assert.equal(vscode.window.activeTextEditor.selection.start.line, 7);
    assert.ok(api.projects.reports().find((report) =>
      report.root === folderForProject.uri.toString())?.topDeclarationId);
    await assert.rejects(
      api.projects.setTop(folderForProject.uri, "child"),
      /ambiguous.*child.*duplicate-child\.sv/is,
      "Ambiguous top names must not select the first module",
    );
    assert.equal(api.projects.hierarchy(folderForProject.uri)[0].label, "top");
    checksProject += "; single-root hierarchy, top state, unresolved/ambiguous/cycle/generate and source navigation";

    const secondRootPath = probeRootPath;
    fs.writeFileSync(
      path.join(secondRootPath, "project-b.sv"),
      "module child; endmodule\nmodule top; child u_b(); endmodule\n",
    );
    const secondRootUri = probeRootUri;
    await api.projects.refresh(secondRootUri);
    const secondReady = await waitFor(() => api.projects.reports().find((report) =>
      report.root === secondRootUri.toString()
      && report.status === "ready"
      && report.declarations >= 2), "second-root project index");
    await api.projects.setTop(secondRootUri, "top");
    const secondHierarchy = api.projects.hierarchy(secondRootUri);
    assert.equal(
      samePath(
        secondHierarchy[0].children[0].instance.filePath,
        path.join(secondRootPath, "project-b.sv"),
      ),
      true,
    );
    const firstPaths = topHierarchy[0].children
      .filter((node) => node.instance)
      .map((node) => node.instance.filePath);
    assert.ok(firstPaths.every((file) => file.toLowerCase().startsWith(workspace.toLowerCase())));
    assert.notEqual(
      api.projects.reports().find((report) => report.root === folderForProject.uri.toString()).topDeclarationId,
      api.projects.reports().find((report) => report.root === secondRootUri.toString()).topDeclarationId,
    );
    checksProject += "; per-root same-name isolation and workspaceState top";

    const beforeIncremental = api.projects.reports().find((report) =>
      report.root === folderForProject.uri.toString()).generation;
    fs.writeFileSync(projectTopFile, projectTopSource.replace("missing u_missing();", "child u_replaced();"));
    const afterReplace = await waitFor(() => {
      const report = api.projects.reports().find((candidate) =>
        candidate.root === folderForProject.uri.toString());
      if (report.generation <= beforeIncremental || report.status !== "ready") return undefined;
      const hierarchy = api.projects.hierarchy(folderForProject.uri);
      return hierarchy[0]?.children.some((node) => node.instance?.name === "u_replaced")
        ? hierarchy
        : undefined;
    }, "file change index");
    assert.ok(afterReplace[0].children.some((node) => node.instance?.name === "u_replaced"));

    const duplicateUri = vscode.Uri.file(duplicateFile);
    const deleteEdit = new vscode.WorkspaceEdit();
    deleteEdit.deleteFile(duplicateUri);
    assert.equal(await vscode.workspace.applyEdit(deleteEdit), true);
    await waitFor(() => {
      const hierarchy = api.projects.hierarchy(folderForProject.uri);
      return hierarchy[0]?.children.find((node) => node.instance?.name === "u_ambiguous")?.state === "resolved";
    }, "delete removes duplicate ambiguity");

    const renamedTop = path.join(workspace, "hierarchy-top-renamed.sv");
    const renameEdit = new vscode.WorkspaceEdit();
    renameEdit.renameFile(vscode.Uri.file(projectTopFile), vscode.Uri.file(renamedTop));
    assert.equal(await vscode.workspace.applyEdit(renameEdit), true);
    await waitFor(() => api.projects.hierarchy(folderForProject.uri)[0]
      ?.children.some((node) => node.instance?.filePath && samePath(node.instance.filePath, renamedTop)), "rename refreshes source path");
    checksProject += "; incremental change, delete and rename";


    const virtualContents = new Map();
    const virtualProvider = vscode.workspace.registerTextDocumentContentProvider(
      "hdl-virtual-test",
      {
        provideTextDocumentContent(uri) {
          return virtualContents.get(uri.toString()) ?? "";
        },
      },
    );

    const cases = [
      ["verilog", ".v", "module sample;\nreg value;\nendmodule\n", "//"],
      ["systemverilog", ".sv", "module sample;\nlogic value;\nendmodule\n", "//"],
      ["vhdl", ".vhd", "entity sample is\nend entity;\n", "--"],
    ];
    for (const [languageId, suffix, source, marker] of cases) {
      const file = path.join(workspace, `sample${suffix}`);
      fs.writeFileSync(file, source);
      const document = await vscode.workspace.openTextDocument(file);
      assert.equal(document.languageId, languageId, `Language association for ${suffix}`);
      const editor = await vscode.window.showTextDocument(document, {
        preview: false,
        preserveFocus: false,
      });
      const selection = new vscode.Selection(0, 0, 0, 0);
      editor.selection = selection;
      await waitFor(() => {
        const active = vscode.window.activeTextEditor;
        return active !== undefined
          && active.document.uri.toString() === document.uri.toString()
          && active.document.languageId === languageId
          && active.selection.isEqual(selection)
          && document.isClosed === false
          && document.getText() === source;
      }, `active editor ready for ${languageId} comment configuration`);
      setPhase(`comment-before:${languageId}`, {
        documentUri: document.uri.toString(),
        languageId: document.languageId,
        documentVersion: document.version,
        selection: {
          start: {
            line: editor.selection.start.line,
            character: editor.selection.start.character,
          },
          end: {
            line: editor.selection.end.line,
            character: editor.selection.end.character,
          },
          isEmpty: editor.selection.isEmpty,
        },
        firstLine: document.lineAt(0).text,
        editorMatchesDocument: editor.document.uri.toString() === document.uri.toString(),
        activeEditorMatchesDocument:
          vscode.window.activeTextEditor?.document.uri.toString()
            === document.uri.toString(),
        activeEditorLanguageId: vscode.window.activeTextEditor?.document.languageId ?? null,
      });
      const configName = languageId === "vhdl"
        ? "vhdl.json"
        : languageId === "verilog" ? "verilog.json" : "systemverilog.json";
      const languageConfig = JSON.parse(
        fs.readFileSync(
          path.join(root, "language-configurations", configName),
          "utf8",
        ),
      );
      setPhase(`comment-config:${languageId}`, {
        documentUri: document.uri.toString(),
        languageId: document.languageId,
        documentVersion: document.version,
        firstLine: document.lineAt(0).text,
        lineComment: languageConfig.comments?.lineComment ?? null,
      });
      assert.equal(
        languageConfig.comments?.lineComment,
        marker,
        `Comment configuration for ${languageId}`,
      );
      assert.equal(document.getText(), source, `Language document for ${languageId}`);
    }

    const formattingOptions = { tabSize: 2, insertSpaces: true };
    const fullFormatFile = path.join(workspace, "format-full.sv");
    const fullFormatSource = [
      "\uFEFFmodule format_full;",
      "logic value;",
      "assign value=1'b0;",
      "endmodule",
      "",
    ].join("\r\n");
    const fullFormatDocumentText = fullFormatSource.replace(/^\uFEFF/, "");
    fs.writeFileSync(fullFormatFile, fullFormatSource);
    const fullFormatDocument = await vscode.workspace.openTextDocument(fullFormatFile);
    const fullFormatEditor = await vscode.window.showTextDocument(fullFormatDocument);
    const resourceConfiguration = vscode.workspace.getConfiguration(
      "hdlToolkit",
      fullFormatDocument.uri,
    );

    await resourceConfiguration.update(
      "verible.formatArgs",
      ["--one-verilog-invalid-resource-flag"],
      vscode.ConfigurationTarget.WorkspaceFolder,
    );
    await assert.rejects(
      api.formatDocument(fullFormatDocument, formattingOptions),
      /not an allowed formatter flag/,
      "WorkspaceFolder-scoped Verible arguments must be applied",
    );
    await resourceConfiguration.update(
      "verible.formatArgs",
      undefined,
      vscode.ConfigurationTarget.WorkspaceFolder,
    );

    const fullEdits = await api.formatDocument(fullFormatDocument, formattingOptions);
    const fullWorkspaceEdit = new vscode.WorkspaceEdit();
    fullWorkspaceEdit.set(fullFormatDocument.uri, fullEdits);
    assert.equal(
      await vscode.workspace.applyEdit(fullWorkspaceEdit),
      true,
      "Full format edit was rejected",
    );
    assert.match(fullFormatDocument.getText(), /\r\n  assign value = 1'b0;\r\n/);
    assert.equal(fullFormatDocument.getText().includes("\n\n"), false);
    assert.equal(fullFormatDocument.getText().endsWith("\r\n"), true);
    await fullFormatDocument.save();
    const savedBytes = fs.readFileSync(fullFormatFile);
    assert.deepEqual(
      [...savedBytes.subarray(0, 3)],
      [0xef, 0xbb, 0xbf],
      "Formatting must preserve the file BOM",
    );
    fullFormatEditor.selection = new vscode.Selection(0, 0, 0, 0);
    assert.equal(await replaceDocumentText(fullFormatDocument, fullFormatDocumentText), true);
    assert.equal(
      fullFormatDocument.getText(),
      fullFormatDocumentText,
      "Full format restore",
    );

    const standardEdits = await api.formatDocument(fullFormatDocument, formattingOptions);
    const standardEdit = new vscode.WorkspaceEdit();
    standardEdit.set(fullFormatDocument.uri, standardEdits);
    assert.equal(await vscode.workspace.applyEdit(standardEdit), true);
    assert.match(
      fullFormatDocument.getText(),
      /\r\n +assign value = 1'b0;\r\n/,
      "Format Document API entry",
    );
    assert.equal(await replaceDocumentText(fullFormatDocument, fullFormatDocumentText), true);

    const selectionFile = path.join(workspace, "format-selection.sv");
    const selectionSource = [
      "module format_selection;",
      "logic a;",
      "assign a=1'b0;",
      "endmodule",
      "",
    ].join("\n");
    fs.writeFileSync(selectionFile, selectionSource);
    const selectionDocument = await vscode.workspace.openTextDocument(selectionFile);
    const selectionEditor = await vscode.window.showTextDocument(selectionDocument);
    selectionEditor.selection = new vscode.Selection(1, 0, 2, 0);
    const selectionEdits = await api.formatRange(
      selectionDocument,
      new vscode.Range(1, 0, 2, 1),
      { tabSize: 2, insertSpaces: true },
    );
    const selectionEdit = new vscode.WorkspaceEdit();
    selectionEdit.set(selectionDocument.uri, selectionEdits);
    assert.equal(await vscode.workspace.applyEdit(selectionEdit), true);
    assert.equal(selectionDocument.lineAt(0).text, "module format_selection;");
    assert.equal(selectionDocument.lineAt(1).text.trimStart(), "logic a;");
    assert.notEqual(selectionDocument.lineAt(1).text, "logic a;");
    assert.notEqual(selectionDocument.lineAt(2).text, "assign a=1'b0;");
    assert.equal(await replaceDocumentText(selectionDocument, selectionSource), true);
    const selectedEdits = selectionEdits;
    assert.equal(selectedEdits.length, 1, "Selected lines should produce one edit");
    await assert.rejects(
      api.formatRange(
        selectionDocument,
        new vscode.Range(99, 0, 100, 0),
        { tabSize: 2, insertSpaces: true },
      ),
      /outside the current document/,
      "Out-of-range selection must be rejected",
    );

    const staleFile = path.join(workspace, "stale-version.vhd");
    fs.writeFileSync(staleFile, [
      "entity stale_version is",
      "end entity;",
      "architecture rtl of stale_version is",
      "begin",
      "end architecture;",
      "",
    ].join("\n"));
    const staleDocument = await vscode.workspace.openTextDocument(staleFile);
    const staleEditor = await vscode.window.showTextDocument(staleDocument);
    const { FormatCoordinator: StaleFormatCoordinator } =
      require(path.join(root, "dist/format/FormatCoordinator.js"));
    const staleCoordinator = new StaleFormatCoordinator(() => {}, {
      vhdlFormatter: async (text) => {
        await delay(100);
        return text.replace("begin", "  begin");
      },
    });
    const staleToken = new vscode.CancellationTokenSource();
    try {
      const pendingFormat = staleCoordinator.formatDocument(
        staleDocument,
        formattingOptions,
        staleToken.token,
      );
      await staleEditor.edit((edit) => {
        edit.insert(new vscode.Position(1, 0), "-- edited during formatting\n");
      });
      assert.deepEqual(
        await pendingFormat,
        [],
        "Formatting must not edit a newer document version",
      );
    } finally {
      staleToken.dispose();
      staleCoordinator.dispose();
    }

    const vhdlFile = path.join(workspace, "format-vhdl.vhd");
    const vhdlSource = [
      "entity format_vhdl is",
      "end entity;",
      "",
      "architecture rtl of format_vhdl is",
      "begin",
      "    value <= '1';",
      "end architecture;",
      "",
    ].join("\n");
    fs.writeFileSync(vhdlFile, vhdlSource);
    const vhdlDocument = await vscode.workspace.openTextDocument(vhdlFile);
    const vhdlEditor = await vscode.window.showTextDocument(vhdlDocument);
    const vhdlEdits = await api.formatDocument(
      vhdlDocument,
      { tabSize: 2, insertSpaces: true },
    );
    const vhdlWorkspaceEdit = new vscode.WorkspaceEdit();
    vhdlWorkspaceEdit.set(vhdlDocument.uri, vhdlEdits);
    assert.equal(
      await vscode.workspace.applyEdit(vhdlWorkspaceEdit),
      true,
      "VHDL format edit was rejected",
    );
    assert.match(vhdlDocument.getText(), /architecture rtl of format_vhdl is/);
    assert.match(vhdlDocument.getText(), /\n  value <= '1';\n/);
    vhdlEditor.selection = new vscode.Selection(0, 0, 0, 0);
    assert.equal(await replaceDocumentText(vhdlDocument, vhdlSource), true);
    assert.equal(vhdlDocument.getText(), vhdlSource, "VHDL full format restore");

    const metaRules = path.join(workspace, ".rules.verible_format");
    const guardedDocument = await vscode.workspace.openTextDocument(path.join(workspace, "sample.sv"));
    try {
      for (const metaFlag of ["--version", "--help"]) {
        fs.writeFileSync(metaRules, metaFlag);
        await assert.rejects(api.formatDocument(guardedDocument,
          { tabSize: 2, insertSpaces: true }), /not an allowed formatter flag/);
        assert.equal(fs.readFileSync(path.join(workspace, "sample.sv"), "utf8"),
          "module sample;\nlogic value;\nendmodule\n");
        assert.equal(guardedDocument.getText(), "module sample;\nlogic value;\nendmodule\n");
      }
    } finally {
      fs.rmSync(metaRules, { force: true });
    }

    const { FormatCoordinator } = require(path.join(root, "dist/format/FormatCoordinator.js"));
    const timeoutLogs = [];
    const timeoutCoordinator = new FormatCoordinator((message) => timeoutLogs.push(message));
    const timeoutToken = new vscode.CancellationTokenSource();
    try {
      await hdlConfiguration.update("tools.timeoutMs", 1, vscode.ConfigurationTarget.Global);
      await assert.rejects(timeoutCoordinator.formatDocument(vhdlDocument,
        { tabSize: 2, insertSpaces: true }, timeoutToken.token),
      /VHDL formatt.*(?:timeout|timed out)/i);
      assert.ok(timeoutLogs.some((message) => message.includes("VHDL formatter failed [timeout]")));
      assert.equal(timeoutLogs.some((message) => message.includes("Verible")), false);
      assert.equal(vhdlDocument.getText(), vhdlSource);
    } finally {
      timeoutToken.dispose();
      timeoutCoordinator.dispose();
      await hdlConfiguration.update("tools.timeoutMs", 10_000, vscode.ConfigurationTarget.Global);
    }

    const virtualSvUri = vscode.Uri.parse("hdl-virtual-test:/virtual.sv");
    const virtualSvSource = "module virtual_sv;\nlogic a;\nendmodule\n";
    virtualContents.set(virtualSvUri.toString(), virtualSvSource);
    const virtualSvDocument = await vscode.workspace.openTextDocument(virtualSvUri);
    const providerEdits = await vscode.commands.executeCommand(
      "vscode.executeFormatDocumentProvider",
      virtualSvUri,
      { tabSize: 2, insertSpaces: true },
    );
    assert.equal(
      Array.isArray(providerEdits) ? providerEdits.length : 0,
      0,
      "Verible provider must not register for virtual document schemes",
    );
    await assert.rejects(
      api.formatDocument(
        virtualSvDocument,
        { tabSize: 2, insertSpaces: true },
      ),
      /virtual document scheme/,
      "Direct Verible formatting must reject virtual documents",
    );

    const virtualVhdlUri = vscode.Uri.parse("hdl-virtual-test:/virtual.vhd");
    const virtualVhdlSource = [
      "entity virtual_vhdl is",
      "end entity;",
      "architecture rtl of virtual_vhdl is",
      "begin",
      "value <= '1';",
      "end architecture;",
      "",
    ].join("\n");
    virtualContents.set(virtualVhdlUri.toString(), virtualVhdlSource);
    const virtualVhdlDocument =
      await vscode.workspace.openTextDocument(virtualVhdlUri);
    const virtualVhdlEdits = await api.formatDocument(
      virtualVhdlDocument,
      { tabSize: 2, insertSpaces: true },
    );
    assert.ok(
      virtualVhdlEdits.length > 0,
      "Bundled VHDL worker must remain available in virtual documents",
    );
    virtualProvider.dispose();

    for (const suffix of [".vh", ".svh", ".vhdl"]) {
      const file = path.join(workspace, `header${suffix}`);
      fs.writeFileSync(file, "");
      const document = await vscode.workspace.openTextDocument(file);
      const expected = suffix === ".vh"
        ? "verilog"
        : suffix === ".svh"
          ? "systemverilog"
          : "vhdl";
      assert.equal(document.languageId, expected, `Language association for ${suffix}`);
    }

    const systemVerilogSnippets = JSON.parse(
      fs.readFileSync(path.join(root, "snippets", "systemverilog.json"), "utf8"),
    );
    const assertionSnippet = systemVerilogSnippets.Assertion;
    assert.ok(assertionSnippet, "SystemVerilog assertion snippet missing");
    const snippetFile = path.join(workspace, "snippet-assertion.sv");
    fs.writeFileSync(snippetFile, "");
    const snippetDocument = await vscode.workspace.openTextDocument(snippetFile);
    const snippetEditor = await vscode.window.showTextDocument(snippetDocument);
    await snippetEditor.insertSnippet(
      new vscode.SnippetString(assertionSnippet.body.join("\n")),
    );
    const insertedSnippetText = snippetDocument.getText();
    assert.match(
      insertedSnippetText,
      /\$error\("message"\);/,
      `Snippet insertion must preserve the HDL $error system task. Actual: ${JSON.stringify(insertedSnippetText)}`,
    );

    setPhase("complete");
    fs.writeFileSync(output, JSON.stringify({
      passed: true,
      phase,
      vscodeVersion: vscode.version,
      extensionPath: extension.extensionPath,
      snippetInsertion: "$error preserved",
      veribleVersion: doctor.verible.version,
      veribleFullFormat: "passed",
      veribleSelectionFormat: "passed",
      staleVersionRejected: "passed",
      vhdlFullFormat: "passed",
        flagfileMetaFlagsRejected: "passed",
        vhdlTimeoutBackendReported: "passed",
      virtualVeribleFallback: "passed",
      virtualVhdlFormat: "passed",
      projectHierarchy: checksProject,
    }, null, 2));
  } catch (error) {
    const failure = {
      passed: false,
      phase,
      vscodeVersion: vscode.version,
      error: String(error),
      stack: error.stack,
      root: root ?? null,
      workspace: workspace ?? null,
      output: output ?? null,
      workspaceFolders: vscode.workspace.workspaceFolders?.map((folder) => folder.uri.toString()),
      projects: api?.projects?.reports?.(),
      projectProbe: projectProbeDiagnostics,
    };
    writeFailureReport(output, failure);
    throw error;
  }
};
