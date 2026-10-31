const vscode = require("vscode");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const delay = (milliseconds) =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

exports.run = async function run() {
  const extensionRoot = process.env.HDL_WAVEFORM_ROOT;
  const repoRoot = process.env.HDL_WAVEFORM_REPO_ROOT;
  const workspace = process.env.HDL_WAVEFORM_WORKSPACE;
  const ready = process.env.HDL_WAVEFORM_HOLD_READY;
  const stop = process.env.HDL_WAVEFORM_HOLD_STOP;
  const holdToken = process.env.HDL_WAVEFORM_HOLD_TOKEN;
  const runnerPid = Number(process.env.HDL_WAVEFORM_HOLD_RUNNER_PID);
  const clipboardOutput = process.env.HDL_WAVEFORM_CLIPBOARD_OUTPUT;
  assert.ok(
    extensionRoot
      && repoRoot
      && workspace
      && ready
      && stop
      && holdToken
      && Number.isInteger(runnerPid)
      && clipboardOutput,
  );
  const {
    activateExtensionFromRoot,
  } = require(path.join(
    repoRoot,
    "test",
    "host",
    "assert-extension-root.cjs",
  ));
  const manifest = JSON.parse(
    fs.readFileSync(path.join(extensionRoot, "package.json"), "utf8"),
  );
  const extensionId = `${manifest.publisher}.${manifest.name}`;
  const extension = vscode.extensions.getExtension(
    extensionId,
  );
  assert.ok(extension, "Extension not found");
  const expectedExtensionRoot =
    process.env.HDL_WAVEFORM_EXPECTED_EXTENSION_ROOT;
  const activated = expectedExtensionRoot
    ? await activateExtensionFromRoot({
      extensionId,
      extensionRoot: expectedExtensionRoot,
    })
    : { extension, api: await extension.activate() };
  const api = activated.api;
  assert.equal(extension.packageJSON.version, manifest.version);
  const sourcePath = path.join(workspace, "waveform-ui.jwave");
  fs.writeFileSync(sourcePath, JSON.stringify({
    signal: [
      { name: "clk", wave: "p......." },
      { name: "data", wave: "x.1210x.", data: ["HEAD", "BODY", "TAIL"] },
      { name: "valid", wave: "0.1....." },
    ],
    config: { hscale: 2 },
  }, null, 2));
  const uri = vscode.Uri.file(sourcePath);
  const document = await vscode.workspace.openTextDocument(uri);
  await vscode.window.showTextDocument(document, {
    preview: false,
    preserveFocus: false,
  });
  const report = await api.waveform.open(uri, {
    live: true,
    skin: "narrow",
  });
  assert.ok(report?.render?.iconFontLoaded);
  assert.ok(report.render.iconGlyphCount >= 7);
  const readyTemporary = `${ready}.${holdToken}.tmp`;
  fs.writeFileSync(readyTemporary, JSON.stringify({
    ownership: {
      token: holdToken,
      runnerPid,
    },
    mode: expectedExtensionRoot
      ? "installed-vsix"
      : "repository-development",
    extensionPath: extension.extensionPath,
    extensionUri: extension.extensionUri.toString(),
    extensionVersion: extension.packageJSON.version,
    workspace,
    uri: uri.toString(),
    render: report.render,
  }, null, 2), { flag: "wx" });
  fs.renameSync(readyTemporary, ready);
  let clipboardEvidenceWritten = false;
  const deadline = Date.now() + 9 * 60_000;
  while (!fs.existsSync(stop) && Date.now() < deadline) {
    const report = api.waveform.reports().find((item) =>
      item.uri === uri.toString());
    const clipboard = report?.clipboard;
    if (!clipboardEvidenceWritten && clipboard) {
      const passed = clipboard.ok === true
        && clipboard.trustedClick === true
        && clipboard.userActivation === true
        && clipboard.width > 0
        && clipboard.height > 0;
      fs.writeFileSync(clipboardOutput, JSON.stringify({
        passed,
        method: "Direct pointer click in the focused Waveform Webview",
        sourceUri: uri.toString(),
        clipboard,
      }, null, 2));
      clipboardEvidenceWritten = true;
    }
    await delay(250);
  }
  if (fs.existsSync(stop)) {
    const text = fs.readFileSync(stop, "utf8").trim();
    assert.ok(text, "Waveform hold stop file must identify its owner.");
    const owner = JSON.parse(text);
    assert.equal(
      owner.token,
      holdToken,
      "Waveform hold stop file belongs to another session.",
    );
    assert.equal(
      owner.runnerPid,
      runnerPid,
      "Waveform hold stop file belongs to another runner.",
    );
  }
};
