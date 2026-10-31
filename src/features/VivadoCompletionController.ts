import { randomBytes } from "node:crypto";
import * as vscode from "vscode";

import {
  completeVivado,
  createHelpDocumentModel,
  detectVivadoContext,
  helpForCommand,
  hoverVivado,
  loadVivadoCatalog,
  loadVivadoHelpDocuments,
  renderVivadoHelpHtml,
  selectHelpLanguage,
  type VivadoCommand,
  type VivadoHelpDocuments,
  type VivadoHelpLanguage,
  type VivadoHelpLanguagePreference,
  type VivadoLanguage,
  type VivadoVersion,
  type VivadoVersionCatalog,
} from "../vivado";

export const VIVADO_COMMAND_IDS = {
  showHelp: "hdlToolkit.showVivadoHelp",
  goBack: "hdlToolkit.vivadoHelp.goBack",
  goForward: "hdlToolkit.vivadoHelp.goForward",
  toggleLanguage: "hdlToolkit.vivadoHelp.toggleLanguage",
} as const;

export const VIVADO_HELP_VIEW_ID = "hdlToolkit.vivadoHelpView";
export const VIVADO_HELP_VIEW_FOCUS_COMMAND =
  "hdlToolkit.vivadoHelpView.focus";

export const VIVADO_CONFIGURATION_KEYS = {
  enabled: "hdlToolkit.vivado.enabled",
  language: "hdlToolkit.vivado.language",
  version: "hdlToolkit.vivado.version",
  autoOpen: "hdlToolkit.vivado.help.autoOpen",
} as const;

export const VIVADO_COMMAND_CONTRIBUTIONS = [
  {
    id: VIVADO_COMMAND_IDS.showHelp,
    title: "Show Vivado Help",
    category: "one-verilog",
    icon: "$(book)",
  },
  {
    id: VIVADO_COMMAND_IDS.goBack,
    title: "Vivado Help: Back",
    category: "one-verilog",
    icon: "$(arrow-left)",
  },
  {
    id: VIVADO_COMMAND_IDS.goForward,
    title: "Vivado Help: Forward",
    category: "one-verilog",
    icon: "$(arrow-right)",
  },
  {
    id: VIVADO_COMMAND_IDS.toggleLanguage,
    title: "Vivado Help: Toggle English / Chinese Source",
    category: "one-verilog",
    icon: "$(globe)",
  },
] as const;

export const VIVADO_CONFIGURATION_CONTRIBUTIONS = [
  {
    key: VIVADO_CONFIGURATION_KEYS.enabled,
    type: "boolean",
    default: true,
    scope: "resource",
    description:
      "Enable offline Vivado command, option, hover, and help support for Tcl, XDC, and SDC documents.",
  },
  {
    key: VIVADO_CONFIGURATION_KEYS.language,
    type: "string",
    enum: ["auto", "en", "zh-cn"],
    default: "auto",
    scope: "window",
    description:
      "Help source language. Chinese is shown only when a hash-valid upstream Chinese help source exists.",
  },
  {
    key: VIVADO_CONFIGURATION_KEYS.version,
    type: "string",
    enum: ["2024.2"],
    default: "2024.2",
    scope: "window",
    description:
      "Offline Vivado command-data baseline. The bundled data identifies 2024.2 and is not a claim about the locally installed Vivado version.",
  },
  {
    key: VIVADO_CONFIGURATION_KEYS.autoOpen,
    type: "string",
    enum: ["onCompletion", "always", "never"],
    default: "onCompletion",
    scope: "window",
    description:
      "Open the bottom help panel after command completion, whenever the cursor enters a recognized command, or only on explicit commands.",
  },
] as const;

export interface VivadoCompletionControllerOptions {
  readonly extensionUri: vscode.Uri;
  readonly log?: (message: string) => void;
  readonly settings?: VivadoCompletionSettingsReader;
}

export interface VivadoCompletionSettingsReader {
  readonly enabled: (resource?: vscode.Uri) => boolean;
  readonly language: (
    resource?: vscode.Uri,
  ) => VivadoHelpLanguagePreference;
  readonly version: () => VivadoVersion;
  readonly autoOpen: (resource?: vscode.Uri) => AutoOpenMode;
}

export interface VivadoCompletionCommandHandlers {
  readonly showHelp: (
    commandName?: string,
    preserveEditorFocus?: boolean,
  ) => Promise<void>;
  readonly goBack: () => Promise<void>;
  readonly goForward: () => Promise<void>;
  readonly toggleLanguage: () => Promise<void>;
}

export interface VivadoHelpSnapshot {
  readonly commandName?: string;
  readonly language?: VivadoHelpLanguage;
  readonly html: string;
  readonly canGoBack: boolean;
  readonly canGoForward: boolean;
}

interface HelpHistory {
  readonly commands: readonly string[];
  readonly index: number;
}

export type AutoOpenMode = "onCompletion" | "always" | "never";

function isVivadoLanguage(value: string): value is VivadoLanguage {
  return value === "tcl" || value === "xdc" || value === "sdc";
}

function isHelpPreference(value: unknown): value is VivadoHelpLanguagePreference {
  return value === "auto" || value === "en" || value === "zh-cn";
}

function isAutoOpenMode(value: unknown): value is AutoOpenMode {
  return value === "onCompletion" || value === "always" || value === "never";
}

function historyNavigation(
  history: HelpHistory,
  commandName: string,
): HelpHistory {
  if (history.commands[history.index] === commandName) return history;
  const commands = [
    ...history.commands.slice(0, history.index + 1),
    commandName,
  ];
  return { commands, index: commands.length - 1 };
}

function moveHistory(
  history: HelpHistory,
  delta: -1 | 1,
): HelpHistory {
  const index = Math.max(
    0,
    Math.min(history.commands.length - 1, history.index + delta),
  );
  return index === history.index ? history : { ...history, index };
}

function currentHistoryCommand(history: HelpHistory): string | undefined {
  return history.commands[history.index];
}

function escapeMarkdown(value: string): string {
  return value.replace(/[\\`*_{}[\]()<>#+.!|~-]/g, "\\$&");
}

function settingsScope(
  resource?: vscode.Uri,
): vscode.Uri | undefined {
  return resource ?? vscode.window.activeTextEditor?.document.uri
    ?? vscode.workspace.workspaceFolders?.[0]?.uri
    ?? vscode.workspace.workspaceFile;
}

export class VivadoCompletionController implements vscode.Disposable {
  private readonly subscriptions: vscode.Disposable[] = [];
  private readonly helpDocuments = new Map<
    VivadoHelpLanguage,
    VivadoHelpDocuments
  >();
  private catalog?: VivadoVersionCatalog;
  private catalogLoad?: Promise<VivadoVersionCatalog>;
  private history: HelpHistory = { commands: [], index: -1 };
  private helpView?: vscode.WebviewView;
  private helpViewSubscriptions: vscode.Disposable[] = [];
  private languageOverride?: VivadoHelpLanguage;
  private selectionTimer?: ReturnType<typeof setTimeout>;
  private latestHtml = "";
  private registered = false;
  private disposed = false;

  public constructor(
    private readonly options: VivadoCompletionControllerOptions,
  ) {}

  public register(): void {
    if (this.registered || this.disposed) return;
    this.registered = true;
    const handlers = this.commandHandlers();

    this.subscriptions.push(
      vscode.commands.registerCommand(
        VIVADO_COMMAND_IDS.showHelp,
        handlers.showHelp,
      ),
      vscode.commands.registerCommand(
        VIVADO_COMMAND_IDS.goBack,
        handlers.goBack,
      ),
      vscode.commands.registerCommand(
        VIVADO_COMMAND_IDS.goForward,
        handlers.goForward,
      ),
      vscode.commands.registerCommand(
        VIVADO_COMMAND_IDS.toggleLanguage,
        handlers.toggleLanguage,
      ),
      vscode.languages.registerCompletionItemProvider(
        ["tcl", "xdc", "sdc"],
        {
          provideCompletionItems: (document, position, token) =>
            this.provideCompletionItems(document, position, token),
        },
        "-",
        " ",
      ),
      vscode.languages.registerHoverProvider(
        ["tcl", "xdc", "sdc"],
        {
          provideHover: (document, position, token) =>
            this.provideHover(document, position, token),
        },
      ),
      vscode.window.registerWebviewViewProvider(
        VIVADO_HELP_VIEW_ID,
        {
          resolveWebviewView: (view) => this.resolveHelpView(view),
        },
        { webviewOptions: { retainContextWhenHidden: true } },
      ),
      vscode.workspace.onDidChangeConfiguration((event) =>
        this.handleConfigurationChange(event)),
      vscode.window.onDidChangeTextEditorSelection((event) =>
        this.handleSelectionChange(event)),
      vscode.window.onDidChangeActiveTextEditor(() =>
        this.handleSelectionChange(undefined)),
    );
  }

  public commandHandlers(): VivadoCompletionCommandHandlers {
    return {
      showHelp: async (commandName, preserveEditorFocus = false) =>
        this.showHelp(commandName, preserveEditorFocus),
      goBack: async () => this.navigateHistory(-1),
      goForward: async () => this.navigateHistory(1),
      toggleLanguage: async () => this.toggleLanguage(),
    };
  }

  public async showHelp(
    commandName?: string,
    preserveEditorFocus = false,
  ): Promise<void> {
    this.assertActive();
    if (!this.enabled(settingsScope())) {
      await this.showDisabledHelp(preserveEditorFocus);
      return;
    }
    const resolved = commandName ?? this.commandAtActiveCursor();
    if (!resolved) {
      await this.showEmptyHelp(preserveEditorFocus);
      return;
    }
    await this.navigateToCommand(resolved, true, preserveEditorFocus);
  }

  public async snapshotHelp(): Promise<VivadoHelpSnapshot | undefined> {
    this.assertActive();
    const commandName = currentHistoryCommand(this.history);
    if (!commandName) return undefined;
    const catalog = await this.getCatalog();
    const command = catalog.commands.find((candidate) =>
      candidate.name === commandName);
    if (!command || !this.latestHtml) return undefined;
    const language = selectHelpLanguage(
      this.helpPreference(settingsScope()),
      vscode.env.language,
      command,
    );
    return {
      commandName,
      language: this.languageOverride ?? language,
      html: this.latestHtml,
      canGoBack: this.history.index > 0,
      canGoForward: this.history.index < this.history.commands.length - 1,
    };
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.selectionTimer) clearTimeout(this.selectionTimer);
    this.selectionTimer = undefined;
    for (const subscription of this.helpViewSubscriptions.reverse()) {
      subscription.dispose();
    }
    this.helpViewSubscriptions = [];
    for (const subscription of this.subscriptions.reverse()) {
      subscription.dispose();
    }
    this.subscriptions.length = 0;
    this.helpDocuments.clear();
    this.catalog = undefined;
    this.catalogLoad = undefined;
    this.helpView = undefined;
  }

  private assertActive(): void {
    if (this.disposed) throw new Error("Vivado completion controller is disposed.");
  }

  private configuration(resource?: vscode.Uri): vscode.WorkspaceConfiguration {
    return vscode.workspace.getConfiguration("hdlToolkit", resource);
  }

  private enabled(resource?: vscode.Uri): boolean {
    if (this.options.settings) {
      return this.options.settings.enabled(resource);
    }
    return this.configuration(resource).get<boolean>("vivado.enabled", true);
  }

  private helpPreference(resource?: vscode.Uri): VivadoHelpLanguagePreference {
    if (this.options.settings) {
      return this.options.settings.language(resource);
    }
    const value = this.configuration(resource)
      .get<string>("vivado.language", "auto");
    return isHelpPreference(value) ? value : "auto";
  }

  private autoOpen(resource?: vscode.Uri): AutoOpenMode {
    if (this.options.settings) {
      return this.options.settings.autoOpen(resource);
    }
    const value = this.configuration(resource)
      .get<string>("vivado.help.autoOpen", "onCompletion");
    return isAutoOpenMode(value) ? value : "onCompletion";
  }

  private selectedVersion(): VivadoVersion {
    if (this.options.settings) {
      return this.options.settings.version();
    }
    const value = this.configuration(settingsScope())
      .get<string>("vivado.version", "2024.2");
    if (value !== "2024.2") {
      throw new Error(
        `Unsupported Vivado data version "${value}". Only the bundled 2024.2 data is available.`,
      );
    }
    return value;
  }

  private async getCatalog(): Promise<VivadoVersionCatalog> {
    const version = this.selectedVersion();
    if (this.catalog?.version === version) return this.catalog;
    if (!this.catalogLoad) {
      this.catalogLoad = loadVivadoCatalog(
        this.options.extensionUri.fsPath,
        version,
      ).then((catalog) => {
        this.catalog = catalog;
        return catalog;
      }).finally(() => {
        this.catalogLoad = undefined;
      });
    }
    return await this.catalogLoad;
  }

  private async getHelpDocuments(
    language: VivadoHelpLanguage,
  ): Promise<VivadoHelpDocuments> {
    const version = this.selectedVersion();
    const existing = this.helpDocuments.get(language);
    if (existing) return existing;
    const documents = await loadVivadoHelpDocuments(
      this.options.extensionUri.fsPath,
      version,
      language,
    );
    this.helpDocuments.set(language, documents);
    return documents;
  }

  private async provideCompletionItems(
    document: vscode.TextDocument,
    position: vscode.Position,
    token: vscode.CancellationToken,
  ): Promise<vscode.CompletionItem[]> {
    if (!this.enabled(document.uri) || !isVivadoLanguage(document.languageId)) {
      return [];
    }
    const catalog = await this.getCatalog();
    if (token.isCancellationRequested) return [];
    const request = {
      text: document.getText(),
      offset: document.offsetAt(position),
      language: document.languageId,
    };
    const completions = completeVivado(request, catalog);
    if (token.isCancellationRequested) return [];
    return completions.map((completion) => {
      const item = new vscode.CompletionItem(
        completion.label,
        completion.kind === "command"
          ? vscode.CompletionItemKind.Function
          : vscode.CompletionItemKind.Property,
      );
      item.insertText = completion.insertText;
      item.detail = completion.detail;
      item.documentation = completion.documentation;
      item.range = new vscode.Range(
        document.positionAt(completion.replacement.start),
        document.positionAt(completion.replacement.end),
      );
    if (this.autoOpen(document.uri) !== "never") {
      item.command = {
        command: VIVADO_COMMAND_IDS.showHelp,
        title: "Show Vivado Help",
        arguments: [completion.commandName, true],
      };
    }
      return item;
    });
  }

  private async provideHover(
    document: vscode.TextDocument,
    position: vscode.Position,
    token: vscode.CancellationToken,
  ): Promise<vscode.Hover | undefined> {
    if (!this.enabled(document.uri) || !isVivadoLanguage(document.languageId)) {
      return undefined;
    }
    const catalog = await this.getCatalog();
    if (token.isCancellationRequested) return undefined;
    const hover = hoverVivado({
      text: document.getText(),
      offset: document.offsetAt(position),
      language: document.languageId,
    }, catalog);
    if (!hover) return undefined;
    const markdown = new vscode.MarkdownString();
    markdown.appendMarkdown(
      `**${escapeMarkdown(hover.title)}** · Vivado ${hover.version}\n\n`,
    );
    markdown.appendText(hover.description);
    markdown.appendMarkdown(
      `\n\n[Show source help](command:${VIVADO_COMMAND_IDS.showHelp}?${encodeURIComponent(JSON.stringify([hover.commandName]))})`,
    );
    markdown.isTrusted = { enabledCommands: [VIVADO_COMMAND_IDS.showHelp] };
    markdown.supportThemeIcons = true;
    return new vscode.Hover(
      markdown,
      new vscode.Range(
        document.positionAt(hover.span.start),
        document.positionAt(hover.span.end),
      ),
    );
  }

  private commandAtActiveCursor(): string | undefined {
    const editor = vscode.window.activeTextEditor;
    if (!editor || !isVivadoLanguage(editor.document.languageId)) {
      return undefined;
    }
    const context = detectVivadoContext(
      editor.document.getText(),
      editor.document.offsetAt(editor.selection.active),
      editor.document.languageId,
    );
    return context.command?.words[0]?.value;
  }

  private handleSelectionChange(
    event: vscode.TextEditorSelectionChangeEvent | undefined,
  ): void {
    const editor = event?.textEditor ?? vscode.window.activeTextEditor;
    if (
      !editor
      || !isVivadoLanguage(editor.document.languageId)
      || !this.enabled(editor.document.uri)
      || this.autoOpen(editor.document.uri) !== "always"
    ) {
      return;
    }
    if (this.selectionTimer) clearTimeout(this.selectionTimer);
    this.selectionTimer = setTimeout(() => {
      this.selectionTimer = undefined;
      const command = this.commandAtActiveCursor();
      if (command) {
        void this.navigateToCommand(command, true, true).catch((error) =>
          this.logError("Unable to update Vivado help for the current cursor.", error));
      }
    }, 150);
  }

  private handleConfigurationChange(
    event: vscode.ConfigurationChangeEvent,
  ): void {
    if (event.affectsConfiguration(VIVADO_CONFIGURATION_KEYS.version)) {
      this.catalog = undefined;
      this.catalogLoad = undefined;
      this.helpDocuments.clear();
    }
    if (
      event.affectsConfiguration(VIVADO_CONFIGURATION_KEYS.language)
      || event.affectsConfiguration(VIVADO_CONFIGURATION_KEYS.version)
      || event.affectsConfiguration(VIVADO_CONFIGURATION_KEYS.enabled)
    ) {
      this.languageOverride = undefined;
      void this.renderHelp().catch((error) =>
        this.logError("Unable to refresh the Vivado help panel.", error));
    }
  }

  private async navigateHistory(delta: -1 | 1): Promise<void> {
    this.assertActive();
    const next = moveHistory(this.history, delta);
    if (next === this.history) return;
    this.history = next;
    await this.renderHelp();
  }

  private async toggleLanguage(): Promise<void> {
    this.assertActive();
    const commandName = currentHistoryCommand(this.history);
    if (!commandName) return;
    const catalog = await this.getCatalog();
    const command = catalog.commands.find((candidate) =>
      candidate.name === commandName);
    if (!command?.translationLanguages.includes("zh-cn")) return;
    const current = await this.effectiveHelpLanguage(command);
    this.languageOverride = current === "zh-cn" ? "en" : "zh-cn";
    await this.renderHelp();
  }

  private async navigateToCommand(
    commandName: string,
    reveal: boolean,
    preserveEditorFocus: boolean,
  ): Promise<void> {
    this.assertActive();
    const catalog = await this.getCatalog();
    if (!catalog.commands.some((command) => command.name === commandName)) {
      void vscode.window.showWarningMessage(
        `Vivado 2024.2 has no bundled command named "${commandName}".`,
      );
      return;
    }
    this.history = historyNavigation(this.history, commandName);
    this.latestHtml = "";
    await this.renderHelp();
    if (reveal) {
      await this.revealHelpView(preserveEditorFocus);
    }
  }

  private async showEmptyHelp(preserveEditorFocus: boolean): Promise<void> {
    this.latestHtml = "";
    await this.renderHelp();
    await this.revealHelpView(preserveEditorFocus);
  }

  private async showDisabledHelp(preserveEditorFocus: boolean): Promise<void> {
    const model = createHelpDocumentModel({
      language: "en",
      knownCommands: new Set<string>(),
      translationAvailable: false,
      canGoBack: this.history.index > 0,
      canGoForward: this.history.index < this.history.commands.length - 1,
    });
    this.latestHtml = renderVivadoHelpHtml(
      {
        ...model,
        emptyMessage:
          "Vivado completion and help are disabled by hdlToolkit.vivado.enabled.",
      },
      randomBytes(16).toString("hex"),
    );
    if (this.helpView) this.helpView.webview.html = this.latestHtml;
    await this.revealHelpView(preserveEditorFocus);
  }

  private async revealHelpView(preserveEditorFocus: boolean): Promise<void> {
    this.helpView?.show?.(preserveEditorFocus);
    try {
      await vscode.commands.executeCommand(VIVADO_HELP_VIEW_FOCUS_COMMAND);
    } catch (error) {
      this.options.log?.(
        `Vivado help view focus command is not registered: ${String(error)}`,
      );
    }
    if (preserveEditorFocus) {
      try {
        await vscode.commands.executeCommand(
          "workbench.action.focusActiveEditorGroup",
        );
      } catch (error) {
        this.options.log?.(
          `Unable to restore editor focus after opening Vivado help: ${String(error)}`,
        );
      }
    }
  }

  private async effectiveHelpLanguage(
    command: VivadoCommand,
  ): Promise<VivadoHelpLanguage> {
    return this.languageOverride ?? selectHelpLanguage(
      this.helpPreference(settingsScope()),
      vscode.env.language,
      command,
    );
  }

  private async renderHelp(): Promise<void> {
    if (!this.helpView) return;
    if (!this.enabled(settingsScope())) {
      const model = createHelpDocumentModel({
        language: "en",
        knownCommands: new Set<string>(),
        translationAvailable: false,
        canGoBack: this.history.index > 0,
        canGoForward: this.history.index < this.history.commands.length - 1,
      });
      this.helpView.webview.html = renderVivadoHelpHtml(
        {
          ...model,
          emptyMessage: "Vivado completion and help are disabled by hdlToolkit.vivado.enabled.",
        },
        randomBytes(16).toString("hex"),
      );
      return;
    }

    const commandName = currentHistoryCommand(this.history);
    if (!commandName) {
      const preference = this.helpPreference();
      const language = preference === "zh-cn"
        || (preference === "auto" && vscode.env.language.startsWith("zh"))
        ? "zh-cn"
        : "en";
      const model = createHelpDocumentModel({
        language,
        knownCommands: new Set<string>(),
        translationAvailable: false,
        canGoBack: this.history.index > 0,
        canGoForward: this.history.index < this.history.commands.length - 1,
      });
      this.latestHtml = renderVivadoHelpHtml(
        model,
        randomBytes(16).toString("hex"),
      );
      this.helpView.webview.html = this.latestHtml;
      return;
    }

    const catalog = await this.getCatalog();
    const command = catalog.commands.find((candidate) =>
      candidate.name === commandName);
    if (!command) {
      this.latestHtml = "";
      return;
    }
    const language = await this.effectiveHelpLanguage(command);
    let helpLanguage: VivadoHelpLanguage = language;
    let documents = await this.getHelpDocuments(helpLanguage);
    let entry = helpForCommand(
      command.name,
      catalog,
      documents,
      helpLanguage,
      vscode.env.language,
    );
    if (!entry && helpLanguage !== "en") {
      helpLanguage = "en";
      documents = await this.getHelpDocuments("en");
      entry = helpForCommand(
        command.name,
        catalog,
        documents,
        "en",
        vscode.env.language,
      );
    }
    if (!entry) {
      throw new Error(
        `The bundled Vivado 2024.2 help source for ${command.name} is missing.`,
      );
    }
    const model = createHelpDocumentModel({
      command,
      helpText: entry.text,
      language: helpLanguage,
      knownCommands: new Set(catalog.commands.map((candidate) =>
        candidate.name)),
      translationAvailable:
        command.translationLanguages.includes("zh-cn"),
      canGoBack: this.history.index > 0,
      canGoForward: this.history.index < this.history.commands.length - 1,
    });
    this.latestHtml = renderVivadoHelpHtml(
      model,
      randomBytes(16).toString("hex"),
    );
    this.helpView.webview.html = this.latestHtml;
  }

  private resolveHelpView(view: vscode.WebviewView): void {
    for (const subscription of this.helpViewSubscriptions) {
      subscription.dispose();
    }
    this.helpViewSubscriptions = [];
    this.helpView = view;
    view.webview.options = {
      enableScripts: true,
      localResourceRoots: [],
    };
    this.helpViewSubscriptions.push(
      view.webview.onDidReceiveMessage((message: unknown) => {
        if (typeof message !== "object" || message === null) return;
        const input = message as Record<string, unknown>;
        if (input.type === "back") {
          void this.navigateHistory(-1).catch((error) =>
            this.logError("Unable to navigate back in Vivado help.", error));
        } else if (input.type === "forward") {
          void this.navigateHistory(1).catch((error) =>
            this.logError("Unable to navigate forward in Vivado help.", error));
        } else if (input.type === "toggleLanguage") {
          void this.toggleLanguage().catch((error) =>
            this.logError("Unable to switch Vivado help language.", error));
        } else if (
          input.type === "navigate"
          && typeof input.command === "string"
        ) {
          void this.navigateToCommand(input.command, false, true).catch((error) =>
            this.logError("Unable to open the linked Vivado command.", error));
        }
      }),
      view.onDidDispose(() => {
        if (this.helpView === view) this.helpView = undefined;
      }),
    );
    void this.renderHelp().catch((error) =>
      this.logError("Unable to render the Vivado help panel.", error));
  }

  private logError(message: string, error: unknown): void {
    const detail = `${message} ${String(error)}`;
    this.options.log?.(detail);
    void vscode.window.showErrorMessage(message);
  }
}
