const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vscode = require("vscode");
const {
  activateExtensionFromRoot,
  normalizedPath,
} = require("../host/assert-extension-root.cjs");

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(probe, label, timeout = 20000) {
  const end = Date.now() + timeout;
  let value;
  while (Date.now() < end) {
    value = await probe();
    if (value) return value;
    await delay(100);
  }
  throw new Error(`Timed out: ${label}; last=${JSON.stringify(value)}`);
}
function targetUri(item) { return item.targetUri ?? item.uri; }
function targetRange(item) { return item.targetSelectionRange ?? item.range; }
function belongs(uri, folder) {
  const normalized = uri.scheme === "file"
    ? uri.with({ path: path.posix.normalize(uri.path) })
    : uri;
  return vscode.workspace.getWorkspaceFolder(normalized)?.name === folder;
}
exports.run = async () => {
  const root = process.env.HDL_LSP_ROOT;
  const workspace = process.env.HDL_LSP_WORKSPACE;
  const checks = [];
  let api;
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(root, "package.json")));
    const extensionId = `${manifest.publisher}.${manifest.name}`;
    const extension = vscode.extensions.getExtension(extensionId);
    assert.ok(extension, `Development extension not found: ${extensionId}`);
    assert.equal(extension.id, "local.one-verilog");
    const extensionRoot = process.env.HDL_LSP_EXTENSION_ROOT;
    assert.ok(extensionRoot, "HDL_LSP_EXTENSION_ROOT is required");
    assert.equal(
      normalizedPath(extension.extensionPath),
      normalizedPath(extensionRoot),
      "Extension path must match HDL_LSP_EXTENSION_ROOT before activation",
    );
    assert.equal(
      normalizedPath(extension.extensionUri.fsPath),
      normalizedPath(extensionRoot),
      "Extension URI must match HDL_LSP_EXTENSION_ROOT before activation",
    );
    const installedRoot = process.env.HDL_LSP_EXPECTED_EXTENSION_ROOT;
    api = installedRoot
      ? (await activateExtensionFromRoot({
        extensionId,
        extensionRoot: installedRoot,
      })).api
      : await extension.activate();
    const document = async (folder, file) => {
      const doc = await vscode.workspace.openTextDocument(path.join(workspace, folder, file));
      await api.languageServices.ensureDocument(doc);
      return doc;
    };
    const definitions = async (doc, line, character, expectedFile, expectedLine) => {
      const locations = await waitFor(async () => {
        const values = await vscode.commands.executeCommand("vscode.executeDefinitionProvider", doc.uri, new vscode.Position(line, character));
        return values?.length ? values : undefined;
      }, `definition ${doc.uri.fsPath}:${line}:${character}`);
      assert.ok(locations.some((item) => path.normalize(targetUri(item).fsPath) === path.normalize(expectedFile)
        && targetRange(item).start.line === expectedLine), JSON.stringify(locations));
      return locations;
    };
    for (const folder of ["sv-a", "sv-b"]) {
      const top = await document(folder, "top.sv");
      const child = await document(folder, "child.sv");
      const locations = await definitions(top, 5, 3, child.uri.fsPath, 0);
      assert.ok(locations.every((item) => belongs(targetUri(item), folder)), JSON.stringify(locations));
      const references = await vscode.commands.executeCommand("vscode.executeReferenceProvider", child.uri, new vscode.Position(0, 8));
      assert.ok(references.some((item) => item.uri.toString() === top.uri.toString() && item.range.start.line === 5));
      checks.push(`${folder}: cross-file definition/references`);
    }
    for (const folder of ["vhdl-a", "vhdl-b"]) {
      const top = await document(folder, "top.vhd");
      const child = await document(folder, "child.vhd");
      const types = await document(folder, "types.vhd");
      await definitions(top, 2, 20, types.uri.fsPath, 3);
      await definitions(top, 6, 24, types.uri.fsPath, 4);
      const locations = await definitions(top, 13, 33, child.uri.fsPath, 5);
      assert.ok(locations.every((item) => belongs(targetUri(item), folder)), JSON.stringify(locations));
      const references = await vscode.commands.executeCommand("vscode.executeReferenceProvider", child.uri, new vscode.Position(5, 9));
      assert.ok(references.some((item) => item.uri.toString() === top.uri.toString() && item.range.start.line === 13));
      const rename = await vscode.commands.executeCommand("vscode.executeDocumentRenameProvider", child.uri, new vscode.Position(7, 6), "data_i");
      assert.ok(rename instanceof vscode.WorkspaceEdit, "VHDL rename must return semantic edits");
      const edits = rename.entries();
      assert.ok(edits.some(([uri, changes]) => uri.toString() === top.uri.toString() && changes.some((change) => change.range.start.line === 15 && change.newText === "data_i")));
      assert.ok(edits.some(([uri, changes]) => uri.toString() === child.uri.toString() && changes.some((change) => change.range.start.line === 7)));
      assert.ok(edits.every(([uri]) => belongs(uri, folder)), "Rename must stay in its own root");
      const completion = await vscode.commands.executeCommand("vscode.executeCompletionItemProvider", top.uri, new vscode.Position(6, 27));
      assert.ok(completion?.items.some((item) => (typeof item.label === "string" ? item.label : item.label.label).includes("bus_data_t")), JSON.stringify(completion));
      const stdDefinitions = await waitFor(async () => {
        const values = await vscode.commands.executeCommand("vscode.executeDefinitionProvider", types.uri, new vscode.Position(4, 35));
        return values?.length ? values : undefined;
      }, "IEEE standard library definition");
      assert.ok(stdDefinitions.some((item) => /ieee2008/i.test(targetUri(item).fsPath)), "IEEE libraries must resolve");
      checks.push(`${folder}: library definition/references/completion/prepare+rename/IEEE`);
    }
    const sharedDirectory = path.join(workspace, "shared");
    fs.mkdirSync(sharedDirectory);
    const sharedFile = path.join(sharedDirectory, "shared_types.vhd");
    const sharedSource = "package shared_types is\n  subtype shared_word_t is integer;\nend package;\n";
    fs.writeFileSync(sharedFile, sharedSource);
    const sharedUseSource = "library defaultlib;\nuse defaultlib.shared_types.all;\nentity shared_user is\n  port (value : in shared_word_t);\nend entity;\n";
    const sharedUseFile = path.join(workspace, "vhdl-a", "shared_use.vhd");
    fs.writeFileSync(sharedUseFile, sharedUseSource);
    const beforeSharedConfig = api.languageServices.reports().find((report) => report.root.endsWith("vhdl-a"));
    fs.writeFileSync(path.join(workspace, "vhdl-a", "vhdl_ls.toml"), '[libraries]\ndefaultlib.files = ["*.vhd", "../shared/shared_types.vhd"]\n');
    await waitFor(() => api.languageServices.reports().some((report) => report.root === beforeSharedConfig.root
      && report.generation !== beforeSharedConfig.generation && report.state === "running"), "external library configuration reload");
    const sharedUse = await document("vhdl-a", "shared_use.vhd");
    await definitions(sharedUse, 3, 21, vscode.Uri.file(sharedFile).fsPath, 1);
    let sharedRename;
    try {
      sharedRename = await vscode.commands.executeCommand("vscode.executeDocumentRenameProvider", sharedUse.uri, new vscode.Position(3, 21), "renamed_word_t");
    } catch (error) {
      assert.match(String(error), /outside|shared|root/i);
    }
    assert.ok(!sharedRename || sharedRename.size === 0, "A native rename affecting an external library must be rejected in full");
    const boundaryReport = api.languageServices.reports().find((report) => report.root.endsWith("vhdl-a"));
    assert.equal(boundaryReport.rejectedRenameCount, 1);
    assert.ok(boundaryReport.lastRejectedRenameTargets.some((uri) => !belongs(vscode.Uri.parse(uri), "vhdl-a")),
      "The real server response must contain an external edit, rather than an empty or failed backend result");
    assert.equal(fs.readFileSync(sharedFile, "utf8"), sharedSource);
    assert.equal(fs.readFileSync(sharedUseFile, "utf8"), sharedUseSource);
    assert.equal(sharedUse.getText(), sharedUseSource);
    checks.push("shared-library navigation works; native cross-root rename rejected atomically");

    const beforeFileEvents = api.languageServices.reports();
    const rootAEvents = beforeFileEvents.find((report) => report.root.endsWith("vhdl-a"));
    const rootBEvents = beforeFileEvents.find((report) => report.root.endsWith("vhdl-b"));
    const oldChild = vscode.Uri.file(path.join(workspace, "vhdl-a", "child.vhd"));
    const newChild = vscode.Uri.file(path.join(workspace, "vhdl-a", "child_renamed.vhd"));
    const renameFile = new vscode.WorkspaceEdit();
    renameFile.renameFile(oldChild, newChild);
    assert.equal(await vscode.workspace.applyEdit(renameFile), true);
    await waitFor(() => api.languageServices.reports().find((report) => report.root === rootAEvents.root)
      ?.fileOperationNotifications.some((event) => event.method === "workspace/didRenameFiles"), "real A rename notification");
    const renamedTop = await document("vhdl-a", "top.vhd");
    await definitions(renamedTop, 13, 33, newChild.fsPath, 5);
    const untouchedTop = await document("vhdl-b", "top.vhd");
    await definitions(untouchedTop, 13, 33, vscode.Uri.file(path.join(workspace, "vhdl-b", "child.vhd")).fsPath, 5);

    const temporaryVhdl = vscode.Uri.file(path.join(workspace, "vhdl-a", "file_event.vhd"));
    const createFile = new vscode.WorkspaceEdit();
    createFile.createFile(temporaryVhdl);
    assert.equal(await vscode.workspace.applyEdit(createFile), true);
    await waitFor(() => api.languageServices.reports().find((report) => report.root === rootAEvents.root)
      ?.fileOperationNotifications.some((event) => event.method === "workspace/didCreateFiles"), "real A create notification");
    const deleteFile = new vscode.WorkspaceEdit();
    deleteFile.deleteFile(temporaryVhdl);
    assert.equal(await vscode.workspace.applyEdit(deleteFile), true);
    await waitFor(() => api.languageServices.reports().find((report) => report.root === rootAEvents.root)
      ?.fileOperationNotifications.some((event) => event.method === "workspace/didDeleteFiles"), "real A delete notification");
    await delay(200);
    const afterFileEvents = api.languageServices.reports();
    const rootAAfter = afterFileEvents.find((report) => report.root === rootAEvents.root);
    const rootBAfter = afterFileEvents.find((report) => report.root === rootBEvents.root);
    assert.equal(rootAAfter.generation, rootAEvents.generation, "Navigation must update without restarting A");
    assert.equal(rootBAfter.generation, rootBEvents.generation, "Foreign file operations must not restart B");
    assert.equal(rootAAfter.fileOperationNotifications.length, rootAEvents.fileOperationNotifications.length + 3);
    assert.ok(rootAAfter.fileOperationNotifications.every((event) => event.uris.every((uri) => belongs(vscode.Uri.parse(uri), "vhdl-a"))));
    assert.deepEqual(rootBAfter.fileOperationNotifications, rootBEvents.fileOperationNotifications, "B must receive no A file operations");
    checks.push("real workspace create/delete/rename route only to A; A navigation updates and B stays unchanged");

    let reports = api.languageServices.reports();
    assert.equal(reports.length, 4);
    assert.equal(new Set(reports.map((report) => report.pid)).size, 4);
    assert.ok(reports.every((report) => report.state === "running" && report.formatting === false));
    assert.ok(reports.every((report) => Array.isArray(report.registeredFormattingFeatures) && report.registeredFormattingFeatures.length === 0),
      "Live languageclient formatting, rangeFormatting and onTypeFormatting features must be absent");
    const formatting = await document("sv-a", "top.sv");
    const coordinator = new (require(path.join(extension.extensionUri.fsPath, "dist/format/FormatCoordinator.js")).FormatCoordinator)(() => {});
    const token = new vscode.CancellationTokenSource();
    try {
      const expected = await coordinator.formatDocument(formatting, { tabSize: 2, insertSpaces: true }, token.token);
      const actual = await vscode.commands.executeCommand("vscode.executeFormatDocumentProvider", formatting.uri, { tabSize: 2, insertSpaces: true });
      const normalizeEdits = (edits) => edits.map((edit) => ({
        newText: edit.newText, start: [edit.range.start.line, edit.range.start.character],
        end: [edit.range.end.line, edit.range.end.character],
      }));
      assert.deepEqual(normalizeEdits(actual), normalizeEdits(expected), "Editor formatting must agree with M2 edits");
    } finally { coordinator.dispose(); token.dispose(); }
    checks.push("one client per root/family; no duplicate formatting");

    const bad = await document("vhdl-a", "top.vhd");
    const original = bad.getText();
    const edit = new vscode.WorkspaceEdit();
    edit.replace(bad.uri, new vscode.Range(bad.positionAt(0), bad.positionAt(original.length)), "entity broken is\nthis is invalid VHDL\n");
    await vscode.workspace.applyEdit(edit);
    await waitFor(() => vscode.languages.getDiagnostics(bad.uri).some((diagnostic) => diagnostic.source === "VHDL-LS" && diagnostic.severity === vscode.DiagnosticSeverity.Error), "real VHDL diagnostics");
    const restore = new vscode.WorkspaceEdit();
    restore.replace(bad.uri, new vscode.Range(bad.positionAt(0), bad.positionAt(bad.getText().length)), original);
    await vscode.workspace.applyEdit(restore);
    await waitFor(() => !vscode.languages.getDiagnostics(bad.uri).some((diagnostic) => diagnostic.severity === vscode.DiagnosticSeverity.Error), "diagnostics clear after repair");
    checks.push("real diagnostic updates and clearing");

    const folderA = vscode.workspace.workspaceFolders.find((folder) => folder.name === "sv-a");
    const validationRootB = vscode.workspace.workspaceFolders.find((folder) => folder.name === "sv-b");
    const initialValidationReports = api.languageServices.reports();
    const initialVeribleA = initialValidationReports.find((report) =>
      report.root === folderA.uri.toString() && report.family === "verible");
    const initialVeribleB = initialValidationReports.find((report) =>
      report.root === validationRootB.uri.toString() && report.family === "verible");
    const initialVhdlA = initialValidationReports.find((report) =>
      report.root.endsWith("vhdl-a") && report.family === "vhdl");
    assert.ok(initialVeribleA && initialVeribleB && initialVhdlA);
    const invalidSv = "module broken; logic value; assign value = ; endmodule\n";
    fs.writeFileSync(path.join(workspace, "sv-a", "validation-diagnostic.sv"), invalidSv);
    fs.writeFileSync(path.join(workspace, "sv-b", "validation-diagnostic.sv"), invalidSv);
    const validationDocumentA = await document("sv-a", "validation-diagnostic.sv");
    const validationDocumentB = await document("sv-b", "validation-diagnostic.sv");
    await Promise.all([
      waitFor(() => vscode.languages.getDiagnostics(validationDocumentA.uri)
        .some((diagnostic) => diagnostic.source === "Verible"), "Verible diagnostics in A"),
      waitFor(() => vscode.languages.getDiagnostics(validationDocumentB.uri)
        .some((diagnostic) => diagnostic.source === "Verible"), "Verible diagnostics in B"),
    ]);
    const validationConfiguration = vscode.workspace.getConfiguration("hdlToolkit", folderA.uri);
    await validationConfiguration.update(
      "validation.verible.enabled",
      false,
      vscode.ConfigurationTarget.WorkspaceFolder,
    );
    await waitFor(() => !vscode.languages.getDiagnostics(validationDocumentA.uri)
      .some((diagnostic) => diagnostic.source === "Verible"), "Verible diagnostics clear in A");
    assert.ok(vscode.languages.getDiagnostics(validationDocumentB.uri)
      .some((diagnostic) => diagnostic.source === "Verible"), "Disabling A must not clear B");
    const navigationTop = await document("sv-a", "top.sv");
    const navigationChild = await document("sv-a", "child.sv");
    await definitions(
      navigationTop,
      5,
      3,
      navigationChild.uri.fsPath,
      0,
    );
    const disabledReports = api.languageServices.reports();
    assert.equal(
      disabledReports.find((report) =>
        report.root === initialVeribleA.root && report.family === "verible").generation,
      initialVeribleA.generation,
      "Disabling diagnostics must not restart the Verible client",
    );
    assert.equal(
      disabledReports.find((report) =>
        report.root === initialVeribleB.root && report.family === "verible").generation,
      initialVeribleB.generation,
      "Disabling diagnostics in A must not touch B",
    );
    assert.equal(
      disabledReports.find((report) =>
        report.root === initialVhdlA.root && report.family === "vhdl").generation,
      initialVhdlA.generation,
      "Disabling Verible diagnostics must not touch VHDL",
    );

    await validationConfiguration.update(
      "validation.verible.enabled",
      true,
      vscode.ConfigurationTarget.WorkspaceFolder,
    );
    await waitFor(() => api.languageServices.reports().find((report) =>
      report.root === initialVeribleA.root
      && report.family === "verible"
      && report.generation !== initialVeribleA.generation
      && report.state === "running"), "Verible diagnostics re-enable restart");
    await waitFor(() => vscode.languages.getDiagnostics(validationDocumentA.uri)
      .some((diagnostic) => diagnostic.source === "Verible"), "Verible diagnostics restored in A");
    const enabledReports = api.languageServices.reports();
    assert.equal(
      enabledReports.find((report) =>
        report.root === initialVeribleB.root && report.family === "verible").generation,
      initialVeribleB.generation,
      "Re-enabling diagnostics in A must not touch B",
    );
    assert.equal(
      enabledReports.find((report) =>
        report.root === initialVhdlA.root && report.family === "vhdl").generation,
      initialVhdlA.generation,
      "Re-enabling Verible diagnostics must not touch VHDL",
    );
    checks.push("Verible diagnostics setting clears/restores only its root; navigation stays available");

    const configuration = vscode.workspace.getConfiguration("hdlToolkit", folderA.uri);
    const previous = reports.find((report) => report.family === "verible" && report.root === folderA.uri.toString());
    await configuration.update("verible.serverArgs", ["--ruleset=none"], vscode.ConfigurationTarget.WorkspaceFolder);
    await waitFor(() => api.languageServices.reports().find((report) => report.root === previous.root && report.family === "verible" && report.generation !== previous.generation && report.state === "running"), "resource configuration restart");
    assert.equal(api.languageServices.reports().find((report) => report.root.endsWith("sv-b")).generation,
      reports.find((report) => report.root.endsWith("sv-b")).generation);
    checks.push("configuration restart scoped to one root");

    const projectService = api.languageServices.reports().find((report) => report.root.endsWith("vhdl-a"));
    fs.appendFileSync(path.join(workspace, "vhdl-a", "vhdl_ls.toml"), "\n# configuration hot reload\n");
    await waitFor(() => api.languageServices.reports().some((report) => report.root === projectService.root
      && report.generation !== projectService.generation && report.state === "running"), "project library configuration reload");
    checks.push("native project configuration watcher restarts affected root");

    await configuration.update("languageServices.enabled", false, vscode.ConfigurationTarget.WorkspaceFolder);
    await waitFor(() => !api.languageServices.reports().some((report) => report.root === folderA.uri.toString()), "disabled service cleanup");
    assert.ok(Array.isArray(await api.formatDocument(formatting, { tabSize: 2, insertSpaces: true })));
    checks.push("disabled service leaves formatting available");

    const formatterOnly = path.join(workspace, "formatter-only");
    fs.mkdirSync(formatterOnly);
    const formatterName = process.platform === "win32" ? "verible-verilog-format.exe" : "verible-verilog-format";
    const previousDirectory = vscode.workspace.getConfiguration("hdlToolkit", folderA.uri).get("verible.path");
    fs.copyFileSync(path.join(previousDirectory, formatterName), path.join(formatterOnly, formatterName));
    await configuration.update("verible.path", formatterOnly, vscode.ConfigurationTarget.WorkspaceFolder);
    await configuration.update("languageServices.enabled", true, vscode.ConfigurationTarget.WorkspaceFolder);
    await api.languageServices.ensureDocument(formatting);
    await waitFor(() => api.languageServices.reports().some((report) => report.root === folderA.uri.toString() && report.state === "missing"), "missing Verible server");
    assert.ok(Array.isArray(await api.formatDocument(formatting, { tabSize: 2, insertSpaces: true })));
    checks.push("missing Verible LS leaves real Verible formatter available");
    await configuration.update("verible.path", undefined, vscode.ConfigurationTarget.WorkspaceFolder);
    await waitFor(() => api.languageServices.reports().some((report) => report.root === folderA.uri.toString() && report.state === "running"), "re-enable");

    // A real crash restarts once, then remains failed until the explicit command.
    const service = api.languageServices.reports().find((report) => report.root === folderA.uri.toString());
    process.kill(service.pid);
    const restarted = await waitFor(() => api.languageServices.reports().find((report) => report.root === service.root && report.state === "running" && report.restarts === 1), "one crash restart");
    process.kill(restarted.pid);
    await waitFor(() => api.languageServices.reports().some((report) => report.root === service.root && report.state === "failed" && report.restarts === 1), "second crash stops");
    await delay(300);
    await api.languageServices.ensureDocument(formatting);
    assert.equal(api.languageServices.reports().find((report) => report.root === service.root).state, "failed");
    checks.push("real process crash restarts at most once");

    const editor = await vscode.window.showTextDocument(formatting);
    assert.ok(editor);
    await vscode.commands.executeCommand("hdlToolkit.restartLanguageServices");
    assert.equal(api.languageServices.reports().find((report) => report.root === service.root).state, "running");
    const doctor = await vscode.commands.executeCommand("hdlToolkit.doctor");
    assert.equal(doctor.languageServices.services.length, 4);
    checks.push("manual restart and Doctor");

    const folderB = vscode.workspace.workspaceFolders.find((folder) => folder.name === "vhdl-b");
    const vhdlConfig = vscode.workspace.getConfiguration("hdlToolkit", folderB.uri);
    await vhdlConfig.update("vhdlLs.path", path.join(workspace, "missing-server.exe"), vscode.ConfigurationTarget.WorkspaceFolder);
    await waitFor(() => api.languageServices.reports().some((report) => report.root === folderB.uri.toString() && report.state === "missing"), "missing tool diagnosis");
    const vhdlDoc = await document("vhdl-b", "top.vhd");
    assert.ok(Array.isArray(await api.formatDocument(vhdlDoc, { tabSize: 2, insertSpaces: true })));
    checks.push("missing server leaves bundled formatter available");

    const removed = vscode.workspace.workspaceFolders.find((folder) => folder.name === "sv-b");
    const removedPid = api.languageServices.reports().find((report) => report.root === removed.uri.toString()).pid;
    assert.equal(vscode.workspace.updateWorkspaceFolders(removed.index, 1), true);
    await waitFor(() => !api.languageServices.reports().some((report) => report.root === removed.uri.toString()), "removed root cleanup");
    await waitFor(() => { try { process.kill(removedPid, 0); return false; } catch { return true; } }, "removed process exits");
    checks.push("workspace removal stops native server");

    const liveServices = api.languageServices.reports();
    await require(path.join(extension.extensionUri.fsPath, "dist/extension.js")).deactivate();
    assert.deepEqual(api.languageServices.reports(), []);
    for (const service of liveServices.filter((service) => service.state === "running")) {
      await waitFor(() => { try { process.kill(service.pid, 0); return false; } catch { return true; } }, "deactivation process cleanup");
    }
    checks.push("deactivation awaits server shutdown and clears all clients");
    fs.writeFileSync(process.env.HDL_LSP_OUTPUT, JSON.stringify({ passed: true, vscodeVersion: vscode.version, checks, services: reports,
      boundaryEvidence: { rejectedRename: boundaryReport, fileEvents: [rootAAfter, rootBAfter] },
      finalServices: api.languageServices.reports(), extensionPath: extension.extensionUri.fsPath }, null, 2));
  } catch (error) {
    fs.writeFileSync(process.env.HDL_LSP_OUTPUT, JSON.stringify({ passed: false, error: error.stack ?? String(error), checks, services: api?.languageServices.reports() }, null, 2));
    throw error;
  }
};
