import * as path from "node:path";
import * as vscode from "vscode";

import type { ToolRunner } from "../core/ToolRunner";
import {
  PIN_CHECK_COMMAND_IDS,
  PinCheckHostError,
  PinCheckService,
  resolveVivadoExecutable,
  savePreparedBundle,
  type PinCheckPrepareHostResult,
  type PinCheckQueryHostResult,
  type PinCheckRunHostResult,
  type PinCheckSavePreparedResult,
  type PinCheckStaticHostResult,
  type VivadoExecutableResolution,
} from "../pincheck/host";
import { serializePinCheckReport } from "../pincheck/report";
import { PinCheckInputError } from "../pincheck/types";
import { PinCheckPreviewFileSystem } from "./PinCheckPreviewFileSystem";

const PIN_CHECK_PREVIEW_SCHEME = "one-verilog-pincheck-preview";

export interface PinCheckCommandInvocation {
  readonly configUri?: vscode.Uri;
  readonly outputParentUri?: vscode.Uri;
  readonly vivadoPath?: string;
  readonly rootKey?: string;
}

export interface PinCheckSaveInvocation {
  readonly previewUri?: vscode.Uri;
  readonly outputParentUri?: vscode.Uri;
}

export interface PinCheckPrepareCommandResult extends PinCheckPrepareHostResult {
  readonly previewUri: string;
}

export interface PinCheckControllerOptions {
  readonly extensionUri: vscode.Uri;
  readonly outputChannel: vscode.OutputChannel;
  readonly runner?: ToolRunner;
}

interface AbortBridge {
  readonly signal: AbortSignal;
  dispose(): void;
}

interface PreparedPreviewContext {
  readonly prepared: PinCheckPrepareHostResult;
  readonly content: string;
}

export class PinCheckController implements vscode.Disposable {
  private readonly service: PinCheckService;
  private readonly subscriptions: vscode.Disposable[] = [];
  private readonly preparedPreviews = new Map<string, PreparedPreviewContext>();
  private readonly previewDocuments = new PinCheckPreviewFileSystem();
  private nextPreview = 0;
  private disposed = false;

  public constructor(
    private readonly options: PinCheckControllerOptions,
    private readonly log: (message: string) => void,
  ) {
    this.service = new PinCheckService({
      resourcesRoot: path.join(
        options.extensionUri.fsPath,
        "resources",
        "pincheck",
        "tcl",
      ),
      ...(options.runner === undefined ? {} : { runner: options.runner }),
    });
    this.registerCommands();
    this.subscriptions.push(
      this.previewDocuments,
      vscode.workspace.registerFileSystemProvider(
        PIN_CHECK_PREVIEW_SCHEME,
        this.previewDocuments,
        { isReadonly: true, isCaseSensitive: true },
      ),
      vscode.workspace.onDidCloseTextDocument((document) => {
        if (document.uri.scheme !== PIN_CHECK_PREVIEW_SCHEME) return;
        this.preparedPreviews.delete(document.uri.toString());
        this.previewDocuments.discard(document.uri);
      }),
    );
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.service.dispose();
    for (const subscription of this.subscriptions.reverse()) {
      subscription.dispose();
    }
    this.subscriptions.length = 0;
    this.preparedPreviews.clear();
  }

  private registerCommands(): void {
    this.subscriptions.push(
      vscode.commands.registerCommand(
        PIN_CHECK_COMMAND_IDS.check,
        (
          invocation?: PinCheckCommandInvocation | vscode.Uri,
          token?: vscode.CancellationToken,
        ) => this.check(invocation, token),
      ),
      vscode.commands.registerCommand(
        PIN_CHECK_COMMAND_IDS.query,
        (
          invocation?: PinCheckCommandInvocation | vscode.Uri,
          token?: vscode.CancellationToken,
        ) => this.query(invocation, token),
      ),
      vscode.commands.registerCommand(
        PIN_CHECK_COMMAND_IDS.prepare,
        (
          invocation?: PinCheckCommandInvocation | vscode.Uri,
          token?: vscode.CancellationToken,
        ) => this.prepare(invocation, token),
      ),
      vscode.commands.registerCommand(
        PIN_CHECK_COMMAND_IDS.run,
        (
          invocation?: PinCheckCommandInvocation | vscode.Uri,
          token?: vscode.CancellationToken,
        ) => this.run(invocation, token),
      ),
      vscode.commands.registerCommand(
        PIN_CHECK_COMMAND_IDS.savePrepared,
        (invocation?: PinCheckSaveInvocation | vscode.Uri) =>
          this.savePrepared(invocation),
      ),
      vscode.commands.registerCommand(
        PIN_CHECK_COMMAND_IDS.stop,
        (invocation?: PinCheckCommandInvocation | string) =>
          this.stop(invocation),
      ),
    );
  }

  private async check(
    invocation?: PinCheckCommandInvocation | vscode.Uri,
    token?: vscode.CancellationToken,
  ): Promise<
    PinCheckStaticHostResult
    | { readonly state: "cancelled" }
    | { readonly state: "failed"; readonly error: string }
  > {
    const request = normalizeInvocation(invocation);
    const configUri = await this.selectConfig(request.configUri);
    if (!configUri) return { state: "cancelled" };
    const bridge = abortBridge(token);
    try {
      const result = await this.service.check(configUri.fsPath, {
        rootKey: request.rootKey ?? this.rootKey(configUri),
        signal: bridge.signal,
      });
      this.log(
        `Pin-check static result: ${result.result.report.status}; `
          + `${String(result.result.report.pin_count)} pins; no files written.`,
      );
      await this.showPreview(
        "# Pin-check result\n\n"
          + serializePinCheckReport(result.result.report, "markdown")
          + "\n\nThis command did not execute Vivado or write evidence files.\n",
        "markdown",
      );
      return result;
    } catch (error) {
      if (isPinCheckCancellation(error, bridge.signal)) {
        this.log("Pin-check static check cancelled.");
        return { state: "cancelled" };
      }
      await this.reportCommandError("Pin-check static check failed", error);
      return { state: "failed", error: errorMessage(error) };
    } finally {
      bridge.dispose();
    }
  }

  private async prepare(
    invocation?: PinCheckCommandInvocation | vscode.Uri,
    token?: vscode.CancellationToken,
  ): Promise<
    PinCheckPrepareCommandResult
    | { readonly state: "cancelled" }
    | { readonly state: "failed"; readonly error: string }
  > {
    const request = normalizeInvocation(invocation);
    const configUri = await this.selectConfig(request.configUri);
    if (!configUri) return { state: "cancelled" };
    const bridge = abortBridge(token);
    try {
      const stageTimeoutSeconds = this.timeoutSeconds(configUri);
      const result = await this.service.prepare(
        configUri.fsPath,
        stageTimeoutSeconds,
        {
          rootKey: request.rootKey ?? this.rootKey(configUri),
          signal: bridge.signal,
        },
      );
      this.log(
        `Pin-check prepare result: ${result.state}; `
          + (result.result.bundle === undefined
            ? "no implementation bundle was generated."
            : `${String(Object.keys(result.result.bundle.files).length)} `
              + "generated files are available in preview only."),
      );
      const content = this.preparedMarkdown(result);
      const previewUri = await this.showPreview(content, "markdown");
      if (result.result.bundle !== undefined) {
        this.preparedPreviews.set(previewUri.toString(), {
          prepared: result,
          content,
        });
        void vscode.window.showInformationMessage(
          "Pin-check generated files are preview-only. "
            + "Save the generated bundle to a new evidence directory when ready.",
          "Save Generated Bundle…",
        ).then((action) => {
          if (action !== undefined) {
            return vscode.commands.executeCommand(
              PIN_CHECK_COMMAND_IDS.savePrepared,
              previewUri,
            );
          }
          return undefined;
        });
      }
      return {
        ...result,
        previewUri: previewUri.toString(),
      };
    } catch (error) {
      if (isPinCheckCancellation(error, bridge.signal)) {
        this.log("Pin-check prepare cancelled.");
        return { state: "cancelled" };
      }
      await this.reportCommandError("Pin-check prepare failed", error);
      return { state: "failed", error: errorMessage(error) };
    } finally {
      bridge.dispose();
    }
  }

  private async query(
    invocation?: PinCheckCommandInvocation | vscode.Uri,
    token?: vscode.CancellationToken,
  ): Promise<
    PinCheckQueryHostResult
    | {
      readonly state: "blocked-untrusted" | "cancelled";
    }
    | {
      readonly state: "failed";
      readonly error: string;
    }
  > {
    if (!vscode.workspace.isTrusted) {
      void vscode.window.showWarningMessage(
        "Pin-check query executes Vivado and requires a trusted workspace.",
      );
      return { state: "blocked-untrusted" };
    }
    const request = normalizeInvocation(invocation);
    const configUri = await this.selectConfig(request.configUri);
    if (!configUri) return { state: "cancelled" };
    const outputParent = await this.selectOutputParent(request.outputParentUri);
    if (!outputParent) return { state: "cancelled" };
    const vivado = await this.selectVivado(request.vivadoPath);
    if (!vivado) return { state: "cancelled" };
    const bridge = abortBridge(token);
    try {
      const result = await this.service.query({
        rootKey: request.rootKey ?? this.rootKey(configUri),
        configPath: configUri.fsPath,
        outputParentDirectory: outputParent.fsPath,
        vivado,
        authorization: {
          userInitiated: true,
          trustedWorkspace: true,
        },
        timeoutMs: this.queryTimeoutMs(configUri),
        signal: bridge.signal,
      });
      this.logNativeResult("query", result);
      await this.revealNativeReport(result);
      return result;
    } catch (error) {
      if (isPinCheckCancellation(error, bridge.signal)) {
        this.log("Pin-check query cancelled.");
        return { state: "cancelled" };
      }
      await this.reportCommandError("Pin-check query failed", error);
      return { state: "failed", error: errorMessage(error) };
    } finally {
      bridge.dispose();
    }
  }

  private async savePrepared(
    invocation?: PinCheckSaveInvocation | vscode.Uri,
  ): Promise<PinCheckSavePreparedResult> {
    const request = normalizeSaveInvocation(invocation);
    let previewUri = request.previewUri
      ?? vscode.window.activeTextEditor?.document.uri;
    if (previewUri === undefined && this.preparedPreviews.size === 1) {
      previewUri = vscode.Uri.parse(this.preparedPreviews.keys().next().value!);
    } else if (previewUri === undefined && this.preparedPreviews.size > 1) {
      const selected = await vscode.window.showQuickPick(
        [...this.preparedPreviews.keys()].map((key) => ({
          label: path.basename(vscode.Uri.parse(key).path),
          description: key,
          key,
        })),
        { title: "Select a Prepared Pin Check Preview" },
      );
      if (selected !== undefined) previewUri = vscode.Uri.parse(selected.key);
    }
    if (previewUri === undefined) {
      void vscode.window.showWarningMessage(
        "Open a pin-check prepared-bundle preview before saving.",
      );
      return {
        state: "failed",
        error: "No prepared-bundle preview is active.",
      };
    }
    const context = this.preparedPreviews.get(previewUri.toString());
    if (context === undefined) {
      void vscode.window.showWarningMessage(
        "This document is not an active pin-check prepared-bundle preview.",
      );
      return {
        state: "stale",
        error: "Prepared preview context is unavailable; run Prepare again.",
      };
    }
    const previewDocument = vscode.workspace.textDocuments.find(
      (document) => document.uri.toString() === previewUri.toString(),
    );
    if (
      previewDocument !== undefined
      && previewDocument.getText() !== context.content
    ) {
      this.preparedPreviews.delete(previewUri.toString());
      return {
        state: "stale",
        error: "The Markdown preview was edited; run Prepare again.",
      };
    }
    const outputParent = await this.selectOutputParent(
      request.outputParentUri,
    );
    if (!outputParent) return { state: "cancelled" };
    const result = savePreparedBundle({
      prepared: context.prepared,
      outputParentDirectory: outputParent.fsPath,
    });
    if (result.state === "saved") {
      this.log(
        `Saved prepared pin-check bundle and reports to ${result.outputDirectory}.`,
      );
      void vscode.window.showInformationMessage(
        `Pin-check bundle saved to ${result.outputDirectory}.`,
      );
    } else if (result.state === "stale") {
      this.preparedPreviews.delete(previewUri.toString());
      void vscode.window.showWarningMessage(
        `Pin-check preview is stale: ${result.error ?? "inputs changed"}.`,
      );
    } else if (result.state === "existing") {
      void vscode.window.showWarningMessage(
        `Pin-check output already exists: ${result.outputDirectory}.`,
      );
    } else if (result.state === "failed") {
      void vscode.window.showErrorMessage(
        `Unable to save pin-check bundle: ${result.error ?? "unknown error"}.`,
      );
    }
    return result;
  }

  private async run(
    invocation?: PinCheckCommandInvocation | vscode.Uri,
    token?: vscode.CancellationToken,
  ): Promise<
    PinCheckRunHostResult
    | {
      readonly state: "blocked-untrusted" | "cancelled";
    }
    | {
      readonly state: "failed";
      readonly error: string;
    }
  > {
    if (!vscode.workspace.isTrusted) {
      void vscode.window.showWarningMessage(
        "Pin-check run executes Vivado and requires a trusted workspace.",
      );
      return { state: "blocked-untrusted" };
    }
    const request = normalizeInvocation(invocation);
    const configUri = await this.selectConfig(request.configUri);
    if (!configUri) return { state: "cancelled" };
    const outputParent = await this.selectOutputParent(request.outputParentUri);
    if (!outputParent) return { state: "cancelled" };
    const vivado = await this.selectVivado(request.vivadoPath);
    if (!vivado) return { state: "cancelled" };
    const bridge = abortBridge(token);
    try {
      const stageTimeoutSeconds = this.timeoutSeconds(configUri);
      const result = await this.service.run({
        rootKey: request.rootKey ?? this.rootKey(configUri),
        configPath: configUri.fsPath,
        outputParentDirectory: outputParent.fsPath,
        vivado,
        authorization: {
          userInitiated: true,
          trustedWorkspace: true,
        },
        stageTimeoutSeconds,
        timeoutMs: (stageTimeoutSeconds * 2 + 120) * 1_000,
        signal: bridge.signal,
      });
      this.logNativeResult("run", result);
      await this.revealNativeReport(result);
      return result;
    } catch (error) {
      if (isPinCheckCancellation(error, bridge.signal)) {
        this.log("Pin-check run cancelled.");
        return { state: "cancelled" };
      }
      await this.reportCommandError("Pin-check execution failed", error);
      return { state: "failed", error: errorMessage(error) };
    } finally {
      bridge.dispose();
    }
  }

  private async stop(
    invocation?: PinCheckCommandInvocation | string,
  ): Promise<{ readonly state: "stopped" | "none" | "cancelled" }> {
    let rootKey = typeof invocation === "string"
      ? invocation
      : invocation?.rootKey;
    const active = this.service.activeRootKeys();
    if (!rootKey && active.length === 1) {
      rootKey = active[0];
    } else if (!rootKey && active.length > 1) {
      const selected = await vscode.window.showQuickPick(
        active.map((key) => ({
          label: vscode.workspace.workspaceFolders?.find(
            (folder) => folder.uri.toString() === key,
          )?.name ?? key,
          description: key,
          key,
        })),
        { title: "Stop Pin Check for Workspace Root" },
      );
      rootKey = selected?.key;
    }
    if (!rootKey || !this.service.stop(rootKey)) {
      void vscode.window.showInformationMessage(
        "No matching pin-check operation is active.",
      );
      return { state: "none" };
    }
    this.log(`Pin-check cancellation requested for ${rootKey}.`);
    return { state: "stopped" };
  }

  private async selectConfig(
    requested?: vscode.Uri,
  ): Promise<vscode.Uri | undefined> {
    if (requested !== undefined && isNativeFileUri(requested)) return requested;
    const active = vscode.window.activeTextEditor?.document.uri;
    if (
      active !== undefined
      && isNativeFileUri(active)
      && path.basename(active.fsPath) === "pincheck.json"
    ) {
      return active;
    }
    const available = await vscode.workspace.findFiles(
      "**/pincheck.json",
      "**/{node_modules,.git,.research,dist}/**",
      32,
    );
    if (available.length === 1) return available[0];
    if (available.length > 1) {
      const selected = await vscode.window.showQuickPick(
        available.map((uri) => ({
          label: vscode.workspace.asRelativePath(uri),
          description: uri.fsPath,
          uri,
        })),
        { title: "Select Pin Check Configuration" },
      );
      return selected?.uri;
    }
    const selected = await vscode.window.showOpenDialog({
      canSelectFiles: true,
      canSelectFolders: false,
      canSelectMany: false,
      filters: { "Pin Check configuration": ["json"] },
      title: "Select pincheck.json",
    });
    return selected?.[0];
  }

  private async selectOutputParent(
    requested?: vscode.Uri,
  ): Promise<vscode.Uri | undefined> {
    if (requested !== undefined && isNativeFileUri(requested)) return requested;
    const selected = await vscode.window.showOpenDialog({
      canSelectFiles: false,
      canSelectFolders: true,
      canSelectMany: false,
      openLabel: "Use This Evidence Parent",
      title: "Select a parent directory for a new pin-check evidence run",
    });
    return selected?.[0];
  }

  private async selectVivado(
    requestedPath?: string,
  ): Promise<VivadoExecutableResolution | undefined> {
    const configured = requestedPath ?? vscode.workspace
      .getConfiguration("hdlToolkit")
      .get<string>("pinCheck.vivadoPath", "");
    let resolution = resolveVivadoExecutable({ configuredPath: configured });
    if (resolution.executable !== undefined || resolution.batchScript !== undefined) {
      return resolution;
    }
    const selected = await vscode.window.showOpenDialog({
      canSelectFiles: true,
      canSelectFolders: true,
      canSelectMany: false,
      openLabel: "Use Vivado",
      title: "Select Vivado or its bin directory",
    });
    if (!selected?.[0]) return undefined;
    resolution = resolveVivadoExecutable({
      configuredPath: selected[0].fsPath,
    });
    if (resolution.executable === undefined && resolution.batchScript === undefined) {
      void vscode.window.showErrorMessage(
        resolution.diagnostic ?? "The selected Vivado path is not usable.",
      );
      return undefined;
    }
    return resolution;
  }

  private timeoutSeconds(configUri: vscode.Uri): number {
    const value = vscode.workspace
      .getConfiguration("hdlToolkit", configUri)
      .get<number>("pinCheck.timeoutSeconds", 7_200);
    return Number.isInteger(value) && value > 0 ? value : 7_200;
  }

  private queryTimeoutMs(configUri: vscode.Uri): number {
    return Math.min(this.timeoutSeconds(configUri), 300) * 1_000;
  }

  private rootKey(configUri: vscode.Uri): string {
    return vscode.workspace.getWorkspaceFolder(configUri)?.uri.toString()
      ?? configUri.with({ path: path.dirname(configUri.path) }).toString();
  }

  private async showPreview(
    content: string,
    language: string,
  ): Promise<vscode.Uri> {
    const uri = vscode.Uri.parse(
      `${PIN_CHECK_PREVIEW_SCHEME}:/preview-${++this.nextPreview}.${language === "markdown" ? "md" : "txt"}`,
    );
    this.previewDocuments.add(uri, content);
    const document = await vscode.workspace.openTextDocument(uri);
    if (language === "markdown") {
      try {
        await vscode.commands.executeCommand("markdown.showPreview", uri);
      } catch {
        await vscode.window.showTextDocument(document, { preview: true });
      }
    } else {
      await vscode.window.showTextDocument(document, { preview: true });
    }
    return document.uri;
  }

  private preparedMarkdown(result: PinCheckPrepareHostResult): string {
    const report = serializePinCheckReport(result.result.report, "markdown");
    if (result.result.bundle === undefined) {
      return `# Pin-check prepare: ${result.state}\n\n${report}`;
    }
    return [
      "# Pin-check prepare preview",
      "",
      "No generated file has been written. Use **Save Generated Bundle…**",
      "to choose a directory and create one new evidence subdirectory.",
      "",
      report,
      "",
      "## Generated files",
      "",
      ...Object.entries(result.result.bundle.files).flatMap(
        ([name, content]) => [
          `### ${name}`,
          "",
          `\`\`\`\`${languageForGeneratedFile(name)}`,
          content,
          "\`\`\`\`",
          "",
        ],
      ),
    ].join("\n");
  }

  private logNativeResult(
    operation: "query" | "run",
    result: PinCheckQueryHostResult | PinCheckRunHostResult,
  ): void {
    this.log(
      `Pin-check ${operation}: ${result.state}; `
        + `report=${result.report.status}; Vivado=${result.actualVivado ?? "unknown"}; `
        + `output=${result.outputDirectory}.`,
    );
    if (result.stdout) this.options.outputChannel.appendLine(result.stdout);
    if (result.stderr) this.options.outputChannel.appendLine(result.stderr);
  }

  private async revealNativeReport(
    result: PinCheckQueryHostResult | PinCheckRunHostResult,
  ): Promise<void> {
    if (result.state !== "completed") {
      void vscode.window.showWarningMessage(
        `Pin-check ${result.state}: ${result.error ?? result.report.status}. `
          + result.reports.files.markdown,
      );
    }
    const reportUri = vscode.Uri.file(result.reports.files.markdown);
    const document = await vscode.workspace.openTextDocument(reportUri);
    await vscode.window.showTextDocument(document, { preview: true });
  }

  private async reportCommandError(
    title: string,
    error: unknown,
  ): Promise<void> {
    const message = error instanceof Error ? error.message : String(error);
    this.log(`${title}: ${message}`);
    this.options.outputChannel.show(true);
    void vscode.window.showErrorMessage(`${title}: ${message}`);
  }
}

function normalizeInvocation(
  invocation?: PinCheckCommandInvocation | vscode.Uri,
): PinCheckCommandInvocation {
  return isUri(invocation)
    ? { configUri: invocation }
    : invocation ?? {};
}

function normalizeSaveInvocation(
  invocation?: PinCheckSaveInvocation | vscode.Uri,
): PinCheckSaveInvocation {
  return isUri(invocation)
    ? { previewUri: invocation }
    : invocation ?? {};
}

function isUri(
  value: unknown,
): value is vscode.Uri {
  return typeof value === "object"
    && value !== null
    && "scheme" in value
    && "fsPath" in value;
}

function isNativeFileUri(uri: vscode.Uri): boolean {
  return uri.scheme === "file" || uri.scheme === "vscode-remote";
}

function abortBridge(token?: vscode.CancellationToken): AbortBridge {
  const controller = new AbortController();
  const abort = (): void => controller.abort();
  let cancellation: vscode.Disposable | undefined;
  if (token?.isCancellationRequested) {
    controller.abort();
  } else {
    cancellation = token?.onCancellationRequested(abort);
  }
  return {
    signal: controller.signal,
    dispose: () => cancellation?.dispose(),
  };
}

function languageForGeneratedFile(name: string): string {
  if (name.endsWith(".xdc")) return "xdc";
  if (name.endsWith(".tcl")) return "tcl";
  if (name.endsWith(".json")) return "json";
  return "text";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isPinCheckCancellation(
  error: unknown,
  signal: AbortSignal,
): boolean {
  return signal.aborted
    || (
      error instanceof PinCheckInputError
      && error.code === "XLSX_CANCELLED"
    )
    || (
      error instanceof PinCheckHostError
      && error.code === "PINCHECK_CANCELLED"
    );
}
