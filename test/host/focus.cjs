const vscode = require("vscode");

const delay = (milliseconds) =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

async function waitFor(probe, label, timeout = 10_000) {
  const deadline = Date.now() + timeout;
  let value;
  while (Date.now() < deadline) {
    value = await probe();
    if (value) return value;
    await delay(100);
  }
  throw new Error(`Timed out: ${label}; last=${JSON.stringify(value)}`);
}

/** Close transient panels and focus the first editor group deterministically. */
async function focusEditorGroup() {
  await vscode.commands.executeCommand("workbench.action.closeQuickOpen");
  await vscode.commands.executeCommand("workbench.action.closePanel");
  await vscode.commands.executeCommand("workbench.action.closeAuxiliaryBar");
  await vscode.commands.executeCommand("workbench.action.focusFirstEditorGroup");
  await vscode.commands.executeCommand("workbench.action.focusActiveEditorGroup");
  await delay(150);
}

async function showAndFocus(document, viewColumn = vscode.ViewColumn.One) {
  let editor;
  const deadline = Date.now() + 10_000;
  for (let attempt = 0; Date.now() < deadline; attempt += 1) {
    editor = await vscode.window.showTextDocument(document, {
      viewColumn,
      preview: false,
      preserveFocus: false,
    });
    await focusEditorGroup();
    if (!editor.document.isClosed) editor.show(editor.viewColumn);
    await delay(200);
    if (vscode.window.activeTextEditor?.document.uri.toString()
      === document.uri.toString()) return editor;
    await delay(300);
  }
  throw new Error(`Timed out: active editor ${document.uri.toString()}; actual=${vscode.window.activeTextEditor?.document.uri.toString() ?? "none"}; groups=${String(vscode.window.tabGroups.all.length)}`);
}

/**
 * Run an editor command and poll the document until `changed` is true.
 * The command is retried after re-focusing; a no-op is reported with the
 * current active editor and language so a VS Code regression is diagnosable.
 */
async function runDocumentCommand(command, document, changed, attempts = 3, editor) {
  let last;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (editor !== undefined && !editor.document.isClosed) {
      editor.show(editor.viewColumn);
      await delay(150);
      await vscode.commands.executeCommand("workbench.action.focusActiveEditorGroup");
    } else {
      await focusEditorGroup();
    }
    await vscode.commands.executeCommand(command);
    await delay(250);
    last = document.getText();
    if (changed(last)) return last;
    await delay(150);
  }
  const active = vscode.window.activeTextEditor;
  throw new Error(
    `${command} did not change ${document.uri.toString()} `
      + `(language=${document.languageId}, active=${active?.document.uri.toString() ?? "none"}, `
      + `text=${JSON.stringify(last.slice(0, 200))})`,
  );
}

module.exports = {
  delay,
  focusEditorGroup,
  runDocumentCommand,
  showAndFocus,
  waitFor,
};
