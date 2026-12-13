import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import type { ToolResolutionProvider } from "../core/ToolResolver";

import { projectTools } from "./CoreDiagnostics";
import type { ProjectWorkspaceController } from "./ProjectWorkspaceController";
import {
  type ValidationBackendId,
  type ValidationDiagnostic,
  VALIDATION_BACKENDS,
} from "../validation";
import {
  ValidationHost,
} from "../validation-host/ValidationHost";
import {
  validationBackendSettingKey,
  type ValidationAvailabilityReport,
  type ValidationBackendUserConfiguration,
  type ValidationDiagnosticSink,
  type ValidationHostCommandHandlers,
  type ValidationHostDocument,
  type ValidationHostRoot,
  type ValidationHostRunOutcome,
  type ValidationHostRunner,
  type ValidationProjectInputProvider,
} from "../validation-host/types";

export const VALIDATION_COMMAND_IDS = {
  runDocument: "OneHDL.validation.runDocument",
  runAll: "OneHDL.validation.runAll",
  stop: "OneHDL.validation.stop",
  availability: "OneHDL.validation.availability",
} as const;

export interface ValidationControllerCommandHandlers {
  readonly runDocument: ValidationHostCommandHandlers["OneHDL.validation.runDocument"];
  readonly runAll: ValidationHostCommandHandlers["OneHDL.validation.runAll"];
  readonly stop: ValidationHostCommandHandlers["OneHDL.validation.stop"];
  readonly availability: ValidationHostCommandHandlers["OneHDL.validation.availability"];
}

export interface ValidationControllerOptions {
  readonly projectInputProvider: ValidationProjectInputProvider;
  readonly projectWorkspace?: Pick<ProjectWorkspaceController, "sources">;
  readonly runner?: ValidationHostRunner;
  readonly ownsRunner?: boolean;
  readonly maxConcurrency?: number;
  readonly backendTimeoutMs?: number;
  readonly slangServerRunning?: (root: string) => boolean;
  readonly resolveTool?: ToolResolutionProvider;
  readonly hasEmbeddedTool?: (id: string) => boolean;
  readonly veribleDiagnosticsEnabled?: (resource?: vscode.Uri) => boolean;
  readonly currentProjectGeneration?: (
    resource?: vscode.Uri,
  ) => number | undefined;
  readonly onVeribleDiagnosticsChanged?: (
    enabled: boolean,
    resource?: vscode.Uri,
  ) => void;
  readonly log?: (message: string) => void;
}

function slangExecutableAvailable(configuredPath: string): boolean {
  const executable = process.platform === "win32" ? "slang.exe" : "slang";
  if (configuredPath.trim() !== "") {
    const candidate = path.resolve(configuredPath.trim());
    try {
      if (fs.statSync(candidate).isDirectory()) {
        return fs.existsSync(path.join(candidate, executable));
      }
      return true;
    } catch {
      return false;
    }
  }
  const search = (process.env.PATH ?? process.env.Path ?? "").split(path.delimiter);
  return search.some((directory) => {
    try {
      return fs.existsSync(path.join(directory, executable));
    } catch {
      return false;
    }
  });
}

export class ValidationController implements vscode.Disposable {
  private readonly resolvedDefaults = new Map<ValidationBackendId, string>();
  private readonly host: ValidationHost;
  private readonly subscriptions: vscode.Disposable[] = [];
  private disposed = false;

  public constructor(private readonly options: ValidationControllerOptions) {
    this.host = new ValidationHost({
      roots: this.workspaceRoots(),
      runner: options.runner,
      ownsRunner: options.ownsRunner,
      maxConcurrency: options.maxConcurrency,
      backendTimeoutMs: options.backendTimeoutMs,
      isTrusted: () => vscode.workspace.isTrusted,
      readBackendConfiguration: (root, backendId) =>
        this.readBackendConfiguration(root, backendId),
      readProjectContext: options.projectInputProvider,
      documentVersion: (uri) =>
        vscode.workspace.textDocuments.find((document) =>
          document.uri.toString() === uri)?.version,
      currentProjectGeneration: options.currentProjectGeneration
        ? (root) => options.currentProjectGeneration?.(
          vscode.Uri.parse(root.uri),
        )
        : undefined,
      createDiagnosticSink: (root, backendId) =>
        this.createDiagnosticSink(root, backendId),
      log: options.log,
      veribleDiagnosticsEnabled: (root) =>
        options.veribleDiagnosticsEnabled?.(vscode.Uri.parse(root.uri)) ?? false,
    });
    this.registerListeners();
  }

  public commandHandlers(): ValidationControllerCommandHandlers {
    const handlers = this.host.commandHandlers();
    return {
      runDocument: async (document) =>
        document
          ? handlers["OneHDL.validation.runDocument"](document)
          : this.validateDocument(),
      runAll: (rootKey) => handlers["OneHDL.validation.runAll"](rootKey),
      stop: (rootKey, backendId) =>
        handlers["OneHDL.validation.stop"](rootKey, backendId),
      availability: (rootKey) =>
        handlers["OneHDL.validation.availability"](rootKey),
    };
  }

  public async validateDocument(
    resource?: vscode.Uri,
  ): Promise<readonly ValidationHostRunOutcome[]> {
    this.assertActive();
    const document = resource
      ? vscode.workspace.textDocuments.find((candidate) =>
        candidate.uri.toString() === resource.toString())
        ?? await vscode.workspace.openTextDocument(resource)
      : vscode.window.activeTextEditor?.document;
    if (!document) return [];
    const hostDocument = this.hostDocument(document);
    if (!hostDocument) return [];
    return await this.host.validateDocument(hostDocument);
  }

  public async validateRoot(
    resource?: vscode.Uri,
  ): Promise<readonly ValidationHostRunOutcome[]> {
    this.assertActive();
    const root = this.rootFor(resource);
    return await this.host.validateRoot(root?.key);
  }

  public async handleSavedDocument(
    document: vscode.TextDocument,
  ): Promise<readonly ValidationHostRunOutcome[]> {
    this.assertActive();
    const hostDocument = this.hostDocument(document);
    return hostDocument ? this.host.validateDocument(hostDocument, "save") : [];
  }

  public stop(
    resource?: vscode.Uri,
    backendId?: ValidationBackendId,
  ): void {
    if (this.disposed) return;
    this.host.stop(this.rootFor(resource)?.key, backendId);
  }

  public clearBackend(
    resource: vscode.Uri | undefined,
    backendId: ValidationBackendId,
  ): void {
    if (this.disposed) return;
    const root = this.rootFor(resource);
    if (root) this.host.clearBackend(root.key, backendId);
  }

  public availability(
    resource?: vscode.Uri,
  ): readonly ValidationAvailabilityReport[] {
    if (this.disposed) return [];
    const root = resource ? this.rootFor(resource) : undefined;
    return this.host.availability(root?.key);
  }

  public async showAvailabilityReport(
    rootKey?: string,
  ): Promise<readonly ValidationAvailabilityReport[]> {
    this.assertActive();
    const reports = this.host.availability(rootKey);
    const document = await vscode.workspace.openTextDocument({
      content: formatAvailabilityReport(reports),
      language: "plaintext",
    });
    if (this.disposed) return reports;
    await vscode.window.showTextDocument(document, {
      preview: false,
      preserveFocus: false,
    });
    return reports;
  }

  public async setBackendEnabled(
    backendId: ValidationBackendId,
    enabled: boolean,
    resource?: vscode.Uri,
  ): Promise<void> {
    this.assertActive();
    const root = this.rootFor(resource);
    if (!root) throw new Error("Validation settings require a native workspace root.");
    const configuration = vscode.workspace.getConfiguration(
      "OneHDL",
      vscode.Uri.parse(root.uri),
    );
    await configuration.update(
      validationBackendSettingKey(backendId, "enabled"),
      enabled,
      vscode.ConfigurationTarget.WorkspaceFolder,
    );
    this.host.handleConfigurationChange(root.key, backendId);
  }

  public setVeribleDiagnosticsEnabled(
    enabled: boolean,
    resource?: vscode.Uri,
  ): void {
    this.assertActive();
    const root = this.rootFor(resource);
    this.host.setVeribleDiagnosticsEnabled(enabled, root?.key);
    this.options.onVeribleDiagnosticsChanged?.(enabled, resource);
  }

  public isVeribleDiagnosticsEnabled(resource?: vscode.Uri): boolean {
    return this.host.isVeribleDiagnosticsEnabled(this.rootFor(resource)?.key);
  }

  public projectGenerationDidChange(
    generation: number,
    resource?: vscode.Uri,
  ): void {
    if (this.disposed) return;
    const root = this.rootFor(resource);
    if (root) this.host.projectGenerationDidChange(root.key, generation);
  }

  public projectSources(
    resource?: vscode.Uri,
  ): ReturnType<ProjectWorkspaceController["sources"]> {
    return this.options.projectWorkspace?.sources(resource) ?? [];
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const subscription of this.subscriptions.splice(0).reverse()) {
      subscription.dispose();
    }
    this.host.dispose();
  }

  private registerListeners(): void {
    this.subscriptions.push(
      vscode.workspace.onDidSaveTextDocument((document) => {
        if (!isHdlDocument(document) || !this.hostDocument(document)) return;
        void this.handleSavedDocument(document).catch((error) => {
          this.options.log?.(
            `Validation-on-save failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        });
      }),
      vscode.workspace.onDidChangeConfiguration((event) => {
        for (const backend of backendDescriptorIds()) {
          for (const root of this.workspaceRoots()) {
            const scope = vscode.Uri.parse(root.uri);
            const verible = backend === "verible-syntax" || backend === "verible-lint";
            if (event.affectsConfiguration("OneHDL.core.projectDiagnostics")
              || event.affectsConfiguration(`OneHDL.validation.${backend}`, scope)
              || (verible && event.affectsConfiguration("OneHDL.verible.path", scope))) {
              this.host.handleConfigurationChange(root.key, backend);
            }
          }
        }
      }),
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        this.host.handleRootsChanged(this.workspaceRoots());
      }),
      vscode.workspace.onDidGrantWorkspaceTrust(() => {
        this.host.handleEnvironmentChange();
      }),
    );
  }

  private hostDocument(
    document: vscode.TextDocument,
  ): ValidationHostDocument | undefined {
    if (!isHdlDocument(document)) return undefined;
    const root = this.rootFor(document.uri);
    if (!root) return undefined;
    return {
      uri: document.uri.toString(),
      fsPath: document.uri.fsPath,
      rootKey: root.key,
      languageId: document.languageId,
      version: document.version,
      isDirty: document.isDirty,
    };
  }

  private readBackendConfiguration(
    root: ValidationHostRoot,
    backendId: ValidationBackendId,
  ): ValidationBackendUserConfiguration {
    const configuration = vscode.workspace.getConfiguration(
      "OneHDL",
      vscode.Uri.parse(root.uri),
    );
    const problems: string[] = [];
    const rawEnabled = configuration.get<unknown>(
      validationBackendSettingKey(backendId, "enabled"),
      false,
    );
    const rawPath = configuration.get<unknown>(
      validationBackendSettingKey(backendId, "path"),
      "",
    );
    const rawArgs = configuration.get<unknown>(
      validationBackendSettingKey(backendId, "args"),
      [],
    );
    if (typeof rawEnabled !== "boolean") {
      problems.push(
        `${validationBackendSettingKey(backendId, "enabled")} must be boolean.`,
      );
    }
    if (typeof rawPath !== "string") {
      problems.push(
        `${validationBackendSettingKey(backendId, "path")} must be a string.`,
      );
    }
    let args: readonly string[] = [];
    if (
      !Array.isArray(rawArgs)
      || rawArgs.some((argument) => typeof argument !== "string")
    ) {
      problems.push(
        `${validationBackendSettingKey(backendId, "args")} must be an array of strings.`,
      );
    } else {
      args = rawArgs;
    }
    const slangSetting = validationBackendSettingKey("slang", "enabled");
    const inspected = configuration.inspect<boolean>(slangSetting);
    const explicitlyDisabled = inspected?.globalValue === false
      || inspected?.workspaceValue === false
      || inspected?.workspaceFolderValue === false;
    const autoSlang = backendId === "slang"
      && !this.options.slangServerRunning?.(root.uri)
      && !explicitlyDisabled
      && configuration.get<boolean>("validation.slang.autoEnable", true);
    const verible = backendId === "verible-syntax" || backendId === "verible-lint";
    const configuredPath = (typeof rawPath === "string" ? rawPath.trim() : "")
      || (verible ? configuration.get<string>("verible.path", "").trim() : "");
    const tool = verible ? "verible" : backendId === "slang" ? "slang" : undefined;
    const resolver = this.options.resolveTool;
    const resolveDefault = !configuredPath && tool && resolver && this.options.hasEmbeddedTool?.(tool)
      ? async () => {
        const name = verible ? `verible-verilog-${backendId.slice("verible-".length)}` : "slang";
        const result = await resolver(tool, name);
        if (!result.executable) {
          this.resolvedDefaults.delete(backendId);
          throw new Error(result.diagnostic ?? `${name} is unavailable.`);
        }
        this.resolvedDefaults.set(backendId, result.executable);
        return result.executable;
      } : undefined;
    return {
      enabled: !projectTools().some(tool => tool === backendId) && (rawEnabled === true
        || (autoSlang && (!!resolveDefault || slangExecutableAvailable(configuredPath)))),
      path: configuredPath,
      resolveDefault,
      lastResolvedDefault: resolveDefault && this.resolvedDefaults.get(backendId),
      args,
      problems,
    };
  }

  private createDiagnosticSink(
    root: ValidationHostRoot,
    backendId: ValidationBackendId,
  ): ValidationDiagnosticSink {
    return new VsCodeDiagnosticSink(
      vscode.Uri.parse(root.uri),
      root.fsPath,
      backendId,
    );
  }

  private workspaceRoots(): readonly ValidationHostRoot[] {
    return (vscode.workspace.workspaceFolders ?? [])
      .filter((folder) =>
        folder.uri.scheme === "file" || folder.uri.scheme === "vscode-remote")
      .map((folder) => ({
        key: folder.uri.toString(),
        uri: folder.uri.toString(),
        fsPath: folder.uri.fsPath,
        name: folder.name,
        scheme: folder.uri.scheme,
      }));
  }

  private rootFor(resource?: vscode.Uri): ValidationHostRoot | undefined {
    const uri = resource ?? vscode.window.activeTextEditor?.document.uri;
    const folder = uri
      ? vscode.workspace.getWorkspaceFolder(uri)
      : this.workspaceRoots().length === 1
        ? vscode.workspace.workspaceFolders?.[0]
        : undefined;
    if (!folder) return undefined;
    if (folder.uri.scheme !== "file" && folder.uri.scheme !== "vscode-remote") {
      return undefined;
    }
    return {
      key: folder.uri.toString(),
      uri: folder.uri.toString(),
      fsPath: folder.uri.fsPath,
      name: folder.name,
      scheme: folder.uri.scheme,
    };
  }

  private assertActive(): void {
    if (this.disposed) throw new Error("ValidationController has been disposed.");
  }
}

class VsCodeDiagnosticSink implements ValidationDiagnosticSink {
  private readonly collection: vscode.DiagnosticCollection;
  private readonly activeUris = new Set<string>();

  public constructor(
    private readonly rootUri: vscode.Uri,
    private readonly rootPath: string,
    backendId: ValidationBackendId,
  ) {
    this.collection = vscode.languages.createDiagnosticCollection(
      `OneHDL.validation.${backendId}.${rootUri.toString()}`,
    );
  }

  public clear(): void {
    for (const uriString of this.activeUris) {
      this.collection.delete(vscode.Uri.parse(uriString));
    }
    this.activeUris.clear();
  }

  public replace(diagnostics: readonly ValidationDiagnostic[]): void {
    this.clear();
    const byUri = new Map<string, vscode.Diagnostic[]>();
    for (const item of diagnostics) {
      const uri = this.diagnosticUri(item.path);
      const list = byUri.get(uri.toString()) ?? [];
      list.push(toVsCodeDiagnostic(item));
      byUri.set(uri.toString(), list);
    }
    for (const [uriString, list] of byUri) {
      const uri = vscode.Uri.parse(uriString);
      this.collection.set(uri, list);
      this.activeUris.add(uriString);
    }
  }

  public dispose(): void {
    this.collection.dispose();
    this.activeUris.clear();
  }

  private diagnosticUri(reportedPath: string): vscode.Uri {
    if (/^<[^>]+>$/.test(reportedPath)) return this.rootUri;
    const relative = path.relative(this.rootPath, reportedPath);
    if (
      relative
      && !relative.startsWith(`..${path.sep}`)
      && relative !== ".."
      && !path.isAbsolute(relative)
    ) {
      return vscode.Uri.joinPath(
        this.rootUri,
        ...relative.split(path.sep).filter(Boolean),
      );
    }
    const local = vscode.Uri.file(reportedPath);
    return this.rootUri.scheme === "vscode-remote"
      ? local.with({
        scheme: this.rootUri.scheme,
        authority: this.rootUri.authority,
      })
      : local;
  }
}

function toVsCodeDiagnostic(item: ValidationDiagnostic): vscode.Diagnostic {
  const line = Math.max(0, item.line - 1);
  const column = Math.max(0, item.column - 1);
  const endColumn = Math.max(
    column + 1,
    (item.endColumn ?? item.column) - 1,
  );
  const diagnostic = new vscode.Diagnostic(
    new vscode.Range(line, column, line, endColumn),
    item.message,
    toVsCodeSeverity(item.severity),
  );
  diagnostic.source = item.source;
  if (item.code !== null) diagnostic.code = item.code;
  return diagnostic;
}

function toVsCodeSeverity(
  severity: ValidationDiagnostic["severity"],
): vscode.DiagnosticSeverity {
  switch (severity) {
    case "error":
      return vscode.DiagnosticSeverity.Error;
    case "warning":
      return vscode.DiagnosticSeverity.Warning;
    case "information":
      return vscode.DiagnosticSeverity.Information;
    case "hint":
      return vscode.DiagnosticSeverity.Hint;
  }
}

function isHdlDocument(
  document: vscode.TextDocument,
): document is vscode.TextDocument & {
  readonly languageId: "verilog" | "systemverilog";
} {
  return document.languageId === "verilog"
    || document.languageId === "systemverilog";
}

function backendDescriptorIds(): readonly ValidationBackendId[] {
  return VALIDATION_BACKENDS.map((descriptor) => descriptor.id);
}

function formatAvailabilityReport(
  reports: readonly ValidationAvailabilityReport[],
): string {
  const lines = [
    "One HDL validation backend availability",
    "",
    "Read-only report. No backend was enabled, installed, or executed.",
    "Purpose: syntax, lint, and compile-only checks are not synthesis checks;",
    "success does not prove synthesis equivalence.",
    "Runtime verification below is the descriptor's recorded scope, not a",
    "promise for the current host.",
  ];
  if (reports.length === 0) {
    lines.push("", "No native workspace roots or validation backends are available.");
    return `${lines.join("\n")}\n`;
  }
  const byRoot = new Map<string, ValidationAvailabilityReport[]>();
  for (const report of reports) {
    const list = byRoot.get(report.rootKey) ?? [];
    list.push(report);
    byRoot.set(report.rootKey, list);
  }
  for (const [rootKey, rootReports] of byRoot) {
    lines.push("", `Root: ${rootReports[0]?.rootPath ?? rootKey}`);
    for (const report of rootReports) {
      const tool = report.executable ?? report.batchScript;
      lines.push(
        "",
        `  ${report.displayName} [${report.backendId}]`,
        `    enabled: ${report.enabled ? "yes" : "no"}`,
        `    state: ${report.state}`,
        `    tool: ${tool ?? "not resolved"}`,
        `    detail: ${report.message ?? "none"}`,
        `    lastRun: ${formatLastRun(report)}`,
        `    purpose: ${report.descriptor.purpose}`,
        `    runtimeVerification: ${report.descriptor.runtimeVerification.status} - ${report.descriptor.runtimeVerification.evidence}`,
      );
    }
  }
  return `${lines.join("\n")}\n`;
}

function formatLastRun(report: ValidationAvailabilityReport): string {
  const lastRun = report.lastRun;
  if (!lastRun) return "never";
  return [
    lastRun.status,
    `request=${String(lastRun.requestVersion)}`,
    lastRun.projectGeneration === undefined
      ? undefined
      : `projectGeneration=${String(lastRun.projectGeneration)}`,
    lastRun.documentVersion === undefined
      ? undefined
      : `documentVersion=${String(lastRun.documentVersion)}`,
    new Date(lastRun.completedAt).toISOString(),
  ].filter((part): part is string => part !== undefined).join(", ");
}
