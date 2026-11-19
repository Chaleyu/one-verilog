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
    assert.equal(extension?.id, "chale.one-verilog");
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
    for (const [folder, file] of [["sv-a", "top.sv"], ["vhdl-a", "top.vhd"]]) {
      const doc = await vscode.workspace.openTextDocument(path.join(process.env.HDL_LSP_WORKSPACE, folder, file));
      await api.languageServices.ensureDocument(doc);
      assert.deepEqual(api.languageServices.reports(), []);
      if (folder.startsWith("sv")) {
        await assert.rejects(api.formatDocument(doc, { tabSize: 2, insertSpaces: true }), /restricted workspace/);
      } else {
        const edits = await api.formatDocument(doc, { tabSize: 2, insertSpaces: true });
        assert.ok(Array.isArray(edits));
      }
    }
    await vscode.commands.executeCommand("hdlToolkit.restartLanguageServices");
    assert.deepEqual(api.languageServices.reports(), []);
    const svFolder = vscode.workspace.workspaceFolders.find((folder) => folder.name === "sv-a");
    assert.ok(svFolder);
    const mixedVhdlPath = path.join(svFolder.uri.fsPath, "mixed.vhd");
    const decoyVhdlPath = path.join(svFolder.uri.fsPath, "decoy.vhd");
    fs.writeFileSync(mixedVhdlPath, "entity mixed_vhdl is end entity;\n");
    fs.writeFileSync(decoyVhdlPath, "entity decoy_vhdl is end entity;\n");
    fs.writeFileSync(
      path.join(svFolder.uri.fsPath, "vhdl_ls.toml"),
      '[libraries]\nrestricted_mixed.files = ["mixed.vhd"]\n',
    );
    await api.projects.refresh(svFolder.uri);
    const project = api.projects.reports().find((report) =>
      report.root === svFolder.uri.toString());
    assert.equal(project.status, "missing-tool");
    assert.ok(project.diagnostics > 0, "Restricted SV indexing must explain the missing capability");
    assert.ok(project.declarations > 0, "Restricted mixed project must preserve parsed VHDL declarations");
    const sources = api.projects.sources(svFolder.uri);
    assert.ok(
      sources.some((source) => source.path === mixedVhdlPath),
      "Explicit native VHDL library source must be indexed",
    );
    assert.equal(
      sources.some((source) => source.path === decoyVhdlPath),
      false,
      "An unlisted VHDL decoy must remain excluded by the authoritative verible.filelist",
    );
    const declarations = api.generation.declarations(svFolder.uri);
    assert.ok(
      declarations.some((declaration) =>
        declaration.kind === "entity"
        && declaration.name === "mixed_vhdl"
        && declaration.filePath === mixedVhdlPath),
      "Explicit native VHDL library declaration must be parsed",
    );
    assert.equal(
      declarations.some((declaration) =>
        declaration.kind === "entity" && declaration.name === "decoy_vhdl"),
      false,
      "An unlisted VHDL decoy must not produce declarations",
    );
    const vhdlFolder = vscode.workspace.workspaceFolders.find((folder) => folder.name === "vhdl-a");
    assert.ok(vhdlFolder);
    await api.projects.refresh(vhdlFolder.uri);
    const vhdlProject = api.projects.reports().find((report) =>
      report.root === vhdlFolder.uri.toString());
    assert.equal(vhdlProject.status, "ready");
    assert.ok(vhdlProject.declarations > 0, "Bundled VHDL project analysis must remain available");
    const doctor = await vscode.commands.executeCommand("hdlToolkit.doctor");
    assert.equal(doctor.languageServices.trusted, false);
    assert.equal(doctor.verible.status, "blocked");
    assert.deepEqual(doctor.languageServices.services, []);
    fs.writeFileSync(process.env.HDL_LSP_OUTPUT, JSON.stringify({ passed: true, vscodeVersion: vscode.version,
      trusted: vscode.workspace.isTrusted, checks: ["restricted host starts no language servers", "native formatter blocked", "SV static index reports missing tool", "explicit mixed VHDL source is parsed", "unlisted VHDL decoy remains excluded", "bundled VHDL project index and formatter available", "restart and Doctor remain process-free"] }, null, 2));
  } catch (error) {
    fs.writeFileSync(process.env.HDL_LSP_OUTPUT, JSON.stringify({ passed: false, error: error.stack ?? String(error), trusted: vscode.workspace.isTrusted }));
    throw error;
  }
};
