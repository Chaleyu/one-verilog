const vscode = require("vscode");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const {
  activateExtensionFromRoot,
} = require("../host/assert-extension-root.cjs");
const {
  SAVE_DIALOG_TITLES,
  cancelOwnedWindowsSaveDialog,
} = require("../host/windows-native-save-dialog.cjs");
const {
  focusEditorGroup,
  runDocumentCommand,
  showAndFocus,
} = require("../host/focus.cjs");

const delay = (milliseconds) =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

async function waitFor(probe, label, timeout = 25_000) {
  const deadline = Date.now() + timeout;
  let value;
  while (Date.now() < deadline) {
    value = await probe();
    if (value) return value;
    await delay(100);
  }
  throw new Error(`Timed out: ${label}; last=${JSON.stringify(value)}`);
}

async function settleWithQuickPickCommand(factory, command, label) {
  let settled = false;
  let result;
  let error;
  const pending = factory().then(
    (value) => {
      settled = true;
      result = value;
    },
    (failure) => {
      settled = true;
      error = failure;
    },
  );
  const deadline = Date.now() + 20_000;
  while (!settled && Date.now() < deadline) {
    await vscode.commands.executeCommand(command);
    await delay(75);
  }
  if (!settled) {
    throw new Error(`Timed out controlling QuickPick: ${label}`);
  }
  await pending;
  if (error) throw error;
  return result;
}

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

async function primeQuickPick(label) {
  // The QuickPick owns focus when the command opens it. Do not invoke
  // focusQuickOpen first: on VS Code 1.147 that can open the file Quick Open
  // and make the command's showQuickPick resolve undefined before selection.
  await delay(350);
  return label;
}

function samePath(left, right) {
  const normalize = (value) => {
    const resolved = path.normalize(path.resolve(value));
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  return normalize(left) === normalize(right);
}

function requireFolder(name) {
  const folder = vscode.workspace.workspaceFolders?.find(
    (candidate) => candidate.name === name,
  );
  assert.ok(folder, `Workspace folder missing: ${name}`);
  return folder;
}

function toWslPath(value) {
  const normalized = value.replace(/\\/g, "/");
  const drive = /^([A-Za-z]):\/(.*)$/u.exec(normalized);
  return drive ? `/mnt/${drive[1].toLowerCase()}/${drive[2]}` : normalized;
}

function nativePath(value) {
  return process.platform === "win32" ? toWslPath(value) : value;
}

function executeNativeTool(command, args, cwd, label) {
  const windowsGhdl = process.platform === "win32"
    && command === "ghdl"
    && process.env.HDL_GENERATION_GHDL_EXECUTABLE;
  const result = process.platform === "win32" && !windowsGhdl
    ? spawnSync("wsl.exe", ["-e", command, ...args], {
      cwd,
      encoding: "utf8",
      timeout: 30_000,
    })
    : spawnSync(
      windowsGhdl
        ? process.env.HDL_GENERATION_GHDL_EXECUTABLE
        : command,
      args,
      {
      cwd,
      encoding: "utf8",
      timeout: 30_000,
      },
    );
  assert.equal(
    result.status,
    0,
    `${label} failed: ${result.stderr ?? result.stdout ?? result.error}`,
  );
}

function executeTaskCommand(workspacePath, task) {
  assert.ok(task, "Simulation task is missing");
  const expandedArgs = task.args.map((argument) =>
    argument.replaceAll("${workspaceFolder}", process.platform === "win32"
      ? toWslPath(workspacePath)
      : workspacePath));
  const result = process.platform === "win32"
    ? spawnSync(
      "wsl.exe",
      ["-e", task.command, ...expandedArgs],
      { encoding: "utf8", timeout: 30_000 },
    )
    : spawnSync(
      task.command,
      expandedArgs,
      { encoding: "utf8", timeout: 30_000 },
    );
  assert.equal(
    result.status,
    0,
    `${task.label} failed: ${result.stderr ?? result.stdout ?? result.error}`,
  );
}

exports.run = async function run() {
  const extensionRoot = process.env.HDL_GENERATION_ROOT;
  const output = process.env.HDL_GENERATION_OUTPUT;
  const rootAPath = process.env.HDL_GENERATION_ROOT_A;
  const rootBPath = process.env.HDL_GENERATION_ROOT_B;
  const ownedUserDataDir = process.env.HDL_GENERATION_USER_DATA_DIR;
  const ownedExtensionsDir = process.env.HDL_GENERATION_EXTENSIONS_DIR;
  const checks = [];
  const platformLimitations = [];
  let api;
  let progressTimer;
  let stage = "starting";

  try {
    assert.ok(extensionRoot, "HDL_GENERATION_ROOT is required");
    assert.ok(output, "HDL_GENERATION_OUTPUT is required");
    assert.ok(ownedUserDataDir, "HDL_GENERATION_USER_DATA_DIR is required");
    assert.ok(ownedExtensionsDir, "HDL_GENERATION_EXTENSIONS_DIR is required");
    const writeProgress = () => {
      fs.writeFileSync(output, JSON.stringify({
        passed: false,
        progress: true,
        stage,
        vscodeVersion: vscode.version,
        checks,
        projects: api?.projects?.reports?.(),
        workspaceFolders: vscode.workspace.workspaceFolders?.map(
          (folder) => folder.uri.toString(),
        ),
      }, null, 2));
    };
    writeProgress();
    progressTimer = setInterval(writeProgress, 1_000);
    progressTimer.unref();
    assert.ok(rootAPath && rootBPath, "Generation roots are required");
    await waitFor(
      () => vscode.workspace.workspaceFolders?.length === 2,
      "two workspace roots",
    );

    const manifest = JSON.parse(
      fs.readFileSync(path.join(extensionRoot, "package.json"), "utf8"),
    );
    const extensionId = `${manifest.publisher}.${manifest.name}`;
    const extension = vscode.extensions.getExtension(extensionId);
    assert.ok(extension, `Extension not found: ${extensionId}`);
    assert.equal(extension.id, "chale.one-verilog");
    assert.equal(extension.packageJSON.name, "one-verilog");
    assert.equal(extension.packageJSON.displayName, "one-verilog");
    const expectedExtensionRoot =
      process.env.HDL_GENERATION_EXPECTED_EXTENSION_ROOT;
    const activated = expectedExtensionRoot
      ? (await activateExtensionFromRoot({
        extensionId,
        extensionRoot: expectedExtensionRoot,
      })).api
      : await extension.activate();
    api = activated ?? extension.exports;
    assert.ok(api?.generation, "Generation API is not exported");
    stage = "activation/API";
    checks.push("activation/API");

    stage = "manifest commands";
    const commands = await vscode.commands.getCommands(true);
    for (const command of [
      "hdlToolkit.generateInstantiation",
      "hdlToolkit.copyInstantiation",
      "hdlToolkit.insertInstantiationPreview",
      "hdlToolkit.generateTestbench",
      "hdlToolkit.generateSimulationTask",
      "hdlToolkit.previewConfigurationMigration",
    ]) {
      assert.ok(commands.includes(command), `Command not registered: ${command}`);
    }
    for (const command of [
      "workbench.action.closeQuickOpen",
      "workbench.action.acceptSelectedQuickOpenItem",
      "workbench.action.focusQuickOpen",
      "workbench.action.quickOpenSelectNext",
    ]) {
      assert.ok(commands.includes(command), `Native QuickPick command missing: ${command}`);
    }
    checks.push("manifest commands");

    stage = "per-root declarations";
    const rootA = requireFolder("root-a");
    const rootB = requireFolder("root-b");
    await waitFor(() => {
      const reports = api.projects.reports();
      const first = reports.find((report) => report.root === rootA.uri.toString());
      const second = reports.find((report) => report.root === rootB.uri.toString());
      return first?.status === "ready"
        && first.declarations >= 2
        && second?.status === "ready"
        && second.declarations >= 2;
    }, "both per-root static indexes");

    const declarationsA = api.generation.declarations(rootA.uri);
    const declarationsB = api.generation.declarations(rootB.uri);
    assert.ok(declarationsA.some((item) => item.name === "root_a_only"));
    assert.ok(!declarationsA.some((item) => item.name === "root_b_only"));
    assert.ok(declarationsB.some((item) => item.name === "root_b_only"));
    assert.ok(!declarationsB.some((item) => item.name === "root_a_only"));
    assert.ok(
      declarationsA.some((item) => item.name === "same_name")
      && declarationsB.some((item) => item.name === "same_name"),
      "Same-name declarations should remain isolated by root",
    );
    checks.push("per-root declarations");

    stage = "multi-root: close editors";
    await vscode.commands.executeCommand("workbench.action.closeAllEditors");
    const documentsBeforeCancel = vscode.workspace.textDocuments.length;
    stage = "multi-root: cancel real QuickPick";
    assert.equal(
      await settleWithQuickPickCommand(
        () => api.generation.previewInstantiation(),
        "workbench.action.closeQuickOpen",
        "multi-root cancellation",
      ),
      undefined,
      "Multi-root generation must not select the first root",
    );
    stage = "multi-root: assert document count";
    assert.equal(
      vscode.workspace.textDocuments.length,
      documentsBeforeCancel,
      "Cancelling root selection must not open or edit a document",
    );
    stage = "multi-root cancellation";
    checks.push("multi-root cancellation");

    stage = "multi-root: select real QuickPick";
    const documentsBeforeSelection = vscode.workspace.textDocuments.length;
    const selectedPreview = await settleWithQuickPickCommand(
      () => api.generation.previewInstantiation(),
      "workbench.action.acceptSelectedQuickOpenItem",
      "multi-root selection",
    );
    assert.ok(selectedPreview, "QuickPick selection did not produce a preview");
    assert.ok(selectedPreview.rootUri);
    assert.ok(
      selectedPreview.rootUri.toString() === rootA.uri.toString()
      || selectedPreview.rootUri.toString() === rootB.uri.toString(),
      `Unexpected QuickPick root: ${selectedPreview.rootUri.toString()}`,
    );
    assert.ok(selectedPreview.declaration);
    assert.ok(api.generation.declarations(selectedPreview.rootUri)
      .some((declaration) => declaration.id === selectedPreview.declaration.id));
    assert.equal(selectedPreview.document.isUntitled, true);
    assert.equal(selectedPreview.writesSettings, false);
    assert.equal(selectedPreview.startsTask, false);
    assert.ok(selectedPreview.content.includes(selectedPreview.declaration.name));
    assert.ok(vscode.workspace.textDocuments.length > documentsBeforeSelection);
    await vscode.commands.executeCommand("workbench.action.revertAndCloseActiveEditor");
    await waitFor(
      () => !vscode.workspace.textDocuments.some((document) =>
        document.uri.toString() === selectedPreview.document.uri.toString()),
      "selected preview cleanup",
    );
    stage = "multi-root QuickPick cancellation/selection";
    checks.push("multi-root QuickPick cancellation/selection");

    const rootASourcePath = path.join(rootAPath, "alpha.sv");
    const rootBSourcePath = path.join(rootBPath, "beta.sv");
    const rootBSourceDocument = await vscode.workspace.openTextDocument(rootBSourcePath);
    await vscode.window.showTextDocument(rootBSourceDocument);
    const rootBSourceBefore = fs.readFileSync(rootBSourcePath, "utf8");
    const rootBBufferBefore = rootBSourceDocument.getText();
    const rootBPreview = await api.generation.previewInstantiation({
      resource: rootBSourceDocument.uri,
      declarationName: "same_name",
      includeCompanionSignals: false,
      instantiation: {
        parameterOverrides: { DEPTH: "DEPTH" },
      },
    });
    assert.ok(rootBPreview, "Second-root instantiation was not generated");
    assert.equal(rootBPreview.document.uri.scheme, "untitled");
    assert.equal(rootBPreview.writesSettings, false);
    assert.equal(rootBPreview.startsTask, false);
    assert.match(rootBPreview.document.getText(), /\.DEPTH\(DEPTH\)/);
    assert.match(rootBPreview.document.getText(), /\.value\(value\)/);
    assert.doesNotMatch(rootBPreview.document.getText(), /\.data\(data\)/);
    assert.doesNotMatch(rootBPreview.document.getText(), /^\s+logic clk;/m);
    assert.equal(fs.readFileSync(rootBSourcePath, "utf8"), rootBSourceBefore);
    assert.equal(rootBSourceDocument.getText(), rootBBufferBefore);
    checks.push("second-root untitled preview");

    const rootBDeclaration = declarationsB.find((item) => item.name === "same_name");
    assert.ok(rootBDeclaration, "Second-root declaration ID missing");
    const signalPreview = await api.generation.previewInstantiation({
      resource: rootBSourceDocument.uri,
      declarationId: rootBDeclaration.id,
      includeCompanionSignals: true,
    });
    assert.ok(signalPreview, "Companion-signal preview was not generated");
    assert.match(signalPreview.document.getText(), /^\s+logic clk;/m);
    assert.match(
      signalPreview.document.getText(),
      /^\s+logic \[DEPTH-1:0\] value;/m,
    );
    assert.match(signalPreview.document.getText(), /same_name u_same_name/);
    checks.push("SystemVerilog companion signals include/exclude branches");

    const vhdlDeclaration = declarationsB.find((item) =>
      item.name === "mixed_signal");
    assert.ok(vhdlDeclaration, "VHDL declaration ID missing");
    const vhdlSignalPreview = await api.generation.previewInstantiation({
      resource: rootBSourceDocument.uri,
      declarationId: vhdlDeclaration.id,
      includeCompanionSignals: true,
    });
    assert.ok(vhdlSignalPreview, "VHDL companion-signal preview failed");
    assert.match(
      vhdlSignalPreview.document.getText(),
      /u_mixed_signal_signals : block/,
    );
    assert.match(
      vhdlSignalPreview.document.getText(),
      /constant WIDTH : natural := 4;/,
    );
    assert.match(vhdlSignalPreview.document.getText(), /signal clk : std_logic;/);
    assert.match(
      vhdlSignalPreview.document.getText(),
      /signal data_o : std_logic_vector\(WIDTH - 1 downto 0\);/,
    );
    const secondVhdlSignalPreview = await api.generation.previewInstantiation({
      resource: rootBSourceDocument.uri,
      declarationId: vhdlDeclaration.id,
      includeCompanionSignals: true,
      instantiation: {
        instanceName: "data_path",
      },
    });
    assert.ok(secondVhdlSignalPreview, "Second VHDL signal preview failed");
    assert.match(
      secondVhdlSignalPreview.document.getText(),
      /data_path_signals : block/,
    );

    const verilogDeclaration = declarationsB.find((item) =>
      item.name === "legacy_helper");
    assert.ok(verilogDeclaration, "Verilog declaration ID missing");
    const verilogSignalPreview = await api.generation.previewInstantiation({
      resource: rootBSourceDocument.uri,
      declarationId: verilogDeclaration.id,
      includeCompanionSignals: true,
    });
    assert.ok(verilogSignalPreview, "Verilog companion-signal preview failed");
    assert.match(verilogSignalPreview.document.getText(), /^\s+wire clk;/m);
    assert.match(
      verilogSignalPreview.document.getText(),
      /^\s+wire \[3:0\] data;/m,
    );
    const regOutputDeclaration = declarationsB.find((item) =>
      item.name === "reg_output");
    assert.ok(regOutputDeclaration, "Verilog reg output declaration missing");
    const regOutputSignalPreview = await api.generation.previewInstantiation({
      resource: rootBSourceDocument.uri,
      declarationId: regOutputDeclaration.id,
      includeCompanionSignals: true,
    });
    assert.ok(regOutputSignalPreview, "Verilog reg-output preview failed");
    assert.match(
      regOutputSignalPreview.document.getText(),
      /^\s+localparam WIDTH = 4;/m,
    );
    assert.match(
      regOutputSignalPreview.document.getText(),
      /^\s+wire \[WIDTH-1:0\] count;/m,
    );
    assert.doesNotMatch(
      regOutputSignalPreview.document.getText(),
      /^\s+reg \[WIDTH-1:0\] count;/m,
    );
    checks.push("VHDL and ANSI Verilog companion signals");

    const overriddenSignalPreview = await api.generation.previewInstantiation({
      resource: rootBSourceDocument.uri,
      declarationId: rootBDeclaration.id,
      includeCompanionSignals: true,
      instantiation: {
        parameterOverrides: { DEPTH: "16" },
      },
    });
    assert.ok(overriddenSignalPreview, "Overridden signal preview failed");
    assert.match(
      overriddenSignalPreview.document.getText(),
      /^\s+localparam int DEPTH = 16;/m,
    );
    assert.match(
      overriddenSignalPreview.document.getText(),
      /\.DEPTH\(16\)/,
    );

    const connectedSignalPreview = await api.generation.previewInstantiation({
      resource: rootBSourceDocument.uri,
      declarationId: rootBDeclaration.id,
      includeCompanionSignals: true,
      instantiation: {
        portConnections: { value: "parent_bus" },
      },
    });
    assert.ok(connectedSignalPreview, "Custom-connection signal preview failed");
    assert.match(
      connectedSignalPreview.document.getText(),
      /^\s+logic \[DEPTH-1:0\] parent_bus;/m,
    );
    assert.doesNotMatch(
      connectedSignalPreview.document.getText(),
      /^\s+logic \[DEPTH-1:0\] value;/m,
    );
    assert.match(
      connectedSignalPreview.document.getText(),
      /\.value\(parent_bus\)/,
    );

    const expressionSignalPreview = await api.generation.previewInstantiation({
      resource: rootBSourceDocument.uri,
      declarationId: rootBDeclaration.id,
      includeCompanionSignals: true,
      instantiation: {
        portConnections: {
          value: "parent_bus[EXPR_DEPTH-1:0]",
        },
      },
    });
    assert.ok(expressionSignalPreview, "Expression-connection preview failed");
    assert.ok(expressionSignalPreview.diagnostics.some((diagnostic) =>
      diagnostic.code === "complex-connection"
      && diagnostic.member === "value"));
    assert.doesNotMatch(
      expressionSignalPreview.document.getText(),
      /^\s+logic \[DEPTH-1:0\] parent_bus;/m,
    );
    assert.match(
      expressionSignalPreview.document.getText(),
      /\.value\(parent_bus\[EXPR_DEPTH-1:0\]\)/,
    );

    const writeVerilogWrapper = (name, top, content, declarations = []) => {
      const wrapperPath = path.join(rootBPath, name);
      fs.writeFileSync(wrapperPath, [
        `module ${top};`,
        ...declarations.map((line) => `  ${line}`),
        "",
        content.trimEnd(),
        "",
        "endmodule",
        "",
      ].join("\n"));
      return wrapperPath;
    };
    const systemVerilogWrappers = [
      {
        top: "signal_default_wrapper",
        path: writeVerilogWrapper(
          "signal_default_wrapper.sv",
          "signal_default_wrapper",
          signalPreview.document.getText(),
        ),
      },
      {
        top: "signal_override_wrapper",
        path: writeVerilogWrapper(
          "signal_override_wrapper.sv",
          "signal_override_wrapper",
          overriddenSignalPreview.document.getText(),
        ),
      },
      {
        top: "signal_connection_wrapper",
        path: writeVerilogWrapper(
          "signal_connection_wrapper.sv",
          "signal_connection_wrapper",
          connectedSignalPreview.document.getText(),
        ),
      },
      {
        top: "signal_expression_wrapper",
        path: writeVerilogWrapper(
          "signal_expression_wrapper.sv",
          "signal_expression_wrapper",
          expressionSignalPreview.document.getText(),
          [
            "localparam int EXPR_DEPTH = 8;",
            "logic [EXPR_DEPTH-1:0] parent_bus;",
          ],
        ),
      },
    ];
    for (const wrapper of systemVerilogWrappers) {
      executeNativeTool(
        "iverilog",
        [
          "-g2012",
          "-s",
          wrapper.top,
          "-o",
          nativePath(path.join(rootBPath, `${wrapper.top}.vvp`)),
          nativePath(rootBSourcePath),
          nativePath(wrapper.path),
        ],
        rootBPath,
        `Icarus ${wrapper.top}`,
      );
    }
    const verilogWrappers = [
      {
        top: "legacy_signal_wrapper",
        dut: path.join(rootBPath, "rtl", "legacy_helper.v"),
        path: writeVerilogWrapper(
          "legacy_signal_wrapper.v",
          "legacy_signal_wrapper",
          verilogSignalPreview.document.getText(),
        ),
      },
      {
        top: "reg_output_wrapper",
        dut: path.join(rootBPath, "reg_output.v"),
        path: writeVerilogWrapper(
          "reg_output_wrapper.v",
          "reg_output_wrapper",
          regOutputSignalPreview.document.getText(),
        ),
      },
    ];
    for (const wrapper of verilogWrappers) {
      executeNativeTool(
        "iverilog",
        [
          "-g2005",
          "-s",
          wrapper.top,
          "-o",
          nativePath(path.join(rootBPath, `${wrapper.top}.vvp`)),
          nativePath(wrapper.dut),
          nativePath(wrapper.path),
        ],
        rootBPath,
        `Icarus Verilog-2005 ${wrapper.top}`,
      );
    }

    const vhdlWrapperPath = path.join(
      rootBPath,
      "mixed_signal_wrapper.vhd",
    );
    fs.writeFileSync(vhdlWrapperPath, [
      "library ieee;",
      "use ieee.std_logic_1164.all;",
      "",
      "entity mixed_signal_wrapper is",
      "end entity;",
      "architecture rtl of mixed_signal_wrapper is",
      "begin",
      vhdlSignalPreview.document.getText().trimEnd(),
      secondVhdlSignalPreview.document.getText().trimEnd(),
      "end architecture;",
      "",
    ].join("\n"));
    const ghdlWork = path.join(rootBPath, "ghdl-work");
    fs.mkdirSync(ghdlWork, { recursive: true });
    const ghdlPath = process.platform === "win32"
      && process.env.HDL_GENERATION_GHDL_EXECUTABLE
      ? (value) => value
      : nativePath;
    executeNativeTool(
      "ghdl",
      [
        "-a",
        "--std=08",
        `--workdir=${ghdlPath(ghdlWork)}`,
        ghdlPath(path.join(rootBPath, "rtl", "mixed.vhd")),
        ghdlPath(vhdlWrapperPath),
      ],
      rootBPath,
      "GHDL analyze companion signals",
    );
    executeNativeTool(
      "ghdl",
      [
        "-e",
        "--std=08",
        `--workdir=${ghdlPath(ghdlWork)}`,
        "mixed_signal_wrapper",
      ],
      rootBPath,
      "GHDL elaborate companion signals",
    );
    checks.push(
      "real Icarus/GHDL companion-signal compile for default, override, connection, and expression",
    );

    const copiedContentPreview = await api.generation.previewInstantiation({
      resource: rootBSourceDocument.uri,
      declarationId: rootBDeclaration.id,
      includeCompanionSignals: true,
    });
    assert.ok(copiedContentPreview, "Copy-content preview failed");
    const copiedInstantiation = copiedContentPreview.document.getText();
    const documentsBeforeCopy = vscode.workspace.textDocuments.length;
    assert.equal(
      await api.generation.copyInstantiation({
        resource: rootBSourceDocument.uri,
        declarationId: rootBDeclaration.id,
        includeCompanionSignals: true,
      }),
      true,
      "Copy Instantiation failed",
    );
    assert.match(copiedInstantiation, /^\s+logic clk;/m);
    assert.match(copiedInstantiation, /same_name/);
    assert.match(copiedInstantiation, /\.value\(value\)/);
    assert.equal(
      vscode.workspace.textDocuments.length,
      documentsBeforeCopy,
      "Copy Instantiation must not open an extra preview document",
    );
    checks.push("explicit clipboard-only instantiation copy");

    const insertionPath = path.join(rootBPath, "insertion_target.sv");
    const insertionOriginal = [
      "module insertion_target;",
      "  // insertion point",
      "endmodule",
      "",
    ].join("\n");
    const generationBeforeInsertionTarget = api.projects.reports().find(
      (report) => report.root === rootB.uri.toString(),
    ).generation;
    await vscode.workspace.fs.writeFile(
      vscode.Uri.file(insertionPath),
      Buffer.from(insertionOriginal),
    );
    await waitFor(() => {
      const report = api.projects.reports().find((candidate) =>
        candidate.root === rootB.uri.toString());
      const declaration = api.generation
        .declarations(rootB.uri)
        .find((candidate) => candidate.id === rootBDeclaration.id);
      const context = api.projects.compilationContext(rootB.uri);
      return report?.status === "ready"
        && report.generation > generationBeforeInsertionTarget
        && declaration !== undefined
        && samePath(declaration.filePath, rootBSourcePath)
        && context !== undefined
        && !context.diagnostics.some((diagnostic) =>
          diagnostic.severity === "error")
        ? report
        : undefined;
    }, "insertion target file index convergence");
    const insertionDocument = await vscode.workspace.openTextDocument(insertionPath);
    let insertionEditor = await vscode.window.showTextDocument(
      insertionDocument,
      { preview: false, preserveFocus: false },
    );
    const insertionPoint = new vscode.Position(1, 2);
    const originalSelection = new vscode.Selection(insertionPoint, insertionPoint);
    insertionEditor.selection = originalSelection;

    const insertPreview = await api.generation.previewInstantiation({
      resource: rootBSourceDocument.uri,
      declarationId: rootBDeclaration.id,
      includeCompanionSignals: true,
    });
    assert.ok(insertPreview, "Reviewed insertion preview was not generated");
    assert.match(insertPreview.document.getText(), /^\s+logic clk;/m);
    assert.ok(
      vscode.window.visibleTextEditors.some((editor) =>
        editor.document.uri.toString() === insertionDocument.uri.toString()),
      "The captured insertion target should remain visible beside the preview",
    );
    const rootASourceDocument = await vscode.workspace.openTextDocument(rootASourcePath);
    const rootASourceBeforeInsert = rootASourceDocument.getText();
    await vscode.window.showTextDocument(rootASourceDocument);
    assert.equal(
      await api.generation.insertInstantiationPreview(),
      true,
      "Reviewed instantiation was not inserted",
    );
    assert.match(insertionDocument.getText(), /^\s+logic clk;/m);
    assert.match(insertionDocument.getText(), /same_name/);
    assert.match(insertionDocument.getText(), /\.value\(value\)/);
    assert.equal(insertionDocument.isDirty, true);
    assert.equal(fs.readFileSync(insertionPath, "utf8"), insertionOriginal);
    assert.equal(rootASourceDocument.getText(), rootASourceBeforeInsert);

    await vscode.window.showTextDocument(insertPreview.document);
    await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
    if (insertionEditor.document.isClosed) {
      insertionEditor = await showAndFocus(insertionDocument);
    } else {
      const targetColumn = insertionEditor.viewColumn;
      let undone = false;
      for (let attempt = 0; attempt < 4 && !undone; attempt += 1) {
        insertionEditor = await vscode.window.showTextDocument(insertionDocument, {
          viewColumn: targetColumn,
          preview: false,
          preserveFocus: false,
        });
        await delay(250);
        await vscode.commands.executeCommand("workbench.action.focusActiveEditorGroup");
        await delay(100);
        await vscode.commands.executeCommand("workbench.action.files.revert");
        await delay(350);
        undone = insertionDocument.getText() === insertionOriginal;
      }
      if (!undone) {
        throw new Error(`insertion revert failed; active=${vscode.window.activeTextEditor?.document.uri.toString() ?? "none"}`);
      }
    }
    assert.equal(fs.readFileSync(insertionPath, "utf8"), insertionOriginal);
    checks.push("captured target insert, active-editor isolation, and revert to the saved content");

    insertionEditor = await vscode.window.showTextDocument(insertionDocument);
    insertionEditor.selection = originalSelection;
    const changedSelectionPreview = await api.generation.previewInstantiation({
      resource: rootBSourceDocument.uri,
      declarationId: rootBDeclaration.id,
    });
    assert.ok(changedSelectionPreview);
    insertionEditor.selection = new vscode.Selection(
      new vscode.Position(0, 0),
      new vscode.Position(0, 0),
    );
    const beforeSelectionRejection = insertionDocument.getText();
    assert.equal(await api.generation.insertInstantiationPreview(), false);
    assert.equal(insertionDocument.getText(), beforeSelectionRejection);
    await vscode.window.showTextDocument(changedSelectionPreview.document);
    await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
    checks.push("changed target selection rejects insertion");

    insertionEditor.selection = originalSelection;
    insertionEditor = await vscode.window.showTextDocument(insertionDocument);
    insertionEditor.selection = originalSelection;
    const changedTargetPreview = await api.generation.previewInstantiation({
      resource: rootBSourceDocument.uri,
      declarationId: rootBDeclaration.id,
    });
    assert.ok(changedTargetPreview);
    insertionEditor = await vscode.window.showTextDocument(insertionDocument);
    assert.equal(
      await insertionEditor.edit((builder) => {
        builder.insert(new vscode.Position(0, 0), "// target changed after preview\n");
      }),
      true,
    );
    const beforeTargetVersionRejection = insertionDocument.getText();
    assert.equal(await api.generation.insertInstantiationPreview(), false);
    assert.equal(insertionDocument.getText(), beforeTargetVersionRejection);
    await vscode.commands.executeCommand("workbench.action.files.revert");
    await waitFor(
      () => insertionDocument.getText() === insertionOriginal,
      "target edit revert after rejected insert",
    );
    await vscode.window.showTextDocument(changedTargetPreview.document);
    await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
    checks.push("changed target document rejects insertion");

    insertionEditor = await vscode.window.showTextDocument(insertionDocument);
    insertionEditor.selection = originalSelection;
    const changedSourcePreview = await api.generation.previewInstantiation({
      resource: rootBSourceDocument.uri,
      declarationId: rootBDeclaration.id,
    });
    assert.ok(changedSourcePreview);
    await vscode.window.showTextDocument(rootBSourceDocument);
    assert.equal(
      await vscode.window.activeTextEditor.edit((builder) => {
        builder.insert(new vscode.Position(0, 0), "// source changed after preview\n");
      }),
      true,
    );
    const beforeSourceRejection = insertionDocument.getText();
    assert.equal(await api.generation.insertInstantiationPreview(), false);
    assert.equal(insertionDocument.getText(), beforeSourceRejection);
    await vscode.window.activeTextEditor.edit((builder) => {
      builder.replace(
        new vscode.Range(
          rootBSourceDocument.positionAt(0),
          rootBSourceDocument.positionAt(rootBSourceDocument.getText().length),
        ),
        rootBSourceBefore,
      );
    });
    assert.equal(await rootBSourceDocument.save(), true);
    assert.equal(fs.readFileSync(rootBSourcePath, "utf8"), rootBSourceBefore);
    await vscode.window.showTextDocument(changedSourcePreview.document);
    await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
    checks.push("changed declaration source rejects insertion");

    const selectQuickPick = async (tracked, label, selectCount) => {
      await delay(450);
      if (tracked.settled) return false;
      for (let index = 0; index < selectCount; index += 1) {
        await vscode.commands.executeCommand("workbench.action.quickOpenSelectNext");
        await delay(80);
      }
      await vscode.commands.executeCommand("workbench.action.acceptSelectedQuickOpenItem");
      await delay(250);
      if (!tracked.settled) return true;
      return false;
    };

    const executeGenerationCommand = async (
      command,
      includeCompanionSignals = true,
    ) => {
      await showAndFocus(rootBSourceDocument);
      await delay(500);
      const commandDeclarations = api.generation.declarations(rootB.uri);
      const declarationIndex = commandDeclarations.findIndex((declaration) =>
        declaration.id === rootBDeclaration.id);
      assert.ok(declarationIndex >= 0, "Command declaration was not indexed");
      stage = `${command}: start real QuickPick`;
      const tracked = trackCommand(() => vscode.commands.executeCommand(command));
      await delay(500);
      assert.equal(
        tracked.settled,
        false,
        `${command} returned before the declaration QuickPick; result=${JSON.stringify(tracked.result)}; declarations=${String(commandDeclarations.length)}; active=${vscode.window.activeTextEditor?.document.uri.toString() ?? "none"}`,
      );
      stage = `${command}: select declaration ${rootBDeclaration.name}`;
      await selectQuickPick(tracked, `${command} declaration`, declarationIndex);
      if (
        (command === "hdlToolkit.generateInstantiation"
          || command === "hdlToolkit.copyInstantiation")
        && !tracked.settled
      ) {
        stage = `${command}: companion-signal QuickPick`;
        // The declaration QuickPick usually closes before the companion one
        // opens. Give the command a beat, then select the explicit branch.
        await delay(700);
        await selectQuickPick(
          tracked,
          `${command} companion choices`,
          includeCompanionSignals ? 0 : 1,
        );
      }
      stage = `${command}: await command result`;
      return await awaitTrackedCommand(tracked, command);
    };
    const commandInstantiation = await executeGenerationCommand(
      "hdlToolkit.generateInstantiation",
    );
    const commandInstantiationOnly = await executeGenerationCommand(
      "hdlToolkit.generateInstantiation",
      false,
    );
    const commandCopy = await executeGenerationCommand(
      "hdlToolkit.copyInstantiation",
      true,
    );
    const commandTestbench = await executeGenerationCommand(
      "hdlToolkit.generateTestbench",
    );
    const commandSimulationTask = await executeGenerationCommand(
      "hdlToolkit.generateSimulationTask",
    );
    assert.match(
      commandInstantiation?.document.getText(),
      /^\s+logic clk;/m,
    );
    assert.doesNotMatch(
      commandInstantiationOnly?.document.getText(),
      /^\s+logic clk;/m,
    );
    assert.equal(commandCopy, true);
    assert.match(commandTestbench?.document.getText(), /same_name_tb/);
    assert.ok(JSON.parse(commandSimulationTask?.document.getText()).tasks.length > 0);
    checks.push("command handlers with explicit companion-signal choices");

    const rootAPreview = await api.generation.previewInstantiation({
      resource: vscode.Uri.file(rootASourcePath),
      declarationName: "same_name",
      instantiation: {
        parameterOverrides: { WIDTH: "WIDTH" },
      },
    });
    assert.ok(rootAPreview, "First-root instantiation was not generated");
    assert.match(rootAPreview.document.getText(), /\.WIDTH\(WIDTH\)/);
    assert.match(rootAPreview.document.getText(), /\.data\(data\)/);
    assert.doesNotMatch(rootAPreview.document.getText(), /\.value\(value\)/);
    checks.push("same-name root isolation");

    const testbench = await api.generation.previewTestbench({
      resource: rootBSourceDocument.uri,
      declarationName: "same_name",
    });
    assert.ok(testbench, "Testbench preview was not generated");
    assert.equal(testbench.document.uri.scheme, "untitled");
    assert.match(testbench.document.getText(), /module same_name_tb;/);
    assert.match(testbench.document.getText(), /TODO: Add stimulus/);
    assert.doesNotMatch(testbench.document.getText(), /\balways\b|\binitial\b/);
    checks.push("editable testbench skeleton");

    const taskPreview = await api.generation.previewSimulationTask({
      resource: rootBSourceDocument.uri,
      declarationName: "same_name",
    });
    assert.ok(taskPreview, "Simulation task preview was not generated");
    const taskDocument = JSON.parse(taskPreview.document.getText());
    assert.equal(taskDocument.version, "2.0.0");
    assert.ok(taskDocument.tasks.length > 0);
    assert.ok(
      taskDocument.tasks.every((task) => task.runOptions === undefined),
      "Generated tasks must not request automatic execution",
    );
    const compileTask = taskDocument.tasks.find(
      (task) => task.label === "Compile same_name",
    );
    const runTask = taskDocument.tasks.find(
      (task) => task.label === "Simulate same_name",
    );
    assert.ok(compileTask, "Icarus compile task is missing");
    assert.ok(runTask, "Icarus run task is missing");
    assert.ok(compileTask.args.includes("-I${workspaceFolder}/include"));
    assert.ok(compileTask.args.includes("-DFILELIST_FROM_FILELIST=1"));
    const compileSources = compileTask.args.filter(
      (argument) => /\.(?:v|sv)$/u.test(argument),
    );
    assert.deepEqual(
      compileSources.map((source) => path.posix.basename(source)),
      [
        "filelist_dependency.sv",
        "legacy_helper.v",
        "reg_output.v",
        "beta.sv",
      ],
      "The task must preserve Verilog-family order and omit VHDL from Icarus",
    );
    assert.equal(
      compileTask.args[compileTask.args.indexOf("-o") + 1],
      "${workspaceFolder}/simulation-same_name.vvp",
    );
    assert.equal(fs.existsSync(path.join(rootBPath, ".vscode", "tasks.json")), false);
    await delay(300);
    assert.equal(
      fs.existsSync(path.join(rootBPath, "simulation-same_name.vvp")),
      false,
      "Generating a task template must not start a simulation",
    );
    executeTaskCommand(rootBPath, compileTask);
    assert.equal(
      fs.existsSync(path.join(rootBPath, "simulation-same_name.vvp")),
      true,
      "Explicit test execution should compile the generated Icarus argv",
    );
    executeTaskCommand(rootBPath, runTask);
    checks.push(
      "mixed-root native filelist task filtered, ordered, and explicitly executed",
    );

    await vscode.window.showTextDocument(rootBSourceDocument);
    const dirtyDocument = vscode.window.activeTextEditor.document;
    const dirtyEdit = await vscode.window.activeTextEditor.edit((builder) => {
      builder.insert(new vscode.Position(0, 0), "// unsaved index source\n");
    });
    assert.equal(dirtyEdit, true);
    assert.equal(dirtyDocument.isDirty, true);
    assert.equal(fs.readFileSync(rootBSourcePath, "utf8"), rootBSourceBefore);
    const previewFromDirty = await api.generation.previewInstantiation({
      resource: dirtyDocument.uri,
      declarationName: "same_name",
    });
    assert.equal(previewFromDirty, undefined);
    assert.equal(dirtyDocument.isDirty, true, "Generation must not save the source");
    assert.equal(fs.readFileSync(rootBSourcePath, "utf8"), rootBSourceBefore);
    await vscode.window.activeTextEditor.edit((builder) => {
      const full = new vscode.Range(
        dirtyDocument.positionAt(0),
        dirtyDocument.positionAt(dirtyDocument.getText().length),
      );
      builder.replace(full, rootBSourceBefore);
    });
    assert.equal(await dirtyDocument.save(), true);
    assert.equal(fs.readFileSync(rootBSourcePath, "utf8"), rootBSourceBefore);
    const previewAfterExplicitSave = await api.generation.previewInstantiation({
      resource: dirtyDocument.uri,
      declarationName: "same_name",
    });
    assert.ok(previewAfterExplicitSave, "Saved source should be usable again");
    checks.push("dirty source rejected then explicit save");

    const newGeneratedPath = path.join(rootBPath, "generated_leaf.sv");
    assert.equal(fs.existsSync(newGeneratedPath), false);
    await vscode.window.showTextDocument(previewAfterExplicitSave.document);
    assert.equal(
      await vscode.window.activeTextEditor.edit((builder) => {
        builder.insert(
          previewAfterExplicitSave.document.positionAt(
            previewAfterExplicitSave.document.getText().length,
          ),
          "// reviewed in the untitled preview\n",
        );
      }),
      true,
    );
    const reviewedPreviewContent = previewAfterExplicitSave.document.getText();
    assert.equal(
      await api.generation.savePreview(
        previewAfterExplicitSave,
        vscode.Uri.file(newGeneratedPath),
      ),
      true,
    );
    assert.equal(
      fs.readFileSync(newGeneratedPath, "utf8"),
      reviewedPreviewContent,
    );
    checks.push("editable explicit exclusive create");

    const existingPath = path.join(rootBPath, "existing.sv");
    const existingContent = "module existing_untouched; endmodule\n";
    fs.writeFileSync(existingPath, existingContent);
    assert.equal(
      await api.generation.savePreview(
        previewAfterExplicitSave,
        vscode.Uri.file(existingPath),
      ),
      false,
    );
    assert.equal(fs.readFileSync(existingPath, "utf8"), existingContent);
    checks.push("existing file unchanged");

    if (process.platform === "win32") {
      stage = "save cancellation: open owned native dialog";
      const cancelledSave = trackCommand(() =>
        api.generation.savePreview(previewAfterExplicitSave));
      const cancelResult = await cancelOwnedWindowsSaveDialog({
        title: SAVE_DIALOG_TITLES.generation,
        userDataDir: ownedUserDataDir,
        extensionsDir: ownedExtensionsDir,
      });
      assert.equal(cancelResult.status, "closed");
      assert.equal(cancelResult.className, "#32770");
      stage = "save cancellation: await dialog result";
      assert.equal(
        await awaitTrackedCommand(cancelledSave, "native save dialog cancellation"),
        false,
      );
      assert.equal(
        fs.readFileSync(newGeneratedPath, "utf8"),
        reviewedPreviewContent,
      );
      checks.push("save cancellation");
    } else {
      platformLimitations.push(
        "Native Save Dialog cancellation was not executed on this platform.",
      );
    }

    stage = "migration preview";
    const oldArguments = ["--old-verible-option"];
    const oldVhdlPath = path.join(rootBPath, "tools", "vhdl_ls.exe");
    const sourceBefore = JSON.stringify([
      vscode.workspace.getConfiguration().inspect("verible.path"),
      vscode.workspace.getConfiguration().inspect("verible.arguments"),
      vscode.workspace.getConfiguration().inspect(
        "verilog.languageServer.rustHdl.path",
      ),
    ]);
    const newBefore = JSON.stringify([
      vscode.workspace.getConfiguration().inspect("hdlToolkit.verible.path"),
      vscode.workspace.getConfiguration().inspect("hdlToolkit.verible.serverArgs"),
      vscode.workspace.getConfiguration().inspect("hdlToolkit.vhdlLs.path"),
    ]);

    const migration = await vscode.commands.executeCommand(
      "hdlToolkit.previewConfigurationMigration",
    );
    assert.ok(migration, "Migration preview was not generated");
    assert.equal(migration.document.uri.scheme, "untitled");
    assert.equal(migration.writesSettings, false);
    const migrationJson = JSON.parse(migration.document.getText());
    assert.equal(migrationJson.writesFiles, false);
    assert.equal(
      migrationJson.proposedSettings["hdlToolkit.verible.serverArgs"][0],
      oldArguments[0],
    );
    assert.equal(
      migrationJson.proposedSettings["hdlToolkit.vhdlLs.path"],
      oldVhdlPath,
    );
    assert.ok(
      migrationJson.upstreamEvidence.some((line) =>
        line.includes("better-systemverilog")),
    );
    assert.ok(
      migrationJson.upstreamEvidence.some((line) =>
        line.includes("rust_hdl")),
    );
    assert.equal(
      JSON.stringify([
        vscode.workspace.getConfiguration().inspect("verible.path"),
        vscode.workspace.getConfiguration().inspect("verible.arguments"),
        vscode.workspace.getConfiguration().inspect(
          "verilog.languageServer.rustHdl.path",
        ),
      ]),
      sourceBefore,
      "Migration preview must not change source settings",
    );
    assert.equal(
      JSON.stringify([
        vscode.workspace.getConfiguration().inspect("hdlToolkit.verible.path"),
        vscode.workspace.getConfiguration().inspect("hdlToolkit.verible.serverArgs"),
        vscode.workspace.getConfiguration().inspect("hdlToolkit.vhdlLs.path"),
      ]),
      newBefore,
      "Migration preview must not write target settings",
    );
    checks.push("migration preview settings unchanged");

    stage = "migration scope precedence";
    const migrationSourceKey = "verible.arguments";
    const migrationTargetKey = "hdlToolkit.verible.serverArgs";
    const workspaceSettingsPath = vscode.workspace.workspaceFile.fsPath;
    const globalSettingsPath = path.join(ownedUserDataDir, "User", "settings.json");
    const folderSettingsPaths = [rootAPath, rootBPath].map((rootPath) =>
      path.join(rootPath, ".vscode", "settings.json"));
    const settingsPaths = [globalSettingsPath, workspaceSettingsPath, ...folderSettingsPaths];
    const originalSettings = new Map(settingsPaths.map((file) =>
      [file, fs.existsSync(file) ? fs.readFileSync(file) : undefined]));
    const scopeInspection = () => JSON.stringify([undefined, rootA.uri, rootB.uri].map((resource) => {
      const configuration = vscode.workspace.getConfiguration(undefined, resource);
      return [configuration.inspect(migrationSourceKey), configuration.inspect(migrationTargetKey)];
    }));
    const originalScopeInspection = scopeInspection();
    const setScopeValues = async (file, resource, inspectionField, source, target) => {
      const document = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
      const settings = file === workspaceSettingsPath ? (document.settings ??= {}) : document;
      for (const [key, value] of [[migrationSourceKey, source], [migrationTargetKey, target]]) {
        if (value === undefined) delete settings[key];
        else settings[key] = value;
      }
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `${JSON.stringify(document, null, 2)}\n`);
      await waitFor(() => {
        const configuration = vscode.workspace.getConfiguration(undefined, resource);
        return JSON.stringify(configuration.inspect(migrationSourceKey)?.[inspectionField]) === JSON.stringify(source)
          && JSON.stringify(configuration.inspect(migrationTargetKey)?.[inspectionField]) === JSON.stringify(target);
      }, `migration fixture loaded: ${inspectionField} ${resource?.toString() ?? "unscoped"}`);
    };
    const scopePreview = async (file, expectedScope) => {
      if (file) await vscode.window.showTextDocument(vscode.Uri.file(file), { preview: false });
      const before = settingsPaths.map((settingsFile) =>
        fs.existsSync(settingsFile) ? fs.readFileSync(settingsFile) : undefined);
      const result = await vscode.commands.executeCommand("hdlToolkit.previewConfigurationMigration");
      assert.ok(result?.document, "Scoped migration preview was not generated");
      const preview = JSON.parse(result.document.getText());
      assert.deepEqual(preview.configurationScope, expectedScope);
      assert.equal(preview.writesFiles, false);
      assert.equal(result.writesSettings, false);
      settingsPaths.forEach((settingsFile, index) => assert.deepEqual(
        fs.existsSync(settingsFile) ? fs.readFileSync(settingsFile) : undefined,
        before[index], `Migration changed settings file ${settingsFile}`));
      return preview;
    };
    const folderCases = [
      { root: rootA, file: path.join(rootAPath, "alpha.sv"), args: ["--folder-a"], target: ["--target-a"] },
      { root: rootB, file: path.join(rootBPath, "beta.sv"), args: ["--folder-b"], target: ["--target-b"] },
    ];
    try {
      await setScopeValues(globalSettingsPath, undefined, "globalValue", ["--global"], undefined);
      await setScopeValues(workspaceSettingsPath, undefined, "workspaceValue", ["--workspace"], undefined);
      for (let index = 0; index < folderCases.length; index++) {
        const scenario = folderCases[index];
        await setScopeValues(folderSettingsPaths[index], scenario.root.uri, "workspaceFolderValue", scenario.args, undefined);
      }
      for (const scenario of folderCases) {
        const preview = await scopePreview(scenario.file, { kind: "workspace-folder", uri: scenario.root.uri.toString() });
        assert.deepEqual(preview.proposedSettings[migrationTargetKey], scenario.args);
        const entry = preview.entries.find((item) => item.sourceKey === migrationSourceKey);
        assert.equal(entry.status, "mapped");
        assert.deepEqual(entry.sourceValue, scenario.args);
      }
      checks.push("migration uses each active root folder over workspace and global");
      for (let index = 0; index < folderCases.length; index++) {
        const scenario = folderCases[index];
        await setScopeValues(folderSettingsPaths[index], scenario.root.uri, "workspaceFolderValue", scenario.args, scenario.target);
        const preview = await scopePreview(scenario.file, { kind: "workspace-folder", uri: scenario.root.uri.toString() });
        const entry = preview.entries.find((item) => item.sourceKey === migrationSourceKey);
        assert.equal(entry.status, "conflict");
        assert.deepEqual(entry.sourceValue, scenario.args);
        assert.equal(Object.hasOwn(preview.proposedSettings, migrationTargetKey), false);
      }
      checks.push("migration folder target conflicts never propose overwrite");
      // The previous command opened an untitled preview. It must not retain that
      // command's root or guess a different root for this new invocation.
      assert.equal(vscode.window.activeTextEditor.document.isUntitled, true);
      const workspacePreview = await scopePreview(undefined, { kind: "workspace-and-global" });
      assert.deepEqual(workspacePreview.proposedSettings[migrationTargetKey], ["--workspace"]);
      await setScopeValues(workspaceSettingsPath, undefined, "workspaceValue", ["--workspace"], ["--workspace-target"]);
      const workspaceConflict = await scopePreview(undefined, { kind: "workspace-and-global" });
      assert.equal(workspaceConflict.entries.find((item) => item.sourceKey === migrationSourceKey).status, "conflict");
      assert.equal(Object.hasOwn(workspaceConflict.proposedSettings, migrationTargetKey), false);
      await setScopeValues(workspaceSettingsPath, undefined, "workspaceValue", undefined, undefined);
      const globalPreview = await scopePreview(undefined, { kind: "workspace-and-global" });
      assert.deepEqual(globalPreview.proposedSettings[migrationTargetKey], ["--global"]);
      checks.push("migration without active root uses workspace then global without guessing a folder");
    } finally {
      for (const [file, content] of originalSettings) {
        if (content === undefined) {
          if (fs.existsSync(file)) fs.unlinkSync(file);
        } else fs.writeFileSync(file, content);
      }
      await waitFor(() => scopeInspection() === originalScopeInspection, "original migration settings restored");
    }

    fs.writeFileSync(output, JSON.stringify({
      passed: true,
      vscodeVersion: vscode.version,
      extensionPath: extension.extensionPath,
      checks,
      platformLimitations,
    }, null, 2));
  } catch (error) {
    fs.writeFileSync(output, JSON.stringify({
      passed: false,
      vscodeVersion: vscode.version,
      error: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : undefined,
      checks,
      platformLimitations,
      workspaceFolders: vscode.workspace.workspaceFolders?.map(
        (folder) => folder.uri.toString(),
      ),
      projects: api?.projects?.reports?.(),
      compilationContexts: (vscode.workspace.workspaceFolders ?? []).map(
        (folder) => api?.projects?.compilationContext?.(folder.uri),
      ),
    }, null, 2));
    throw error;
  } finally {
    if (progressTimer !== undefined) clearInterval(progressTimer);
  }
};
