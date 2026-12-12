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
  WebviewTestClickResultMessage,
  WebviewToHostMessage,
  WaveformDocumentIdentity,
  WaveformColorTheme,
  WaveformExportFormat,
  WaveformSkin,
} from "./protocol";
import {
  createHostExportStatusMessage,
  matchesWaveformDocumentIdentity,
  parseWebviewMessage,
} from "./protocol";
import { createWaveformWebviewHtml } from "./WebviewHtml";

export interface WaveformSvaResult {
  readonly ok: boolean;
  readonly message: string;
  readonly preview?: string;
}

export interface WaveformSvaRequestContext {
  readonly requestId: string;
  readonly uri: vscode.Uri;
  readonly version: number;
  readonly signal: AbortSignal;
}

export interface WaveformTestActionOptions {
  readonly svaDeliveryDelayMs?: number;
  readonly deliveryDelayMs?: number;
}

export type WaveformSvaHandler = (
  document: vscode.TextDocument,
  analysis: WaveformAnalysis,
  request: WaveformSvaRequestContext,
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

export interface RenderedWaveformReport extends WaveformDocumentIdentity {
  readonly uri: string;
  readonly version: number;
  readonly live: boolean;
  readonly requestId: string;
  readonly svg: string;
  readonly width: number;
  readonly height: number;
  readonly skin: WaveformSkin;
  readonly colorTheme: WaveformColorTheme;
  readonly waveDromVersion: string;
  readonly canGenerateSva: boolean;
  readonly renderedAt: number;
}

export interface WaveformSvaReport {
  readonly requestId: string;
  readonly uri: string;
  readonly version: number;
  readonly ok: boolean;
  readonly message: string;
  readonly preview?: string;
  readonly completedAt: number;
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
  readonly canGenerateSva: boolean;
  readonly render?: RenderedWaveformReport;
  readonly renderError?: string;
  readonly clipboard?: WebviewClipboardResultMessage;
  readonly svaRequestId?: string;
  readonly sva?: WaveformSvaReport;
  readonly testClick?: WebviewTestClickResultMessage;
}

interface RenderWaiter extends WaveformDocumentIdentity {
  readonly document: vscode.TextDocument;
  readonly uri: string;
  readonly version: number;
  readonly colorTheme: WaveformColorTheme;
  readonly skin: WaveformSkin;
  readonly live: boolean;
  readonly resolve: (report: RenderedWaveformReport) => void;
  readonly reject: (error: Error) => void;
  readonly timer: NodeJS.Timeout;
}

interface RenderRequest extends WaveformDocumentIdentity {
  readonly document: vscode.TextDocument;
  readonly uri: string;
  readonly version: number;
  readonly colorTheme: WaveformColorTheme;
  readonly skin: WaveformSkin;
  readonly live: boolean;
}

interface PendingRender {
  readonly request: RenderRequest;
  readonly promise: Promise<RenderedWaveformReport>;
}

interface PngWaiter extends WaveformDocumentIdentity {
  readonly document: vscode.TextDocument;
  readonly uri: string;
  readonly version: number;
  readonly resolve: (message: WebviewPngResultMessage) => void;
  readonly reject: (error: Error) => void;
  readonly timer: NodeJS.Timeout;
}

interface ActiveSvaRequest extends WaveformSvaRequestContext {
  readonly generation: number;
  readonly controller: AbortController;
  readonly document: vscode.TextDocument;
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
  private readonly disposalCompletion: Promise<void>;
  private resolveReady!: () => void;
  private resolveDisposalCompletion!: () => void;
  private readonly renderWaiters = new Map<string, RenderWaiter>();
  private readonly pngWaiters = new Map<string, PngWaiter>();
  private liveState = false;
  // Stable across redraws, but never reused when the document object changes.
  private bindingGeneration = 1;
  private colorTheme: WaveformColorTheme = "light";
  private skinState: WaveformSkin = "auto";
  private renderReport: RenderedWaveformReport | undefined;
  private renderError: string | undefined;
  private clipboardResult: WebviewClipboardResultMessage | undefined;
  private lastSvaRequestId: string | undefined;
  private svaReport: WaveformSvaReport | undefined;
  private testClickResult: WebviewTestClickResultMessage | undefined;
  private readonly activeSvaRequests = new Map<string, ActiveSvaRequest>();
  private disposed = false;
  private requestSequence = 0;
  private renderSequence = 0;
  private renderTail: Promise<void> = Promise.resolve();
  private renderedDocument: vscode.TextDocument | undefined;
  private pendingRender: PendingRender | undefined;
  private rebindCompletion:
    | { readonly document: vscode.TextDocument; readonly promise: Promise<void> }
    | undefined;

  public static create(
    document: vscode.TextDocument,
    options: WaveformPanelOptions,
  ): WaveformPanel {
    const panel = options.createPanel?.() ?? vscode.window.createWebviewPanel(
      "OneVerilog.waveformPanel",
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
    this.disposalCompletion = new Promise<void>((resolve) => {
      this.resolveDisposalCompletion = resolve;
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

  public isBoundTo(document: vscode.TextDocument): boolean {
    return this.document === document;
  }

  public isVisible(): boolean {
    return (this.panel ?? this.view)?.visible === true;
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
      canGenerateSva: this.options.svaHandler !== undefined,
      render: this.renderReport,
      renderError: this.renderError,
      clipboard: this.clipboardResult,
      svaRequestId: this.lastSvaRequestId,
      sva: this.svaReport,
      testClick: this.testClickResult,
    };
  }

  public async reveal(): Promise<void> {
    if (this.disposed) throw new Error("Waveform panel was closed.");
    if (this.panel) {
      this.panel.reveal(vscode.ViewColumn.Beside, true);
      return;
    }
    const view = this.view;
    if (!view || view.visible) return;
    await new Promise<void>((resolve, reject) => {
      let visibilitySubscription: vscode.Disposable | undefined;
      let disposeSubscription: vscode.Disposable | undefined;
      let timer: NodeJS.Timeout | undefined;
      let settled = false;
      const cleanup = (): void => {
        visibilitySubscription?.dispose();
        disposeSubscription?.dispose();
        if (timer) clearTimeout(timer);
      };
      const finish = (error?: Error): void => {
        if (settled) return;
        settled = true;
        cleanup();
        if (error) reject(error);
        else resolve();
      };
      visibilitySubscription = view.onDidChangeVisibility(() => {
        if (view.visible) finish();
      });
      timer = setTimeout(
        () => finish(new Error("Waveform bottom view did not become visible.")),
        15_000,
      );
      timer.unref();
      disposeSubscription = view.onDidDispose(() =>
        finish(new Error("Waveform panel was closed.")));
      try {
        view.show(true);
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  public setLive(live: boolean): void {
    if (this.liveState === live) return;
    this.liveState = live;
    this.postState();
    this.options.onLiveChanged?.();
  }

  public toggleLive(): boolean {
    this.setLive(!this.liveState);
    return this.liveState;
  }

  public async setOptions(skin: WaveformSkin): Promise<void> {
    if (this.skinState === skin) return;
    this.skinState = skin;
    await this.renderNow();
  }

  public async setColorTheme(colorTheme: WaveformColorTheme): Promise<void> {
    if (this.colorTheme === colorTheme) return;
    this.colorTheme = colorTheme;
    await this.renderNow();
  }

  public requestSva(): boolean {
    if (!this.options.svaHandler) return false;
    void this.generateSva(
      `sva-command-${String(++this.requestSequence)}`,
      this.currentDocumentIdentity(),
    );
    return true;
  }

  public async rebind(document: vscode.TextDocument): Promise<void> {
    if (this.isBoundTo(document)) {
      if (this.rebindCompletion?.document === document) {
        await this.rebindCompletion.promise;
      }
      return;
    }
    this.cancelPendingSvaRequests(
      "SVA generation was cancelled because the waveform document changed.",
    );
    this.rejectRenderWaiters(
      "Waveform render was cancelled because the source document changed.",
    );
    this.rejectPngWaiters(
      "PNG generation was cancelled because the waveform document changed.",
    );
    this.bindingGeneration += 1;
    this.document = document;
    this.renderReport = undefined;
    this.renderedDocument = undefined;
    this.renderError = undefined;
    this.lastSvaRequestId = undefined;
    this.svaReport = undefined;
    this.clipboardResult = undefined;
    this.testClickResult = undefined;
    if (this.panel) this.panel.title = `Waveform: ${baseName(document.uri)}`;
    this.postState();
    const promise = this.renderNow().then(
      () => {
        if (this.rebindCompletion?.document === document) {
          this.rebindCompletion = undefined;
        }
      },
      (error: unknown) => {
        if (this.rebindCompletion?.document === document) {
          this.rebindCompletion = undefined;
        }
        throw error;
      },
    );
    this.rebindCompletion = { document, promise };
    await promise;
  }

  public sourceVersionChanged(document: vscode.TextDocument): void {
    if (!this.isBoundTo(document)) return;
    if ([...this.activeSvaRequests.values()].some((request) =>
      request.version !== document.version)) {
      this.cancelPendingSvaRequests(
        "SVA generation was cancelled because the source changed.",
      );
    }
    if (this.svaReport?.version !== document.version) {
      this.lastSvaRequestId = undefined;
      this.svaReport = undefined;
    }
    if (this.clipboardResult?.uri !== document.uri.toString()
      || this.clipboardResult.version !== document.version) {
      this.clipboardResult = undefined;
    }
    this.postState();
  }

  public async documentChanged(): Promise<void> {
    this.sourceVersionChanged(this.document);
    if (this.liveState) await this.renderNow();
  }

  public documentClosed(document: vscode.TextDocument): void {
    if (!this.isBoundTo(document)) return;
    this.cancelPendingSvaRequests(
      "SVA generation was cancelled because the source document closed.",
    );
    this.rejectRenderWaiters(
      "Waveform render was cancelled because the source document closed.",
    );
    this.rejectPngWaiters(
      "PNG generation was cancelled because the source document closed.",
    );
    this.post({
      type: "document-state",
      uri: this.document.uri.toString(),
      state: "closed",
      version: this.document.version,
      generation: this.bindingGeneration,
    });
  }

  public close(): void {
    if (!this.disposed) this.panel?.dispose();
  }

  public async ensureRendered(): Promise<RenderedWaveformReport> {
    const request = this.captureRenderRequest();
    if (this.hasCurrentRender(request)) return this.renderReport!;
    if (this.pendingRender
      && matchesRenderRequest(this.pendingRender.request, request)) {
      return await this.pendingRender.promise;
    }
    return await this.renderNow();
  }

  public async renderNow(): Promise<RenderedWaveformReport> {
    const request = this.captureRenderRequest();
    const result = this.renderTail.then(() => this.performRender(request));
    this.renderTail = result.then(
      () => undefined,
      () => undefined,
    );
    let tracked: Promise<RenderedWaveformReport>;
    tracked = result.then(
      (report) => {
        if (this.pendingRender?.promise === tracked) {
          this.pendingRender = undefined;
        }
        return report;
      },
      (error: unknown) => {
        if (this.pendingRender?.promise === tracked) {
          this.pendingRender = undefined;
        }
        throw error;
      },
    );
    this.pendingRender = { request, promise: tracked };
    return await tracked;
  }

  private captureRenderRequest(): RenderRequest {
    return {
      document: this.document,
      uri: this.document.uri.toString(),
      version: this.document.version,
      generation: this.bindingGeneration,
      colorTheme: this.colorTheme,
      skin: this.skinState,
      live: this.liveState,
    };
  }

  private async performRender(
    request: RenderRequest,
  ): Promise<RenderedWaveformReport> {
    await this.waitUntilReady();
    if (!this.isCurrentRenderRequest(request)) {
      throw new Error("Waveform render was superseded by a newer document state.");
    }
    const analysis = this.options.diagnostics.analyze(request.document);
    const requestId = `render-${String(++this.renderSequence)}`;
    const reportPromise = new Promise<RenderedWaveformReport>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.renderWaiters.delete(requestId);
        reject(new Error("Waveform Webview did not report a rendered SVG."));
      }, 15_000);
      timer.unref();
      this.renderWaiters.set(requestId, {
        document: request.document,
        uri: request.uri,
        version: request.version,
        generation: request.generation,
        colorTheme: request.colorTheme,
        skin: request.skin,
        live: request.live,
        resolve,
        reject,
        timer,
      });
    });
    this.post({
      type: "render",
      requestId,
      uri: request.uri,
      fileName: baseName(request.document.uri),
      version: request.version,
      generation: request.generation,
      source: analysis.source ?? null,
      diagnostics: this.options.diagnostics.views(request.document.uri),
      colorTheme: request.colorTheme,
      skin: request.skin,
      live: request.live,
      canGenerateSva: this.options.svaHandler !== undefined,
      testMode: this.options.testMode,
    });
    return await reportPromise;
  }

  public async exportTo(
    format: WaveformExportFormat,
    destination: vscode.Uri,
    identity: WaveformDocumentIdentity = this.currentDocumentIdentity(),
    showWarning = true,
    sourceDocument: vscode.TextDocument = this.document,
  ): Promise<boolean> {
    try {
      this.assertCurrentDocumentIdentity(identity, sourceDocument);
      const render = this.renderReport?.uri === identity.uri
        && matchesWaveformDocumentIdentity(this.renderReport, identity)
        && this.renderedDocument === sourceDocument
        ? this.renderReport
        : await this.renderNow();
      this.assertCurrentDocumentIdentity(identity, sourceDocument);
      if (!matchesWaveformDocumentIdentity(render, identity)) {
        throw new Error("The waveform changed before the export could start.");
      }
      if (format === "svg") {
        validateSanitizedSvg(render.svg);
        this.assertCurrentDocumentIdentity(identity, sourceDocument);
        await writeExclusiveFile(destination, Buffer.from(render.svg, "utf8"));
      } else {
        const pngRequest = `png-${String(++this.requestSequence)}`;
        const resultPromise = this.waitForPng(
          pngRequest,
          identity,
          sourceDocument,
        );
        this.post({
          type: "png-request",
          requestId: pngRequest,
          uri: identity.uri,
          version: identity.version,
          generation: identity.generation,
        });
        const result = await resultPromise;
        if (!result.ok || !result.data || !result.width || !result.height) {
          throw new Error(result.message ?? "The Webview did not produce a PNG image.");
        }
        if (!matchesWaveformDocumentIdentity(result, identity)) {
          throw new Error("The Webview returned a PNG for another document.");
        }
        const bytes = validatePng(result.data, result.width, result.height);
        this.assertCurrentDocumentIdentity(identity, sourceDocument);
        await writeExclusiveFile(destination, bytes);
      }
      this.options.log(`Exported waveform ${format} to ${destination.fsPath}.`);
      return true;
    } catch (error) {
      const message = error instanceof ExistingFileError
        ? error.message
        : error instanceof Error ? error.message : String(error);
      this.options.log(`Waveform ${format} export failed: ${message}`);
      if (showWarning) {
        void vscode.window.showWarningMessage(
          `Waveform ${format.toUpperCase()} was not saved: ${message}`,
        );
      }
      return false;
    }
  }

  public async simulateAction(
    action:
      | "copy-image"
      | "export-png"
      | "export-svg"
      | "generate-sva"
      | "reveal"
      | "host-sva-request",
    options: WaveformTestActionOptions = {},
  ): Promise<void> {
    if (!this.options.testMode) {
      throw new Error("Waveform Webview simulation is available only in test mode.");
    }
    if (action === "host-sva-request") {
      if (!this.requestSva()) {
        throw new Error("The SVA handler is not connected.");
      }
      return;
    }
    await this.waitUntilReady();
    this.post({
      type: "test-click",
      ...this.currentDocumentIdentity(),
      action,
      ...(options.svaDeliveryDelayMs === undefined
        ? {}
        : { svaDeliveryDelayMs: options.svaDeliveryDelayMs }),
      ...(options.deliveryDelayMs === undefined
        ? {}
        : { deliveryDelayMs: options.deliveryDelayMs }),
    });
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.resolveDisposalCompletion();
    for (const request of this.activeSvaRequests.values()) {
      request.controller.abort("The waveform preview was closed.");
    }
    this.activeSvaRequests.clear();
    this.rejectRenderWaiters("Waveform panel was closed.");
    this.rejectPngWaiters("Waveform panel was closed.");
    this.messageSubscription.dispose();
    this.disposeSubscription.dispose();
    this.visibilitySubscription?.dispose();
    this.options.onDisposed?.(this);
  }

  private handleMessage(message: WebviewToHostMessage): void {
    if (message.type !== "ready" && message.generation !== this.bindingGeneration) {
      this.options.log(`Ignored stale waveform binding message ${message.type}.`);
      return;
    }
    switch (message.type) {
      case "ready":
        this.resolveReady();
        break;
      case "rendered":
        this.handleRendered(message);
        break;
      case "render-error":
        const failedWaiter = this.renderWaiters.get(message.requestId);
        if (failedWaiter
          && this.isCurrentRenderEnvelope(message, failedWaiter.document)) {
          this.renderError = message.message;
        }
        this.rejectRender(message.requestId, new Error(message.message));
        break;
      case "refresh":
        if (!this.matchesCurrentDocument(message)) break;
        void this.renderNow().catch((error: unknown) => {
          this.options.log(`Waveform refresh failed: ${String(error)}`);
        });
        break;
      case "toggle-live":
        if (!this.matchesCurrentDocument(message)) break;
        this.toggleLive();
        void this.renderNow().catch((error: unknown) => {
          this.options.log(`Waveform live render failed: ${String(error)}`);
        });
        break;
      case "options-changed":
        if (!this.matchesCurrentDocument(message)) break;
        this.skinState = message.skin;
        void this.renderNow().catch((error: unknown) => {
          this.options.log(`Waveform option render failed: ${String(error)}`);
        });
        break;
      case "export-request":
        if (!this.matchesCurrentDocument(message)) {
          this.logStaleDocumentMessage("export request", message);
          break;
        }
        const identity: WaveformDocumentIdentity = {
          uri: message.uri,
          version: message.version,
          generation: message.generation,
        };
        void this.handleUserExport(
          message.requestId,
          message.format,
          identity,
        );
        break;
      case "png-result":
        this.resolvePng(message);
        break;
      case "clipboard-result":
        if (!this.matchesCurrentDocument(message)) {
          this.logStaleDocumentMessage("clipboard result", message);
          break;
        }
        this.clipboardResult = message;
        if (!message.ok) {
          this.options.log(message.message);
          void vscode.window.showErrorMessage(message.message);
        }
        break;
      case "reveal":
        if (!this.matchesCurrentDocument(message)) {
          this.logStaleDocumentMessage("diagnostic reveal", message);
          break;
        }
        void this.revealDiagnostic(message.pointer, message);
        break;
      case "test-click-result":
        if (!this.matchesCurrentDocument(message)) {
          this.logStaleDocumentMessage("test click result", message);
          break;
        }
        this.testClickResult = message;
        this.options.log(
          `Waveform test click ${message.action}: clicked=${String(message.clicked)}, disabled=${String(message.disabled)}, hidden=${String(message.hidden)}.`,
        );
        break;
      case "sva-request":
        this.options.log(`Waveform Webview requested SVA ${message.requestId}.`);
        if (!this.matchesCurrentDocument(message)) {
          this.options.log(
            `Ignored stale SVA request ${message.requestId} for ${message.uri} version ${String(message.version)}.`,
          );
          break;
        }
        void this.generateSva(message.requestId, message);
        break;
    }
  }

  private handleRendered(
    message: Extract<WebviewToHostMessage, { type: "rendered" }>,
  ): void {
    const waiter = this.renderWaiters.get(message.requestId);
    if (!waiter || !this.matchesRenderWaiter(waiter, message)) {
      if (waiter) {
        this.rejectRender(
          message.requestId,
          new Error("Waveform render was superseded by a newer request."),
        );
      }
      return;
    }
    if (waiter.document !== this.document) {
      this.rejectRender(
        message.requestId,
        new Error("Waveform render finished for a replaced source document."),
      );
      return;
    }
    try {
      validateSanitizedSvg(message.svg);
    } catch (error) {
      const renderError = error instanceof Error ? error.message : String(error);
      if (this.isCurrentRenderedMessage(message, waiter.document)) {
        this.renderError = renderError;
      }
      this.rejectRender(message.requestId, new Error(renderError));
      return;
    }
    const report: RenderedWaveformReport = {
      ...message,
      canGenerateSva: this.options.svaHandler !== undefined,
      renderedAt: Date.now(),
    };
    if (this.isCurrentRenderedMessage(message, waiter.document)) {
      this.renderReport = report;
      this.renderedDocument = waiter.document;
      this.renderError = undefined;
    }
    clearTimeout(waiter.timer);
    this.renderWaiters.delete(message.requestId);
    waiter.resolve(report);
  }

  private postState(): void {
    this.post({
      type: "document-state",
      uri: this.document.uri.toString(),
      state: "open",
      version: this.document.version,
      generation: this.bindingGeneration,
    });
  }

  private post(message: Parameters<vscode.Webview["postMessage"]>[0]): void {
    if (this.disposed) return;
    void this.webview.postMessage(message);
  }

  private currentDocumentIdentity(): WaveformDocumentIdentity {
    return {
      uri: this.document.uri.toString(),
      version: this.document.version,
      generation: this.bindingGeneration,
    };
  }

  private matchesCurrentDocument(
    identity: WaveformDocumentIdentity,
    document: vscode.TextDocument = this.document,
  ): boolean {
    return !this.disposed
      && document === this.document
      && !document.isClosed
      && identity.uri === this.document.uri.toString()
      && identity.version === this.document.version
      && identity.generation === this.bindingGeneration;
  }

  private assertCurrentDocumentIdentity(
    identity: WaveformDocumentIdentity,
    document: vscode.TextDocument = this.document,
  ): void {
    if (!this.matchesCurrentDocument(identity, document)) {
      throw new Error("The waveform document changed during export.");
    }
  }

  private logStaleDocumentMessage(
    messageType: string,
    identity: WaveformDocumentIdentity,
  ): void {
    this.options.log(
      `Ignored stale ${messageType} for ${identity.uri} version ${String(identity.version)}.`,
    );
  }

  private isCurrentRenderRequest(request: RenderRequest): boolean {
    return !this.disposed
      && !request.document.isClosed
      && this.document === request.document
      && this.document.uri.toString() === request.uri
      && this.document.version === request.version
      && request.generation === this.bindingGeneration;
  }

  private hasCurrentRender(request: RenderRequest): boolean {
    const report = this.renderReport;
    return !this.disposed
      && !request.document.isClosed
      && this.renderError === undefined
      && this.renderedDocument === request.document
      && request.document === this.document
      && report?.uri === request.uri
      && report.version === request.version
      && report.generation === request.generation
      && report.colorTheme === request.colorTheme
      && report.skin === request.skin
      && report.live === request.live;
  }

  private async waitUntilReady(): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        this.readyPromise,
        this.disposalCompletion.then(() => {
          throw new Error("Waveform panel was closed.");
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("Waveform Webview did not become ready.")),
            15_000,
          );
          timer.unref();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (this.disposed) throw new Error("Waveform panel was closed.");
  }

  private matchesRenderWaiter(
    waiter: RenderWaiter,
    message: Extract<WebviewToHostMessage, { type: "rendered" }>,
  ): boolean {
    return waiter.generation === message.generation
      && waiter.uri === message.uri
      && waiter.version === message.version
      && waiter.colorTheme === message.colorTheme
      && waiter.skin === message.skin
      && waiter.live === message.live;
  }

  private isCurrentRenderEnvelope(
    message: WaveformDocumentIdentity,
    document: vscode.TextDocument,
  ): boolean {
    return !this.disposed
      && !document.isClosed
      && document === this.document
      && message.uri === this.document.uri.toString()
      && message.version === this.document.version
      && message.generation === this.bindingGeneration;
  }

  private isCurrentRenderedMessage(
    message: Extract<WebviewToHostMessage, { type: "rendered" }>,
    document: vscode.TextDocument,
  ): boolean {
    return this.isCurrentRenderEnvelope(message, document)
      && message.colorTheme === this.colorTheme
      && message.skin === this.skinState
      && message.live === this.liveState;
  }

  private rejectRender(requestId: string, error: Error): void {
    const waiter = this.renderWaiters.get(requestId);
    if (!waiter) return;
    clearTimeout(waiter.timer);
    this.renderWaiters.delete(requestId);
    waiter.reject(error);
  }

  private rejectRenderWaiters(message: string): void {
    const waiters = [...this.renderWaiters.values()];
    this.renderWaiters.clear();
    for (const waiter of waiters) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error(message));
    }
  }

  private waitForPng(
    requestId: string,
    identity: WaveformDocumentIdentity,
    document: vscode.TextDocument,
  ): Promise<WebviewPngResultMessage> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pngWaiters.delete(requestId);
        reject(new Error("Waveform Webview did not produce a PNG image."));
      }, 15_000);
      timer.unref();
      this.pngWaiters.set(requestId, {
        document,
        uri: identity.uri,
        version: identity.version,
        generation: identity.generation,
        resolve,
        reject,
        timer,
      });
    });
  }

  private resolvePng(message: WebviewPngResultMessage): void {
    const waiter = this.pngWaiters.get(message.requestId);
    if (!waiter) return;
    clearTimeout(waiter.timer);
    this.pngWaiters.delete(message.requestId);
    if (waiter.document !== this.document
      || waiter.document.isClosed
      || waiter.uri !== message.uri
      || waiter.version !== message.version
      || waiter.generation !== message.generation
      || message.generation !== this.bindingGeneration) {
      waiter.reject(
        new Error("The Webview returned PNG data for another document."),
      );
      return;
    }
    waiter.resolve(message);
  }

  private rejectPngWaiters(message: string): void {
    const waiters = [...this.pngWaiters.values()];
    this.pngWaiters.clear();
    for (const waiter of waiters) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error(message));
    }
  }

  private async handleUserExport(
    requestIdValue: string,
    format: WaveformExportFormat,
    identity: WaveformDocumentIdentity,
  ): Promise<void> {
    const sourceDocument = this.document;
    if (!this.matchesCurrentDocument(identity, sourceDocument)) {
      this.logStaleDocumentMessage("export request", identity);
      return;
    }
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
      this.post(createHostExportStatusMessage(
        identity,
        requestIdValue,
        false,
        "Export cancelled. No file was created.",
      ));
      return;
    }
    if (!this.matchesCurrentDocument(identity, sourceDocument)) {
      this.post(createHostExportStatusMessage(
        identity,
        requestIdValue,
        false,
        "The waveform document changed. No file was written.",
      ));
      return;
    }
    const ok = await this.exportTo(
      format,
      destination,
      identity,
      false,
      sourceDocument,
    );
    this.post(createHostExportStatusMessage(
      identity,
      requestIdValue,
      ok,
      ok
        ? `Created ${path.basename(destination.fsPath)}.`
        : `Could not create ${path.basename(destination.fsPath)}.`,
    ));
  }

  private async revealDiagnostic(
    pointer: string,
    identity: WaveformDocumentIdentity,
  ): Promise<void> {
    if (!this.matchesCurrentDocument(identity)) {
      void vscode.window.showInformationMessage(
        "The source changed after this diagnostic was generated. Run preview again.",
      );
      return;
    }
    const document = this.document;
    const range = this.options.diagnostics.rangeForPointer(document, pointer);
    if (!this.matchesCurrentDocument(identity)) return;
    await vscode.window.showTextDocument(document, {
      preview: true,
      selection: range,
    });
  }

  private async generateSva(
    requestIdValue: string,
    identity: WaveformDocumentIdentity,
  ): Promise<void> {
    const request = this.beginSvaRequest(
      requestIdValue,
      identity,
    );
    if (!request) return;
    if (!this.options.svaHandler) {
      this.postSvaResult(
        request,
        false,
        "SVA integration is not connected yet.",
      );
      return;
    }
    try {
      const analysis = this.options.diagnostics.analyze(request.document);
      const result = await this.options.svaHandler(
        request.document,
        analysis,
        {
          requestId: request.requestId,
          uri: request.uri,
          version: request.version,
          signal: request.signal,
        },
      );
      this.postSvaResult(
        request,
        result.ok,
        result.message,
        result.preview,
      );
    } catch (error) {
      this.postSvaResult(
        request,
        false,
        `SVA generation failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private beginSvaRequest(
    requestIdValue: string,
    identity: WaveformDocumentIdentity,
  ): ActiveSvaRequest | undefined {
    if (!this.matchesCurrentDocument(identity)) {
      return undefined;
    }
    this.cancelPendingSvaRequests(
      "SVA generation was superseded by a newer request.",
    );
    const controller = new AbortController();
    const request: ActiveSvaRequest = {
      requestId: requestIdValue,
      uri: this.document.uri,
      version: this.document.version,
      generation: this.bindingGeneration,
      document: this.document,
      signal: controller.signal,
      controller,
    };
    this.activeSvaRequests.set(requestIdValue, request);
    this.lastSvaRequestId = requestIdValue;
    this.svaReport = undefined;
    return request;
  }

  private cancelPendingSvaRequests(message: string): void {
    if (this.activeSvaRequests.size === 0) return;
    const requests = [...this.activeSvaRequests.values()];
    this.activeSvaRequests.clear();
    this.lastSvaRequestId = undefined;
    this.svaReport = undefined;
    for (const request of requests) {
      request.controller.abort(message);
      this.postSvaTerminal(request, false, message);
    }
  }

  private postSvaResult(
    request: ActiveSvaRequest,
    ok: boolean,
    message: string,
    preview?: string,
  ): void {
    if (this.disposed || this.activeSvaRequests.get(request.requestId) !== request) {
      return;
    }
    this.activeSvaRequests.delete(request.requestId);
    if (!this.isCurrentSvaRequest(request)) {
      if (this.lastSvaRequestId === request.requestId) {
        this.lastSvaRequestId = undefined;
        this.svaReport = undefined;
      }
      this.postSvaTerminal(
        request,
        false,
        "SVA generation finished after its source changed and was not published.",
      );
      return;
    }
    this.svaReport = {
      requestId: request.requestId,
      uri: request.uri.toString(),
      version: request.version,
      ok,
      message,
      ...(preview === undefined ? {} : { preview }),
      completedAt: Date.now(),
    };
    this.postSvaTerminal(request, ok, message, preview);
  }

  private isCurrentSvaRequest(request: ActiveSvaRequest): boolean {
    return !request.signal.aborted
      && this.document === request.document
      && this.document.uri.toString() === request.uri.toString()
      && this.document.version === request.version
      && this.lastSvaRequestId === request.requestId
      && request.generation === this.bindingGeneration;
  }

  private postSvaTerminal(
    request: ActiveSvaRequest,
    ok: boolean,
    message: string,
    preview?: string,
  ): void {
    this.post({
      type: "sva-result",
      requestId: request.requestId,
      uri: request.uri.toString(),
      version: request.version,
      generation: request.generation,
      ok,
      message,
      preview,
    });
  }

}

function matchesRenderRequest(
  left: RenderRequest,
  right: RenderRequest,
): boolean {
  return left.generation === right.generation
    && left.document === right.document
    && left.uri === right.uri
    && left.version === right.version
    && left.colorTheme === right.colorTheme
    && left.skin === right.skin
    && left.live === right.live;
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
