const vscode = require("vscode");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {
  SAVE_DIALOG_TITLES,
  cancelOwnedWindowsSaveDialog,
} = require("../host/windows-native-save-dialog.cjs");

const delay = (milliseconds) =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

function trackCommand(command) {
  const state = { settled: false, result: undefined, error: undefined };
  state.promise = Promise.resolve(command()).then(
    (value) => {
      state.settled = true;
      state.result = value;
    },
    (error) => {
      state.settled = true;
      state.error = error;
    },
  );
  return state;
}

async function awaitTrackedCommand(state, label) {
  const deadline = Date.now() + 20_000;
  while (!state.settled && Date.now() < deadline) {
    await delay(50);
  }
  if (!state.settled) throw new Error(`Timed out waiting for ${label}`);
  await state.promise;
  if (state.error) throw state.error;
  return state.result;
}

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

function samePath(left, right) {
  const normalize = (value) => {
    const resolved = path.normalize(path.resolve(value));
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  return normalize(left) === normalize(right);
}

function assertExactXdcLine(xdc, expected, label = expected) {
  assert.ok(
    xdc.split(/\r?\n/u).includes(expected),
    `Missing exact XDC command for ${label}: ${expected}\n${xdc}`,
  );
}

function pathsFromEnvironment() {
  const names = [
    "HDL_CONSTRAINTS_EXTENSION_ROOT",
    "HDL_CONSTRAINTS_REPO_ROOT",
    "HDL_CONSTRAINTS_SOURCE",
    "HDL_CONSTRAINTS_VHDL_SOURCE",
    "HDL_CONSTRAINTS_VECTOR_SOURCE",
    "HDL_CONSTRAINTS_VHDL_VECTOR_SOURCE",
    "HDL_CONSTRAINTS_DIRECTION_SOURCE",
    "HDL_CONSTRAINTS_NEUTRAL_SOURCE",
    "HDL_CONSTRAINTS_EXISTING",
    "HDL_CONSTRAINTS_OUTPUT",
    "HDL_CONSTRAINTS_USER_DATA_DIR",
    "HDL_CONSTRAINTS_EXTENSIONS_DIR",
  ];
  for (const name of names) {
    assert.ok(process.env[name], `Missing environment variable ${name}`);
  }
  return {
    extensionRoot: path.resolve(process.env.HDL_CONSTRAINTS_EXTENSION_ROOT),
    repoRoot: path.resolve(process.env.HDL_CONSTRAINTS_REPO_ROOT),
    source: path.resolve(process.env.HDL_CONSTRAINTS_SOURCE),
    vhdlSource: path.resolve(process.env.HDL_CONSTRAINTS_VHDL_SOURCE),
    vectorSource: path.resolve(process.env.HDL_CONSTRAINTS_VECTOR_SOURCE),
    vhdlVectorSource: path.resolve(
      process.env.HDL_CONSTRAINTS_VHDL_VECTOR_SOURCE,
    ),
    directionSource: path.resolve(process.env.HDL_CONSTRAINTS_DIRECTION_SOURCE),
    neutralSource: path.resolve(process.env.HDL_CONSTRAINTS_NEUTRAL_SOURCE),
    existing: path.resolve(process.env.HDL_CONSTRAINTS_EXISTING),
    output: path.resolve(process.env.HDL_CONSTRAINTS_OUTPUT),
    userDataDir: path.resolve(process.env.HDL_CONSTRAINTS_USER_DATA_DIR),
    extensionsDir: path.resolve(process.env.HDL_CONSTRAINTS_EXTENSIONS_DIR),
  };
}

function isCancelledToken() {
  const source = new vscode.CancellationTokenSource();
  source.cancel();
  return source.token;
}

function writeResult(outputPath, result) {
  fs.writeFileSync(
    outputPath,
    `${JSON.stringify(result, null, 2)}\n`,
  );
}

function writeUcfRefreshTrace(repoRoot, trace, status, error) {
  if (trace.length === 0) return undefined;
  const tracePath = path.join(
    repoRoot,
    ".research",
    `constraints-host-ucf-refresh-trace-${process.pid}-${Date.now()}.json`,
  );
  try {
    fs.mkdirSync(path.dirname(tracePath), { recursive: true });
    fs.writeFileSync(tracePath, `${JSON.stringify({
      schemaVersion: 1,
      status,
      error: error === undefined ? undefined : String(error),
      trace,
    }, null, 2)}\n`);
    return { path: tracePath, error: undefined };
  } catch (writeError) {
    return { path: tracePath, error: String(writeError) };
  }
}

function scalarPort(name, direction) {
  return {
    name,
    direction,
    shape: { kind: "scalar" },
    dimensions: [],
  };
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
  const {
    UcfConversionFeature,
  } = require(path.join(
    paths.extensionRoot,
    "dist",
    "features",
    "UcfConversionFeature.js",
  ));
  const manifest = JSON.parse(
    fs.readFileSync(path.join(paths.extensionRoot, "package.json"), "utf8"),
  );
  const extensionId = `${manifest.publisher}.${manifest.name}`;
  const extension = vscode.extensions.getExtension(
    extensionId,
  );
  assert.ok(extension, "one-verilog extension was not loaded");
  const expectedExtensionRoot =
    process.env.HDL_CONSTRAINTS_EXPECTED_EXTENSION_ROOT;
  const activated = expectedExtensionRoot
    ? await require(path.join(
      paths.repoRoot,
      "test",
      "host",
      "assert-extension-root.cjs",
    )).activateExtensionFromRoot({
      extensionId,
      extensionRoot: expectedExtensionRoot,
    })
    : { api: await extension.activate() };
  const api = activated.api;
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
  const vectorSourceUri = vscode.Uri.file(paths.vectorSource);
  const vhdlVectorSourceUri = vscode.Uri.file(paths.vhdlVectorSource);
  const directionSourceUri = vscode.Uri.file(paths.directionSource);
  const neutralSourceUri = vscode.Uri.file(paths.neutralSource);
  const newTarget = path.join(path.dirname(paths.source), "converted.xdc");
  const cancelledTarget = path.join(path.dirname(paths.source), "cancelled.xdc");
  const ucfRefreshTrace = [];
  let ucfRefreshSummary;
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
    const runUcfRefreshIndexingCase = async ({
      sourceDocument,
      folder,
      sourceUri,
      trace,
    }) => {
      await vscode.window.showTextDocument(sourceDocument);
      await api.projects.setTop(folder.uri, "top");
      const traceReport = (label) => {
        const report = api.projects.reports().find((candidate) =>
          candidate.root === folder.uri.toString());
        trace.push({
          sequence: trace.length,
          label,
          status: report?.status,
          generation: report?.generation,
          topDeclarationId: report?.topDeclarationId,
          declarations: report?.declarations,
        });
        return report;
      };
      const before = traceReport("refresh-before");
      assert.equal(before?.status, "ready");
      const refreshPromise = api.projects.refresh(folder.uri);
      await Promise.resolve();
      const indexing = traceReport("refresh-after-enqueue");
      assert.equal(indexing?.status, "indexing");
      assert.ok(indexing.generation > before.generation);
      const stalePreview = await previewUcf(undefined, sourceUri);
      trace.push({
        sequence: trace.length,
        label: "preview-during-refresh",
        state: stalePreview.state,
        conversionReportStatus: stalePreview.state === "preview"
          ? stalePreview.preview.conversion.report.status
          : undefined,
        xdcLength: stalePreview.state === "preview"
          ? stalePreview.preview.conversion.xdc.length
          : undefined,
      });
      assert.equal(stalePreview.state, "preview");
      assert.equal(stalePreview.preview.conversion.report.status, "manual");
      assert.equal(stalePreview.preview.conversion.xdc, "");
      const refreshedReports = await refreshPromise;
      const ready = refreshedReports.find((candidate) =>
        candidate.root === folder.uri.toString());
      trace.push({
        sequence: trace.length,
        label: "refresh-ready",
        status: ready?.status,
        generation: ready?.generation,
        topDeclarationId: ready?.topDeclarationId,
        declarations: ready?.declarations,
        durationMs: ready?.durationMs,
      });
      assert.equal(ready?.status, "ready");
      assert.equal(ready.generation, indexing.generation);
      const staleTarget = path.join(
        path.dirname(sourceUri.fsPath),
        "refresh-during-indexing-stale.xdc",
      );
      const staleSave = await api.constraints.savePreview(
        vscode.Uri.parse(stalePreview.preview.xdcDocumentUri),
        vscode.Uri.file(staleTarget),
      );
      trace.push({
        sequence: trace.length,
        label: "stale-preview-save",
        state: staleSave.state,
        message: staleSave.message,
      });
      assert.equal(staleSave.state, "stale");
      assert.match(staleSave.message, /project index is indexing/iu);
      assert.equal(fs.existsSync(staleTarget), false);
      const readyPreview = await previewUcf(undefined, sourceUri);
      assert.equal(readyPreview.state, "preview");
      const readyTarget = path.join(
        path.dirname(sourceUri.fsPath),
        "refresh-after-ready.xdc",
      );
      const readySave = await api.constraints.savePreview(
        vscode.Uri.parse(readyPreview.preview.xdcDocumentUri),
        vscode.Uri.file(readyTarget),
      );
      trace.push({
        sequence: trace.length,
        label: "reconverted-preview-save",
        state: readySave.state,
        message: readySave.message,
        xdcLength: readySave.state === "saved"
          ? readySave.conversion.xdc.length
          : undefined,
      });
      assert.equal(readySave.state, "saved");
      assert.equal(
        fs.readFileSync(readyTarget, "utf8"),
        readyPreview.preview.conversion.xdc,
      );
      return {
        before,
        indexing,
        ready,
        stalePreview: {
          state: stalePreview.state,
          conversionReportStatus:
            stalePreview.preview.conversion.report.status,
          xdcLength: stalePreview.preview.conversion.xdc.length,
        },
        staleSave: {
          state: staleSave.state,
          message: staleSave.message,
        },
        readySave: {
          state: readySave.state,
          xdcLength: readySave.conversion.xdc.length,
        },
      };
    };
    if (expectedExtensionRoot) {
      const commands = await vscode.commands.getCommands(true);
      const registeredCommands = [
        "hdlToolkit.convertUcfToXdc",
        "hdlToolkit.saveConvertedXdc",
      ];
      for (const command of registeredCommands) {
        assert.ok(commands.includes(command), `Global command missing: ${command}`);
      }
      assert.equal(typeof api.constraints.convertUcfToXdc, "function");
      assert.equal(typeof api.constraints.savePreview, "function");
      assert.equal(typeof ConstraintConversionController, "function");
      assert.equal(typeof UcfConversionFeature, "function");

      const commandPreview = await previewUcf();
      assert.equal(commandPreview.state, "preview");
      assert.equal(commandPreview.preview.conversion.report.status, "partial");
      assert.match(
        commandPreview.preview.conversion.xdc,
        /set_input_delay -clock \[get_clocks "TS_clk"\] -max "11\.33"/u,
      );
      let nativeSaveDialogCancellation = {
        executed: false,
        reason: "Native Save Dialog cancellation is Windows-only.",
      };
      if (process.platform === "win32") {
        const previewDocument = vscode.workspace.textDocuments.find(
          (document) =>
            document.uri.toString() === commandPreview.preview.xdcDocumentUri,
        );
        assert.ok(previewDocument, "Global UCF preview document is not open");
        await vscode.window.showTextDocument(previewDocument);
        const defaultTarget = path.join(
          path.dirname(paths.source),
          "top.xdc",
        );
        assert.equal(fs.existsSync(defaultTarget), false);
        const cancelledGlobalSave = trackCommand(() =>
          vscode.commands.executeCommand("hdlToolkit.saveConvertedXdc"));
        assert.equal(
          cancelledGlobalSave.settled,
          false,
          "Global UCF save returned before opening its Save Dialog",
        );
        const dialogResult = await cancelOwnedWindowsSaveDialog({
          title: SAVE_DIALOG_TITLES.ucfDefault,
          userDataDir: paths.userDataDir,
          extensionsDir: paths.extensionsDir,
        });
        const saveOutcome = await awaitTrackedCommand(
          cancelledGlobalSave,
          "global UCF save cancellation",
        );
        assert.equal(saveOutcome.state, "cancelled");
        assert.equal(fs.existsSync(defaultTarget), false);
        nativeSaveDialogCancellation = {
          executed: true,
          command: "hdlToolkit.saveConvertedXdc",
          cancelled: true,
          title: dialogResult.title,
          className: dialogResult.className,
        };
      }
      const installedApiTarget = path.join(
        path.dirname(paths.source),
        "installed-api.xdc",
      );
      const installedApiSave = await api.constraints.savePreview(
        vscode.Uri.parse(commandPreview.preview.xdcDocumentUri),
        vscode.Uri.file(installedApiTarget),
      );
      assert.equal(installedApiSave.state, "saved");
      assert.equal(
        fs.readFileSync(installedApiTarget, "utf8"),
        commandPreview.preview.conversion.xdc,
      );

      const directApiPreview = await api.constraints.convertUcfToXdc(sourceUri);
      assert.equal(directApiPreview.state, "preview");
      const cancelledApiPreview = await api.constraints.convertUcfToXdc(
        sourceUri,
        isCancelledToken(),
      );
      assert.equal(cancelledApiPreview.state, "cancelled");

      const existingPreview = await previewUcf();
      assert.equal(existingPreview.state, "preview");
      const existingApiSave = await api.constraints.savePreview(
        vscode.Uri.parse(existingPreview.preview.xdcDocumentUri),
        vscode.Uri.file(paths.existing),
      );
      assert.equal(existingApiSave.state, "existing");
      assert.equal(
        fs.readFileSync(paths.existing, "utf8"),
        "DO NOT OVERWRITE\n",
      );

      const classTarget = path.join(
        path.dirname(paths.source),
        "installed-class.xdc",
      );
      const classController = new ConstraintConversionController({
        topPorts: () => [
          scalarPort("clk", "input"),
          scalarPort("data_i", "input"),
          scalarPort("data_o", "output"),
        ],
        openPreviewDocument: async (content, language) =>
          await vscode.workspace.openTextDocument({ content, language }),
        showDocument: async () => undefined,
      });
      try {
        const classPreview = await classController.preview(sourceUri);
        assert.equal(classPreview.state, "preview");
        assert.match(
          classPreview.preview.conversion.xdc,
          /set_input_delay -clock \[get_clocks "TS_clk"\] -max "11\.33"/u,
        );
        const classSave = await classController.savePreview(
          vscode.Uri.parse(classPreview.preview.xdcDocumentUri),
          vscode.Uri.file(classTarget),
        );
        assert.equal(classSave.state, "saved");
        assert.equal(
          fs.readFileSync(classTarget, "utf8"),
          classPreview.preview.conversion.xdc,
        );
      } finally {
        classController.dispose();
      }

      ucfRefreshSummary = await runUcfRefreshIndexingCase({
        sourceDocument,
        folder,
        sourceUri,
        trace: ucfRefreshTrace,
      });
      const traceWrite = writeUcfRefreshTrace(
        paths.repoRoot,
        ucfRefreshTrace,
        "completed",
      );
      writeResult(paths.output, {
        passed: true,
        testMode: "installed-vsix",
        vscodeVersion: vscode.version,
        extensionPath: extension.extensionPath,
        extensionVersion: extension.packageJSON.version,
        extensionUri: extension.extensionUri.toString(),
        fixtureSourceRepoRoot: paths.repoRoot,
        fixtureWorkspaceRoot: folder.uri.toString(),
        toolSourceRepoRoot: paths.repoRoot,
        registeredCommands,
        actualApiChecks: [
          "api.constraints.convertUcfToXdc cancellation",
          "api.constraints.convertUcfToXdc preview",
          "api.constraints.savePreview exclusive create",
          "api.constraints.savePreview existing-file rejection",
          "global hdlToolkit.convertUcfToXdc preview",
          "api.projects.refresh indexing preview rejection and reconvert",
          ...(nativeSaveDialogCancellation.executed
            ? ["global hdlToolkit.saveConvertedXdc native dialog cancellation"]
            : []),
        ],
        installedRootClassProbes: [
          "ConstraintConversionController.preview",
          "ConstraintConversionController.savePreview",
        ],
        unexecutedInteractiveChecks: [
          ...(nativeSaveDialogCancellation.executed
            ? [{
              command: "hdlToolkit.saveConvertedXdc",
              operation: "successful native save",
              reason:
                "The owned native dialog was exercised only through cancellation; selecting a path and confirming a save were not executed.",
            }]
            : [{
              command: "hdlToolkit.saveConvertedXdc",
              reason: nativeSaveDialogCancellation.reason,
            }]),
          {
            area: "dialog/lifecycle monkeypatch checks",
            reason:
              "Cross-extension vscode.window and workspace monkeypatches are development-only; all such checks remain in the development suite.",
          },
        ],
        globalCommand: "hdlToolkit.convertUcfToXdc",
        nativeSaveDialogCancellation,
        ucfRefreshCase: ucfRefreshSummary,
        ucfRefreshTrace: traceWrite,
      });
      return;
    }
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
    const xdcText = xdcDocument.getText();
    assertExactXdcLine(
      xdcText,
      'set_property -dict {PACKAGE_PIN L14 IOSTANDARD {LVCMOS33"]; puts HACKED; #}} [get_ports {clk}]',
      "clk pin/standard dict with malicious source literal",
    );
    assertExactXdcLine(
      xdcText,
      'create_clock -name "TS_clk" -period "13.33" -waveform [list 0 "6.665"] [get_ports "clk"]',
      "clk period",
    );
    assertExactXdcLine(
      xdcText,
      'set_property -dict {PACKAGE_PIN K16 IOSTANDARD LVCMOS33} [get_ports {data_i}]',
      "data_i pin/standard dict",
    );
    assert.match(
      xdcText,
      /set_input_delay -clock \[get_clocks "TS_clk"\] -max "11\.33" \[get_ports "data_i"\]/u,
    );
    assert.match(
      xdcText,
      /set_output_delay -clock \[get_clocks "TS_clk"\] -max "10\.33" \[get_ports "data_o"\]/u,
    );
    assert.doesNotMatch(xdcText, /\s-min\s/u);
    assert.equal(
      xdcText.includes('IOSTANDARD {LVCMOS33"]; puts HACKED; #}'),
      true,
      "The original malicious IOSTANDARD literal must remain inside the dict value.",
    );
    assert.doesNotMatch(
      xdcText,
      /^\s*puts\s+HACKED(?:\s|$)/mu,
      "The malicious payload became a standalone Tcl command.",
    );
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
    for (const [pin, port] of [
      ["M1", "clk"],
      ["N2", "bidir"],
      ["P3", "buffered"],
    ]) {
      assertExactXdcLine(
        vhdlXdc,
        `set_property PACKAGE_PIN "${pin}" [get_ports "${port}"]`,
        `VHDL ${port} pin`,
      );
    }
    assert.match(vhdlXdc, /set_input_delay/);
    assert.match(vhdlXdc, /set_output_delay/);
    assert.match(
      vhdlXdc,
      /set_input_delay -clock \[get_clocks "TS_vclk"\] -max "8" \[get_ports "data_i"\]/u,
    );
    assert.match(
      vhdlXdc,
      /set_output_delay -clock \[get_clocks "TS_vclk"\] -max "7" \[get_ports "data_o"\]/u,
    );
    assert.match(vhdlXdc, /get_ports "buffered"/u);

    const vhdlVectorPreview = await previewUcf(
      undefined,
      vhdlVectorSourceUri,
    );
    assert.equal(vhdlVectorPreview.state, "preview");
    assert.equal(vhdlVectorPreview.preview.conversion.report.status, "partial");
    const vhdlVectorXdc = vhdlVectorPreview.preview.conversion.xdc;
    assertExactXdcLine(
      vhdlVectorXdc,
      'set_property PACKAGE_PIN "K12" [get_ports "bus\\[0\\]"]',
      "VHDL bus bit 0",
    );
    assertExactXdcLine(
      vhdlVectorXdc,
      'set_property PACKAGE_PIN "L13" [get_ports "bus\\[1\\]"]',
      "VHDL bus bit 1",
    );
    assert.doesNotMatch(vhdlVectorXdc, /PACKAGE_PIN "M14"/u);
    assertExactXdcLine(
      vhdlVectorXdc,
      'set_property IOSTANDARD "LVCMOS18" [get_ports "bus"]',
      "VHDL whole-bus standard",
    );
    assert.doesNotMatch(vhdlVectorXdc, /IOSTANDARD "LVCMOS12"/u);
    assert.equal(
      vhdlVectorPreview.preview.conversion.report.items[4].conflicts[0].kind,
      "property-reuse",
    );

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
    const vectorPreview = await previewUcf(undefined, vectorSourceUri);
    assert.equal(vectorPreview.state, "preview");
    assert.equal(vectorPreview.preview.conversion.report.status, "partial");
    const vectorXdc = vectorPreview.preview.conversion.xdc;
    assertExactXdcLine(
      vectorXdc,
      'set_property PACKAGE_PIN "K16" [get_ports "led\\[0\\]"]',
      "SV led bit 0",
    );
    assertExactXdcLine(
      vectorXdc,
      'set_property PACKAGE_PIN "L17" [get_ports "led\\[1\\]"]',
      "SV led bit 1",
    );
    assertExactXdcLine(
      vectorXdc,
      'set_property PACKAGE_PIN "M17" [get_ports "led\\[2\\]"]',
      "SV led bit 2",
    );
    assert.doesNotMatch(vectorXdc, /PACKAGE_PIN "N17"/u);
    assert.doesNotMatch(vectorXdc, /PACKAGE_PIN "P17"/u);
    assert.doesNotMatch(vectorXdc, /PACKAGE_PIN "R17"/u);
    assert.doesNotMatch(vectorXdc, /PACKAGE_PIN "T17"/u);
    assert.doesNotMatch(vectorXdc, /PACKAGE_PIN "U17"/u);
    assertExactXdcLine(
      vectorXdc,
      "set_property -dict {IOSTANDARD LVCMOS18 DRIVE 8 SLEW FAST PULLUP true} [get_ports {led}]",
      "SV grouped whole-vector properties",
    );
    assert.doesNotMatch(vectorXdc, /IOSTANDARD "LVCMOS12"/u);
    assert.equal(
      vectorPreview.preview.conversion.report.items[3].conflicts[0].kind,
      "property-reuse",
    );
    assert.match(
      vectorPreview.preview.conversion.report.items[3]
        .conflicts[0].otherRaw,
      /NET "led\[2\]"/u,
    );
    assert.equal(
      vectorPreview.preview.conversion.report.items[7].conflicts[0].kind,
      "property-reuse",
    );

    const vectorPreviewDocument = vscode.workspace.textDocuments.find(
      (document) =>
        document.uri.toString()
          === vectorPreview.preview.xdcDocumentUri,
    );
    assert.ok(vectorPreviewDocument);
    const rangeChangeGeneration = api.projects.reports().find((item) =>
      item.root === folder.uri.toString()).generation;
    await replaceTopSource(topSource.replace(
      "output logic [3:0] led",
      "output logic [7:0] led",
    ));
    assert.equal(await topDocument.save(), true);
    await waitFor(() => {
      const report = api.projects.reports().find((item) =>
        item.root === folder.uri.toString());
      const declaration = api.generation
        .declarations(folder.uri)
        .find((item) => item.name === "top" && item.kind === "module");
      return report?.status === "ready"
        && report.generation > rangeChangeGeneration
        && declaration?.ports.find((port) => port.name === "led")
          ?.typeText === "logic [7:0]"
        ? report
        : undefined;
    }, "top vector range update");
    const rangeTarget = path.join(
      path.dirname(paths.source),
      "range-stale.xdc",
    );
    const rangeSave = await saveUcfPreview(
      vscode.Uri.parse(vectorPreview.preview.xdcDocumentUri),
      vscode.Uri.file(rangeTarget),
    );
    assert.equal(rangeSave.state, "stale");
    assert.equal(fs.existsSync(rangeTarget), false);
    await replaceTopSource(topSource);
    assert.equal(await topDocument.save(), true);
    await waitFor(() => {
      const report = api.projects.reports().find((item) =>
        item.root === folder.uri.toString());
      const declaration = api.generation
        .declarations(folder.uri)
        .find((item) => item.name === "top" && item.kind === "module");
      return report?.status === "ready"
        && declaration?.ports.find((port) => port.name === "led")
          ?.typeText === "logic [3:0]"
        ? report
        : undefined;
    }, "top vector range restore");
    await api.projects.setTop(folder.uri, "top");
    await vscode.window.showTextDocument(vectorPreviewDocument);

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

    ucfRefreshSummary = await runUcfRefreshIndexingCase({
      sourceDocument,
      folder,
      sourceUri,
      trace: ucfRefreshTrace,
    });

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

    const closeCandidatePreview = await previewUcf(
      undefined,
      neutralSourceUri,
    );
    const keepCandidatePreview = await previewUcf(
      undefined,
      neutralSourceUri,
    );
    assert.equal(closeCandidatePreview.state, "preview");
    assert.equal(keepCandidatePreview.state, "preview");
    const closeCandidateDocument = vscode.workspace.textDocuments.find(
      (document) =>
        document.uri.toString()
          === closeCandidatePreview.preview.xdcDocumentUri,
    );
    assert.ok(closeCandidateDocument);
    await vscode.window.showTextDocument(closeCandidateDocument);
    await vscode.commands.executeCommand(
      "workbench.action.revertAndCloseActiveEditor",
    );
    await waitFor(
      () => !vscode.workspace.textDocuments.some((document) =>
        document.uri.toString()
          === closeCandidatePreview.preview.xdcDocumentUri),
      "closed XDC preview",
    );
    const closedPreviewTarget = path.join(
      path.dirname(paths.source),
      "closed-preview.xdc",
    );
    const closedPreviewSave = await api.constraints.savePreview(
      vscode.Uri.parse(closeCandidatePreview.preview.xdcDocumentUri),
      vscode.Uri.file(closedPreviewTarget),
    );
    assert.equal(closedPreviewSave.state, "stale");
    assert.equal(fs.existsSync(closedPreviewTarget), false);
    const keptPreviewTarget = path.join(
      path.dirname(paths.source),
      "kept-preview.xdc",
    );
    const keptPreviewSave = await api.constraints.savePreview(
      vscode.Uri.parse(keepCandidatePreview.preview.xdcDocumentUri),
      vscode.Uri.file(keptPreviewTarget),
    );
    assert.equal(keptPreviewSave.state, "saved");
    assert.equal(
      fs.readFileSync(keptPreviewTarget, "utf8"),
      keepCandidatePreview.preview.conversion.xdc,
    );

    const reportClosePreview = await previewUcf(
      undefined,
      neutralSourceUri,
    );
    assert.equal(reportClosePreview.state, "preview");
    const reportCloseDocument = vscode.workspace.textDocuments.find(
      (document) =>
        document.uri.toString()
          === reportClosePreview.preview.reportDocumentUri,
    );
    assert.ok(reportCloseDocument);
    await vscode.window.showTextDocument(reportCloseDocument);
    await vscode.commands.executeCommand(
      "workbench.action.revertAndCloseActiveEditor",
    );
    await waitFor(
      () => !vscode.workspace.textDocuments.some((document) =>
        document.uri.toString()
          === reportClosePreview.preview.reportDocumentUri),
      "closed conversion report",
    );
    const reportClosedTarget = path.join(
      path.dirname(paths.source),
      "report-closed.xdc",
    );
    const reportClosedSave = await api.constraints.savePreview(
      vscode.Uri.parse(reportClosePreview.preview.xdcDocumentUri),
      vscode.Uri.file(reportClosedTarget),
    );
    assert.equal(reportClosedSave.state, "stale");
    assert.equal(fs.existsSync(reportClosedTarget), false);

    let disposePreviewStarted = false;
    let releaseDisposedPreview;
    const disposedPreviewRelease = new Promise((resolve) => {
      releaseDisposedPreview = resolve;
    });
    let openedDocumentAfterDispose = false;
    const disposePreviewController = new ConstraintConversionController({
      topPorts: async () => {
        disposePreviewStarted = true;
        await disposedPreviewRelease;
        return undefined;
      },
      openPreviewDocument: async (content, language) => {
        openedDocumentAfterDispose = true;
        return await vscode.workspace.openTextDocument({ content, language });
      },
    });
    try {
      const disposedPreview = disposePreviewController.preview(
        neutralSourceUri,
      );
      await waitFor(
        () => disposePreviewStarted,
        "in-flight preview before controller dispose",
      );
      disposePreviewController.dispose();
      releaseDisposedPreview();
      const disposedPreviewOutcome = await disposedPreview;
      assert.equal(disposedPreviewOutcome.state, "cancelled");
      assert.equal(openedDocumentAfterDispose, false);
    } finally {
      releaseDisposedPreview();
      disposePreviewController.dispose();
    }

    const disposableFeature = new UcfConversionFeature({
      reports: () => api.projects.reports(),
      declarations: (resource) => api.generation.declarations(resource),
    }, () => undefined);
    let releaseDisposedSave;
    const disposedSaveRelease = new Promise((resolve) => {
      releaseDisposedSave = resolve;
    });
    let disposedSaveBlocked = false;
    const originalLifecycleOpenTextDocument =
      vscode.workspace.openTextDocument;
    const originalLifecycleExecuteCommand = vscode.commands.executeCommand;
    const lifecycleContextUpdates = [];
    try {
      const disposablePreview = await disposableFeature.handlers()
        .convertUcfToXdc(neutralSourceUri);
      assert.equal(disposablePreview.state, "preview");
      vscode.workspace.openTextDocument = async function openTextDocument(
        value,
        ...args
      ) {
        if (
          !disposedSaveBlocked
          && value
          && typeof value === "object"
          && "scheme" in value
          && value.toString() === neutralSourceUri.toString()
        ) {
          disposedSaveBlocked = true;
          await disposedSaveRelease;
        }
        return await originalLifecycleOpenTextDocument.call(
          this,
          value,
          ...args,
        );
      };
      vscode.commands.executeCommand = async function executeCommand(
        command,
        ...args
      ) {
        if (
          command === "setContext"
          && args[0] === "oneVerilog.ucfConversionPreviewAvailable"
        ) {
          lifecycleContextUpdates.push(args[1]);
        }
        return await originalLifecycleExecuteCommand.call(
          this,
          command,
          ...args,
        );
      };
      const disposedTarget = path.join(
        path.dirname(paths.source),
        "dispose-save.xdc",
      );
      const pendingSave = disposableFeature.handlers().savePreview(
        vscode.Uri.parse(disposablePreview.preview.xdcDocumentUri),
        vscode.Uri.file(disposedTarget),
      );
      await waitFor(
        () => disposedSaveBlocked,
        "in-flight save before feature dispose",
      );
      disposableFeature.dispose();
      await waitFor(
        () => lifecycleContextUpdates.at(-1) === false,
        "feature dispose context clear",
      );
      const contextUpdatesAfterDispose = lifecycleContextUpdates.length;
      releaseDisposedSave();
      const disposedSaveOutcome = await pendingSave;
      assert.equal(disposedSaveOutcome.state, "cancelled");
      assert.equal(fs.existsSync(disposedTarget), false);
      await delay(100);
      assert.equal(
        lifecycleContextUpdates.length,
        contextUpdatesAfterDispose,
        "Disposed save must not publish another preview context",
      );
    } finally {
      releaseDisposedSave();
      disposableFeature.dispose();
      vscode.workspace.openTextDocument =
        originalLifecycleOpenTextDocument;
      vscode.commands.executeCommand = originalLifecycleExecuteCommand;
    }

    const discardedChoiceTarget = path.join(
      path.dirname(paths.source),
      "discarded-during-target-choice.xdc",
    );
    let discardedChoicePreviewUri;
    let discardedChoiceController;
    discardedChoiceController = new ConstraintConversionController({
      chooseSaveTarget: async () => {
        assert.equal(
          discardedChoiceController.discardPreview(discardedChoicePreviewUri),
          true,
        );
        return vscode.Uri.file(discardedChoiceTarget);
      },
      openPreviewDocument: async (content, language) =>
        await vscode.workspace.openTextDocument({ content, language }),
      showDocument: async () => undefined,
    });
    try {
      const discardedChoicePreview = await discardedChoiceController.preview(
        neutralSourceUri,
      );
      assert.equal(discardedChoicePreview.state, "preview");
      discardedChoicePreviewUri = vscode.Uri.parse(
        discardedChoicePreview.preview.xdcDocumentUri,
      );
      const discardedChoiceSave = await discardedChoiceController.savePreview(
        discardedChoicePreviewUri,
      );
      assert.equal(discardedChoiceSave.state, "stale");
      assert.equal(fs.existsSync(discardedChoiceTarget), false);
    } finally {
      discardedChoiceController.dispose();
    }

    const postWriteTarget = path.join(
      path.dirname(paths.source),
      "post-write-dispose.xdc",
    );
    assert.equal(fs.existsSync(postWriteTarget), false);
    let postWriteShowCalls = 0;
    let postWriteNotifyCalls = 0;
    const postWriteController = new ConstraintConversionController({
      openPreviewDocument: async (content, language) =>
        await vscode.workspace.openTextDocument({ content, language }),
      showDocument: async () => {
        postWriteShowCalls += 1;
      },
      notify: () => {
        postWriteNotifyCalls += 1;
      },
    });
    let releasePostWriteOpen;
    const postWriteOpenRelease = new Promise((resolve) => {
      releasePostWriteOpen = resolve;
    });
    let postWriteOpenBlocked = false;
    const originalPostWriteOpenTextDocument =
      vscode.workspace.openTextDocument;
    try {
      const postWritePreview = await postWriteController.preview(
        neutralSourceUri,
      );
      assert.equal(postWritePreview.state, "preview");
      postWriteShowCalls = 0;
      postWriteNotifyCalls = 0;
      vscode.workspace.openTextDocument = async function openTextDocument(
        value,
        ...args
      ) {
        if (
          !postWriteOpenBlocked
          && value
          && typeof value === "object"
          && "scheme" in value
          && value.toString() === vscode.Uri.file(postWriteTarget).toString()
        ) {
          postWriteOpenBlocked = true;
          await postWriteOpenRelease;
        }
        return await originalPostWriteOpenTextDocument.call(
          this,
          value,
          ...args,
        );
      };
      const pendingPostWriteSave = postWriteController.savePreview(
        vscode.Uri.parse(postWritePreview.preview.xdcDocumentUri),
        vscode.Uri.file(postWriteTarget),
      );
      await waitFor(
        () => postWriteOpenBlocked,
        "post-write open before dispose",
      );
      assert.equal(fs.existsSync(postWriteTarget), true);
      postWriteController.dispose();
      releasePostWriteOpen();
      const postWriteSave = await pendingPostWriteSave;
      assert.equal(postWriteSave.state, "saved");
      assert.equal(
        fs.readFileSync(postWriteTarget, "utf8"),
        postWritePreview.preview.conversion.xdc,
      );
      assert.equal(postWriteShowCalls, 0);
      assert.equal(postWriteNotifyCalls, 0);
    } finally {
      releasePostWriteOpen();
      postWriteController.dispose();
      vscode.workspace.openTextDocument =
        originalPostWriteOpenTextDocument;
    }

    const existingDuringDisposeTarget = path.join(
      path.dirname(paths.source),
      "existing-during-dispose.xdc",
    );
    fs.writeFileSync(existingDuringDisposeTarget, "EXISTING SAFELY\n");
    let existingDuringDisposeNotifications = 0;
    let existingOpenStarted = false;
    let disposedWhileOpenPending = false;
    let existingDuringDisposeController;
    existingDuringDisposeController = new ConstraintConversionController({
      openPreviewDocument: async (content, language) =>
        await vscode.workspace.openTextDocument({ content, language }),
      showDocument: async () => undefined,
      notify: () => {
        existingDuringDisposeNotifications += 1;
      },
    });
    try {
      const existingDuringDisposePreview =
        await existingDuringDisposeController.preview(neutralSourceUri);
      assert.equal(existingDuringDisposePreview.state, "preview");
      const originalOpen = fs.promises.open;
      fs.promises.open = function open(...args) {
        const pendingOpen = originalOpen.apply(fs.promises, args);
        if (samePath(String(args[0]), existingDuringDisposeTarget)) {
          existingOpenStarted = true;
          existingDuringDisposeController.dispose();
          disposedWhileOpenPending = true;
        }
        return pendingOpen;
      };
      let existingDuringDisposeSave;
      try {
        existingDuringDisposeSave =
          await existingDuringDisposeController.savePreview(
            vscode.Uri.parse(
              existingDuringDisposePreview.preview.xdcDocumentUri,
            ),
            vscode.Uri.file(existingDuringDisposeTarget),
          );
      } finally {
        fs.promises.open = originalOpen;
      }
      assert.equal(existingDuringDisposeSave.state, "existing");
      assert.equal(existingOpenStarted, true);
      assert.equal(disposedWhileOpenPending, true);
      assert.equal(
        fs.readFileSync(existingDuringDisposeTarget, "utf8"),
        "EXISTING SAFELY\n",
      );
      assert.equal(existingDuringDisposeNotifications, 0);
    } finally {
      existingDuringDisposeController.dispose();
    }

    let releasePorts;
    const blockedPorts = new Promise((resolve) => {
      releasePorts = resolve;
    });
    conflictController = new ConstraintConversionController({
      topPorts: async () => {
        await blockedPorts;
        return [
          {
            name: "clk",
            direction: "input",
            shape: { kind: "scalar" },
            dimensions: [],
          },
          {
            name: "data_i",
            direction: "input",
            shape: { kind: "scalar" },
            dimensions: [],
          },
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

    const traceWrite = writeUcfRefreshTrace(
      paths.repoRoot,
      ucfRefreshTrace,
      "completed",
    );
    writeResult(paths.output, {
      passed: true,
      testMode: "repository-development",
      vscodeVersion: vscode.version,
      extensionPath: paths.extensionRoot,
      fixtureSourceRepoRoot: paths.repoRoot,
      fixtureWorkspaceRoot: folder.uri.toString(),
      toolSourceRepoRoot: paths.repoRoot,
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
        rangeShapeChangeRejected: true,
        noTopManualSavePreserved: true,
      },
      literalVectorPorts: {
        bracketAndAngleAliasesCanonicalized: true,
        wholeVectorLocManual: true,
        outOfRangeAndUnknownManual: true,
        parameterRangeManual: true,
        wholeVectorPropertiesConverted: true,
        aliasConflictsCanonical: true,
        wholeBitOverlapRejected: true,
      },
      vhdlLiteralVectorPorts: {
        canonicalBitAliasesConverted: true,
        wholeVectorLocManual: true,
        wholeVectorPropertiesConverted: true,
        wholeBitOverlapRejected: true,
      },
      previewSaveContextCleanup: true,
      concurrentPreviewContexts: {
        inputPreviewPreserved: true,
        outputPreviewPreserved: true,
      },
      lifecycle: {
        closedPreviewRejected: true,
        remainingPreviewSaved: true,
        closedReportRejected: true,
        inFlightPreviewDisposeCancelled: true,
        inFlightSaveDisposeCancelled: true,
        noPostDisposeContext: true,
        noPostDisposeWrite: true,
        discardedDuringTargetChoiceRejected: true,
        postWriteDisposeReturnsSavedWithoutUi: true,
        existingDisposeSuppressesNotification: true,
      },
      maliciousTclQuoted: true,
      globalCommand: "hdlToolkit.convertUcfToXdc",
      ucfRefreshCase: ucfRefreshSummary,
      ucfRefreshTrace: traceWrite,
    });
  } catch (error) {
    const traceWrite = writeUcfRefreshTrace(
      paths.repoRoot,
      ucfRefreshTrace,
      "failed",
      error,
    );
    writeResult(paths.output, {
      passed: false,
      vscodeVersion: vscode.version,
      error: String(error),
      stack: error.stack,
      ucfRefreshCase: ucfRefreshSummary,
      ucfRefreshTrace: traceWrite,
    });
    throw error;
  } finally {
    conflictController?.dispose();
  }
};
