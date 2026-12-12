import * as vscode from "vscode";
import {
  flattenWaveSignals,
  isJwaveFileName,
  parseJwave,
  suggestJwaveCorrections,
  type JsonObject,
  type JwaveDiagnostic,
  type JwaveParseResult,
} from "../model";
import type { WaveformDiagnosticView } from "./protocol";

export interface WaveformAnalysis {
  readonly uri: vscode.Uri;
  readonly version: number;
  readonly result: JwaveParseResult;
  readonly source?: JsonObject;
  readonly rowCount: number;
}

interface CachedAnalysis extends WaveformAnalysis {
  readonly text: string;
}

const SOURCE_NAME = "One Verilog JWave";

export class WaveformDiagnostics implements vscode.Disposable {
  private readonly collection = vscode.languages.createDiagnosticCollection(
    "One Verilog JWave",
  );
  private readonly cache = new Map<string, CachedAnalysis>();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly scheduledVersions = new Map<string, number>();
  private readonly subscriptions: vscode.Disposable[] = [];
  private disposed = false;

  public constructor(private readonly log: (message: string) => void) {
    this.subscriptions.push(
      vscode.workspace.onDidOpenTextDocument((document) => {
        if (this.isJwaveDocument(document)) this.analyze(document);
      }),
      vscode.workspace.onDidChangeTextDocument((event) => {
        if (this.isJwaveDocument(event.document)) this.schedule(event.document);
      }),
      vscode.workspace.onDidCloseTextDocument((document) => {
        if (!this.isJwaveDocument(document)) return;
        const key = document.uri.toString();
        const timer = this.timers.get(key);
        if (timer) clearTimeout(timer);
        this.timers.delete(key);
        this.scheduledVersions.delete(key);
        this.cache.delete(key);
        this.collection.delete(document.uri);
      }),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (!event.affectsConfiguration("OneVerilog.waveform.livePreviewDelayMs")) {
          return;
        }
        for (const document of vscode.workspace.textDocuments) {
          if (this.isJwaveDocument(document)) this.schedule(document);
        }
      }),
      vscode.languages.registerCodeActionsProvider(
        { language: "json", scheme: "*" },
        {
          provideCodeActions: (document) =>
            this.isJwaveDocument(document)
              ? this.safeCorrectionActions(document)
              : [],
        },
        { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] },
      ),
    );
    for (const document of vscode.workspace.textDocuments) {
      if (this.isJwaveDocument(document)) this.analyze(document);
    }
  }

  public isJwaveDocument(document: vscode.TextDocument): boolean {
    return !document.isUntitled && isJwaveFileName(document.uri.fsPath);
  }

  public analyze(document: vscode.TextDocument): WaveformAnalysis {
    const key = document.uri.toString();
    const text = document.getText();
    const version = document.version;
    const existing = this.cache.get(key);
    if (existing?.version === version && existing.text === text) {
      this.publish(document, existing);
      return existing;
    }

    const result = parseJwave(text);
    let source: JsonObject | undefined;
    let rowCount = 0;
    if (result.ok) {
      try {
        const parsed: unknown = JSON.parse(text);
        if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
          source = parsed as JsonObject;
        }
      } catch (error) {
        this.log(
          `${document.uri.toString()}: validated JWave source could not be parsed by the host: ${String(error)}`,
        );
      }
      if (result.document.kind === "timing") {
        rowCount = flattenWaveSignals(result.document).length;
      } else {
        rowCount = result.document.kind === "assign"
          ? result.document.assign.length
          : result.document.reg.length;
      }
    }

    const analysis: CachedAnalysis = {
      uri: document.uri,
      version,
      text,
      result,
      source,
      rowCount,
    };
    this.cache.set(key, analysis);
    this.publish(document, analysis);
    return analysis;
  }

  public current(uri: vscode.Uri): WaveformAnalysis | undefined {
    return this.cache.get(uri.toString());
  }

  public views(uri: vscode.Uri): readonly WaveformDiagnosticView[] {
    return (this.current(uri)?.result.diagnostics ?? []).map((item) => ({
      code: item.code,
      severity: item.severity,
      pointer: item.pointer,
      message: item.message,
    }));
  }

  public rangeForPointer(
    document: vscode.TextDocument,
    pointer: string,
  ): vscode.Range {
    const analysis = this.current(document.uri);
    const diagnostic = analysis?.result.diagnostics.find((item) =>
      item.pointer === pointer);
    if (diagnostic?.span) {
      return new vscode.Range(
        document.positionAt(diagnostic.span.start),
        document.positionAt(diagnostic.span.end),
      );
    }

    const segment = lastPointerSegment(pointer);
    if (segment) {
      const token = JSON.stringify(segment);
      const offset = document.getText().indexOf(token);
      if (offset >= 0) {
        return new vscode.Range(
          document.positionAt(offset),
          document.positionAt(offset + token.length),
        );
      }
    }
    return new vscode.Range(0, 0, 0, Math.min(1, document.lineAt(0).text.length));
  }

  public diagnosticFor(
    document: vscode.TextDocument,
    pointer: string,
  ): JwaveDiagnostic | undefined {
    return this.current(document.uri)?.result.diagnostics.find((item) =>
      item.pointer === pointer);
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.scheduledVersions.clear();
    this.cache.clear();
    for (const subscription of this.subscriptions.reverse()) {
      subscription.dispose();
    }
    this.collection.dispose();
  }

  private schedule(document: vscode.TextDocument): void {
    const key = document.uri.toString();
    const previous = this.timers.get(key);
    if (previous) clearTimeout(previous);
    const version = document.version;
    this.scheduledVersions.set(key, version);
    const delay = vscode.workspace
      .getConfiguration("OneVerilog", document.uri)
      .get<number>("waveform.livePreviewDelayMs", 180);
    const timer = setTimeout(() => {
      this.timers.delete(key);
      if (this.scheduledVersions.get(key) !== version) return;
      this.scheduledVersions.delete(key);
      const current = vscode.workspace.textDocuments.find((candidate) =>
        candidate.uri.toString() === key);
      if (!current || !this.isJwaveDocument(current) || current.version !== version) {
        return;
      }
      this.analyze(current);
    }, Math.max(0, delay));
    timer.unref();
    this.timers.set(key, timer);
  }

  private publish(
    document: vscode.TextDocument,
    analysis: WaveformAnalysis,
  ): void {
    if (document.version !== analysis.version) return;
    this.collection.set(
      document.uri,
      analysis.result.diagnostics.map((item) =>
        this.toDiagnostic(document, item)),
    );
  }

  private toDiagnostic(
    document: vscode.TextDocument,
    item: JwaveDiagnostic,
  ): vscode.Diagnostic {
    const range = item.span
      ? new vscode.Range(
        document.positionAt(item.span.start),
        document.positionAt(item.span.end),
      )
      : this.rangeForPointer(document, item.pointer);
    const diagnostic = new vscode.Diagnostic(
      range,
      item.message,
      item.severity === "error"
        ? vscode.DiagnosticSeverity.Error
        : item.severity === "warning"
          ? vscode.DiagnosticSeverity.Warning
          : vscode.DiagnosticSeverity.Information,
    );
    diagnostic.source = SOURCE_NAME;
    diagnostic.code = item.code;
    return diagnostic;
  }

  private safeCorrectionActions(
    document: vscode.TextDocument,
  ): vscode.CodeAction[] {
    const correction = suggestJwaveCorrections(document.getText());
    if (!correction.changed || correction.edits.length === 0) return [];
    const workspaceEdit = new vscode.WorkspaceEdit();
    for (const edit of correction.edits) {
      workspaceEdit.replace(
        document.uri,
        new vscode.Range(
          document.positionAt(edit.start),
          document.positionAt(edit.end),
        ),
        edit.newText,
      );
    }
    const action = new vscode.CodeAction(
      `Apply safe JWave correction: ${correction.edits.map((edit) =>
        edit.kind.replaceAll("-", " ")).join(", ")}`,
      vscode.CodeActionKind.QuickFix,
    );
    action.edit = workspaceEdit;
    action.isPreferred = correction.changed
      && !correction.diagnostics.some((item) => item.severity === "error");
    return [action];
  }
}

function lastPointerSegment(pointer: string): string | undefined {
  const segment = pointer.split("/").at(-1);
  if (!segment) return undefined;
  return segment.replaceAll("~1", "/").replaceAll("~0", "~");
}
