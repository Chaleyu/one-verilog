import * as vscode from "vscode";

import { formatConstraintText, type ConstraintKind } from "../format/ConstraintFormatter";
import { formatSevenStage } from "../format/SevenStageFormatter";

const HDL = ["verilog", "systemverilog"] as const;
const CONSTRAINTS = ["xdc", "tcl", "sdc"] as const;

/** Explicit seven-stage HDL formatting plus XDC/Tcl/SDC format providers. */
export class FormattingController implements vscode.Disposable {
  private readonly subscriptions: vscode.Disposable[] = [];

  public constructor(private readonly log: (message: string) => void) {
    this.subscriptions.push(
      vscode.commands.registerCommand("OneVerilog.formatSevenStage", () => this.sevenStage()),
      vscode.commands.registerCommand("OneVerilog.formatConstraint", () => this.constraint()),
      ...CONSTRAINTS.map((language) =>
        vscode.languages.registerDocumentFormattingEditProvider({ language, scheme: "file" }, {
          provideDocumentFormattingEdits: (document) => this.constraintEdits(document),
        })),
    );
  }

  public dispose(): void {
    for (const subscription of this.subscriptions.splice(0).reverse()) subscription.dispose();
  }

  private async sevenStage(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (editor === undefined || !HDL.includes(editor.document.languageId as typeof HDL[number])) {
      void vscode.window.showInformationMessage("Open a Verilog/SystemVerilog file to use seven-stage formatting.");
      return;
    }
    const result = formatSevenStage(editor.document.getText(), {
      indentWidth: indentWidth(editor.document),
    });
    if (!result.changed) {
      this.report(result.diagnostics, "No seven-stage formatting changes.");
      return;
    }
    const document = editor.document;
    const version = document.version;
    const edit = new vscode.WorkspaceEdit();
    edit.replace(document.uri, new vscode.Range(document.positionAt(0), document.positionAt(document.getText().length)), result.text);
    if (version !== document.version || !await vscode.workspace.applyEdit(edit)) {
      void vscode.window.showWarningMessage("Seven-stage formatting could not be applied; the document changed.");
      return;
    }
    this.log(`seven-stage formatting applied: ${result.stages.filter((stage) => stage.changed).length}/7 stages`);
    this.report(result.diagnostics, "Seven-stage formatting applied.");
  }

  private async constraint(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (editor === undefined || !CONSTRAINTS.includes(editor.document.languageId as typeof CONSTRAINTS[number])) {
      void vscode.window.showInformationMessage("Open an XDC/Tcl/SDC file to format constraints.");
      return;
    }
    const edits = this.constraintEdits(editor.document);
    if (edits.length > 0) await vscode.workspace.applyEdit(editFrom(editor.document, edits));
  }

  private constraintEdits(document: vscode.TextDocument): vscode.TextEdit[] {
    const kind = constraintKind(document);
    const result = formatConstraintText(document.getText(), { kind, indentWidth: indentWidth(document) });
    this.report(result.diagnostics, `Constraint formatting (${kind}).`);
    return result.changed ? [vscode.TextEdit.replace(new vscode.Range(document.positionAt(0), document.positionAt(document.getText().length)), result.text)] : [];
  }

  private report(diagnostics: readonly { readonly severity: "warning" | "error"; readonly message: string; readonly line?: number }[], success: string): void {
    if (diagnostics.length === 0) {
      this.log(success);
      void vscode.window.showInformationMessage(success);
      return;
    }
    for (const item of diagnostics) this.log(`format ${item.severity}: line ${String(item.line ?? "?")}: ${item.message}`);
    void vscode.window.showWarningMessage(`Formatting completed with ${String(diagnostics.length)} diagnostic(s).`);
  }
}

function indentWidth(document: vscode.TextDocument): number {
  const configured = vscode.workspace.getConfiguration("editor", document.uri).get<number>("tabSize", 4);
  return Number.isFinite(configured) && configured > 0 ? configured : 4;
}

function editFrom(document: vscode.TextDocument, edits: readonly vscode.TextEdit[]): vscode.WorkspaceEdit {
  const edit = new vscode.WorkspaceEdit();
  edit.set(document.uri, [...edits]);
  return edit;
}

function constraintKind(document: vscode.TextDocument): ConstraintKind {
  if (document.languageId === "sdc" || document.uri.fsPath.endsWith(".sdc")) return "sdc";
  if (document.languageId === "tcl" || document.uri.fsPath.endsWith(".tcl")) return "tcl";
  return "xdc";
}
