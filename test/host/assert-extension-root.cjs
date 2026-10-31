const vscode = require("vscode");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

function normalizedPath(value) {
  const resolved = path.normalize(path.resolve(value));
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

async function activateExtensionFromRoot({ extensionId, extensionRoot }) {
  assert.ok(extensionId, "Extension ID is required.");
  assert.ok(extensionRoot, "Expected installed extension root is required.");
  const expectedRoot = normalizedPath(extensionRoot);
  const extension = vscode.extensions.getExtension(extensionId);
  assert.ok(extension, `Extension was not loaded from the installed root: ${extensionId}`);
  assert.equal(
    normalizedPath(extension.extensionPath),
    expectedRoot,
    "extension.extensionPath does not match the installed extension root.",
  );
  assert.equal(
    normalizedPath(extension.extensionUri.fsPath),
    expectedRoot,
    "extension.extensionUri does not match the installed extension root.",
  );
  assert.equal(
    fs.existsSync(path.join(expectedRoot, "node_modules")),
    false,
    "The installed extension must not contain a node_modules directory.",
  );
  const api = await extension.activate();
  return { api, extension };
}

module.exports = {
  activateExtensionFromRoot,
  normalizedPath,
};
