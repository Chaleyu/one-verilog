const vscode = require("vscode");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { activateExtensionFromRoot } = require("./assert-extension-root.cjs");

exports.run = async () => {
  const extensionRoot = process.env.ONE_HDL_TEST_BUILD;
  const { api } = await activateExtensionFromRoot({ extensionId: "chale.one-hdl", extensionRoot });
  const version = vscode.extensions.getExtension("chale.one-hdl").packageJSON.version;
  const uri = vscode.Uri.joinPath(vscode.workspace.workspaceFolders[0].uri, "upgrade.sv");
  const doc = await vscode.workspace.openTextDocument(uri);
  await vscode.window.showTextDocument(doc);
  for (let i = 0; i < 200 && api.projects.coreStatus()?.state !== "ready"; i++)
    await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(api.projects.coreStatus()?.state, "ready");
  assert.equal(doc.getText(), fs.readFileSync(path.join(path.dirname(uri.fsPath), "upgrade.sv"), "utf8"));
  fs.writeFileSync(
    process.env.ONE_HDL_TEST_RESULT,
    JSON.stringify({ version, host: vscode.version, ready: true }),
  );
};
