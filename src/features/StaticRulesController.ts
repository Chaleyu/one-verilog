import * as vscode from "vscode";

import {
  checkStaticRules,
  type StaticRuleDiagnostic,
} from "../validation/StaticRules";

const LANGUAGES = ["verilog", "systemverilog"] as const;

/** Runs the built-in syntactic rule set on the active document, without external tools. */
export class StaticRulesController implements vscode.Disposable {
  private readonly diagnostics: vscode.DiagnosticCollection;
  private readonly subscriptions: vscode.Disposable[] = [];

  public constructor() {
    this.diagnostics = vscode.languages.createDiagnosticCollection("one-verilog-static");
    this.subscriptions.push(
      this.diagnostics,
      vscode.commands.registerCommand("OneVerilog.validation.runStaticRules", () => this.run()),
      vscode.commands.registerCommand("OneVerilog.validation.clearStaticRules", () => {
        this.diagnostics.clear();
      }),
    );
  }

  public dispose(): void {
    for (const subscription of this.subscriptions.splice(0).reverse()) subscription.dispose();
  }

  private run(): void {
    const editor = vscode.window.activeTextEditor;
    if (editor === undefined || !LANGUAGES.includes(editor.document.languageId as typeof LANGUAGES[number])) {
      void vscode.window.showInformationMessage("Open a Verilog/SystemVerilog file to run static rules.");
      return;
    }
    const started = performance.now();
    let result;
    try {
      result = checkStaticRules(editor.document.getText(), editor.document.languageId as "verilog" | "systemverilog", { includeElapsedMs: true });
    } catch (error) {
      void vscode.window.showWarningMessage(`Static rules failed: ${String(error)}`);
      return;
    }
    const elapsed = performance.now() - started;
    this.diagnostics.set(editor.document.uri, result.diagnostics.map(toDiagnostic));
    const skipped = result.skipped.length;
    void vscode.window.showInformationMessage(
      `Static rules: ${String(result.diagnostics.length)} finding(s), ${String(skipped)} skipped construct(s), ${elapsed.toFixed(1)} ms.`,
    );
  }
}

function toDiagnostic(item: StaticRuleDiagnostic): vscode.Diagnostic {
  const start = new vscode.Position(Math.max(0, item.line - 1), Math.max(0, item.column - 1));
  const end = new vscode.Position(
    Math.max(start.line, (item.endLine ?? item.line) - 1),
    Math.max(0, (item.endColumn ?? item.column) - 1),
  );
  const severity = item.severity === "error" ? vscode.DiagnosticSeverity.Error
    : item.severity === "warning" ? vscode.DiagnosticSeverity.Warning
      : item.severity === "information" ? vscode.DiagnosticSeverity.Information
        : vscode.DiagnosticSeverity.Hint;
  const diagnostic = new vscode.Diagnostic(new vscode.Range(start, end), `[${item.code}] ${item.message}`, severity);
  diagnostic.source = "One Verilog static rules";
  return diagnostic;
}
