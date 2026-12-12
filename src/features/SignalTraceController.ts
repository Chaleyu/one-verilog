import * as path from "node:path";
import * as vscode from "vscode";

import {
  traceSignal,
  type SignalTraceLink,
  type SignalTraceResult,
  type TraceDirection,
} from "../project/SignalTrace";
import {
  arrowFor,
  buildSignalHints,
  normalizeSignal,
} from "../project/SignalTraceHints";
import type { ProjectWorkspaceController } from "./ProjectWorkspaceController";

const LANGUAGES = ["verilog", "systemverilog"] as const;
const SELECTOR = LANGUAGES.map((language) => ({ language, scheme: "file" }));

/** Port-direction inlay arrows plus an explicit cross-hierarchy trace panel. */
export class SignalTraceController implements vscode.Disposable {
  private readonly subscriptions: vscode.Disposable[] = [];
  private panel: vscode.WebviewPanel | undefined;
  private disposed = false;

  public constructor(
    private readonly projects: ProjectWorkspaceController,
    private readonly traceCompiled?: (uri: vscode.Uri, signal: string, owner?: string) => Promise<boolean>,
  ) {
    this.subscriptions.push(
      vscode.languages.registerInlayHintsProvider(SELECTOR, {
        provideInlayHints: (document, range, token) =>
          this.provideInlayHints(document, range, token),
      }),
      vscode.commands.registerCommand(
        "OneVerilog.signalTrace.show",
        (resource?: vscode.Uri, declarationId?: string, signal?: string) =>
          this.showTrace(resource, declarationId, signal),
      ),
    );
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const subscription of this.subscriptions.splice(0).reverse()) {
      subscription.dispose();
    }
    this.panel?.dispose();
    this.panel = undefined;
  }

  private provideInlayHints(
    document: vscode.TextDocument,
    range: vscode.Range,
    token: vscode.CancellationToken,
  ): vscode.InlayHint[] {
    if (this.disposed || token.isCancellationRequested) return [];
    if (!vscode.workspace.getConfiguration("OneVerilog", document.uri)
      .get<boolean>("signalTrace.inlayHints", true)) return [];
    const declarations = this.projects.declarations(document.uri);
    if (declarations.length === 0) return [];
    const hints = buildSignalHints(declarations, document.uri.fsPath, {
      startLine: range.start.line,
      endLine: range.end.line,
    });
    return hints.map((hint) => {
      const item = new vscode.InlayHint(
        new vscode.Position(hint.line, hint.column),
        hint.label,
        hint.kind === "parameter"
          ? vscode.InlayHintKind.Parameter
          : vscode.InlayHintKind.Type,
      );
      if (hint.kind === "parameter") {
        item.tooltip = new vscode.MarkdownString(
          `Parameter override ${hint.parameterName ?? "?"} = \`${hint.parameterValue ?? "?"}\` on \`${hint.instanceName}\``,
        );
        return item;
      }
      const part = new vscode.InlayHintLabelPart(hint.label);
      part.tooltip = new vscode.MarkdownString(
        `\`${hint.instanceName}.${hint.portName ?? "?"}\`: ${hint.direction ?? "unknown"} port; signal \`${hint.signal ?? "?"}\``,
      );
      if (hint.signal !== undefined && hint.signal !== "") {
        part.command = {
          command: "OneVerilog.signalTrace.show",
          title: "Trace signal",
          arguments: [
            document.uri,
            hint.parentDeclarationId,
            hint.signal,
          ],
        };
      }
      item.label = [part];
      return item;
    });
  }

  private async showTrace(
    resource: vscode.Uri | undefined,
    declarationId: string | undefined,
    signal: string | undefined,
  ): Promise<void> {
    if (this.disposed) return;
    const editor = vscode.window.activeTextEditor;
    const uri = resource ?? editor?.document.uri;
    if (uri === undefined) {
      void vscode.window.showInformationMessage("Open a Verilog/SystemVerilog file first.");
      return;
    }
    const document = await vscode.workspace.openTextDocument(uri);
    const declarations = this.projects.declarations(uri);
    const cursor = editor?.document.uri.toString() === uri.toString() ? editor.selection.active : undefined;
    const requested = signal ?? wordAt(document, cursor);
    if (requested && await this.traceCompiled?.(uri, requested.replace(/\[.*$/, ""),
      declarations.find(d => d.id === declarationId)?.name)) return;
    if (declarations.length === 0) {
      void vscode.window.showInformationMessage("No indexed Verilog/SystemVerilog declarations are available for this root.");
      return;
    }
    const activePosition = editor?.document.uri.toString() === uri.toString()
      ? editor.selection.active
      : undefined;
    const owner = declarationId === undefined
      ? findDeclarationAt(declarations, document, activePosition)
      : declarations.find((candidate) => candidate.id === declarationId);
    if (owner === undefined) {
      void vscode.window.showInformationMessage("Place the cursor inside an indexed module to trace a signal.");
      return;
    }
    const word = signal ?? wordAt(document, activePosition)
      ?? owner.ports[0]?.name;
    if (word === undefined) {
      void vscode.window.showInformationMessage("Place the cursor on a port/signal name.");
      return;
    }
    const result = traceSignal(declarations, owner.id, normalizeSignal(word));
    this.openPanel(result, uri);
  }

  private openPanel(result: SignalTraceResult, resource: vscode.Uri): void {
    if (this.panel === undefined) {
      this.panel = vscode.window.createWebviewPanel(
        "OneVerilog.signalTrace",
        "One Verilog signal trace",
        vscode.ViewColumn.Beside,
        { enableScripts: false, retainContextWhenHidden: true },
      );
      this.panel.onDidDispose(() => { this.panel = undefined; }, undefined, this.subscriptions);
    }
    this.panel.title = `Signal: ${result.signal}`;
    this.panel.webview.html = renderTrace(result, path.basename(resource.fsPath));
    this.panel.reveal(vscode.ViewColumn.Beside, true);
  }
}

function findDeclarationAt(
  declarations: readonly import("../project/ProjectTypes").StaticDeclaration[],
  document: vscode.TextDocument,
  position: vscode.Position | undefined,
): import("../project/ProjectTypes").StaticDeclaration | undefined {
  if (position !== undefined) {
    const offset = document.offsetAt(position);
    const found = declarations.find((declaration) =>
      declaration.declarationSpan.start.offset <= offset
      && declaration.declarationSpan.end.offset >= offset);
    if (found !== undefined) return found;
  }
  return undefined;
}

function wordAt(
  document: vscode.TextDocument,
  position: vscode.Position | undefined,
): string | undefined {
  if (position === undefined) return undefined;
  const range = document.getWordRangeAtPosition(position, /[A-Za-z_][A-Za-z0-9_$]*/u);
  return range === undefined ? undefined : document.getText(range);
}

function renderTrace(result: SignalTraceResult, file: string): string {
  const direction = directionLabel(result.direction);
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';">
<style>
  body { color: var(--vscode-foreground); font: 13px/1.5 var(--vscode-font-family); padding: 16px; }
  h1 { font-size: 18px; margin: 0 0 4px; }
  .sub { color: var(--vscode-descriptionForeground); margin-bottom: 18px; }
  ul { list-style: none; padding-left: 18px; border-left: 1px solid var(--vscode-widget-border); margin: 0; }
  li { margin: 6px 0; position: relative; }
  .row { display: flex; gap: 8px; align-items: baseline; }
  .arrow { display: inline-block; width: 20px; font-size: 16px; font-weight: 700; }
  .input { color: var(--vscode-charts-blue); }
  .output { color: var(--vscode-charts-green); }
  .inout { color: var(--vscode-charts-orange); }
  .unknown { color: var(--vscode-disabledForeground); }
  .renamed { color: var(--vscode-charts-purple); }
  .dot { color: var(--vscode-charts-purple); font-weight: 700; }
  code { color: var(--vscode-textLink-foreground); }
  .note { color: var(--vscode-descriptionForeground); font-size: 12px; margin-top: 18px; }
</style>
</head>
<body>
<h1>${escapeHtml(result.signal)} <span class="${escapeAttr(result.direction === "unknown" ? "unknown" : result.direction)}">${escapeHtml(direction)}</span></h1>
<div class="sub">${escapeHtml(file)}${result.ownerName === undefined ? "" : ` · ${escapeHtml(result.ownerName)}`}</div>
${result.links.length === 0
  ? '<p>No explicit connection path was found. Complex expressions and unindexed modules are not guessed.</p>'
  : `<ul>${renderLinks(result.links)}</ul>`}
${result.unresolved.length === 0 ? "" : `<div class="note"><strong>Unresolved:</strong> ${result.unresolved.map((item) =>
  `${escapeHtml(item.instanceName)} (${escapeHtml(item.reason)})`).join("; ")}</div>`}
${result.truncated ? '<div class="note">Trace truncated by depth/link limit.</div>' : ""}
<div class="note">Static connections from the source index; no elaboration, macro expansion, or simulation.</div>
</body>
</html>`;
}

function renderLinks(links: readonly SignalTraceLink[]): string {
  return links.map((link) => {
    const direction = link.direction === "unknown" ? "unknown" : link.direction;
    const parameters = link.parameters.length === 0
      ? ""
      : `<div class="note">${link.parameters.map((parameter) =>
        `<span class="dot">●</span> <code>${escapeHtml(parameter.name)} = ${escapeHtml(parameter.value)}</code>`).join(" · ")}</div>`;
    return `<li><div class="row"><span class="arrow ${escapeAttr(direction)}">${escapeHtml(arrowFor(link.direction))}</span><code>${escapeHtml(link.instanceName)}.${escapeHtml(link.portName)}</code>${link.renamed ? ' <span class="renamed">(renamed)</span>' : ""}</div><div class="note">${escapeHtml(link.expression)}</div>${parameters}${link.children.length === 0 ? "" : `<ul>${renderLinks(link.children)}</ul>`}</li>`;
  }).join("");
}

function directionLabel(direction: TraceDirection): string {
  return direction === "input" ? "input" : direction === "output" ? "output" : direction === "inout" ? "inout" : "unknown";
}

function escapeHtml(value: string): string {
  return value.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;");
}

function escapeAttr(value: string): string {
  return escapeHtml(value).replace(/"/gu, "&quot;");
}
