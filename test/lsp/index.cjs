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
    assert.equal(extension.id, "chale.one-verilog");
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
      assert.ok(locations.some((item) => normalizedPath(targetUri(item).fsPath) === normalizedPath(expectedFile)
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
    const mixedFile = path.join(workspace, "sv-a", "mixed.vhd");
    fs.writeFileSync(mixedFile, [
      "entity mixed is port (clk: in bit); end entity;",
      "architecture rtl of mixed is",
      "  signal sample: bit;",
      "begin",
      "  sample <= CLK;",
      "end architecture;",
    ].join("\n"));
    const mixed = await document("sv-a", "mixed.vhd");
    assert.equal(mixed.languageId, "vhdl");
    const veribleA = api.languageServices.reports().find((report) => report.root.endsWith("sv-a"));
    assert.equal(veribleA.state, "running");
    assert.ok(veribleA.capabilities.definitionProvider, "Exercise coexistence with Verible definitions");
    await definitions(mixed, 4, 3, mixedFile, 2);
    await definitions(mixed, 4, 13, mixedFile, 0);
    checks.push("VHDL signal and case-insensitive port definitions coexist with Verible in A");

    const beforeFileEvents = api.languageServices.reports();
    const rootAEvents = beforeFileEvents.find((report) => report.root.endsWith("sv-a"));
    const rootBEvents = beforeFileEvents.find((report) => report.root.endsWith("sv-b"));
    const temporaryFile = vscode.Uri.file(path.join(workspace, "sv-a", "file_event.sv"));
    const renamedFile = vscode.Uri.file(path.join(workspace, "sv-a", "file_event_renamed.sv"));
    // VS Code emits workspace events even when Verible registers no file operations.
    const workspaceEvents = [];
    const expectedNotifications = [...rootAEvents.fileOperationNotifications];
    assert.ok(rootAEvents.capabilities, "Expected the server initialize result");
    const applyFileOperation = async (operation, subscribe, edit, uris) => {
      const paths = uris.map((uri) => uri.toString());
      const listener = subscribe(({ files }) => {
        for (const file of files) {
          const actual = file instanceof vscode.Uri ? [file] : [file.oldUri, file.newUri];
          workspaceEvents.push({ operation, uris: actual.map((uri) => uri.toString()) });
        }
      });
      try {
        const index = workspaceEvents.length;
        assert.equal(await vscode.workspace.applyEdit(edit), true);
        const event = await waitFor(() => workspaceEvents[index], `VS Code ${operation}`);
        assert.deepEqual(event, { operation, uris: paths });
      } finally {
        listener.dispose();
      }
      if (rootAEvents.capabilities.workspace?.fileOperations?.[operation]) {
        const method = `workspace/${operation}Files`;
        const index = expectedNotifications.length;
        expectedNotifications.push({ method, uris: paths });
        await waitFor(() => api.languageServices.reports().find((report) => report.root === rootAEvents.root)
          ?.fileOperationNotifications[index], method);
      }
    };
    const createFile = new vscode.WorkspaceEdit();
    createFile.createFile(temporaryFile);
    await applyFileOperation("didCreate", vscode.workspace.onDidCreateFiles, createFile, [temporaryFile]);
    const renameFile = new vscode.WorkspaceEdit();
    renameFile.renameFile(temporaryFile, renamedFile);
    await applyFileOperation("didRename", vscode.workspace.onDidRenameFiles, renameFile, [temporaryFile, renamedFile]);
    const deleteFile = new vscode.WorkspaceEdit();
    deleteFile.deleteFile(renamedFile);
    await applyFileOperation("didDelete", vscode.workspace.onDidDeleteFiles, deleteFile, [renamedFile]);
    const renamedTop = await document("sv-a", "top.sv");
    await definitions(renamedTop, 5, 3, vscode.Uri.file(path.join(workspace, "sv-a", "child.sv")).fsPath, 0);
    const untouchedTop = await document("sv-b", "top.sv");
    await definitions(untouchedTop, 5, 3, vscode.Uri.file(path.join(workspace, "sv-b", "child.sv")).fsPath, 0);
    await delay(200);
    const afterFileEvents = api.languageServices.reports();
    const rootAAfter = afterFileEvents.find((report) => report.root === rootAEvents.root);
    const rootBAfter = afterFileEvents.find((report) => report.root === rootBEvents.root);
    assert.equal(rootAAfter.generation, rootAEvents.generation, "Navigation must update without restarting A");
    assert.equal(rootBAfter.generation, rootBEvents.generation, "Foreign file operations must not restart B");
    assert.deepEqual(rootAAfter.fileOperationNotifications, expectedNotifications);
    assert.deepEqual(rootBAfter.fileOperationNotifications, rootBEvents.fileOperationNotifications, "B must receive no A file operations");
    checks.push("VS Code create/rename/delete in A; notifications match server capabilities; both roots retain navigation");

    let reports = api.languageServices.reports();
    assert.equal(reports.length, 2);
    assert.equal(new Set(reports.map((report) => report.pid)).size, 2);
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

    const bad = await document("sv-a", "top.sv");
    const original = bad.getText();
    const edit = new vscode.WorkspaceEdit();
    edit.replace(bad.uri, new vscode.Range(bad.positionAt(0), bad.positionAt(original.length)), "module broken; logic value; assign value = ; endmodule\n");
    await vscode.workspace.applyEdit(edit);
    await waitFor(() => vscode.languages.getDiagnostics(bad.uri).some((diagnostic) => diagnostic.source === "Verible" && diagnostic.severity === vscode.DiagnosticSeverity.Error), "real Verible diagnostics");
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
    assert.ok(initialVeribleA && initialVeribleB);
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
    const validationConfiguration = vscode.workspace.getConfiguration("OneVerilog", folderA.uri);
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
    checks.push("Verible diagnostics setting clears/restores only its root; navigation stays available");

    const configuration = vscode.workspace.getConfiguration("OneVerilog", folderA.uri);
    const previous = reports.find((report) => report.family === "verible" && report.root === folderA.uri.toString());
    await configuration.update("verible.serverArgs", ["--ruleset=none"], vscode.ConfigurationTarget.WorkspaceFolder);
    await waitFor(() => api.languageServices.reports().find((report) => report.root === previous.root && report.family === "verible" && report.generation !== previous.generation && report.state === "running"), "resource configuration restart");
    assert.equal(api.languageServices.reports().find((report) => report.root.endsWith("sv-b")).generation,
      reports.find((report) => report.root.endsWith("sv-b")).generation);
    checks.push("configuration restart scoped to one root");

    const projectService = api.languageServices.reports().find((report) => report.root.endsWith("sv-a"));
    fs.appendFileSync(path.join(workspace, "sv-a", "verible.filelist"), "\n");
    await waitFor(() => api.languageServices.reports().some((report) => report.root === projectService.root
      && report.generation !== projectService.generation && report.state === "running"), "native project configuration reload");
    checks.push("native project configuration watcher restarts affected root");

    await configuration.update("languageServices.enabled", false, vscode.ConfigurationTarget.WorkspaceFolder);
    await waitFor(() => !api.languageServices.reports().some((report) => report.root === folderA.uri.toString()), "disabled service cleanup");
    assert.ok(Array.isArray(await api.formatDocument(formatting, { tabSize: 2, insertSpaces: true })));
    checks.push("disabled service leaves formatting available");

    const formatterOnly = path.join(workspace, "formatter-only");
    fs.mkdirSync(formatterOnly);
    const formatterName = process.platform === "win32" ? "verible-verilog-format.exe" : "verible-verilog-format";
    const previousDirectory = vscode.workspace.getConfiguration("OneVerilog", folderA.uri).get("verible.path");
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
    await vscode.commands.executeCommand("OneVerilog.restartLanguageServices");
    assert.equal(api.languageServices.reports().find((report) => report.root === service.root).state, "running");
    const doctor = await vscode.commands.executeCommand("OneVerilog.doctor");
    assert.equal(doctor.languageServices.services.length, 2);
    checks.push("manual restart and Doctor");

    const rootService = (folder) => api.languageServices.reports().find((item) => item.root === folder.uri.toString());
    let stableB = rootService(validationRootB);
    const switchBackend = async (backend, family, state) => {
      const old = rootService(folderA);
      await configuration.update("languageServices.backend", backend, vscode.ConfigurationTarget.WorkspaceFolder);
      const current = await waitFor(() => {
        const item = rootService(folderA);
        return item?.family === family && item.state === state && item.generation !== old.generation ? item : undefined;
      }, `switch to ${backend} (${family} ${state})`);
      if (old.pid) await waitFor(() => {
        try { process.kill(old.pid, 0); return false; } catch (error) { return error.code === "ESRCH"; }
      }, "previous language server exits");
      assert.equal(api.languageServices.reports().length, 2);
      assert.equal(rootService(validationRootB).pid, stableB.pid);
      assert.equal(rootService(validationRootB).generation, stableB.generation);
      assert.deepEqual(current.registeredFormattingFeatures, []);
      return current;
    };
    if (process.env.HDL_LSP_SLANG_DIR) {
      const selected = await switchBackend("auto", "slang", "running");
      assert.equal(normalizedPath(path.dirname(selected.executable)), normalizedPath(process.env.HDL_LSP_SLANG_DIR));
      assert.ok(selected.capabilities.definitionProvider);
      await definitions(formatting, 5, 3, navigationChild.uri.fsPath, 0);
      await definitions(mixed, 4, 3, mixedFile, 2);
      await waitFor(() => vscode.languages.getDiagnostics(validationDocumentA.uri)
        .some((diagnostic) => diagnostic.source === "Slang"), "Slang syntax error");
      assert.ok(Array.isArray(await api.formatDocument(formatting, { tabSize: 2, insertSpaces: true })));
      checks.push(`auto selects ${selected.serverInfo?.name ?? "slang-server"} alongside B Verible, with diagnostics, navigation and independent formatting`);
      const configB = vscode.workspace.getConfiguration("OneVerilog", validationRootB.uri);
      await configB.update("languageServices.backend", "slang", vscode.ConfigurationTarget.WorkspaceFolder);
      await waitFor(() => rootService(validationRootB)?.family === "slang"
        && rootService(validationRootB).state === "running", "second Slang root");
      assert.notEqual(rootService(validationRootB).pid, selected.pid);
      assert.equal(rootService(folderA).pid, selected.pid);
      await definitions(untouchedTop, 5, 3, path.join(workspace, "sv-b", "child.sv"), 0);
      await definitions(formatting, 5, 3, navigationChild.uri.fsPath, 0);
      checks.push("two Slang roots resolve same-name modules independently");
      await configB.update("languageServices.backend", "verible", vscode.ConfigurationTarget.WorkspaceFolder);
      await waitFor(() => rootService(validationRootB)?.family === "verible"
        && rootService(validationRootB).state === "running", "restore second Verible root");
      stableB = rootService(validationRootB);
      await switchBackend("verible", "verible", "running");
      await configuration.update("languageServices.slangServerPath", path.join(workspace, "absent-server"),
        vscode.ConfigurationTarget.WorkspaceFolder);
      await api.languageServices.ensureDocument(formatting);
    }
    const missing = await switchBackend("slang", "slang", "missing");
    assert.match(missing.diagnostic, /slang-server/);
    assert.equal(missing.pid, undefined);
    await definitions(formatting, 5, 3, navigationChild.uri.fsPath, 0);
    await switchBackend("auto", "verible", "running");
    checks.push("missing explicit Slang retains built-in navigation, auto restores Verible without restarting B");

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
      boundaryEvidence: { workspaceEvents, fileEvents: [rootAAfter, rootBAfter] },
      finalServices: api.languageServices.reports(), extensionPath: extension.extensionUri.fsPath }, null, 2));
  } catch (error) {
    fs.writeFileSync(process.env.HDL_LSP_OUTPUT, JSON.stringify({ passed: false, error: error.stack ?? String(error), checks, services: api?.languageServices.reports() }, null, 2));
    throw error;
  }
};
