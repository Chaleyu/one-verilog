const vscode = require("vscode");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const delay = (milliseconds) =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

exports.run = async function run() {
  const extensionRoot = process.env.HDL_WAVEFORM_ROOT;
  const workspace = process.env.HDL_WAVEFORM_WORKSPACE;
  const ready = process.env.HDL_WAVEFORM_HOLD_READY;
  const stop = process.env.HDL_WAVEFORM_HOLD_STOP;
  const clipboardOutput = process.env.HDL_WAVEFORM_CLIPBOARD_OUTPUT;
  assert.ok(extensionRoot && workspace && ready && stop && clipboardOutput);
  const manifest = JSON.parse(
    fs.readFileSync(path.join(extensionRoot, "package.json"), "utf8"),
  );
  const extension = vscode.extensions.getExtension(
    `${manifest.publisher}.${manifest.name}`,
  );
  assert.ok(extension, "Development extension not found");
  const api = await extension.activate();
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
  fs.writeFileSync(ready, JSON.stringify({
    workspace,
    uri: uri.toString(),
    render: report.render,
  }, null, 2));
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
};
