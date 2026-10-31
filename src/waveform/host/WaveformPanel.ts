import * as path from "node:path";
import * as vscode from "vscode";
import {
  ExistingFileError,
  writeExclusiveFile,
} from "../../features/ExclusiveFileWriter";
import type { WaveformAnalysis, WaveformDiagnostics } from "./WaveformDiagnostics";
import type {
  WebviewClipboardResultMessage,
  WebviewPngResultMessage,
  WebviewToHostMessage,
  WaveformColorTheme,
  WaveformExportFormat,
  WaveformSkin,
} from "./protocol";
import { parseWebviewMessage } from "./protocol";
import { createWaveformWebviewHtml } from "./WebviewHtml";

export interface WaveformSvaResult {
  readonly ok: boolean;
  readonly message: string;
  readonly preview?: string;
}

export type WaveformSvaHandler = (
  document: vscode.TextDocument,
  analysis: WaveformAnalysis,
) => Promise<WaveformSvaResult>;

export interface WaveformPanelOptions {
  readonly extensionUri: vscode.Uri;
  readonly diagnostics: WaveformDiagnostics;
  readonly log: (message: string) => void;
  readonly testMode: boolean;
  readonly svaHandler?: WaveformSvaHandler;
  readonly initialColorTheme?: WaveformColorTheme;
  readonly initialSkin?: WaveformSkin;
  readonly initialLive?: boolean;
  readonly onLiveChanged?: () => void;
  readonly onDisposed?: (panel: WaveformPanel) => void;
  readonly createPanel?: () => vscode.WebviewPanel;
  readonly existingPanel?: vscode.WebviewPanel;
  readonly existingView?: vscode.WebviewView;
}

export interface RenderedWaveformReport {
  readonly uri: string;
  readonly version: number;
  readonly requestId: string;
  readonly svg: string;
  readonly width: number;
  readonly height: number;
  readonly skin: WaveformSkin;
  readonly colorTheme: WaveformColorTheme;
  readonly waveDromVersion: string;
  readonly renderedAt: number;
}

export interface WaveformPanelReport {
  readonly uri: string;
  readonly surface: "bottom-panel" | "editor";
  readonly visible: boolean;
  readonly version: number;
  readonly live: boolean;
  readonly colorTheme: WaveformColorTheme;
  readonly skin: WaveformSkin;
  readonly rows: number;
  readonly diagnostics: number;
  readonly render?: RenderedWaveformReport;
  readonly renderError?: string;
  readonly clipboard?: WebviewClipboardResultMessage;
}

interface RenderWaiter {
  readonly resolve: (report: RenderedWaveformReport) => void;
  readonly reject: (error: Error) => void;
  readonly timer: NodeJS.Timeout;
}

interface PngWaiter {
  readonly resolve: (message: WebviewPngResultMessage) => void;
  readonly reject: (error: Error) => void;
  readonly timer: NodeJS.Timeout;
}

const MAX_SVG_BYTES = 16 * 1024 * 1024;

export class WaveformPanel implements vscode.Disposable {
  private readonly panel?: vscode.WebviewPanel;
  private readonly view?: vscode.WebviewView;
  private readonly webview: vscode.Webview;
  private readonly messageSubscription: vscode.Disposable;
  private readonly disposeSubscription: vscode.Disposable;
  private readonly visibilitySubscription?: vscode.Disposable;
  private readonly readyPromise: Promise<void>;
  private resolveReady!: () => void;
  private readonly renderWaiters = new Map<string, RenderWaiter>();
  private readonly pngWaiters = new Map<string, PngWaiter>();
  private liveState = false;
  private colorTheme: WaveformColorTheme = "light";
  private skinState: WaveformSkin = "auto";
  private renderReport: RenderedWaveformReport | undefined;
  private renderError: string | undefined;
  private clipboardResult: WebviewClipboardResultMessage | undefined;
  private disposed = false;
  private requestSequence = 0;
  private renderSequence = 0;

  public static create(
    document: vscode.TextDocument,
    options: WaveformPanelOptions,
  ): WaveformPanel {
    const panel = options.createPanel?.() ?? vscode.window.createWebviewPanel(
      "hdlToolkit.waveformPanel",
      `Waveform: ${baseName(document.uri)}`,
      { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [
          vscode.Uri.joinPath(options.extensionUri, "dist", "waveform"),
        ],
      },
    );
    return new WaveformPanel(document, panel, options);
  }

  public static restore(
    document: vscode.TextDocument,
    panel: vscode.WebviewPanel,
    options: WaveformPanelOptions,
  ): WaveformPanel {
    return new WaveformPanel(document, panel, { ...options, existingPanel: panel });
  }

  public static forView(
    document: vscode.TextDocument,
    view: vscode.WebviewView,
    options: WaveformPanelOptions,
  ): WaveformPanel {
    return new WaveformPanel(document, undefined, {
      ...options,
      existingView: view,
    });
  }

  private constructor(
    public document: vscode.TextDocument,
    panel: vscode.WebviewPanel | undefined,
    private readonly options: WaveformPanelOptions,
  ) {
    this.panel = options.existingPanel ?? panel;
    this.view = options.existingView;
    const surface = this.panel ?? this.view;
    if (!surface) throw new Error("Waveform session requires a Webview panel or view.");
    this.webview = surface.webview;
    this.colorTheme = options.initialColorTheme ?? "light";
    this.skinState = options.initialSkin ?? "auto";
    this.liveState = options.initialLive ?? false;
    this.webview.options = {
      enableScripts: true,
      localResourceRoots: [
        vscode.Uri.joinPath(options.extensionUri, "dist", "waveform"),
      ],
    };
    this.readyPromise = new Promise<void>((resolve) => {
      this.resolveReady = resolve;
    });
    this.messageSubscription = this.webview.onDidReceiveMessage(
      (value: unknown) => {
        const message = parseWebviewMessage(value);
        if (message) this.handleMessage(message);
        else this.options.log("Ignored an invalid waveform Webview message.");
      },
    );
    this.disposeSubscription = surface.onDidDispose(() => this.dispose());
    this.visibilitySubscription = this.view?.onDidChangeVisibility(() => {
      if (this.view?.visible) {
        void this.renderNow().catch((error: unknown) => {
          this.options.log(`Waveform view resume failed: ${String(error)}`);
        });
      }
    });
    this.webview.html = createWaveformWebviewHtml(
      this.webview,
      options.extensionUri,
    );
  }

  public get uri(): vscode.Uri {
    return this.document.uri;
  }

  public get live(): boolean {
    return this.liveState;
  }

  public get isViewSurface(): boolean {
    return this.view !== undefined;
  }

  public isVisible(): boolean {
    return this.panel !== undefined || this.view?.visible === true;
  }

  public report(): WaveformPanelReport {
    const analysis = this.options.diagnostics.current(this.document.uri);
    return {
      uri: this.document.uri.toString(),
      surface: this.isViewSurface ? "bottom-panel" : "editor",
      visible: this.isVisible(),
      version: this.document.version,
      live: this.liveState,
      colorTheme: this.colorTheme,
      skin: this.skinState,
      rows: analysis?.rowCount ?? 0,
      diagnostics: analysis?.result.diagnostics.length ?? 0,
      render: this.renderReport,
      renderError: this.renderError,
      clipboard: this.clipboardResult,
    };
  }

  public async reveal(): Promise<void> {
    if (this.panel) this.panel.reveal(vscode.ViewColumn.Beside, true);
    else this.view?.show(true);
    await this.renderNow();
  }

  public setLive(live: boolean): void {
    this.liveState = live;
    this.postState();
    this.options.onLiveChanged?.();
  }

  public toggleLive(): boolean {
    this.setLive(!this.liveState);
    return this.liveState;
  }

  public async setOptions(skin: WaveformSkin): Promise<void> {
    this.skinState = skin;
    await this.renderNow();
  }

  public async setColorTheme(colorTheme: WaveformColorTheme): Promise<void> {
    this.colorTheme = colorTheme;
    await this.renderNow();
  }

  public requestSva(): boolean {
    if (!this.options.svaHandler) return false;
    void this.generateSva(`sva-command-${String(++this.requestSequence)}`);
    return true;
  }

  public async rebind(document: vscode.TextDocument): Promise<void> {
    this.document = document;
    this.renderReport = undefined;
    this.renderError = undefined;
    if (this.panel) this.panel.title = `Waveform: ${baseName(document.uri)}`;
    this.postState();
    await this.renderNow();
  }

  public async documentChanged(): Promise<void> {
    if (this.liveState) await this.renderNow();
  }

  public documentClosed(): void {
    this.post({
      type: "document-state",
      uri: this.document.uri.toString(),
      state: "closed",
    });
  }

  public close(): void {
    if (!this.disposed) this.panel?.dispose();
  }

  public async renderNow(): Promise<RenderedWaveformReport> {
    await withTimeout(this.readyPromise, 15_000, "Waveform Webview did not become ready.");
    const analysis = this.options.diagnostics.analyze(this.document);
    const requestId = `render-${String(++this.renderSequence)}`;
    const reportPromise = new Promise<RenderedWaveformReport>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.renderWaiters.delete(requestId);
        reject(new Error("Waveform Webview did not report a rendered SVG."));
      }, 15_000);
      timer.unref();
      this.renderWaiters.set(requestId, { resolve, reject, timer });
    });
    this.post({
      type: "render",
      requestId,
      uri: this.document.uri.toString(),
      fileName: baseName(this.document.uri),
      version: this.document.version,
      source: analysis.source ?? null,
      diagnostics: this.options.diagnostics.views(this.document.uri),
      colorTheme: this.colorTheme,
      skin: this.skinState,
      live: this.liveState,
      canGenerateSva: this.options.svaHandler !== undefined,
      testMode: this.options.testMode,
    });
    return await reportPromise;
  }

  public async exportTo(
    format: WaveformExportFormat,
    destination: vscode.Uri,
  ): Promise<boolean> {
    try {
      const render = this.renderReport?.version === this.document.version
        ? this.renderReport
        : await this.renderNow();
      if (format === "svg") {
        validateSanitizedSvg(render.svg);
        await writeExclusiveFile(destination, Buffer.from(render.svg, "utf8"));
      } else {
        const pngRequest = `png-${String(++this.requestSequence)}`;
        const resultPromise = this.waitForPng(pngRequest);
        this.post({ type: "png-request", requestId: pngRequest });
        const result = await resultPromise;
        if (!result.ok || !result.data || !result.width || !result.height) {
          throw new Error(result.message ?? "The Webview did not produce a PNG image.");
        }
        const bytes = validatePng(result.data, result.width, result.height);
        await writeExclusiveFile(destination, bytes);
      }
      this.options.log(`Exported waveform ${format} to ${destination.fsPath}.`);
      return true;
    } catch (error) {
      const message = error instanceof ExistingFileError
        ? error.message
        : error instanceof Error ? error.message : String(error);
      this.options.log(`Waveform ${format} export failed: ${message}`);
      void vscode.window.showWarningMessage(
        `Waveform ${format.toUpperCase()} was not saved: ${message}`,
      );
      return false;
    }
  }

  public async simulateAction(
    action:
      | "copy-image"
      | "export-png"
      | "export-svg"
      | "generate-sva",
  ): Promise<void> {
    if (!this.options.testMode) {
      throw new Error("Waveform Webview simulation is available only in test mode.");
    }
    await withTimeout(this.readyPromise, 15_000, "Waveform Webview did not become ready.");
    this.post({ type: "test-click", action });
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const waiter of this.renderWaiters.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error("Waveform panel was closed."));
    }
    for (const waiter of this.pngWaiters.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error("Waveform panel was closed."));
    }
    this.renderWaiters.clear();
    this.pngWaiters.clear();
    this.messageSubscription.dispose();
    this.disposeSubscription.dispose();
    this.visibilitySubscription?.dispose();
    this.options.onDisposed?.(this);
  }

  private handleMessage(message: WebviewToHostMessage): void {
    switch (message.type) {
      case "ready":
        this.resolveReady();
        break;
      case "rendered":
        this.handleRendered(message);
        break;
      case "render-error":
        if (message.uri !== this.document.uri.toString()
          || message.version !== this.document.version) {
          return;
        }
        this.renderError = message.message;
        this.rejectRender(message.requestId, new Error(message.message));
        break;
      case "refresh":
        void this.renderNow().catch((error: unknown) => {
          this.options.log(`Waveform refresh failed: ${String(error)}`);
        });
        break;
      case "toggle-live":
        this.toggleLive();
        void this.renderNow().catch((error: unknown) => {
          this.options.log(`Waveform live render failed: ${String(error)}`);
        });
        break;
      case "options-changed":
        this.skinState = message.skin;
        void this.renderNow().catch((error: unknown) => {
          this.options.log(`Waveform option render failed: ${String(error)}`);
        });
        break;
      case "export-request":
        void this.handleUserExport(message.requestId, message.format);
        break;
      case "png-result":
        this.resolvePng(message);
        break;
      case "clipboard-result":
        this.clipboardResult = message;
        if (!message.ok) {
          this.options.log(message.message);
          void vscode.window.showErrorMessage(message.message);
        }
        break;
      case "reveal":
        void this.revealDiagnostic(message.pointer, message.version);
        break;
      case "sva-request":
        void this.generateSva(message.requestId);
        break;
    }
  }

  private handleRendered(
    message: Extract<WebviewToHostMessage, { type: "rendered" }>,
  ): void {
    if (message.uri !== this.document.uri.toString()
      || message.version !== this.document.version) {
      return;
    }
    try {
      validateSanitizedSvg(message.svg);
    } catch (error) {
      this.renderError = error instanceof Error ? error.message : String(error);
      this.rejectRender(message.requestId, new Error(this.renderError));
      return;
    }
    const report: RenderedWaveformReport = {
      ...message,
      renderedAt: Date.now(),
    };
    this.renderReport = report;
    this.renderError = undefined;
    const waiter = this.renderWaiters.get(message.requestId);
    if (waiter) {
      clearTimeout(waiter.timer);
      this.renderWaiters.delete(message.requestId);
      waiter.resolve(report);
    }
  }

  private postState(): void {
    this.post({
      type: "document-state",
      uri: this.document.uri.toString(),
      state: "open",
      version: this.document.version,
    });
  }

  private post(message: Parameters<vscode.Webview["postMessage"]>[0]): void {
    if (this.disposed) return;
    void this.webview.postMessage(message);
  }

  private rejectRender(requestId: string, error: Error): void {
    const waiter = this.renderWaiters.get(requestId);
    if (!waiter) return;
    clearTimeout(waiter.timer);
    this.renderWaiters.delete(requestId);
    waiter.reject(error);
  }

  private waitForPng(requestId: string): Promise<WebviewPngResultMessage> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pngWaiters.delete(requestId);
        reject(new Error("Waveform Webview did not produce a PNG image."));
      }, 15_000);
      timer.unref();
      this.pngWaiters.set(requestId, { resolve, reject, timer });
    });
  }

  private resolvePng(message: WebviewPngResultMessage): void {
    const waiter = this.pngWaiters.get(message.requestId);
    if (!waiter) return;
    clearTimeout(waiter.timer);
    this.pngWaiters.delete(message.requestId);
    waiter.resolve(message);
  }

  private async handleUserExport(
    requestIdValue: string,
    format: WaveformExportFormat,
  ): Promise<void> {
    const suffix = format === "png" ? "png" : "svg";
    const stem = baseName(this.document.uri).replace(/\.[^.]+$/u, "");
    const suggested = this.document.uri.scheme === "file"
      || this.document.uri.scheme === "vscode-remote"
      ? vscode.Uri.file(path.join(path.dirname(this.document.uri.fsPath), `${stem}.${suffix}`))
      : undefined;
    const destination = await vscode.window.showSaveDialog({
      defaultUri: suggested,
      saveLabel: `Export Waveform ${format.toUpperCase()}`,
      title: `Export waveform as ${format.toUpperCase()}`,
      filters: format === "png"
        ? { "PNG image": ["png"] }
        : { "SVG image": ["svg"] },
    });
    if (!destination) {
      this.post({
        type: "export-status",
        requestId: requestIdValue,
        ok: false,
        message: "Export cancelled. No file was created.",
      });
      return;
    }
    const ok = await this.exportTo(format, destination);
    this.post({
      type: "export-status",
      requestId: requestIdValue,
      ok,
      message: ok
        ? `Created ${path.basename(destination.fsPath)}.`
        : `Could not create ${path.basename(destination.fsPath)}.`,
    });
  }

  private async revealDiagnostic(
    pointer: string,
    version: number,
  ): Promise<void> {
    if (version !== this.document.version) {
      void vscode.window.showInformationMessage(
        "The source changed after this diagnostic was generated. Run preview again.",
      );
      return;
    }
    const range = this.options.diagnostics.rangeForPointer(this.document, pointer);
    await vscode.window.showTextDocument(this.document, {
      preview: true,
      selection: range,
    });
  }

  private async generateSva(requestIdValue: string): Promise<void> {
    if (!this.options.svaHandler) {
      this.post({
        type: "sva-result",
        requestId: requestIdValue,
        ok: false,
        message: "SVA integration is not connected yet.",
      });
      return;
    }
    try {
      const analysis = this.options.diagnostics.analyze(this.document);
      const result = await this.options.svaHandler(this.document, analysis);
      this.post({
        type: "sva-result",
        requestId: requestIdValue,
        ok: result.ok,
        message: result.message,
        preview: result.preview,
      });
    } catch (error) {
      this.post({
        type: "sva-result",
        requestId: requestIdValue,
        ok: false,
        message: `SVA generation failed: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }

}

function validateSanitizedSvg(svg: string): void {
  if (!svg.startsWith("<svg")) {
    throw new Error("The sanitized SVG has no SVG root.");
  }
  if (Buffer.byteLength(svg, "utf8") > MAX_SVG_BYTES) {
    throw new Error("The sanitized SVG is empty or exceeds the export limit.");
  }
  const forbiddenElements = /<(?:script|iframe|object|embed|foreignObject|image)\b/i.exec(svg);
  if (forbiddenElements) {
    throw new Error(`The waveform export contains forbidden element ${forbiddenElements[0]}.`);
  }
  for (const match of svg.matchAll(/<([a-z][\w:-]*)(\s[^>]*)?>/gi)) {
    const attributes = match[2] ?? "";
    const eventAttribute = /(?:^|\s)(on[a-z]+)\s*=/i.exec(attributes);
    if (eventAttribute) {
      throw new Error(`The waveform export contains forbidden attribute ${eventAttribute[1]}.`);
    }
    const resource = /(?:^|\s)(?:href|src)\s*=\s*["']([^"']*)["']/i.exec(attributes);
    if (resource && !resource[1].startsWith("#")) {
      throw new Error("The waveform export contains an external resource.");
    }
    if (/\sstyle\s*=\s*["'][^"']*(?:javascript:|expression\s*\(|url\s*\(\s*["']?(?!#))/i
      .test(attributes)) {
      throw new Error("The waveform export contains unsafe inline style.");
    }
  }
  for (const style of svg.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)) {
    if (/javascript:|data:text\/html|@import|expression\s*\(/i.test(style[1])) {
      throw new Error("The waveform export contains unsafe SVG stylesheet content.");
    }
  }
}

function validatePng(
  base64: string,
  width: number,
  height: number,
): Buffer {
  if (!/^[A-Za-z0-9+/]+={0,2}$/u.test(base64)) {
    throw new Error("The Webview returned invalid PNG encoding.");
  }
  const bytes = Buffer.from(base64, "base64");
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  if (bytes.length < 24 || !bytes.subarray(0, 8).equals(signature)) {
    throw new Error("The Webview output is not a PNG image.");
  }
  if (bytes.toString("ascii", 12, 16) !== "IHDR") {
    throw new Error("The PNG image is missing its IHDR header.");
  }
  const actualWidth = bytes.readUInt32BE(16);
  const actualHeight = bytes.readUInt32BE(20);
  if (actualWidth !== width || actualHeight !== height) {
    throw new Error(
      `PNG dimensions ${String(actualWidth)}x${String(actualHeight)} do not match the reported ${String(width)}x${String(height)}.`,
    );
  }
  return bytes;
}

function baseName(uri: vscode.Uri): string {
  return path.basename(uri.fsPath || uri.path);
}

async function withTimeout<T>(
  promise: Promise<T>,
  milliseconds: number,
  message: string,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), milliseconds);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
