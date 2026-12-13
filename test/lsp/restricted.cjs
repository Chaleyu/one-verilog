const vscode = require("vscode");
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const {
  activateExtensionFromRoot,
  normalizedPath,
} = require("../host/assert-extension-root.cjs");

exports.run = async () => {
  try {
    assert.equal(vscode.workspace.isTrusted, false, "This test requires an actually restricted VS Code workspace");
    const manifest = JSON.parse(fs.readFileSync(path.join(process.env.HDL_LSP_ROOT, "package.json")));
    const extensionId = `${manifest.publisher}.${manifest.name}`;
    const extension = vscode.extensions.getExtension(extensionId);
    assert.equal(extension?.id, "chale.one-hdl");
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
    const api = installedRoot
      ? (await activateExtensionFromRoot({
        extensionId,
        extensionRoot: installedRoot,
      })).api
      : await extension.activate();
    const document = await vscode.workspace.openTextDocument(path.join(process.env.HDL_LSP_WORKSPACE, "sv-a", "top.sv"));
    await api.languageServices.ensureDocument(document);
    assert.equal(api.projects.coreStatus().state, "untrusted");
    await vscode.commands.executeCommand("OneHDL.core.restart");
    assert.equal(api.projects.coreStatus().pid, undefined);
    await assert.rejects(api.projects.coreProject(document.uri), /trusted/u);
    await assert.rejects(vscode.commands.executeCommand("OneHDL.slang.preview",document.uri),/trusted native/);
    assert.ok(!fs.existsSync(path.join(path.dirname(document.uri.fsPath),".slang")));
    assert.deepEqual(api.languageServices.reports(), [], "Restricted workspaces must not start language servers");
    await assert.rejects(api.formatDocument(document, { tabSize: 2, insertSpaces: true }), /restricted workspace/);
    const vhdlDocument = await vscode.workspace.openTextDocument({ language: "vhdl", content: "entity highlight_only is\nend entity;\n" });
    await assert.rejects(
      api.formatDocument(vhdlDocument, { tabSize: 2, insertSpaces: true }),
      (error) => error.code === "unsupported-language",
      "VHDL documents must never be formatted even in a trusted host",
    );
    await vscode.commands.executeCommand("OneHDL.restartLanguageServices");
    assert.deepEqual(api.languageServices.reports(), []);
    const svFolder = vscode.workspace.workspaceFolders.find((folder) => folder.name === "sv-a");
    assert.ok(svFolder);
    await api.projects.refresh(svFolder.uri);
    const project = api.projects.reports().find((report) =>
      report.root === svFolder.uri.toString());
    assert.equal(project.status, "missing-tool");
    assert.ok(project.diagnostics > 0, "Restricted SV indexing must explain the missing capability");
    assert.equal(project.declarations, 0, "Restricted SV indexing must not invent declarations");
    const sources = api.projects.sources(svFolder.uri);
    assert.ok(
      sources.some((source) => normalizedPath(source.path) === normalizedPath(path.join(svFolder.uri.fsPath, "top.sv"))),
      "Restricted discovery must still list SV sources",
    );
    const mixedFolder = vscode.workspace.workspaceFolders.find((folder) => folder.name === "sv-b");
    assert.ok(mixedFolder);
    await api.projects.refresh(mixedFolder.uri);
    const mixedVhdlPath = path.join(mixedFolder.uri.fsPath, "mixed.vhd");
    assert.ok(api.projects.sources(mixedFolder.uri).some((source) =>
      normalizedPath(source.path) === normalizedPath(mixedVhdlPath) && source.language === "vhdl"), "Restricted discovery must list mixed.vhd");
    const mixedProject = api.projects.reports().find((report) => report.root === mixedFolder.uri.toString());
    assert.equal(mixedProject.declarations, 1, "Only the built-in VHDL parser should produce a declaration");
    const doctor = await vscode.commands.executeCommand("OneHDL.doctor");
    assert.equal(doctor.languageServices.trusted, false);
    assert.equal(doctor.verible.status, "blocked");
    assert.deepEqual(doctor.languageServices.services, []);
    fs.writeFileSync(process.env.HDL_LSP_OUTPUT, JSON.stringify({ passed: true, vscodeVersion: vscode.version,
      trusted: vscode.workspace.isTrusted, checks: ["restricted host starts no language servers", "native Verible formatter blocked", "VHDL formatting refused as unsupported", "restricted SV static index reports missing tool and no declarations", "VHDL sources use the built-in static parser", "restart and Doctor remain process-free", "Slang configuration blocked"] }, null, 2));
  } catch (error) {
    fs.writeFileSync(process.env.HDL_LSP_OUTPUT, JSON.stringify({ passed: false, error: error.stack ?? String(error), trusted: vscode.workspace.isTrusted }));
    throw error;
  }
};
