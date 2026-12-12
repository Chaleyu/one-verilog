import { existsSync } from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";

import {
  ToolDistributionError,
  ToolInstaller,
  TOOL_MANIFEST_RELATIVE_PATH,
  type InstallToolOptions,
  type InstalledToolVersion,
  type ToolDescriptor,
  type ToolInstallProgress,
  type ToolPlatformAsset,
  type ToolResolution,
  type ToolRollbackResult,
  type ToolStatus,
  type VerifyCacheResult,
} from "../tools";

export const TOOL_INSTALLATION_COMMAND_IDS = {
  installTools: "hdlToolkit.installTools",
  status: "hdlToolkit.toolStatus",
  verify: "hdlToolkit.verifyTools",
  rollback: "hdlToolkit.rollbackTool",
  cancel: "hdlToolkit.cancelToolOperation",
} as const;

export interface ToolInstallationHost {
  readonly extensionUri: vscode.Uri;
  readonly globalStorageUri: vscode.Uri;
}

export interface ToolInstallationControllerOptions {
  readonly outputChannel?: vscode.OutputChannel;
  readonly fetch?: typeof globalThis.fetch;
}

export interface ToolInstallationPreview {
  readonly descriptor: ToolDescriptor;
  readonly availableVersions: readonly string[];
  readonly platformKey: string;
  readonly asset?: ToolPlatformAsset;
  readonly active?: InstalledToolVersion;
  readonly rollbackAvailable: boolean;
  readonly verified: boolean;
  readonly diagnostic?: string;
}

export interface ToolInstallSelection {
  readonly toolId: string;
  readonly version?: string;
  /** Test/manual-only local archive. Normal UI installation uses fixed URLs. */
  readonly archivePath?: string;
}

export interface InstallToolsRequest {
  readonly selections?: readonly ToolInstallSelection[];
  readonly offline?: boolean;
  readonly signal?: AbortSignal;
  /** False is required for deterministic programmatic callers. */
  readonly interactive?: boolean;
}

export interface ToolInstallOutcome {
  readonly toolId: string;
  readonly success: boolean;
  readonly changed?: boolean;
  readonly installed?: InstalledToolVersion;
  readonly error?: string;
  readonly cancelled?: boolean;
}

export interface ToolInstallBatchResult {
  readonly cancelled: boolean;
  readonly outcomes: readonly ToolInstallOutcome[];
}

export type ToolOperationKind = "install" | "verify" | "rollback";

export type ToolOperationEventPhase =
  | "started"
  | "progress"
  | "completed"
  | "failed"
  | "cancel-requested"
  | "cancelled";

export interface ToolOperationEvent {
  readonly operation: ToolOperationKind;
  readonly phase: ToolOperationEventPhase;
  readonly message: string;
  readonly toolId?: string;
  readonly progress?: ToolInstallProgress;
}

export interface ToolOperationOptions {
  readonly signal?: AbortSignal;
}

export interface ToolInstallationCommandHandlers {
  readonly installTools: () => Promise<ToolInstallBatchResult>;
  readonly status: () => Promise<readonly ToolInstallationPreview[]>;
  readonly verify: () => Promise<readonly VerifyCacheResult[]>;
  readonly rollback: () => Promise<ToolRollbackResult>;
  readonly cancel: () => boolean;
}

interface ActiveOperation {
  readonly kind: ToolOperationKind;
  readonly controller: AbortController;
  readonly disposeExternal: () => void;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isCancelled(error: unknown): boolean {
  return error instanceof ToolDistributionError && error.code === "aborted";
}

function uniqueLatestDescriptors(
  tools: readonly ToolDescriptor[],
): readonly ToolDescriptor[] {
  const seen = new Set<string>();
  return tools.filter((descriptor) => {
    if (seen.has(descriptor.id)) return false;
    seen.add(descriptor.id);
    return true;
  });
}

export class ToolInstallationController implements vscode.Disposable {
  public readonly manifestPath: string;
  public readonly cacheRoot: string;
  public readonly onDidChange: vscode.Event<ToolOperationEvent>;

  private readonly installer: ToolInstaller;
  private readonly output: vscode.OutputChannel;
  private readonly ownsOutput: boolean;
  private readonly eventEmitter = new vscode.EventEmitter<ToolOperationEvent>();
  private readonly commandDisposables: vscode.Disposable[] = [];
  private readonly embeddedArchives = new Map<string, string>();
  private readonly embeddedInstalls = new Map<string, Promise<void>>();
  private readonly embeddedReady = new Set<string>();
  private activeOperation: ActiveOperation | undefined;
  private disposed = false;

  public constructor(
    host: ToolInstallationHost,
    options: ToolInstallationControllerOptions = {},
  ) {
    this.manifestPath = path.join(
      host.extensionUri.fsPath,
      ...TOOL_MANIFEST_RELATIVE_PATH.split("/"),
    );
    this.cacheRoot = path.join(host.globalStorageUri.fsPath, "tools");
    this.output = options.outputChannel
      ?? vscode.window.createOutputChannel("one-verilog tools");
    this.ownsOutput = options.outputChannel === undefined;
    this.onDidChange = this.eventEmitter.event;
    this.installer = new ToolInstaller({
      manifestPath: this.manifestPath,
      storageRoot: this.cacheRoot,
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    });
    const embeddedRoot = path.join(
      host.extensionUri.fsPath,
      "resources",
      "embedded-tools",
      this.installer.platformKey,
    );
    const suffix = process.platform === "win32" ? "zip" : "tar.gz";
    for (const id of ["verible", "slang", "slang-server"]) {
      const archive = path.join(embeddedRoot, `${id}.${suffix}`);
      if (existsSync(archive)) this.embeddedArchives.set(id, archive);
    }
  }

  public hasEmbeddedTool(id: string): boolean {
    return this.embeddedArchives.has(id);
  }

  public async preview(): Promise<readonly ToolInstallationPreview[]> {
    this.assertUsable();
    const manifest = await this.installer.manifestSummary();
    const latest = uniqueLatestDescriptors(manifest.tools);
    const previews: ToolInstallationPreview[] = [];
    for (const descriptor of latest) {
      const status = await this.installer.status(descriptor.id);
      previews.push({
        descriptor,
        availableVersions: manifest.tools
          .filter((candidate) => candidate.id === descriptor.id)
          .map((candidate) => candidate.version),
        platformKey: status.platformKey,
        ...(status.asset === undefined ? {} : { asset: status.asset }),
        ...(status.active === undefined ? {} : { active: status.active }),
        rollbackAvailable: status.rollbackAvailable,
        verified: status.verified,
        ...(status.diagnostic === undefined
          ? {}
          : { diagnostic: status.diagnostic }),
      });
    }
    return previews;
  }

  public async installTools(
    request: InstallToolsRequest = {},
  ): Promise<ToolInstallBatchResult> {
    this.assertUsable();
    const interactive = request.interactive ?? request.selections === undefined;
    let selections = request.selections;
    if (selections === undefined) {
      if (!interactive) {
        throw new TypeError("Explicit installation requires at least one selection.");
      }
      selections = await this.promptSelections();
    }
    if (selections.length === 0) {
      return { cancelled: true, outcomes: [] };
    }
    const active = this.beginOperation("install", request.signal);
    const outcomes: ToolInstallOutcome[] = [];
    let cancelled = false;
    this.eventEmitter.fire({
      operation: "install",
      phase: "started",
      message: `Installing ${String(selections.length)} explicitly selected tool(s).`,
    });
    try {
      for (const selection of selections) {
        if (active.controller.signal.aborted) {
          cancelled = true;
          break;
        }
        const toolId = selection.toolId;
        this.eventEmitter.fire({
          operation: "install",
          phase: "progress",
          toolId,
          message: `Installing ${toolId}.`,
        });
        try {
          const installOptions: InstallToolOptions = {
            signal: active.controller.signal,
            ...(selection.version === undefined ? {} : { version: selection.version }),
            ...(selection.archivePath === undefined
              ? {}
              : { archivePath: selection.archivePath }),
            ...(request.offline === undefined ? {} : { offline: request.offline }),
            onProgress: (progress) => {
              this.logProgress(progress);
              this.eventEmitter.fire({
                operation: "install",
                phase: "progress",
                toolId,
                progress,
                message: this.progressMessage(progress),
              });
            },
          };
          const installed = await this.installer.install(toolId, installOptions);
          outcomes.push({
            toolId,
            success: true,
            changed: installed.changed,
            installed: installed.installed,
          });
          this.append(
            `${toolId}: ${installed.changed ? "installed" : "already verified"} `
            + `${installed.installed.version} (${installed.installed.platformKey}).`,
          );
        } catch (error) {
          if (isCancelled(error) || active.controller.signal.aborted) {
            cancelled = true;
            outcomes.push({ toolId, success: false, cancelled: true });
            break;
          }
          const message = errorMessage(error);
          outcomes.push({ toolId, success: false, error: message });
          this.append(`${toolId}: installation failed: ${message}`);
        }
      }
    } finally {
      const failed = outcomes.some((outcome) => !outcome.success && !outcome.cancelled);
      this.finishOperation(
        "install",
        cancelled ? "cancelled" : failed ? "failed" : "completed",
        cancelled ? "Installation cancelled." : failed
          ? "One or more tools failed; active versions were preserved."
          : "Tool installation completed.",
      );
    }
    return { cancelled, outcomes };
  }

  public async status(
    toolId?: string,
  ): Promise<ToolStatus | readonly ToolStatus[]> {
    this.assertUsable();
    if (toolId !== undefined) {
      return await this.installer.status(toolId);
    }
    const previews = await this.preview();
    return await Promise.all(previews.map((item) =>
      this.installer.status(item.descriptor.id)));
  }

  public async verify(
    toolId?: string,
    options: ToolOperationOptions = {},
  ): Promise<VerifyCacheResult | readonly VerifyCacheResult[]> {
    this.assertUsable();
    const selected = toolId === undefined
      ? await this.pickTool("Verify cached tool")
      : toolId;
    if (selected === undefined) {
      return [];
    }
    const active = this.beginOperation("verify", options.signal);
    this.eventEmitter.fire({
      operation: "verify",
      phase: "started",
      toolId: selected,
      message: `Verifying cached ${selected}.`,
    });
    try {
      const result = await this.installer.verifyCache(
        selected,
        active.controller.signal,
      );
      this.append(
        `${selected}: ${result.verified ? "verified" : "not verified"}`
        + (result.verified ? "." : `: ${result.diagnostic}`),
      );
      this.finishOperation(
        "verify",
        result.verified ? "completed" : "failed",
        result.verified ? `${selected} cache verified.` : result.diagnostic,
        selected,
      );
      return result;
    } catch (error) {
      const cancelled = active.controller.signal.aborted || isCancelled(error);
      this.finishOperation(
        "verify",
        cancelled ? "cancelled" : "failed",
        cancelled ? "Verification cancelled." : errorMessage(error),
        selected,
      );
      if (cancelled) {
        return [];
      }
      throw error;
    }
  }

  public async rollback(
    toolId?: string,
    options: ToolOperationOptions = {},
  ): Promise<ToolRollbackResult> {
    this.assertUsable();
    const selected = toolId === undefined
      ? await this.pickRollbackTool()
      : toolId;
    if (selected === undefined) {
      return { rolledBack: false, diagnostic: "Rollback cancelled." };
    }
    const active = this.beginOperation("rollback", options.signal);
    this.eventEmitter.fire({
      operation: "rollback",
      phase: "started",
      toolId: selected,
      message: `Rolling back ${selected}.`,
    });
    try {
      const result = await this.installer.rollback(selected, {
        signal: active.controller.signal,
      });
      this.append(result.rolledBack
        ? `${selected}: rolled back to ${result.installed?.version ?? "unknown"}.`
        : `${selected}: rollback unavailable: ${result.diagnostic ?? "unknown reason"}`);
      this.finishOperation(
        "rollback",
        result.rolledBack ? "completed" : "failed",
        result.rolledBack
          ? `${selected} rolled back.`
          : result.diagnostic ?? "Rollback unavailable.",
        selected,
      );
      return result;
    } catch (error) {
      const cancelled = active.controller.signal.aborted || isCancelled(error);
      this.finishOperation(
        "rollback",
        cancelled ? "cancelled" : "failed",
        cancelled ? "Rollback cancelled." : errorMessage(error),
        selected,
      );
      if (cancelled) {
        return { rolledBack: false, diagnostic: "Rollback cancelled." };
      }
      throw error;
    }
  }

  public async resolveTool(
    toolId: string,
    executableName?: string,
    options: {
      readonly explicitDirectory?: string;
      readonly environment?: NodeJS.ProcessEnv;
    } = {},
  ): Promise<ToolResolution> {
    this.assertUsable();
    if (options.explicitDirectory === undefined || options.explicitDirectory.trim() === "") {
      await this.ensureEmbeddedTool(toolId);
    }
    return this.installer.resolveExecutable({
      toolId,
      ...(executableName === undefined ? {} : { executableName }),
      ...(options.explicitDirectory === undefined
        ? {}
        : { explicitDirectory: options.explicitDirectory }),
      ...(options.environment === undefined
        ? {}
        : { environment: options.environment }),
    });
  }

  private async ensureEmbeddedTool(toolId: string): Promise<void> {
    const archivePath = this.embeddedArchives.get(toolId);
    if (archivePath === undefined || this.disposed || this.embeddedReady.has(toolId)) {
      return;
    }
    const status = await this.installer.status(toolId);
    if (status.verified) {
      this.embeddedReady.add(toolId);
      return;
    }
    let pending = this.embeddedInstalls.get(toolId);
    if (pending === undefined) {
      pending = (async () => {
        try {
          const result = await this.installer.install(toolId, { archivePath, offline: true });
          if (result.changed) {
            this.append(
              `${toolId}: installed the embedded ${this.installer.platformKey} package into the local tool cache.`,
            );
          }
          this.embeddedReady.add(toolId);
        } catch (error) {
          this.append(
            `${toolId}: embedded tool setup failed; falling back to the configured path or PATH: ${errorMessage(error)}`,
          );
        } finally {
          this.embeddedInstalls.delete(toolId);
        }
      })();
      this.embeddedInstalls.set(toolId, pending);
    }
    await pending;
  }

  public cancelActiveOperation(): boolean {
    if (this.activeOperation === undefined) return false;
    this.eventEmitter.fire({
      operation: this.activeOperation.kind,
      phase: "cancel-requested",
      message: "Cancellation requested.",
    });
    this.activeOperation.controller.abort();
    return true;
  }

  public commandHandlers(): ToolInstallationCommandHandlers {
    return {
      installTools: () => this.runInteractiveInstall(),
      status: () => this.showStatus(),
      verify: () => this.verifyInteractive(),
      rollback: () => this.rollbackInteractive(),
      cancel: () => this.cancelActiveOperation(),
    };
  }

  public registerCommands(): readonly vscode.Disposable[] {
    this.assertUsable();
    if (this.commandDisposables.length > 0) {
      throw new Error("Tool installation commands are already registered.");
    }
    const handlers = this.commandHandlers();
    this.commandDisposables.push(
      vscode.commands.registerCommand(
        TOOL_INSTALLATION_COMMAND_IDS.installTools,
        handlers.installTools,
      ),
      vscode.commands.registerCommand(
        TOOL_INSTALLATION_COMMAND_IDS.status,
        handlers.status,
      ),
      vscode.commands.registerCommand(
        TOOL_INSTALLATION_COMMAND_IDS.verify,
        handlers.verify,
      ),
      vscode.commands.registerCommand(
        TOOL_INSTALLATION_COMMAND_IDS.rollback,
        handlers.rollback,
      ),
      vscode.commands.registerCommand(
        TOOL_INSTALLATION_COMMAND_IDS.cancel,
        handlers.cancel,
      ),
    );
    return [...this.commandDisposables];
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.cancelActiveOperation();
    for (const disposable of this.commandDisposables.splice(0)) {
      disposable.dispose();
    }
    this.eventEmitter.dispose();
    if (this.ownsOutput) {
      this.output.dispose();
    }
  }

  private async runInteractiveInstall(): Promise<ToolInstallBatchResult> {
    const previews = await this.preview();
    const picked = await vscode.window.showQuickPick(
      previews.map((preview) => ({
        label: `${preview.descriptor.displayName} ${preview.descriptor.version}`,
        description: `${preview.platformKey} | `
          + `${preview.verified ? "verified cache" : "not installed"}`,
        detail: preview.asset === undefined
          ? preview.diagnostic ?? "No fixed asset for this host."
          : `${preview.asset.url}\nSHA-256: ${preview.asset.sha256}`,
        preview,
      })),
      {
        canPickMany: true,
        title: "one-verilog: Install fixed tools",
        placeHolder: "Select tools to install explicitly",
      },
    );
    if (picked === undefined || picked.length === 0) {
      return { cancelled: true, outcomes: [] };
    }
    const detail = picked.map((item) => {
      const asset = item.preview.asset;
      return `${item.preview.descriptor.displayName} ${item.preview.descriptor.version}`
        + `\nPlatform: ${item.preview.platformKey}`
        + `\nSource: ${asset?.url ?? "unsupported"}`
        + `\nSHA-256: ${asset?.sha256 ?? "n/a"}`;
    }).join("\n\n");
    const confirmation = await vscode.window.showInformationMessage(
      "Install the selected fixed native tools?",
      { modal: true, detail },
      "Install",
      "Cancel",
    );
    if (confirmation !== "Install") {
      return { cancelled: true, outcomes: [] };
    }
    const selections = picked.map((item) => ({ toolId: item.preview.descriptor.id }));
    this.output.show(true);
    const result = await vscode.window.withProgress({
      location: vscode.ProgressLocation.Notification,
      title: "one-verilog: Installing tools",
      cancellable: true,
    }, async (progress, token) => {
      const active = new AbortController();
      const disposable = token.onCancellationRequested(() => active.abort());
      const progressListener = this.onDidChange((event) => {
        if (event.phase === "progress" && event.progress !== undefined) {
          progress.report({ message: event.message });
        }
      });
      try {
        return await this.installTools({
          selections,
          signal: active.signal,
          interactive: false,
        });
      } finally {
        progressListener.dispose();
        disposable.dispose();
      }
    });
    if (result.cancelled) {
      void vscode.window.showInformationMessage(
        "one-verilog: Tool installation cancelled. The previous active versions were preserved.",
      );
    } else {
      const failures = result.outcomes.filter((outcome) => !outcome.success);
      if (failures.length > 0) {
        void vscode.window.showWarningMessage(
          `one-verilog: ${String(failures.length)} tool installation(s) failed. `
          + "Previous active versions were preserved.",
          "Show Log",
        ).then((choice) => {
          if (choice === "Show Log") this.output.show(true);
        });
      } else {
        void vscode.window.showInformationMessage(
          "one-verilog: Selected tools are installed and verified.",
        );
      }
    }
    return result;
  }

  private async showStatus(): Promise<readonly ToolInstallationPreview[]> {
    const previews = await this.preview();
    this.output.show(true);
    for (const preview of previews) {
      this.append(
        `${preview.descriptor.displayName}: latest ${preview.descriptor.version}; `
        + `active ${preview.active?.version ?? "none"}; `
        + `${preview.verified ? "verified" : "not verified"}; `
        + `platform ${preview.platformKey}.`,
      );
    }
    return previews;
  }

  private async verifyInteractive(): Promise<readonly VerifyCacheResult[]> {
    const toolId = await this.pickTool("Verify cached tool");
    if (toolId === undefined) return [];
    const result = await this.verify(toolId);
    if (Array.isArray(result)) return result;
    const results = [result as VerifyCacheResult];
    if (results.every((item) => item.verified)) {
      void vscode.window.showInformationMessage(
        `one-verilog: ${toolId} cache is verified.`,
      );
    } else {
      void vscode.window.showWarningMessage(
        `one-verilog: ${toolId} cache is not usable: ${
          results[0]?.verified === false ? results[0].diagnostic : "unknown"
        }`,
      );
    }
    return results;
  }

  private async rollbackInteractive(): Promise<ToolRollbackResult> {
    const toolId = await this.pickRollbackTool();
    if (toolId === undefined) {
      return { rolledBack: false, diagnostic: "Rollback cancelled." };
    }
    const confirmation = await vscode.window.showInformationMessage(
      `Roll back ${toolId} to its previous verified version?`,
      { modal: true },
      "Rollback",
      "Cancel",
    );
    if (confirmation !== "Rollback") {
      return { rolledBack: false, diagnostic: "Rollback cancelled." };
    }
    const result = await this.rollback(toolId);
    void vscode.window.showInformationMessage(
      result.rolledBack
        ? `one-verilog: ${toolId} rolled back to ${result.installed?.version ?? "the previous version"}.`
        : `one-verilog: Rollback unavailable: ${result.diagnostic ?? "unknown reason"}`,
    );
    return result;
  }

  private async promptSelections(): Promise<readonly ToolInstallSelection[]> {
    const previews = await this.preview();
    const picked = await vscode.window.showQuickPick(
      previews.map((preview) => ({
        label: `${preview.descriptor.displayName} ${preview.descriptor.version}`,
        description: preview.platformKey,
        detail: preview.asset?.url ?? preview.diagnostic
          ?? "No fixed asset for this platform.",
        toolId: preview.descriptor.id,
      })),
      {
        canPickMany: true,
        title: "one-verilog: Select tools",
      },
    );
    return picked?.map((item) => ({ toolId: item.toolId })) ?? [];
  }

  private async pickTool(title: string): Promise<string | undefined> {
    const previews = await this.preview();
    const picked = await vscode.window.showQuickPick(
      previews.map((preview) => ({
        label: preview.descriptor.displayName,
        description: preview.active?.version ?? "not installed",
        toolId: preview.descriptor.id,
      })),
      { title },
    );
    return picked?.toolId;
  }

  private async pickRollbackTool(): Promise<string | undefined> {
    const previews = (await this.preview()).filter((preview) =>
      preview.rollbackAvailable);
    if (previews.length === 0) {
      void vscode.window.showInformationMessage(
        "one-verilog: No verified rollback version is available.",
      );
      return undefined;
    }
    const picked = await vscode.window.showQuickPick(
      previews.map((preview) => ({
        label: preview.descriptor.displayName,
        description: `active ${preview.active?.version ?? "unknown"}`,
        toolId: preview.descriptor.id,
      })),
      { title: "one-verilog: Roll back a tool" },
    );
    return picked?.toolId;
  }

  private beginOperation(
    kind: ToolOperationKind,
    externalSignal?: AbortSignal,
  ): ActiveOperation {
    if (this.activeOperation !== undefined) {
      throw new Error("Another tool operation is already running.");
    }
    const controller = new AbortController();
    const abort = (): void => controller.abort();
    if (externalSignal?.aborted) {
      controller.abort();
    } else {
      externalSignal?.addEventListener("abort", abort, { once: true });
    }
    this.activeOperation = {
      kind,
      controller,
      disposeExternal: () =>
        externalSignal?.removeEventListener("abort", abort),
    };
    return this.activeOperation;
  }

  private finishOperation(
    kind: ToolOperationKind,
    phase: "completed" | "failed" | "cancelled",
    message: string,
    toolId?: string,
  ): void {
    this.activeOperation?.disposeExternal();
    this.activeOperation = undefined;
    this.append(message);
    this.eventEmitter.fire({
      operation: kind,
      phase,
      message,
      ...(toolId === undefined ? {} : { toolId }),
    });
  }

  private progressMessage(progress: ToolInstallProgress): string {
    const bytes = progress.downloadedBytes === undefined
      ? ""
      : ` ${String(progress.downloadedBytes)}`
        + (progress.totalBytes === undefined
          ? ""
          : `/${String(progress.totalBytes)}`)
        + " bytes";
    return `${progress.toolId}: ${progress.phase}${bytes}.`;
  }

  private logProgress(progress: ToolInstallProgress): void {
    this.append(this.progressMessage(progress));
  }

  private append(message: string): void {
    this.output.appendLine(`[${new Date().toISOString()}] ${message}`);
  }

  private assertUsable(): void {
    if (this.disposed) {
      throw new Error("Tool installation controller is disposed.");
    }
  }
}
