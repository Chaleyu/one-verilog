const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vscode = require("vscode");

function requiredEnvironment(name) {
  const value = process.env[name];
  assert.ok(value, `Missing environment variable ${name}`);
  return path.resolve(value);
}

exports.run = async function run() {
  assert.equal(
    vscode.workspace.isTrusted,
    false,
    "This test requires an actually restricted VS Code workspace",
  );
  const configPath = requiredEnvironment("HDL_PINCHECK_CONFIG");
  const xlsxConfigPath = requiredEnvironment("HDL_PINCHECK_XLSX_CONFIG");
  const xlsxCancelConfigPath = requiredEnvironment(
    "HDL_PINCHECK_XLSX_CANCEL_CONFIG",
  );
  const outputParent = requiredEnvironment("HDL_PINCHECK_OUTPUT_PARENT");
  const resultPath = requiredEnvironment("HDL_PINCHECK_HOST_RESULT");
  const extensionRoot = requiredEnvironment("HDL_PINCHECK_EXTENSION_ROOT");
  const manifest = JSON.parse(
    fs.readFileSync(path.join(extensionRoot, "package.json"), "utf8"),
  );
  const commandIds = [
    "hdlToolkit.pinCheck.check",
    "hdlToolkit.pinCheck.query",
    "hdlToolkit.pinCheck.prepare",
    "hdlToolkit.pinCheck.run",
    "hdlToolkit.pinCheck.savePrepared",
    "hdlToolkit.pinCheck.stop",
  ];
  const extensionId = `${manifest.publisher}.${manifest.name}`;
  const extension = vscode.extensions.getExtension(extensionId);
  assert.ok(
    extension,
    `Extension was not loaded: ${extensionId} from ${extensionRoot}`,
  );
  const expectedExtensionRoot = path.normalize(path.resolve(extensionRoot));
  const actualExtensionRoot = path.normalize(path.resolve(extension.extensionPath));
  assert.equal(
    process.platform === "win32"
      ? actualExtensionRoot.toLowerCase()
      : actualExtensionRoot,
    process.platform === "win32"
      ? expectedExtensionRoot.toLowerCase()
      : expectedExtensionRoot,
    "Activated extension path does not match the requested extension root",
  );
  assert.equal(
    process.platform === "win32"
      ? path.normalize(path.resolve(extension.extensionUri.fsPath)).toLowerCase()
      : path.normalize(path.resolve(extension.extensionUri.fsPath)),
    process.platform === "win32"
      ? expectedExtensionRoot.toLowerCase()
      : expectedExtensionRoot,
    "Activated extension URI does not match the requested extension root",
  );
  const installedExtensionRoot = process.env.HDL_PINCHECK_EXPECTED_EXTENSION_ROOT;
  if (installedExtensionRoot !== undefined) {
    assert.equal(
      path.normalize(path.resolve(actualExtensionRoot)),
      path.normalize(path.resolve(installedExtensionRoot)),
      "Installed extension path does not match the audited VSIX root",
    );
    assert.equal(
      fs.existsSync(path.join(actualExtensionRoot, "node_modules")),
      false,
      "Installed extension must not contain node_modules",
    );
  }
  let activatedApi;
  try {
    activatedApi = await extension.activate();
  } catch (error) {
    throw new Error(
      `Explicit activation failed for ${extensionId}: ${
        error instanceof Error ? error.stack ?? error.message : String(error)
      }`,
    );
  }
  assert.equal(extension.isActive, true, "Extension activation did not complete");
  assert.ok(activatedApi, "Extension activation returned no API");
  const available = new Set(await vscode.commands.getCommands(true));
  for (const command of commandIds) {
    assert.ok(
      manifest.contributes.commands.some((item) => item.command === command),
      `${command} is missing from package.json`,
    );
    assert.ok(available.has(command), `${command} was not registered`);
  }

  const checked = await vscode.commands.executeCommand(
    "hdlToolkit.pinCheck.check",
    vscode.Uri.file(configPath),
  );
  assert.equal(checked.state, "checked");
  assert.ok(["passed", "failed", "incomplete"].includes(checked.result.report.status));

  const xlsxChecked = await vscode.commands.executeCommand(
    "hdlToolkit.pinCheck.check",
    vscode.Uri.file(xlsxConfigPath),
  );
  assert.equal(xlsxChecked.state, "checked");
  assert.equal(xlsxChecked.result.pins.length, 2);
  assert.equal(xlsxChecked.result.pins[0].port, "clk");
  assert.equal(xlsxChecked.result.pins[0].periodNs, "20");

  async function cancelPreflight(command) {
    const cancellation = new vscode.CancellationTokenSource();
    const pending = vscode.commands.executeCommand(
      command,
      vscode.Uri.file(xlsxCancelConfigPath),
      cancellation.token,
    );
    await new Promise((resolve) => setTimeout(resolve, 25));
    cancellation.cancel();
    try {
      return await pending;
    } finally {
      cancellation.dispose();
    }
  }

  const cancelledCheck = await cancelPreflight("hdlToolkit.pinCheck.check");
  assert.equal(cancelledCheck.state, "cancelled");

  const prepared = await vscode.commands.executeCommand(
    "hdlToolkit.pinCheck.prepare",
    vscode.Uri.file(configPath),
  );
  assert.equal(prepared.state, "prepared");
  assert.ok(prepared.result.bundle);
  assert.match(
    prepared.result.bundle.files["pins.xdc"],
    /set_property -dict \[list PACKAGE_PIN "U16" IOSTANDARD "LVCMOS33"\] \[get_ports \{led\}\]/u,
  );
  assert.ok(
    /create_clock -name "pc_clk" -period "20" \[get_ports \{clk\}\]/u.test(
      prepared.result.bundle.files["pins.xdc"],
    )
    && /pc_clock "pc_clk" "20" "clk"/u.test(
      prepared.result.bundle.files["assertions.tcl"],
    ),
    "Prepared clock must have both XDC creation and post-route assertion",
  );
  assert.ok(prepared.previewUri);
  assert.equal(fs.existsSync(outputParent), false);

  const xlsxPrepared = await vscode.commands.executeCommand(
    "hdlToolkit.pinCheck.prepare",
    vscode.Uri.file(xlsxConfigPath),
  );
  assert.equal(xlsxPrepared.state, "prepared");
  assert.match(
    xlsxPrepared.result.bundle.files["assertions.tcl"],
    /pc_clock "pc_clk" "20" "clk"/u,
  );
  const cancelledPrepare = await cancelPreflight(
    "hdlToolkit.pinCheck.prepare",
  );
  assert.equal(cancelledPrepare.state, "cancelled");

  const saved = await vscode.commands.executeCommand(
    "hdlToolkit.pinCheck.savePrepared",
    {
      previewUri: vscode.Uri.parse(prepared.previewUri),
      outputParentUri: vscode.Uri.file(outputParent),
    },
  );
  assert.equal(saved.state, "saved");
  assert.ok(saved.outputDirectory && fs.existsSync(saved.outputDirectory));
  assert.deepEqual(Object.keys(saved.reportFiles).sort(), [
    "csv",
    "html",
    "json",
    "junit",
    "markdown",
  ]);
  assert.ok(fs.existsSync(path.join(saved.outputDirectory, "implementation", "pins.xdc")));

  const blockedQuery = await vscode.commands.executeCommand(
    "hdlToolkit.pinCheck.query",
    {
      configUri: vscode.Uri.file(configPath),
      outputParentUri: vscode.Uri.file(outputParent),
      vivadoPath: "unused-in-restricted-mode",
      rootKey: "restricted-root",
    },
  );
  assert.equal(blockedQuery.state, "blocked-untrusted");

  const blockedRun = await vscode.commands.executeCommand(
    "hdlToolkit.pinCheck.run",
    {
      configUri: vscode.Uri.file(configPath),
      outputParentUri: vscode.Uri.file(outputParent),
      vivadoPath: "unused-in-restricted-mode",
      rootKey: "restricted-root",
    },
  );
  assert.equal(blockedRun.state, "blocked-untrusted");

  const stopped = await vscode.commands.executeCommand(
    "hdlToolkit.pinCheck.stop",
    "restricted-root",
  );
  assert.equal(stopped.state, "none");

  fs.writeFileSync(resultPath, `${JSON.stringify({
    passed: true,
    workspaceTrusted: vscode.workspace.isTrusted,
    extensionId,
    extensionRoot: actualExtensionRoot,
    extensionActivated: extension.isActive,
    commands: commandIds,
    checkStatus: checked.result.report.status,
    xlsxPins: xlsxChecked.result.pins.map((pin) => pin.port),
    xlsxCheckCancelled: cancelledCheck.state,
    prepareState: prepared.state,
    xlsxPrepareState: xlsxPrepared.state,
    xlsxPrepareCancelled: cancelledPrepare.state,
    previewUriRecorded: true,
    generatedFiles: Object.keys(prepared.result.bundle.files).sort(),
    saveState: saved.state,
    savedOutputDirectory: saved.outputDirectory,
    savedReportFormats: Object.keys(saved.reportFiles).sort(),
    queryRestricted: blockedQuery.state,
    runRestricted: blockedRun.state,
    stopWithoutActiveRun: stopped.state,
    noPreviewWrites: true,
  }, null, 2)}\n`);
};
