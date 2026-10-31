const vscode = require("vscode");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const delay = (milliseconds) =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

function pathsFromEnvironment() {
  const names = [
    "HDL_CONSTRAINTS_EXTENSION_ROOT",
    "HDL_CONSTRAINTS_SOURCE",
    "HDL_CONSTRAINTS_EXISTING",
    "HDL_CONSTRAINTS_OUTPUT",
  ];
  for (const name of names) {
    assert.ok(process.env[name], `Missing environment variable ${name}`);
  }
  return {
    extensionRoot: path.resolve(process.env.HDL_CONSTRAINTS_EXTENSION_ROOT),
    source: path.resolve(process.env.HDL_CONSTRAINTS_SOURCE),
    existing: path.resolve(process.env.HDL_CONSTRAINTS_EXISTING),
    output: path.resolve(process.env.HDL_CONSTRAINTS_OUTPUT),
  };
}

function isCancelledToken() {
  const source = new vscode.CancellationTokenSource();
  source.cancel();
  return source.token;
}

exports.run = async function run() {
  const paths = pathsFromEnvironment();
  const {
    ConstraintConversionController,
  } = require(path.join(
    paths.extensionRoot,
    "dist",
    "features",
    "ConstraintConversionController.js",
  ));
  const sourceUri = vscode.Uri.file(paths.source);
  const newTarget = path.join(path.dirname(paths.source), "converted.xdc");
  const cancelledTarget = path.join(path.dirname(paths.source), "cancelled.xdc");
  const notifications = [];
  let controller;
  let conflictController;
  try {
    const sourceDocument = await vscode.workspace.openTextDocument(sourceUri);
    await vscode.window.showTextDocument(sourceDocument);
    controller = new ConstraintConversionController({
      topPorts: () => ["clk", "data_i"],
      chooseSaveTarget: async () => vscode.Uri.file(newTarget),
      notify: (level, message) => notifications.push({ level, message }),
    });

    const handler = controller.commandHandlers()["hdlToolkit.convertUcfToXdc"];
    const previewOutcome = await handler(sourceUri);
    assert.equal(previewOutcome.state, "preview");
    const preview = previewOutcome.preview;
    assert.equal(preview.conversion.report.status, "partial");
    assert.equal(fs.existsSync(newTarget), false);
    const xdcDocument = await vscode.workspace.openTextDocument(
      vscode.Uri.parse(preview.xdcDocumentUri),
    );
    const reportDocument = await vscode.workspace.openTextDocument(
      vscode.Uri.parse(preview.reportDocumentUri),
    );
    assert.match(xdcDocument.getText(), /PACKAGE_PIN "L14"/);
    assert.match(xdcDocument.getText(), /create_clock/);
    assert.equal(xdcDocument.getText().includes('"]; puts HACKED'), false);
    assert.match(xdcDocument.getText(), /\\"\\]\\; puts HACKED/);
    const report = reportDocument.getText();
    assert.match(report, /LVCMOS12/);
    assert.match(report, /internal_net/);
    assert.match(report, /legacy_group/);
    assert.match(report, /Status: \*\*PARTIAL\*\*/);
    const legacyItem = preview.conversion.report.items.find((item) =>
      item.raw.includes("TIMEGRP"));
    assert.ok(legacyItem);
    assert.equal(legacyItem.span.start.line, 6);
    assert.equal(legacyItem.span.start.column, 16);

    const saved = await controller.savePreview(
      vscode.Uri.parse(preview.xdcDocumentUri),
      vscode.Uri.file(newTarget),
    );
    assert.equal(saved.state, "saved");
    assert.equal(fs.readFileSync(newTarget, "utf8"), preview.conversion.xdc);
    assert.equal(
      fs.readFileSync(paths.existing, "utf8"),
      "DO NOT OVERWRITE\n",
    );

    const secondPreview = await handler(sourceUri);
    assert.equal(secondPreview.state, "preview");
    const existing = await controller.savePreview(
      vscode.Uri.parse(secondPreview.preview.xdcDocumentUri),
      vscode.Uri.file(paths.existing),
    );
    assert.equal(existing.state, "existing");
    assert.equal(
      fs.readFileSync(paths.existing, "utf8"),
      "DO NOT OVERWRITE\n",
    );

    const cancelledPreview = await handler(sourceUri, isCancelledToken());
    assert.equal(cancelledPreview.state, "cancelled");
    assert.equal(fs.existsSync(cancelledTarget), false);

    const thirdPreview = await handler(sourceUri);
    assert.equal(thirdPreview.state, "preview");
    const cancelledSave = await controller.savePreview(
      vscode.Uri.parse(thirdPreview.preview.xdcDocumentUri),
      vscode.Uri.file(cancelledTarget),
      isCancelledToken(),
    );
    assert.equal(cancelledSave.state, "cancelled");
    assert.equal(fs.existsSync(cancelledTarget), false);

    const fourthPreview = await handler(sourceUri);
    assert.equal(fourthPreview.state, "preview");
    const editedPreviewDocument = await vscode.workspace.openTextDocument(
      vscode.Uri.parse(fourthPreview.preview.xdcDocumentUri),
    );
    await vscode.window.showTextDocument(editedPreviewDocument);
    const previewEditor = vscode.window.activeTextEditor;
    assert.ok(previewEditor);
    await previewEditor.edit((edit) => {
      edit.insert(new vscode.Position(0, 0), "# edited preview\n");
    });
    const stalePreview = await controller.savePreview(
      vscode.Uri.parse(fourthPreview.preview.xdcDocumentUri),
      vscode.Uri.file(path.join(path.dirname(paths.source), "stale-preview.xdc")),
    );
    assert.equal(stalePreview.state, "stale");
    assert.equal(
      fs.existsSync(path.join(path.dirname(paths.source), "stale-preview.xdc")),
      false,
    );

    const saveGuardPreview = await handler(sourceUri);
    assert.equal(saveGuardPreview.state, "preview");
    await vscode.window.showTextDocument(sourceDocument);
    const sourceEditor = vscode.window.activeTextEditor;
    assert.ok(sourceEditor);
    await sourceEditor.edit((edit) => {
      edit.insert(new vscode.Position(0, 0), "# source changed before save\n");
    });
    await sourceDocument.save();
    const staleSourceSave = await controller.savePreview(
      vscode.Uri.parse(saveGuardPreview.preview.xdcDocumentUri),
      vscode.Uri.file(path.join(path.dirname(paths.source), "stale-source.xdc")),
    );
    assert.equal(staleSourceSave.state, "stale");
    assert.equal(
      fs.existsSync(path.join(path.dirname(paths.source), "stale-source.xdc")),
      false,
    );

    let releasePorts;
    const blockedPorts = new Promise((resolve) => {
      releasePorts = resolve;
    });
    conflictController = new ConstraintConversionController({
      topPorts: async () => {
        await blockedPorts;
        return ["clk", "data_i"];
      },
      openPreviewDocument: async (content, language) =>
        await vscode.workspace.openTextDocument({ content, language }),
      showDocument: async () => undefined,
    });
    const stalePending = conflictController.commandHandlers()
      ["hdlToolkit.convertUcfToXdc"](sourceUri);
    await delay(50);
    await vscode.window.showTextDocument(sourceDocument);
    const editor = vscode.window.activeTextEditor;
    assert.ok(editor);
    await editor.edit((edit) => {
      edit.insert(new vscode.Position(0, 0), "# version conflict\n");
    });
    await sourceDocument.save();
    releasePorts();
    const stale = await stalePending;
    assert.equal(stale.state, "stale");

    fs.writeFileSync(paths.output, JSON.stringify({
      passed: true,
      vscodeVersion: vscode.version,
      extensionPath: paths.extensionRoot,
      previewCreated: true,
      explicitSave: true,
      existingFileProtected: true,
      cancellation: true,
      sourceVersionGuard: true,
      utf16Column: legacyItem.span.start.column,
      partialReport: preview.conversion.report.status,
      maliciousTclQuoted: true,
      notifications: notifications.length,
    }, null, 2));
  } catch (error) {
    fs.writeFileSync(paths.output, JSON.stringify({
      passed: false,
      vscodeVersion: vscode.version,
      error: String(error),
      stack: error.stack,
    }, null, 2));
    throw error;
  } finally {
    controller?.dispose();
    conflictController?.dispose();
  }
};
