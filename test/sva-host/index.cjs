const vscode = require("vscode");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const {
  SAVE_DIALOG_TITLES,
  cancelOwnedWindowsSaveDialog,
} = require("../host/windows-native-save-dialog.cjs");

function requiredEnvironment(name) {
  const value = process.env[name];
  assert.ok(value, `Missing environment variable ${name}`);
  return path.resolve(value);
}

function sha256(filePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function rootByName(name) {
  const folder = vscode.workspace.workspaceFolders?.find((item) => item.name === name);
  assert.ok(folder, `Workspace folder ${name} not found`);
  return folder;
}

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

async function primeQuickPick() {
  for (let index = 0; index < 12; index += 1) {
    await vscode.commands.executeCommand("workbench.action.focusQuickOpen");
    await delay(50);
  }
}

async function executeGlobalGenerateWithNativeAction(
  document,
  nativeAction,
  label,
) {
  await vscode.window.showTextDocument(document);
  const tracked = trackCommand(() => vscode.commands.executeCommand(
    "OneVerilog.generateSvaFromWaveform",
    document.uri,
  ));
  await primeQuickPick();
  assert.equal(
    tracked.settled,
    false,
    `${label} returned before its optional protocol-template Quick Pick`,
  );
  await vscode.commands.executeCommand(nativeAction);
  return await awaitTrackedCommand(tracked, label);
}

async function closePreview(preview) {
  assert.ok(preview.document, "Successful global generation must open a preview");
  await vscode.window.showTextDocument(preview.document);
  await vscode.commands.executeCommand("workbench.action.revertAndCloseActiveEditor");
}

async function openFile(filePath) {
  const document = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));
  await vscode.window.showTextDocument(document);
  return document;
}

function explicitSampling(overrides = {}) {
  return {
    clockSignal: "clk",
    clockEdge: "posedge",
    period: 1,
    phase: 0,
    ...overrides,
  };
}

function explicitReset() {
  return { signal: "rst_n", active: "low" };
}

function scalarDeclarations() {
  return ["req", "ack", "clk", "rst_n"].map((name) => ({
    name,
    width: 1,
  }));
}

function compileWithXvlog(xvlog, sourcePath, workDirectory) {
  fs.mkdirSync(workDirectory, { recursive: true });
  const command =
    `& '${xvlog.replaceAll("'", "''")}' -sv '${sourcePath.replaceAll("'", "''")}'`;
  const result = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", command],
    {
      cwd: workDirectory,
      encoding: "utf8",
      shell: false,
      windowsHide: true,
      timeout: 60_000,
    },
  );
  assert.equal(
    result.status,
    0,
    `xvlog failed:\n${result.stdout}\n${result.stderr}`,
  );
  return {
    command: "xvlog -sv",
    stdout: result.stdout.trim(),
  };
}

exports.run = async function run() {
  const extensionRoot = requiredEnvironment("HDL_SVA_EXTENSION_ROOT");
  const repoRoot = requiredEnvironment("HDL_SVA_REPO_ROOT");
  const normalPath = requiredEnvironment("HDL_SVA_NORMAL");
  const flexiblePath = requiredEnvironment("HDL_SVA_FLEXIBLE");
  const executableMetadataPath = requiredEnvironment("HDL_SVA_EXEC_METADATA");
  const dataWidthPath = requiredEnvironment("HDL_SVA_DATA_WIDTH");
  const jsonPath = requiredEnvironment("HDL_SVA_JSON");
  const destinationDirectory = requiredEnvironment("HDL_SVA_DESTINATION");
  const output = requiredEnvironment("HDL_SVA_OUTPUT");
  const ownedUserDataDir = requiredEnvironment("HDL_SVA_USER_DATA_DIR");
  const ownedExtensionsDir = requiredEnvironment("HDL_SVA_EXTENSIONS_DIR");
  const xvlog = process.env.HDL_SVA_XVLOG;
  assert.ok(xvlog && fs.existsSync(xvlog), `Vivado xvlog not found: ${xvlog}`);
  const manifest = JSON.parse(
    fs.readFileSync(path.join(extensionRoot, "package.json"), "utf8"),
  );
  const {
    activateExtensionFromRoot,
  } = require(path.join(
    repoRoot,
    "test",
    "host",
    "assert-extension-root.cjs",
  ));
  const extensionId = `${manifest.publisher}.${manifest.name}`;
  const extension = vscode.extensions.getExtension(extensionId);
  assert.ok(extension, `Extension was not loaded: ${extensionId}`);
  const expectedExtensionRoot =
    process.env.HDL_SVA_EXPECTED_EXTENSION_ROOT;
  const activated = expectedExtensionRoot
    ? await activateExtensionFromRoot({
      extensionId,
      extensionRoot: expectedExtensionRoot,
    })
    : { extension, api: await extension.activate() };
  const extensionApi = activated.api;
  assert.equal(extension.packageJSON.version, manifest.version);
  assert.ok(extensionApi?.sva, "SVA extension API is missing");
  assert.equal(typeof extensionApi.sva.generateSva, "function");
  assert.equal(typeof extensionApi.sva.exportSva, "function");
  assert.equal(typeof extensionApi.sva.createSpiWaveTemplate, "function");
  const commands = await vscode.commands.getCommands(true);
  const registeredCommands = [
    "OneVerilog.generateSvaFromWaveform",
    "OneVerilog.exportSvaFromWaveform",
    "OneVerilog.createSpiWaveTemplate",
  ];
  for (const command of registeredCommands) {
    assert.ok(commands.includes(command), `Global command missing: ${command}`);
  }
  for (const command of [
    "workbench.action.acceptSelectedQuickOpenItem",
    "workbench.action.closeQuickOpen",
    "workbench.action.focusQuickOpen",
  ]) {
    assert.ok(
      commands.includes(command),
      `Native Quick Input command missing: ${command}`,
    );
  }

  const { SvaController } = require(
    path.join(extensionRoot, "dist", "features", "SvaController.js"),
  );
  const {
    parseJwave,
    flattenWaveSignals,
  } = require(path.join(extensionRoot, "dist", "waveform", "model", "index.js"));

  let controller;
  try {
    assert.equal(vscode.workspace.isTrusted, false, "SVA checks use a restricted workspace");
    const waveRoot = rootByName("wave-a");
    const otherRoot = rootByName("other");
    controller = new SvaController({
      log: () => undefined,
      settings: () => ({
        edge: "posedge",
        period: 1,
        phase: 0,
        resetEnabled: false,
      }),
    });

    const normalBefore = sha256(normalPath);
    const otherDocument = await openFile(path.join(otherRoot.uri.fsPath, "active.json"));
    const normalDocument = vscode.workspace.textDocuments.find((document) =>
      document.uri.fsPath === normalPath)
      ?? await vscode.workspace.openTextDocument(vscode.Uri.file(normalPath));
    const optionalConfigurationKeys = [
      "sva.sampling.period",
      "sva.sampling.phase",
      "sva.flexibleBounds.minCycles",
      "sva.flexibleBounds.maxCycles",
    ];
    const normalConfiguration = vscode.workspace.getConfiguration(
      "OneVerilog",
      normalDocument.uri,
    );
    for (const key of optionalConfigurationKeys) {
      assert.equal(
        normalConfiguration.inspect(key)?.defaultValue,
        null,
        `${key} defaultValue must represent an unset value`,
      );
    }
    const originalWorkspaceValues = new Map(
      optionalConfigurationKeys.map((key) => [
        key,
        normalConfiguration.inspect(key)?.workspaceValue,
      ]),
    );
    const unsetProbeLogs = [];
    const unsetProbe = new SvaController({
      log: (message) => unsetProbeLogs.push(message),
    });
    let unsetSamplingFailure;
    let unsetConfigurationSnapshot;
    try {
      for (const key of optionalConfigurationKeys) {
        await normalConfiguration.update(
          key,
          null,
          vscode.ConfigurationTarget.Workspace,
        );
      }
      const freshUnsetConfiguration = vscode.workspace.getConfiguration(
        "OneVerilog",
        normalDocument.uri,
      );
      unsetConfigurationSnapshot = optionalConfigurationKeys.map((key) => {
        const inspection = freshUnsetConfiguration.inspect(key);
        return {
          key,
          effective: freshUnsetConfiguration.get(key),
          defaultValue: inspection?.defaultValue,
          globalValue: inspection?.globalValue,
          workspaceValue: inspection?.workspaceValue,
          workspaceFolderValue: inspection?.workspaceFolderValue,
        };
      });
      for (const snapshot of unsetConfigurationSnapshot) {
        assert.equal(
          snapshot.effective,
          null,
          `${snapshot.key} fresh unset configuration must read null`,
        );
      }
      unsetSamplingFailure = await unsetProbe.generateSvaPreview({
        resource: normalDocument.uri,
      });
    } finally {
      for (const key of optionalConfigurationKeys) {
        await normalConfiguration.update(
          key,
          originalWorkspaceValues.get(key),
          vscode.ConfigurationTarget.Workspace,
        );
      }
      unsetProbe.dispose();
    }
    assert.equal(unsetSamplingFailure.ok, false);
    assert.notEqual(unsetSamplingFailure.cancelled, true);
    assert.match(
      unsetSamplingFailure.message,
      /Clock, edge, period, and phase must be explicit/u,
    );
    assert.deepEqual(unsetProbeLogs, []);
    await vscode.window.showTextDocument(otherDocument);

    const preview = await controller.generateSvaPreview({
      resource: vscode.Uri.file(normalPath),
      sampling: explicitSampling(),
      reset: explicitReset(),
      wrapInModule: true,
      signalDeclarations: scalarDeclarations(),
      protocolTemplates: [{
        kind: "latency",
        name: "req_ack_latency",
        triggerSignal: "req",
        triggerEvent: "rise",
        responseSignal: "ack",
        responseEvent: "rise",
        minCycles: 1,
        maxCycles: 3,
      }],
    });
    assert.equal(preview.ok, true, preview.message);
    assert.ok(preview.preview && preview.preview.includes("module"));
    assert.ok(preview.artifact.properties.length > 0);
    assert.ok(preview.artifact.statistics.protocolTemplates >= 1);
    assert.ok(Array.isArray(preview.artifact.protocolSuggestions));
    assert.match(preview.preview, /--- one-verilog SVA generation report ---/);
    assert.match(preview.preview, /mapping:/);
    assert.match(preview.preview, /protocol suggestion/);
    assert.ok(preview.document && preview.document.isUntitled);
    assert.equal(preview.document.languageId, "systemverilog");
    assert.equal(preview.sourceUri.toString(), vscode.Uri.file(normalPath).toString());
    const previewEditor = await vscode.window.showTextDocument(preview.document);
    const previewVersion = preview.document.version;
    await previewEditor.edit((edit) => {
      edit.insert(new vscode.Position(0, 0), "// editable preview\n");
    });
    assert.ok(preview.document.version > previewVersion);
    assert.match(preview.document.getText(), /editable preview/);
    assert.equal(sha256(normalPath), normalBefore);

    const generatedPath = path.join(destinationDirectory, "normal generated 中文.sv");
    const exported = await controller.exportSva({
      resource: vscode.Uri.file(normalPath),
      destination: vscode.Uri.file(generatedPath),
      sampling: explicitSampling(),
      reset: explicitReset(),
      wrapInModule: true,
      signalDeclarations: scalarDeclarations(),
    });
    assert.equal(exported.ok, true, exported.message);
    assert.ok(fs.existsSync(generatedPath));
    const compile = compileWithXvlog(
      xvlog,
      generatedPath,
      path.join(destinationDirectory, "xvlog"),
    );

    const flexible = await controller.generateSvaPreview({
      resource: vscode.Uri.file(flexiblePath),
      sampling: explicitSampling(),
      reset: null,
      flexibleBounds: { minCycles: 0, maxCycles: 1 },
    });
    assert.equal(flexible.ok, true, flexible.message);
    assert.match(flexible.preview, /##\[0:1\]/);

    const missingBounds = await controller.generateSvaPreview({
      resource: vscode.Uri.file(flexiblePath),
      sampling: explicitSampling(),
      reset: null,
    });
    assert.equal(missingBounds.ok, false);
    assert.ok(missingBounds.diagnostics.some((item) =>
      item.code === "invalid-flexible-bounds"
      && item.source?.pointer));

    const executableMetadata = await controller.generateSvaPreview({
      resource: vscode.Uri.file(executableMetadataPath),
      sampling: explicitSampling(),
      reset: null,
    });
    assert.equal(executableMetadata.ok, false);
    assert.match(executableMetadata.message, /custom_properties|condition/i);
    assert.doesNotMatch(executableMetadata.preview ?? "", /endmodule/);

    const unknownWidth = await controller.generateSvaPreview({
      resource: vscode.Uri.file(dataWidthPath),
      sampling: explicitSampling(),
      reset: null,
      wrapInModule: true,
    });
    assert.equal(unknownWidth.ok, false);
    assert.ok(unknownWidth.diagnostics.some((item) =>
      item.code === "invalid-signal"
      && item.source?.pointer
      && /no declared positive width/.test(item.message)));
    const declaredWidth = await controller.generateSvaPreview({
      resource: vscode.Uri.file(dataWidthPath),
      sampling: explicitSampling(),
      reset: null,
      wrapInModule: true,
      signalDeclarations: [
        { name: "req", width: 1 },
        { name: "data", width: 8 },
      ],
    });
    assert.equal(declaredWidth.ok, true, declaredWidth.message);
    assert.match(declaredWidth.preview, /logic \[7:0\] data/);
    const propertiesOnly = await controller.generateSvaPreview({
      resource: vscode.Uri.file(dataWidthPath),
      sampling: explicitSampling(),
      reset: null,
    });
    assert.equal(propertiesOnly.ok, true, propertiesOnly.message);
    assert.doesNotMatch(propertiesOnly.preview, /module hdl_sva_checks/);

    await vscode.window.showTextDocument(normalDocument);
    const editor = vscode.window.activeTextEditor;
    assert.ok(editor);
    await editor.edit((edit) => {
      edit.insert(new vscode.Position(0, 0), " ");
    });
    assert.equal(normalDocument.isDirty, true);
    const dirtyPath = path.join(destinationDirectory, "dirty-source.sv");
    const dirtyExport = await controller.exportSva({
      resource: normalDocument.uri,
      destination: vscode.Uri.file(dirtyPath),
      sampling: explicitSampling(),
      reset: explicitReset(),
    });
    assert.equal(dirtyExport.ok, true, dirtyExport.message);
    assert.equal(sha256(normalPath), normalBefore, "Dirty source disk file must remain unchanged");

    const versionedPath = path.join(destinationDirectory, "stale-version.sv");
    const versioned = await controller.exportSva({
      resource: normalDocument.uri,
      destination: vscode.Uri.file(versionedPath),
      sampling: explicitSampling(),
      reset: explicitReset(),
      beforeWrite: async () => {
        await editor.edit((edit) => {
          edit.insert(new vscode.Position(0, 0), "\n");
        });
      },
    });
    assert.equal(versioned.ok, false);
    assert.match(versioned.message, /changed during generation/i);
    assert.equal(fs.existsSync(versionedPath), false);

    const abortedPath = path.join(destinationDirectory, "aborted.sv");
    const abortController = new AbortController();
    abortController.abort();
    const aborted = await controller.exportSva({
      resource: normalDocument.uri,
      destination: vscode.Uri.file(abortedPath),
      sampling: explicitSampling(),
      reset: explicitReset(),
      signal: abortController.signal,
    });
    assert.equal(aborted.ok, false);
    assert.equal(aborted.cancelled, true);
    assert.equal(fs.existsSync(abortedPath), false);

    const existingPath = path.join(destinationDirectory, "existing.sv");
    fs.writeFileSync(existingPath, "// keep this file\n");
    const existing = await controller.exportSva({
      resource: vscode.Uri.file(normalPath),
      destination: vscode.Uri.file(existingPath),
      sampling: explicitSampling(),
      reset: explicitReset(),
    });
    assert.equal(existing.ok, false);
    assert.equal(fs.readFileSync(existingPath, "utf8"), "// keep this file\n");

    const jsonResult = await controller.generateSvaInteractive(vscode.Uri.file(jsonPath));
    assert.equal(jsonResult, undefined);

    const spiDocument = await controller.createSpiWaveformPreview();
    const spiParsed = parseJwave(spiDocument.getText());
    assert.equal(spiParsed.ok, true, JSON.stringify(spiParsed.diagnostics));
    assert.equal(spiParsed.document.kind, "timing");
    assert.equal(spiDocument.isUntitled, true);

    const metadataHandlerController = new SvaController({
      log: () => undefined,
      settings: () => ({
        edge: "posedge",
        period: 1,
        phase: 0,
        resetEnabled: false,
      }),
    });
    try {
      const handlerDocument = await vscode.workspace.openTextDocument(
        vscode.Uri.file(normalPath),
      );
      const parsed = parseJwave(handlerDocument.getText());
      assert.equal(parsed.ok, true);
      const handler = metadataHandlerController.createWaveformSvaHandler();
      const handlerResult = await handler(handlerDocument, {
        uri: handlerDocument.uri,
        version: handlerDocument.version,
        result: parsed,
        source: JSON.parse(handlerDocument.getText()),
        rowCount: flattenWaveSignals(parsed.document).length,
      }, {
        requestId: "sva-metadata-host",
        uri: handlerDocument.uri,
        version: handlerDocument.version,
        signal: new AbortController().signal,
      });
      assert.equal(handlerResult.ok, true, handlerResult.message);
      assert.match(handlerResult.preview, /Adopted clock metadata/);
      assert.match(handlerResult.preview, /Adopted reset metadata: rst_n \(low\)/);
    } finally {
      metadataHandlerController.dispose();
    }

    const globalMetadataPreview = await executeGlobalGenerateWithNativeAction(
      normalDocument,
      "workbench.action.acceptSelectedQuickOpenItem",
      "global generation with waveform metadata",
    );
    assert.equal(globalMetadataPreview.ok, true, globalMetadataPreview.message);
    assert.match(
      globalMetadataPreview.preview,
      /--- one-verilog SVA generation report ---/,
    );
    assert.match(
      globalMetadataPreview.preview,
      /Adopted clock metadata: clk \(posedge\)/,
    );
    assert.match(
      globalMetadataPreview.preview,
      /Adopted reset metadata: rst_n \(low\)/,
    );
    assert.equal(globalMetadataPreview.artifact.statistics.protocolTemplates, 0);
    assert.ok(globalMetadataPreview.artifact.statistics.withReset > 0);
    await closePreview(globalMetadataPreview);

    const flexibleDocument = await vscode.workspace.openTextDocument(
      vscode.Uri.file(flexiblePath),
    );
    const globalConfiguredPreview = await executeGlobalGenerateWithNativeAction(
      flexibleDocument,
      "workbench.action.acceptSelectedQuickOpenItem",
      "global generation with explicit workspace settings",
    );
    assert.equal(globalConfiguredPreview.ok, true, globalConfiguredPreview.message);
    assert.doesNotMatch(globalConfiguredPreview.preview, /Adopted clock metadata/);
    assert.doesNotMatch(globalConfiguredPreview.preview, /Adopted reset metadata/);
    assert.match(globalConfiguredPreview.preview, /@\(posedge clk\)/);
    assert.match(globalConfiguredPreview.preview, /disable iff \(!rst_n\)/);
    assert.equal(globalConfiguredPreview.artifact.statistics.protocolTemplates, 0);
    assert.ok(globalConfiguredPreview.artifact.statistics.withReset > 0);
    assert.ok(globalConfiguredPreview.artifact.statistics.flexible > 0);
    await closePreview(globalConfiguredPreview);

    const documentsBeforeInteractiveCancel = vscode.workspace.textDocuments.length;
    const globalInteractiveCancel = await executeGlobalGenerateWithNativeAction(
      normalDocument,
      "workbench.action.closeQuickOpen",
      "global generation cancellation",
    );
    assert.equal(globalInteractiveCancel.ok, false);
    assert.equal(globalInteractiveCancel.cancelled, true);
    assert.match(globalInteractiveCancel.message, /cancelled/i);
    assert.equal(
      vscode.workspace.textDocuments.length,
      documentsBeforeInteractiveCancel,
      "Cancelling the protocol-template Quick Pick must not create a preview",
    );

    let nativeSaveDialogCancellation = {
      executed: false,
      reason: "Native Save Dialog cancellation is installed-Windows only.",
    };
    if (expectedExtensionRoot && process.platform === "win32") {
      const defaultSaveTarget = path.join(
        path.dirname(normalPath),
        "normal.sva.sv",
      );
      assert.equal(fs.existsSync(defaultSaveTarget), false);
      const cancelledExport = trackCommand(() =>
        vscode.commands.executeCommand(
          "OneVerilog.exportSvaFromWaveform",
          normalDocument.uri,
        ));
      assert.equal(
        cancelledExport.settled,
        false,
        "Global SVA export returned before opening its Save Dialog",
      );
      const dialogResult = await cancelOwnedWindowsSaveDialog({
        title: SAVE_DIALOG_TITLES.sva,
        userDataDir: ownedUserDataDir,
        extensionsDir: ownedExtensionsDir,
      });
      const exportResult = await awaitTrackedCommand(
        cancelledExport,
        "global SVA export cancellation",
      );
      assert.equal(exportResult.ok, false);
      assert.equal(exportResult.cancelled, true);
      assert.match(exportResult.message, /cancelled/i);
      assert.equal(fs.existsSync(defaultSaveTarget), false);
      nativeSaveDialogCancellation = {
        executed: true,
        command: "OneVerilog.exportSvaFromWaveform",
        cancelled: true,
        title: dialogResult.title,
        className: dialogResult.className,
      };
    }
    const globalSpi = await vscode.commands.executeCommand(
      "OneVerilog.createSpiWaveTemplate",
    );
    assert.equal(globalSpi.isUntitled, true);
    assert.equal(parseJwave(globalSpi.getText()).ok, true);

    assert.equal(sha256(normalPath), normalBefore);
    const testMode = expectedExtensionRoot
      ? "installed-vsix"
      : "repository-development";
    const executedGlobalCommands = [
      "OneVerilog.generateSvaFromWaveform",
      ...(nativeSaveDialogCancellation.executed
        ? ["OneVerilog.exportSvaFromWaveform"]
        : []),
      "OneVerilog.createSpiWaveTemplate",
    ];
    const unexecutedGlobalCommands = [
      ...(!nativeSaveDialogCancellation.executed
        ? [{
          command: "OneVerilog.exportSvaFromWaveform",
          reason: nativeSaveDialogCancellation.reason,
        }]
        : []),
    ];
    const unexecutedNativeOperations =
      nativeSaveDialogCancellation.executed
        ? [{
          command: "OneVerilog.exportSvaFromWaveform",
          operation: "successful native save",
          reason:
            "The owned native dialog was exercised only through cancellation; selecting a path and confirming a save were not executed.",
        }]
        : [];
    const configurationDefaults = {
      defaultValueByKey: Object.fromEntries(
        optionalConfigurationKeys.map((key) => [
          key,
          normalConfiguration.inspect(key)?.defaultValue,
        ]),
      ),
      unsetSnapshot: unsetConfigurationSnapshot,
      unsetSamplingFailure: {
        ok: unsetSamplingFailure.ok,
        cancelled: unsetSamplingFailure.cancelled,
        message: unsetSamplingFailure.message,
        diagnostics: unsetSamplingFailure.diagnostics.map((diagnostic) => ({
          code: diagnostic.code,
          severity: diagnostic.severity,
          message: diagnostic.message,
          pointer: "source" in diagnostic
            ? diagnostic.source?.pointer
            : diagnostic.pointer,
        })),
        logs: unsetProbeLogs,
      },
    };
    fs.writeFileSync(output, JSON.stringify({
      passed: true,
      workspaceTrusted: vscode.workspace.isTrusted,
      testMode,
      vscodeVersion: vscode.version,
      registeredCommands,
      executedGlobalCommands,
      unexecutedGlobalCommands,
      unexecutedNativeOperations,
      extensionPath: extension.extensionPath,
      extensionVersion: extension.packageJSON.version,
      sourceBinding: "explicit URI while another root was active",
      generatedProperties: preview.artifact.properties.length,
      sourceMappings: preview.artifact.sourceMappings.length,
      editablePreview: true,
      protocolSuggestions: preview.artifact.protocolSuggestions.length,
      protocolTemplates: preview.artifact.statistics.protocolTemplates,
      xvlogCompile: compile.command,
      flexibleBounds: "0..1 explicit",
      configurationDefaults,
      metadata: "valid clock/reset adopted; executable metadata rejected",
      interactiveGlobalGenerate: {
        invocations: 3,
        metadataAccepted: true,
        workspaceSamplingResetAccepted: true,
        nativeAcceptCount: 2,
        nativeCancelCount: 1,
        cancelled: globalInteractiveCancel.cancelled,
      },
      nativeSaveDialogCancellation,
      unknownDataWidth: "properties only by default; explicit width required for wrapper",
      dirtySourceUnchanged: true,
      staleVersionRejected: true,
      cancelled: true,
      existingFileRejected: true,
      jsonRejected: true,
      spiTemplate: "strict JWave preview; not a protocol checker",
      coverage: {
        mode: testMode,
        registeredCommands,
        executedGlobalCommands,
        unexecutedGlobalCommands,
        unexecutedNativeOperations,
        installedRootClassProbes:
          testMode === "installed-vsix"
            ? [
              "SvaController.generateSvaPreview",
              "SvaController.exportSva",
              "SvaController.createWaveformSvaHandler",
              "SvaController.createSpiWaveformPreview",
            ]
            : [],
        developmentClassProbes:
          testMode === "repository-development"
            ? [
              "SvaController.generateSvaPreview",
              "SvaController.exportSva",
              "SvaController.createWaveformSvaHandler",
              "SvaController.createSpiWaveformPreview",
            ]
            : [],
      },
    }, null, 2));
  } catch (error) {
    fs.writeFileSync(output, JSON.stringify({
      passed: false,
      vscodeVersion: vscode.version,
      extensionRoot,
      repoRoot,
      error: String(error),
      stack: error.stack,
      workspaceFolders: vscode.workspace.workspaceFolders?.map((folder) =>
        folder.uri.toString()),
    }, null, 2));
    throw error;
  } finally {
    controller?.dispose();
  }
};
