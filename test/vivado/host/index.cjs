const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vscode = require("vscode");
const {
  activateExtensionFromRoot,
} = require("../../host/assert-extension-root.cjs");

function itemLabel(item) {
  return typeof item.label === "string" ? item.label : item.label.label;
}

function completionItems(result) {
  return Array.isArray(result) ? result : result.items;
}

async function writeLanguageDocument(fileName, languageId) {
  const uri = vscode.Uri.file(path.join(process.env.HDL_VIVADO_WORKSPACE, fileName));
  const document = await vscode.workspace.openTextDocument(uri);
  if (document.languageId !== languageId) {
    await vscode.languages.setTextDocumentLanguage(document, languageId);
  }
  return vscode.workspace.textDocuments.find((candidate) =>
    candidate.uri.toString() === uri.toString()) ?? document;
}

async function run() {
  const extensionRoot = process.env.HDL_VIVADO_EXTENSION_ROOT;
  const output = process.env.HDL_VIVADO_OUTPUT;
  assert.equal(vscode.workspace.isTrusted, false, "Vivado completion checks use a restricted workspace");
  assert.ok(extensionRoot, "HDL_VIVADO_EXTENSION_ROOT is required.");
  assert.ok(output, "HDL_VIVADO_OUTPUT is required.");
  const {
    VIVADO_COMMAND_IDS,
    VIVADO_HELP_VIEW_ID,
  } = require(path.join(
    extensionRoot,
    "dist",
    "features",
    "VivadoCompletionController.js",
  ));

  const checks = [];
  const logs = [];
  const manifest = JSON.parse(
    fs.readFileSync(path.join(extensionRoot, "package.json"), "utf8"),
  );
  const extension = vscode.extensions.getExtension(
    `${manifest.publisher}.${manifest.name}`,
  );
  assert.ok(extension, "Extension was not loaded");
  const expectedExtensionRoot =
    process.env.HDL_VIVADO_EXPECTED_EXTENSION_ROOT;
  const api = expectedExtensionRoot
    ? (await activateExtensionFromRoot({
      extensionId: `${manifest.publisher}.${manifest.name}`,
      extensionRoot: expectedExtensionRoot,
    })).api
    : await extension.activate();
  assert.ok(api?.vivado, "Vivado extension API is missing");
  const registeredCommands = await vscode.commands.getCommands(true);
  for (const commandId of Object.values(VIVADO_COMMAND_IDS)) {
    assert.ok(
      registeredCommands.includes(commandId),
      `Global Vivado command missing: ${commandId}`,
    );
  }

  try {
    const xdc = await writeLanguageDocument("complete.xdc", "xdc");
    const rootCompletion = completionItems(
      await vscode.commands.executeCommand(
        "vscode.executeCompletionItemProvider",
        xdc.uri,
        new vscode.Position(0, "cre".length),
      ),
    );
    assert.ok(
      rootCompletion.some((item) => itemLabel(item) === "create_clock"),
      "create_clock should be offered in XDC context.",
    );
    const createClockItem = rootCompletion.find((item) =>
      itemLabel(item) === "create_clock");
    assert.match(String(createClockItem.detail), /Vivado 2024\.2/);
    assert.equal(createClockItem.command?.command, VIVADO_COMMAND_IDS.showHelp);
    checks.push("real VS Code completion offers create_clock from 2024.2 in XDC");

    const optionCompletion = completionItems(
      await vscode.commands.executeCommand(
        "vscode.executeCompletionItemProvider",
        xdc.uri,
        new vscode.Position(1, "create_clock -".length),
      ),
    ).filter((item) => itemLabel(item).startsWith("-"));
    assert.ok(
      optionCompletion.some((item) => itemLabel(item) === "-period"),
      "create_clock -period should be offered.",
    );
    assert.ok(
      optionCompletion.some((item) => itemLabel(item) === "-waveform"),
      "create_clock -waveform should be offered.",
    );
    checks.push("real VS Code completion offers command-specific options");

    const hover = await vscode.commands.executeCommand(
      "vscode.executeHoverProvider",
      xdc.uri,
      new vscode.Position(1, 2),
    );
    assert.ok(hover.length > 0, "Command hover should be non-empty.");
    const hoverText = hover
      .flatMap((entry) => entry.contents)
      .map((content) => typeof content === "string" ? content : content.value)
      .join("\n");
    assert.match(hoverText, /Create(?:&nbsp;|\s)+a(?:&nbsp;|\s)+clock(?:&nbsp;|\s)+object/);
    assert.match(hoverText, /Vivado 2024\.2/);
    assert.match(hoverText, /command:OneVerilog\.showVivadoHelp/);
    checks.push("real VS Code hover shows sourced command help and source link");

    const sdc = await writeLanguageDocument("timing.sdc", "sdc");
    const sdcCompletion = completionItems(
      await vscode.commands.executeCommand(
        "vscode.executeCompletionItemProvider",
        sdc.uri,
        new vscode.Position(0, "cre".length),
      ),
    );
    assert.ok(
      sdcCompletion.some((item) => itemLabel(item) === "create_generated_clock"),
    );
    checks.push("real VS Code completion uses the SDC context");

    const tcl = await writeLanguageDocument("script.tcl", "tcl");
    const tclCompletion = completionItems(
      await vscode.commands.executeCommand(
        "vscode.executeCompletionItemProvider",
        tcl.uri,
        new vscode.Position(0, "lau".length),
      ),
    );
    assert.ok(
      tclCompletion.some((item) => itemLabel(item) === "launch_runs"),
      "Tcl context should include Vivado shell commands outside XDC constraints.",
    );
    checks.push("real VS Code completion uses the Tcl context");

    const json = await writeLanguageDocument("ordinary.json", "json");
    const jsonCompletion = completionItems(
      await vscode.commands.executeCommand(
        "vscode.executeCompletionItemProvider",
        json.uri,
        new vscode.Position(0, "cre".length),
      ),
    );
    assert.equal(
      jsonCompletion.some((item) => itemLabel(item) === "create_clock"),
      false,
      "Ordinary JSON must not receive Vivado command completions.",
    );
    checks.push("ordinary JSON receives no Vivado completions");

    const configuration = vscode.workspace.getConfiguration("OneVerilog");
    await configuration.update(
      "vivado.enabled",
      false,
      vscode.ConfigurationTarget.Workspace,
    );
    const disabledCompletion = completionItems(
      await vscode.commands.executeCommand(
        "vscode.executeCompletionItemProvider",
        xdc.uri,
        new vscode.Position(0, "cre".length),
      ),
    );
    assert.equal(
      disabledCompletion.some((item) =>
        String(item.detail ?? "").startsWith("Vivado 2024.2")),
      false,
      "No Vivado provider item should remain after the enabled gate is false.",
    );
    await configuration.update(
      "vivado.enabled",
      true,
      vscode.ConfigurationTarget.Workspace,
    );
    checks.push("disabling OneVerilog.vivado.enabled suppresses provider results");

    const handlers = api.vivado;
    assert.equal(typeof handlers.showHelp, "function");
    assert.equal(typeof handlers.goBack, "function");
    assert.equal(typeof handlers.goForward, "function");
    assert.equal(typeof handlers.toggleLanguage, "function");
    checks.push("typed controller command handlers are exposed for Peirce integration");

    await handlers.showHelp("create_clock", true);
    await new Promise((resolve) => setTimeout(resolve, 250));
    const firstHelp = await api.vivado.snapshotHelp();
    assert.ok(firstHelp?.html, "The contributed bottom Webview should resolve.");
    assert.match(firstHelp.html, /create_clock/);
    assert.match(firstHelp.html, /Vivado 2024\.2 data baseline/);
    assert.match(firstHelp.html, /Content-Security-Policy/);
    assert.doesNotMatch(firstHelp.html, /https?:\/\//);
    assert.equal(firstHelp.canGoBack, false);
    checks.push("real VS Code bottom help Webview resolves with offline CSP content");

    await handlers.showHelp("create_generated_clock", true);
    await handlers.goBack();
    const backHelp = await api.vivado.snapshotHelp();
    assert.equal(backHelp?.commandName, "create_clock");
    assert.equal(backHelp?.canGoForward, true);
    await handlers.goForward();
    const forwardHelp = await api.vivado.snapshotHelp();
    assert.equal(forwardHelp?.commandName, "create_generated_clock");
    assert.ok(forwardHelp?.html.includes("data-command="));
    checks.push("real bottom help Webview history supports back and forward links");

    await handlers.toggleLanguage();
    const chineseHelp = await api.vivado.snapshotHelp();
    assert.equal(chineseHelp?.language, "zh-cn");
    assert.match(chineseHelp?.html ?? "", /中文来源/);
    assert.match(chineseHelp?.html ?? "", /Show English source/);
    checks.push("real bottom help Webview switches only to bundled Chinese source");

    fs.writeFileSync(output, JSON.stringify({
      passed: true,
      workspaceTrusted: vscode.workspace.isTrusted,
      vscodeVersion: vscode.version,
      extensionPath: extension.extensionPath,
      helpViewId: VIVADO_HELP_VIEW_ID,
      checks,
      logs,
    }, null, 2));
  } finally {
    const configuration = vscode.workspace.getConfiguration("OneVerilog");
    await configuration.update(
      "vivado.enabled",
      true,
      vscode.ConfigurationTarget.Workspace,
    );
  }
}

module.exports = {
  async run() {
    try {
      await run();
    } catch (error) {
      const output = process.env.HDL_VIVADO_OUTPUT;
      if (output) {
        fs.writeFileSync(output, JSON.stringify({
          passed: false,
          error: error instanceof Error ? error.stack ?? error.message : String(error),
        }, null, 2));
      }
      throw error;
    }
  },
};
