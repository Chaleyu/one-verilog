const vscode = require("vscode");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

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
  throw new Error(`Timed out waiting for ${label}: ${JSON.stringify(value)}`);
}

function pathsFromEnvironment() {
  const names = [
    "HDL_CONSTRAINTS_EXTENSION_ROOT",
    "HDL_CONSTRAINTS_SOURCE",
    "HDL_CONSTRAINTS_VHDL_SOURCE",
    "HDL_CONSTRAINTS_DIRECTION_SOURCE",
    "HDL_CONSTRAINTS_NEUTRAL_SOURCE",
    "HDL_CONSTRAINTS_EXISTING",
    "HDL_CONSTRAINTS_OUTPUT",
  ];
  for (const name of names) {
    assert.ok(process.env[name], `Missing environment variable ${name}`);
  }
  return {
    extensionRoot: path.resolve(process.env.HDL_CONSTRAINTS_EXTENSION_ROOT),
    source: path.resolve(process.env.HDL_CONSTRAINTS_SOURCE),
    vhdlSource: path.resolve(process.env.HDL_CONSTRAINTS_VHDL_SOURCE),
    directionSource: path.resolve(process.env.HDL_CONSTRAINTS_DIRECTION_SOURCE),
    neutralSource: path.resolve(process.env.HDL_CONSTRAINTS_NEUTRAL_SOURCE),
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
  const manifest = JSON.parse(
    fs.readFileSync(path.join(paths.extensionRoot, "package.json"), "utf8"),
  );
  const extension = vscode.extensions.getExtension(
    `${manifest.publisher}.${manifest.name}`,
  );
  assert.ok(extension, "Development extension was not loaded");
  const api = await extension.activate();
  assert.ok(api?.constraints, "Constraint conversion API is missing");
  assert.ok(
    (await vscode.commands.getCommands(true)).includes(
      "hdlToolkit.convertUcfToXdc",
    ),
    "Global UCF conversion command is missing",
  );
  assert.ok(
    (await vscode.commands.getCommands(true)).includes(
      "hdlToolkit.saveConvertedXdc",
    ),
    "Global UCF preview save command is missing",
  );
  const sourceUri = vscode.Uri.file(paths.source);
  const vhdlSourceUri = vscode.Uri.file(paths.vhdlSource);
  const directionSourceUri = vscode.Uri.file(paths.directionSource);
  const neutralSourceUri = vscode.Uri.file(paths.neutralSource);
  const newTarget = path.join(path.dirname(paths.source), "converted.xdc");
  const cancelledTarget = path.join(path.dirname(paths.source), "cancelled.xdc");
  let conflictController;
  try {
    const sourceDocument = await vscode.workspace.openTextDocument(sourceUri);
    await vscode.window.showTextDocument(sourceDocument);
    const folder = vscode.workspace.getWorkspaceFolder(sourceUri);
    assert.ok(folder, "UCF source is not in a workspace folder");
    const project = await waitFor(() => {
      const report = api.projects.reports().find((item) =>
        item.root === folder.uri.toString());
      return report?.status === "ready" && report.declarations > 0
        ? report
        : undefined;
    }, "project index for UCF top ports");
    assert.ok(project);
    await api.projects.setTop(folder.uri, "top");
    const previewUcf = (token, resource = sourceUri) => vscode.commands.executeCommand(
      "hdlToolkit.convertUcfToXdc",
      resource,
      token,
    );
    const saveUcfPreview = async (xdcDocumentUri, targetUri) => {
      const previewDocument = vscode.workspace.textDocuments.find((document) =>
        document.uri.toString() === xdcDocumentUri.toString());
      assert.ok(previewDocument, "XDC preview document is not open");
      await vscode.window.showTextDocument(previewDocument);
      const originalSaveDialog = vscode.window.showSaveDialog;
      try {
        vscode.window.showSaveDialog = async () => targetUri;
        return await vscode.commands.executeCommand(
          "hdlToolkit.saveConvertedXdc",
        );
      } finally {
        vscode.window.showSaveDialog = originalSaveDialog;
      }
    };
    const previewOutcome = await previewUcf();
    assert.equal(previewOutcome.state, "preview");
    const preview = previewOutcome.preview;
    assert.equal(preview.conversion.report.status, "partial");
    assert.equal(fs.existsSync(newTarget), false);
    const xdcDocument = vscode.workspace.textDocuments.find((document) =>
      document.uri.toString() === preview.xdcDocumentUri);
    const reportDocument = vscode.workspace.textDocuments.find((document) =>
      document.uri.toString() === preview.reportDocumentUri);
    assert.ok(xdcDocument, "XDC preview document is not open");
    assert.ok(reportDocument, "Conversion report document is not open");
    assert.match(xdcDocument.getText(), /PACKAGE_PIN "L14"/);
    assert.match(xdcDocument.getText(), /create_clock/);
    assert.match(xdcDocument.getText(), /set_input_delay/);
    assert.match(xdcDocument.getText(), /set_output_delay/);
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
    assert.equal(legacyItem.span.start.line, 8);
    assert.equal(legacyItem.span.start.column, 16);

    const saved = await saveUcfPreview(
      vscode.Uri.parse(preview.xdcDocumentUri),
      vscode.Uri.file(newTarget),
    );
    assert.equal(saved.state, "saved");
    assert.equal(fs.readFileSync(newTarget, "utf8"), preview.conversion.xdc);
    assert.equal(
      fs.readFileSync(paths.existing, "utf8"),
      "DO NOT OVERWRITE\n",
    );
    const contextUpdates = [];
    const originalExecuteCommand = vscode.commands.executeCommand;
    vscode.commands.executeCommand = async function executeCommand(
      command,
      ...args
    ) {
      if (
        command === "setContext"
        && args[0] === "oneVerilog.ucfConversionPreviewAvailable"
      ) {
        contextUpdates.push(args[1]);
      }
      return await originalExecuteCommand.call(this, command, ...args);
    };
    try {
      await vscode.window.showTextDocument(xdcDocument);
      await waitFor(
        () => contextUpdates.length > 0,
        "UCF preview context cleanup",
      );
    } finally {
      vscode.commands.executeCommand = originalExecuteCommand;
    }
    assert.equal(contextUpdates.at(-1), false);

    const secondPreview = await previewUcf();
    assert.equal(secondPreview.state, "preview");
    const existing = await saveUcfPreview(
      vscode.Uri.parse(secondPreview.preview.xdcDocumentUri),
      vscode.Uri.file(paths.existing),
    );
    assert.equal(existing.state, "existing");
    assert.equal(
      fs.readFileSync(paths.existing, "utf8"),
      "DO NOT OVERWRITE\n",
    );

    const dialogReportPreview = await previewUcf();
    assert.equal(dialogReportPreview.state, "preview");
    const dialogReportDocument = vscode.workspace.textDocuments.find((document) =>
      document.uri.toString() === dialogReportPreview.preview.reportDocumentUri);
    const dialogReportXdcDocument =
      vscode.workspace.textDocuments.find((document) =>
        document.uri.toString()
          === dialogReportPreview.preview.xdcDocumentUri);
    assert.ok(dialogReportDocument);
    assert.ok(dialogReportXdcDocument);
    await vscode.window.showTextDocument(dialogReportXdcDocument);
    const dialogReportTarget = path.join(
      path.dirname(paths.source),
      "dialog-report-stale.xdc",
    );
    const originalReportDialog = vscode.window.showSaveDialog;
    let dialogReportSave;
    try {
      vscode.window.showSaveDialog = async () => {
        const reportEditor = await vscode.window.showTextDocument(
          dialogReportDocument,
        );
        assert.equal(await reportEditor.edit((edit) => {
          edit.insert(new vscode.Position(0, 0), "<!-- changed in dialog -->\n");
        }), true);
        return vscode.Uri.file(dialogReportTarget);
      };
      dialogReportSave = await vscode.commands.executeCommand(
        "hdlToolkit.saveConvertedXdc",
      );
    } finally {
      vscode.window.showSaveDialog = originalReportDialog;
    }
    assert.equal(dialogReportSave.state, "stale");
    assert.equal(fs.existsSync(dialogReportTarget), false);

    const cancelledPreview = await previewUcf(isCancelledToken());
    assert.equal(cancelledPreview.state, "cancelled");
    assert.equal(fs.existsSync(cancelledTarget), false);

    const thirdPreview = await previewUcf();
    assert.equal(thirdPreview.state, "preview");
    const cancelledSave = await api.constraints.savePreview(
      vscode.Uri.parse(thirdPreview.preview.xdcDocumentUri),
      vscode.Uri.file(cancelledTarget),
      isCancelledToken(),
    );
    assert.equal(cancelledSave.state, "cancelled");
    assert.equal(fs.existsSync(cancelledTarget), false);

    const fourthPreview = await previewUcf();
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
    const stalePreview = await api.constraints.savePreview(
      vscode.Uri.parse(fourthPreview.preview.xdcDocumentUri),
      vscode.Uri.file(path.join(path.dirname(paths.source), "stale-preview.xdc")),
    );
    assert.equal(stalePreview.state, "stale");
    assert.equal(
      fs.existsSync(path.join(path.dirname(paths.source), "stale-preview.xdc")),
      false,
    );

    const saveGuardPreview = await previewUcf();
    assert.equal(saveGuardPreview.state, "preview");
    await vscode.window.showTextDocument(sourceDocument);
    const sourceEditor = vscode.window.activeTextEditor;
    assert.ok(sourceEditor);
    await sourceEditor.edit((edit) => {
      edit.insert(new vscode.Position(0, 0), "# source changed before save\n");
    });
    await sourceDocument.save();
    const staleSourceSave = await api.constraints.savePreview(
      vscode.Uri.parse(saveGuardPreview.preview.xdcDocumentUri),
      vscode.Uri.file(path.join(path.dirname(paths.source), "stale-source.xdc")),
    );
    assert.equal(staleSourceSave.state, "stale");
    assert.equal(
      fs.existsSync(path.join(path.dirname(paths.source), "stale-source.xdc")),
      false,
    );

    await api.projects.setTop(folder.uri, "vhdl_top");
    const vhdlPreview = await previewUcf(undefined, vhdlSourceUri);
    assert.equal(vhdlPreview.state, "preview");
    assert.equal(vhdlPreview.preview.conversion.report.status, "complete");
    const vhdlXdc = vhdlPreview.preview.conversion.xdc;
    for (const pin of ["M1", "N2", "P3"]) {
      assert.match(vhdlXdc, new RegExp(`PACKAGE_PIN "${pin}"`, "u"));
    }
    assert.match(vhdlXdc, /set_input_delay/);
    assert.match(vhdlXdc, /set_output_delay/);
    assert.match(vhdlXdc, /get_ports "buffered"/u);

    await api.projects.setTop(folder.uri, "top");
    const topPath = path.join(folder.uri.fsPath, "top.sv");
    const topSource = fs.readFileSync(topPath, "utf8");
    const topDocument = await vscode.workspace.openTextDocument(topPath);
    const replaceTopSource = async (text) => {
      const topEditor = await vscode.window.showTextDocument(topDocument);
      assert.equal(await topEditor.edit((builder) => {
        builder.replace(
          new vscode.Range(
            topDocument.positionAt(0),
            topDocument.positionAt(topDocument.getText().length),
          ),
          text,
        );
      }), true);
    };
    const generationBeforeDirty = api.projects.reports().find((item) =>
      item.root === folder.uri.toString()).generation;
    await replaceTopSource(topSource.replace(
      "input logic data_i",
      "output logic data_i",
    ));
    assert.equal(topDocument.isDirty, true);
    const warnings = [];
    const originalWarning = vscode.window.showWarningMessage;
    let dirtyTopPreview;
    try {
      vscode.window.showWarningMessage = async (message) => {
        warnings.push(String(message));
        return undefined;
      };
      dirtyTopPreview = await previewUcf(undefined, directionSourceUri);
    } finally {
      vscode.window.showWarningMessage = originalWarning;
    }
    assert.equal(dirtyTopPreview.state, "preview");
    assert.equal(dirtyTopPreview.preview.conversion.report.status, "manual");
    assert.doesNotMatch(dirtyTopPreview.preview.conversion.xdc, /set_input_delay/);
    assert.ok(warnings.some((message) => /unsaved changes/iu.test(message)));
    const dirtyTopTarget = path.join(
      path.dirname(paths.source),
      "dirty-top.xdc",
    );
    const dirtyTopSave = await saveUcfPreview(
      vscode.Uri.parse(dirtyTopPreview.preview.xdcDocumentUri),
      vscode.Uri.file(dirtyTopTarget),
    );
    assert.equal(dirtyTopSave.state, "stale");
    assert.equal(fs.existsSync(dirtyTopTarget), false);

    await replaceTopSource(topSource);
    assert.equal(await topDocument.save(), true);
    await waitFor(() => {
      const report = api.projects.reports().find((item) =>
        item.root === folder.uri.toString());
      return report?.status === "ready"
        && report.generation > generationBeforeDirty
        ? report
        : undefined;
    }, "top source clean reindex");
    await api.projects.setTop(folder.uri, "top");
    const cleanTopPreview = await previewUcf(undefined, directionSourceUri);
    assert.equal(cleanTopPreview.state, "preview");
    assert.equal(cleanTopPreview.preview.conversion.report.status, "complete");
    assert.match(cleanTopPreview.preview.conversion.xdc, /set_input_delay/);

    const dialogGuardGeneration = api.projects.reports().find((item) =>
      item.root === folder.uri.toString()).generation;
    const dialogGuardTarget = path.join(
      path.dirname(paths.source),
      "dialog-guard.xdc",
    );
    const dialogGuardPreview = await previewUcf(undefined, directionSourceUri);
    assert.equal(dialogGuardPreview.state, "preview");
    const dialogGuardDocument = vscode.workspace.textDocuments.find((document) =>
      document.uri.toString() === dialogGuardPreview.preview.xdcDocumentUri);
    assert.ok(dialogGuardDocument);
    await vscode.window.showTextDocument(dialogGuardDocument);
    const originalDialog = vscode.window.showSaveDialog;
    let dialogGuardSave;
    try {
      vscode.window.showSaveDialog = async () => {
        await replaceTopSource(topSource.replace(
          "input logic data_i",
          "output logic data_i",
        ));
        assert.equal(await topDocument.save(), true);
        await waitFor(() => {
          const report = api.projects.reports().find((item) =>
            item.root === folder.uri.toString());
          const declaration = api.generation
            .declarations(folder.uri)
            .find((item) => item.name === "top" && item.kind === "module");
          return report?.status === "ready"
            && report.generation > dialogGuardGeneration
            && declaration?.ports.find((port) => port.name === "data_i")
              ?.direction === "output"
            ? report
            : undefined;
        }, "top direction update during save dialog");
        await vscode.window.showTextDocument(sourceDocument);
        return vscode.Uri.file(dialogGuardTarget);
      };
      dialogGuardSave = await vscode.commands.executeCommand(
        "hdlToolkit.saveConvertedXdc",
      );
    } finally {
      vscode.window.showSaveDialog = originalDialog;
    }
    assert.equal(dialogGuardSave.state, "stale");
    assert.equal(fs.existsSync(dialogGuardTarget), false);
    await replaceTopSource(topSource);
    assert.equal(await topDocument.save(), true);
    await waitFor(() => {
      const report = api.projects.reports().find((item) =>
        item.root === folder.uri.toString());
      const declaration = api.generation
        .declarations(folder.uri)
        .find((item) => item.name === "top" && item.kind === "module");
      return report?.status === "ready"
        && declaration?.ports.find((port) => port.name === "data_i")
          ?.direction === "input"
        ? report
        : undefined;
    }, "top direction restore after save dialog");

    await replaceTopSource(topSource.replace(
      "input logic data_i",
      "output logic data_i",
    ));
    const changedTopTarget = path.join(
      path.dirname(paths.source),
      "changed-top.xdc",
    );
    const changedTopSave = await saveUcfPreview(
      vscode.Uri.parse(cleanTopPreview.preview.xdcDocumentUri),
      vscode.Uri.file(changedTopTarget),
    );
    assert.equal(changedTopSave.state, "stale");
    assert.equal(fs.existsSync(changedTopTarget), false);
    await replaceTopSource(topSource);
    assert.equal(await topDocument.save(), true);
    await waitFor(() => {
      const report = api.projects.reports().find((item) =>
        item.root === folder.uri.toString());
      return report?.status === "ready" ? report : undefined;
    }, "top source final reindex");

    let releaseConcurrentPreview;
    const concurrentPreviewRelease = new Promise((resolve) => {
      releaseConcurrentPreview = resolve;
    });
    let concurrentPreviewBlocked = false;
    const originalOpenTextDocument = vscode.workspace.openTextDocument;
    vscode.workspace.openTextDocument = async function openTextDocument(
      value,
      ...args
    ) {
      if (
        !concurrentPreviewBlocked
        && value
        && typeof value === "object"
        && !("scheme" in value)
        && value.language === "xdc"
      ) {
        concurrentPreviewBlocked = true;
        await concurrentPreviewRelease;
      }
      return await originalOpenTextDocument.call(this, value, ...args);
    };
    let firstConcurrentPreview;
    try {
      firstConcurrentPreview = previewUcf(undefined, directionSourceUri);
      await waitFor(
        () => concurrentPreviewBlocked,
        "first concurrent preview top capture",
      );
      await api.projects.setTop(folder.uri, "alt_top");
      const secondConcurrentPreview = await previewUcf(
        undefined,
        directionSourceUri,
      );
      assert.equal(secondConcurrentPreview.state, "preview");
      assert.doesNotMatch(
        secondConcurrentPreview.preview.conversion.xdc,
        /set_input_delay/,
      );
      releaseConcurrentPreview();
      const firstCompletedPreview = await firstConcurrentPreview;
      assert.equal(firstCompletedPreview.state, "preview");
      assert.match(firstCompletedPreview.preview.conversion.xdc, /set_input_delay/);

      const concurrentInputTarget = path.join(
        path.dirname(paths.source),
        "concurrent-input.xdc",
      );
      const concurrentOutputTarget = path.join(
        path.dirname(paths.source),
        "concurrent-output.xdc",
      );
      const concurrentOutputSave = await api.constraints.savePreview(
        vscode.Uri.parse(secondConcurrentPreview.preview.xdcDocumentUri),
        vscode.Uri.file(concurrentOutputTarget),
      );
      assert.equal(concurrentOutputSave.state, "saved");
      await api.projects.setTop(folder.uri, "top");
      const concurrentInputSave = await api.constraints.savePreview(
        vscode.Uri.parse(firstCompletedPreview.preview.xdcDocumentUri),
        vscode.Uri.file(concurrentInputTarget),
      );
      assert.equal(concurrentInputSave.state, "saved");
      assert.equal(
        fs.readFileSync(concurrentInputTarget, "utf8"),
        firstCompletedPreview.preview.conversion.xdc,
      );
      assert.equal(
        fs.readFileSync(concurrentOutputTarget, "utf8"),
        secondConcurrentPreview.preview.conversion.xdc,
      );
    } finally {
      releaseConcurrentPreview();
      vscode.workspace.openTextDocument = originalOpenTextDocument;
      await api.projects.setTop(folder.uri, "top");
    }

    await api.projects.clearTop(folder.uri);
    const neutralPreview = await previewUcf(undefined, neutralSourceUri);
    assert.equal(neutralPreview.state, "preview");
    assert.equal(neutralPreview.preview.conversion.report.status, "manual");
    const neutralTarget = path.join(
      path.dirname(paths.source),
      "neutral.xdc",
    );
    const neutralSave = await saveUcfPreview(
      vscode.Uri.parse(neutralPreview.preview.xdcDocumentUri),
      vscode.Uri.file(neutralTarget),
    );
    assert.equal(neutralSave.state, "saved");
    assert.equal(fs.readFileSync(neutralTarget, "utf8"), "");

    let releasePorts;
    const blockedPorts = new Promise((resolve) => {
      releasePorts = resolve;
    });
    conflictController = new ConstraintConversionController({
      topPorts: async () => {
        await blockedPorts;
        return [
          { name: "clk", direction: "input" },
          { name: "data_i", direction: "input" },
        ];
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
      explicitSaveCommand: "hdlToolkit.saveConvertedXdc",
      existingFileProtected: true,
      dialogReportChangeRejected: true,
      cancellation: true,
      sourceVersionGuard: true,
      utf16Column: legacyItem.span.start.column,
      reportStatus: preview.conversion.report.status,
      vhdlDirections: {
        input: true,
        output: true,
        inout: true,
        bufferAsUnknownNeutralLoc: true,
      },
      selectedTopContextGuards: {
        dirtyTopRejected: true,
        changedRtlPreviewSaveRejected: true,
        dialogEditorSwitchAndRtlChangeRejected: true,
        noTopManualSavePreserved: true,
      },
      previewSaveContextCleanup: true,
      concurrentPreviewContexts: {
        inputPreviewPreserved: true,
        outputPreviewPreserved: true,
      },
      maliciousTclQuoted: true,
      globalCommand: "hdlToolkit.convertUcfToXdc",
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
    conflictController?.dispose();
  }
};
