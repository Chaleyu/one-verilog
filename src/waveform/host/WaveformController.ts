import * as vscode from "vscode";
import {
  WaveformDiagnostics,
  type WaveformAnalysis,
} from "./WaveformDiagnostics";
import {
  WaveformPanel,
  type WaveformPanelReport,
  type WaveformSvaHandler,
  type WaveformTestActionOptions,
} from "./WaveformPanel";
import type {
  WaveformColorTheme,
  WaveformExportFormat,
  WaveformSkin,
} from "./protocol";
import { createWaveformWebviewHtml } from "./WebviewHtml";

export interface WaveformOpenOptions {
  readonly live?: boolean;
  readonly skin?: WaveformSkin;
}

export interface WaveformHostApi {
  readonly open: (
    resource?: vscode.Uri,
    options?: WaveformOpenOptions,
  ) => Promise<WaveformPanelReport | undefined>;
  readonly openEditor: (
    resource?: vscode.Uri,
    options?: WaveformOpenOptions,
  ) => Promise<WaveformPanelReport | undefined>;
  readonly toggleLive: (
    resource?: vscode.Uri,
  ) => Promise<WaveformPanelReport | undefined>;
  readonly close: (resource?: vscode.Uri) => void;
  readonly reports: () => readonly WaveformPanelReport[];
  readonly diagnostics: (resource?: vscode.Uri) => readonly vscode.Diagnostic[];
  readonly setOptions: (
    resource: vscode.Uri,
    skin: WaveformSkin,
  ) => Promise<WaveformPanelReport | undefined>;
  readonly export: (
    resource: vscode.Uri,
    format: WaveformExportFormat,
    destination: vscode.Uri,
  ) => Promise<boolean>;
  readonly simulateAction: (
    resource: vscode.Uri,
    action:
      | "copy-image"
      | "export-png"
      | "export-svg"
      | "generate-sva"
      | "reveal"
      | "host-sva-request",
    options?: WaveformTestActionOptions,
  ) => Promise<void>;
}

interface LiveTimer {
  readonly timer: NodeJS.Timeout;
  readonly version: number;
}

export class WaveformController implements vscode.Disposable {
  private readonly diagnostics: WaveformDiagnostics;
  private readonly panels = new Map<string, WaveformPanel>();
  private bottomSession: WaveformPanel | undefined;
  private bottomView: vscode.WebviewView | undefined;
  private bottomDocumentUri: string | undefined;
  private readonly subscriptions: vscode.Disposable[] = [];
  private readonly liveTimers = new Map<string, LiveTimer>();
  private disposed = false;

  public constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly log: (message: string) => void,
    private readonly svaHandler?: WaveformSvaHandler,
  ) {
    this.diagnostics = new WaveformDiagnostics(log);
    this.registerCommands();
    this.registerSerializer();
    this.registerViewProvider();
    this.subscriptions.push(
      vscode.workspace.onDidChangeTextDocument((event) => {
        if (!this.diagnostics.isJwaveDocument(event.document)) return;
        for (const panel of this.sessionsFor(event.document.uri)) {
          if (panel.isBoundTo(event.document)) {
            panel.sourceVersionChanged(event.document);
          } else if (!event.document.isClosed) {
            void this.rebindPanel(
              panel,
              event.document,
              "source change",
            );
          }
        }
        this.scheduleLive(event.document);
      }),
      vscode.workspace.onDidOpenTextDocument((document) => {
        if (!this.diagnostics.isJwaveDocument(document)) return;
        this.diagnostics.analyze(document);
        void this.rebindPanels(document, "document open");
      }),
      vscode.workspace.onDidCloseTextDocument((document) => {
        this.handleClosedDocument(document);
      }),
      vscode.window.onDidChangeActiveTextEditor((editor) => {
        const document = editor?.document;
        if (!document
          || document.isClosed
          || !this.diagnostics.isJwaveDocument(document)) {
          return;
        }
        this.bottomDocumentUri = document.uri.toString();
        const session = this.bottomSession;
        if (!session) {
          this.diagnostics.analyze(document);
          return;
        }
        if (session.isBoundTo(document)) {
          this.diagnostics.analyze(document);
          return;
        }
        this.diagnostics.analyze(document);
        void this.rebindPanel(session, document, "active editor change");
      }),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (!event.affectsConfiguration("hdlToolkit.waveform.skin")
          && !event.affectsConfiguration("hdlToolkit.waveform.livePreviewDelayMs")) {
          return;
        }
        for (const panel of this.allSessions()) {
          const options = this.configuredOptions(panel.uri);
          void panel.setOptions(options.skin).catch((error: unknown) => {
            this.log(`Waveform option update failed: ${String(error)}`);
          });
        }
      }),
      vscode.window.onDidChangeActiveColorTheme((theme) => {
        const colorTheme = colorThemeFromKind(theme.kind);
        for (const panel of this.allSessions()) {
          void panel.setColorTheme(colorTheme).catch((error: unknown) => {
            this.log(`Waveform theme refresh failed: ${String(error)}`);
          });
        }
      }),
    );
  }

  public async open(
    resource?: vscode.Uri,
    options: WaveformOpenOptions = {},
  ): Promise<WaveformPanelReport | undefined> {
    const document = await this.documentFor(resource);
    if (!document) return undefined;
    this.bottomDocumentUri = document.uri.toString();
    if (this.bottomSession) {
      const session = this.bottomSession;
      await session.reveal();
      try {
        await session.rebind(document);
      } catch (error) {
        this.log(
          `Waveform hidden rebind deferred until the visible preview can retry: ${String(error)}`,
        );
      }
      if (options.live !== undefined) {
        session.setLive(options.live);
      }
      if (options.skin !== undefined) {
        await session.setOptions(options.skin);
      }
      await session.ensureRendered();
      return session.report();
    }
    await vscode.commands.executeCommand("hdlToolkit.waveformView.focus");
    const session = await this.waitForBottomSession(document);
    if (!session) return undefined;
    await session.reveal();
    if (options.live !== undefined) {
      session.setLive(options.live);
    }
    if (options.skin !== undefined) {
      await session.setOptions(options.skin);
    }
    await session.ensureRendered();
    return session.report();
  }

  public async openEditor(
    resource?: vscode.Uri,
    options: WaveformOpenOptions = {},
  ): Promise<WaveformPanelReport | undefined> {
    const document = await this.documentFor(resource);
    if (!document) return undefined;
    const key = document.uri.toString();
    const existing = this.panels.get(key);
    if (existing) {
      await existing.rebind(document);
      if (options.live !== undefined) {
        existing.setLive(options.live);
      }
      if (options.skin !== undefined) {
        await existing.setOptions(options.skin);
      }
      await existing.ensureRendered();
      await existing.reveal();
      return existing.report();
    }

    const configured = this.configuredOptions(document.uri);
    const panel = WaveformPanel.create(document, {
      extensionUri: this.context.extensionUri,
      diagnostics: this.diagnostics,
      log: this.log,
      testMode: this.context.extensionMode === vscode.ExtensionMode.Test,
      svaHandler: this.svaHandler,
      initialColorTheme: colorThemeFromKind(vscode.window.activeColorTheme.kind),
      initialSkin: options.skin ?? configured.skin,
      initialLive: options.live ?? false,
      onLiveChanged: () => {
        this.log(`${document.uri.toString()}: live waveform preview ${panel.live ? "enabled" : "disabled"}.`);
      },
      onDisposed: (disposedPanel) => {
        if (this.panels.get(key) === disposedPanel) this.panels.delete(key);
        const timer = this.liveTimers.get(key);
        if (timer) clearTimeout(timer.timer);
        this.liveTimers.delete(key);
      },
    });
    this.panels.set(key, panel);
    await panel.renderNow();
    return panel.report();
  }

  public async toggleLive(
    resource?: vscode.Uri,
  ): Promise<WaveformPanelReport | undefined> {
    const document = await this.documentFor(resource);
    if (!document) return undefined;
    const panel = this.sessionFor(document.uri);
    if (!panel) return await this.open(document.uri, { live: true });
    await panel.rebind(document);
    panel.toggleLive();
    await panel.renderNow();
    return panel.report();
  }

  public close(resource?: vscode.Uri): void {
    const uri = resource ?? vscode.window.activeTextEditor?.document.uri;
    if (!uri) return;
    const explicit = this.panels.get(uri.toString());
    if (explicit) {
      explicit.close();
      return;
    }
    if (this.bottomSession?.uri.toString() === uri.toString()) {
      void vscode.commands.executeCommand("workbench.action.closePanel");
    }
  }

  public reports(): readonly WaveformPanelReport[] {
    return this.allSessions().map((panel) => panel.report());
  }

  public diagnosticsFor(resource?: vscode.Uri): readonly vscode.Diagnostic[] {
    const uri = resource ?? vscode.window.activeTextEditor?.document.uri;
    const analysis = uri ? this.diagnostics.current(uri) : undefined;
    if (!analysis) return [];
    const document = vscode.workspace.textDocuments.find((candidate) =>
      candidate.uri.toString() === uri!.toString());
    if (!document || document.version !== analysis.version) return [];
    return analysis.result.diagnostics.map((item) => {
      const range = this.diagnostics.rangeForPointer(document, item.pointer);
      const diagnostic = new vscode.Diagnostic(
        range,
        item.message,
        item.severity === "error"
          ? vscode.DiagnosticSeverity.Error
          : item.severity === "warning"
            ? vscode.DiagnosticSeverity.Warning
            : vscode.DiagnosticSeverity.Information,
      );
      diagnostic.source = "one-verilog JWave";
      diagnostic.code = item.code;
      return diagnostic;
    });
  }

  public analysis(resource?: vscode.Uri): WaveformAnalysis | undefined {
    const uri = resource ?? vscode.window.activeTextEditor?.document.uri;
    return uri ? this.diagnostics.current(uri) : undefined;
  }

  public async setOptions(
    resource: vscode.Uri,
    skin: WaveformSkin,
  ): Promise<WaveformPanelReport | undefined> {
    const document = await this.documentFor(resource);
    if (!document) return undefined;
    const panel = this.sessionFor(resource);
    if (!panel) return undefined;
    await panel.rebind(document);
    await panel.setOptions(skin);
    return panel.report();
  }

  public async export(
    resource: vscode.Uri,
    format: WaveformExportFormat,
    destination: vscode.Uri,
  ): Promise<boolean> {
    const document = await this.documentFor(resource);
    if (!document) return false;
    let panel = this.sessionFor(resource);
    if (panel) await panel.rebind(document);
    panel = panel
      ?? await this.open(resource).then(() => this.sessionFor(resource));
    return panel ? await panel.exportTo(format, destination) : false;
  }

  public async simulateAction(
    resource: vscode.Uri,
    action:
      | "copy-image"
      | "export-png"
      | "export-svg"
      | "generate-sva"
      | "reveal"
      | "host-sva-request",
    options: WaveformTestActionOptions = {},
  ): Promise<void> {
    const document = await this.documentFor(resource);
    if (!document) throw new Error("The waveform source could not be opened.");
    const panel = this.sessionFor(resource);
    if (!panel) throw new Error("The waveform panel is not open.");
    await panel.rebind(document);
    await panel.simulateAction(action, options);
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const timer of this.liveTimers.values()) clearTimeout(timer.timer);
    this.liveTimers.clear();
    for (const panel of [...this.panels.values()]) {
      panel.close();
      panel.dispose();
    }
    this.panels.clear();
    this.bottomSession?.dispose();
    this.bottomSession = undefined;
    this.bottomView = undefined;
    this.diagnostics.dispose();
    for (const subscription of this.subscriptions.reverse()) {
      subscription.dispose();
    }
  }

  private registerCommands(): void {
    this.subscriptions.push(
      vscode.commands.registerCommand(
        "hdlToolkit.openWaveformPreview",
        () => this.open(),
      ),
      vscode.commands.registerCommand(
        "hdlToolkit.openWaveformPreviewInEditor",
        () => this.openEditor(),
      ),
      vscode.commands.registerCommand(
        "hdlToolkit.toggleWaveformLivePreview",
        () => this.toggleLive(),
      ),
    );
  }

  private registerSerializer(): void {
    this.subscriptions.push(
      vscode.window.registerWebviewPanelSerializer(
        "hdlToolkit.waveformPanel",
        {
          deserializeWebviewPanel: async (panel, state: unknown) => {
            if (!isRecord(state) || typeof state.uri !== "string") {
              panel.dispose();
              return;
            }
            let uri: vscode.Uri;
            try {
              uri = vscode.Uri.parse(state.uri, true);
            } catch {
              panel.dispose();
              return;
            }
            const document = await vscode.workspace.openTextDocument(uri);
            if (!this.diagnostics.isJwaveDocument(document)) {
              panel.dispose();
              return;
            }
            const key = uri.toString();
            const existing = this.panels.get(key);
            if (existing) {
              panel.dispose();
              await existing.rebind(document);
              await existing.reveal();
              return;
            }
            const configured = this.configuredOptions(uri);
            const restored = WaveformPanel.restore(document, panel, {
              extensionUri: this.context.extensionUri,
              diagnostics: this.diagnostics,
              log: this.log,
              testMode: this.context.extensionMode === vscode.ExtensionMode.Test,
              svaHandler: this.svaHandler,
              initialColorTheme: colorThemeFromKind(vscode.window.activeColorTheme.kind),
              initialSkin: configured.skin,
              initialLive: false,
              onDisposed: (disposedPanel) => {
                if (this.panels.get(key) === disposedPanel) this.panels.delete(key);
              },
            });
            this.panels.set(key, restored);
            await restored.renderNow();
          },
        },
      ),
    );
  }

  private registerViewProvider(): void {
    this.subscriptions.push(
      vscode.window.registerWebviewViewProvider(
        "hdlToolkit.waveformView",
        {
          resolveWebviewView: async (webviewView) => {
            this.bottomView = webviewView;
            webviewView.webview.options = {
              enableScripts: true,
              localResourceRoots: [
                vscode.Uri.joinPath(this.context.extensionUri, "dist", "waveform"),
              ],
            };
            const uri = this.bottomDocumentUri
              ? vscode.Uri.parse(this.bottomDocumentUri, true)
              : vscode.window.activeTextEditor
                && this.diagnostics.isJwaveDocument(
                  vscode.window.activeTextEditor.document,
                )
                ? vscode.window.activeTextEditor.document.uri
                : undefined;
            if (!uri) {
              webviewView.webview.html = createWaveformWebviewHtml(
                webviewView.webview,
                this.context.extensionUri,
              );
              return;
            }
            const document = await vscode.workspace.openTextDocument(uri);
            if (!this.diagnostics.isJwaveDocument(document)) {
              webviewView.webview.html = createWaveformWebviewHtml(
                webviewView.webview,
                this.context.extensionUri,
              );
              return;
            }
            this.bottomDocumentUri = uri.toString();
            const configured = this.configuredOptions(uri);
            const session = WaveformPanel.forView(document, webviewView, {
              extensionUri: this.context.extensionUri,
              diagnostics: this.diagnostics,
              log: this.log,
              testMode: this.context.extensionMode === vscode.ExtensionMode.Test,
              svaHandler: this.svaHandler,
              initialColorTheme: colorThemeFromKind(
                vscode.window.activeColorTheme.kind,
              ),
              initialSkin: configured.skin,
              initialLive: false,
              onDisposed: (disposed) => {
                if (this.bottomSession === disposed) this.bottomSession = undefined;
                if (this.bottomView === webviewView) this.bottomView = undefined;
              },
            });
            this.bottomSession = session;
            await session.renderNow();
          },
        },
        {
          webviewOptions: {
            retainContextWhenHidden: true,
          },
        },
      ),
    );
  }

  private async waitForBottomSession(
    document: vscode.TextDocument,
  ): Promise<WaveformPanel | undefined> {
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const session = this.bottomSession;
      if (session?.isBoundTo(document)) return session;
      await new Promise<void>((resolve) => setTimeout(resolve, 100));
    }
    this.log("Waveform bottom view did not resolve after focus.");
    return undefined;
  }

  private sessionFor(uri: vscode.Uri): WaveformPanel | undefined {
    const key = uri.toString();
    return this.bottomSession?.uri.toString() === key
      ? this.bottomSession
      : this.panels.get(key);
  }

  private sessionsFor(uri: vscode.Uri): readonly WaveformPanel[] {
    const key = uri.toString();
    return this.allSessions().filter((panel) =>
      panel.uri.toString() === key);
  }

  private allSessions(): readonly WaveformPanel[] {
    return [
      ...(this.bottomSession ? [this.bottomSession] : []),
      ...this.panels.values(),
    ];
  }

  private async documentFor(
    resource?: vscode.Uri,
  ): Promise<vscode.TextDocument | undefined> {
    const uri = resource ?? vscode.window.activeTextEditor?.document.uri;
    if (!uri) {
      void vscode.window.showWarningMessage(
        "Open a .jwave document before opening the waveform preview.",
      );
      return undefined;
    }
    const active = vscode.window.activeTextEditor?.document;
    let document = active?.uri.toString() === uri.toString() && !active.isClosed
      ? active
      : undefined;
    if (!document) {
      try {
        document = await vscode.workspace.openTextDocument(uri);
      } catch (error) {
        void vscode.window.showWarningMessage(
          `The document could not be opened: ${error instanceof Error ? error.message : String(error)}`,
        );
        return undefined;
      }
    }
    if (!this.diagnostics.isJwaveDocument(document)) {
      void vscode.window.showWarningMessage(
        "Waveform preview is available only for .jwave files.",
      );
      return undefined;
    }
    this.diagnostics.analyze(document);
    return document;
  }

  private async rebindPanels(
    document: vscode.TextDocument,
    reason: string,
  ): Promise<void> {
    await Promise.all(
      this.sessionsFor(document.uri)
        .map((panel) => this.rebindPanel(panel, document, reason)),
    );
  }

  private async rebindPanel(
    panel: WaveformPanel,
    document: vscode.TextDocument,
    reason: string,
  ): Promise<void> {
    try {
      await panel.rebind(document);
    } catch (error) {
      this.log(`Waveform ${reason} rebind failed: ${String(error)}`);
    }
  }

  private handleClosedDocument(document: vscode.TextDocument): void {
    if (!this.diagnostics.isJwaveDocument(document)) return;
    const current = this.currentOpenDocumentFor(document.uri);
    if (current && current !== document) {
      this.diagnostics.analyze(current);
      void this.rebindPanels(current, "new document after close");
      return;
    }
    for (const panel of this.sessionsFor(document.uri)) {
      panel.documentClosed(document);
    }
  }

  private currentOpenDocumentFor(
    uri: vscode.Uri,
  ): vscode.TextDocument | undefined {
    const key = uri.toString();
    const active = vscode.window.activeTextEditor?.document;
    if (active?.uri.toString() === key && !active.isClosed) return active;
    return [...vscode.workspace.textDocuments]
      .reverse()
      .find((document) =>
        document.uri.toString() === key && !document.isClosed);
  }

  private configuredOptions(uri: vscode.Uri): {
    readonly skin: WaveformSkin;
  } {
    const configuration = vscode.workspace.getConfiguration("hdlToolkit", uri);
    const skin = configuration.get<string>("waveform.skin", "auto");
    return {
      skin: skin === "narrow"
        || skin === "narrower"
        || skin === "narrowerer"
        ? skin
        : "auto",
    };
  }

  private scheduleLive(document: vscode.TextDocument): void {
    const key = document.uri.toString();
    const panel = this.sessionFor(document.uri);
    if (!panel?.live) return;
    if (!panel.isBoundTo(document)) {
      if (!document.isClosed) {
        void this.rebindPanel(panel, document, "live source change");
      }
      return;
    }
    if (!panel.isVisible()) return;
    const previous = this.liveTimers.get(key);
    if (previous) clearTimeout(previous.timer);
    const version = document.version;
    const delay = vscode.workspace
      .getConfiguration("hdlToolkit", document.uri)
      .get<number>("waveform.livePreviewDelayMs", 180);
    const timer = setTimeout(() => {
      this.liveTimers.delete(key);
      const current = vscode.workspace.textDocuments.find((candidate) =>
        candidate.uri.toString() === key && !candidate.isClosed);
      if (!current || current.version !== version || current !== document) return;
      this.diagnostics.analyze(current);
      if (!panel.isBoundTo(current)) {
        void this.rebindPanel(panel, current, "live timer");
        return;
      }
      void panel.documentChanged().catch((error: unknown) => {
        this.log(`Live waveform update failed: ${String(error)}`);
      });
    }, Math.max(0, delay));
    timer.unref();
    this.liveTimers.set(key, { timer, version });
  }

}

function colorThemeFromKind(kind: vscode.ColorThemeKind): WaveformColorTheme {
  switch (kind) {
    case vscode.ColorThemeKind.Light:
      return "light";
    case vscode.ColorThemeKind.HighContrast:
      return "high-contrast-dark";
    case vscode.ColorThemeKind.HighContrastLight:
      return "high-contrast-light";
    case vscode.ColorThemeKind.Dark:
    default:
      return "dark";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
