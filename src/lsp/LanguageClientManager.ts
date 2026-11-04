import { spawn, type ChildProcess } from "node:child_process";
import { access, stat } from "node:fs/promises";
import { constants } from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { CloseAction, ErrorAction, State, RevealOutputChannelOn, CancellationToken, type ServerCapabilities, type WorkspaceEdit } from "vscode-languageclient/node";
import {
  ToolResolver,
  type ToolResolutionProvider,
} from "../core/ToolResolver";
import { BLOCKED_METHODS, ScopedLanguageClient } from "./ScopedLanguageClient";
import { FILE_OPERATION_METHODS, filterWorkspaceFiles, fileOperationUris, checkRenameBoundary } from "./RootBoundary";
import { resolveHoverResult } from "../navigation/HoverResult";

export type LanguageFamily = "verible" | "vhdl";
export interface LanguageServiceReport {
  readonly root: string;
  readonly family: LanguageFamily;
  readonly state: "starting" | "running" | "stopped" | "missing" | "failed";
  readonly executable?: string;
  readonly source?: string;
  readonly diagnostic?: string;
  readonly standardLibraries?: string;
  readonly pid?: number;
  readonly restarts: number;
  readonly generation: number;
  readonly capabilities?: ServerCapabilities;
  readonly formatting: false;
  readonly registeredFormattingFeatures?: readonly string[];
  readonly serverInfo?: { readonly name: string; readonly version?: string };
  readonly fileOperationNotifications?: readonly { readonly method: string; readonly uris: readonly string[] }[];
  readonly rejectedRenameCount?: number;
  readonly lastRejectedRenameTargets?: readonly string[];
}
interface Service {
  folder: vscode.WorkspaceFolder;
  family: LanguageFamily;
  report: LanguageServiceReport;
  client?: ScopedLanguageClient;
  child?: ChildProcess;
  stopping: boolean;
  subscriptions: vscode.Disposable[];
  initializationTimer?: NodeJS.Timeout;
  fileOperationNotifications: { method: string; uris: readonly string[] }[];
  rejectedRenameCount: number;
  lastRejectedRenameTargets: readonly string[];
  diagnosticPublisher?: (uri: vscode.Uri, diagnostics: vscode.Diagnostic[]) => void;
  publishedDiagnosticUris: Map<string, vscode.Uri>;
}

export interface NavigationFallback {
  definition(document: vscode.TextDocument, position: vscode.Position, token: vscode.CancellationToken): Promise<vscode.Location[]>;
  hover(document: vscode.TextDocument, position: vscode.Position, token: vscode.CancellationToken): Promise<vscode.Hover | undefined>;
}

function familyOf(language: string): LanguageFamily | undefined {
  return language === "vhdl" ? "vhdl"
    : language === "verilog" || language === "systemverilog" ? "verible" : undefined;
}
function native(uri: vscode.Uri): boolean {
  return uri.scheme === "file" || uri.scheme === "vscode-remote";
}
function key(folder: vscode.WorkspaceFolder, family: LanguageFamily): string {
  return `${folder.uri.toString()}::${family}`;
}

export class LanguageClientManager implements vscode.Disposable {
  private readonly services = new Map<string, Service>();
  private readonly subscriptions: vscode.Disposable[] = [];
  private readonly resolver = new ToolResolver();
  private serial: Promise<void> = Promise.resolve();
  private disposed = false;
  private generation = 0;
  private navigationFallback: NavigationFallback | undefined;

  public setNavigationFallback(fallback: NavigationFallback | undefined): void {
    this.navigationFallback = fallback;
  }

  public hasNavigationCapability(document: vscode.TextDocument, kind: "definition" | "hover"): boolean {
    const folder = vscode.workspace.getWorkspaceFolder(document.uri);
    if (!folder) return false;
    return [...this.services.values()].some(service => service.folder.uri.toString() === folder.uri.toString()
      && service.report.state === "running"
      && Boolean(kind === "definition" ? service.report.capabilities?.definitionProvider : service.report.capabilities?.hoverProvider)
      && service.family === (document.languageId === "vhdl" ? "vhdl" : "verible"));
  }

  public constructor(
    private readonly channel: vscode.OutputChannel,
    private readonly log: (message: string) => void,
    private readonly resolveTool?: ToolResolutionProvider,
  ) {}

  public activate(): void {
    this.subscriptions.push(
      vscode.workspace.onDidOpenTextDocument((document) => { void this.ensureDocument(document); }),
      vscode.workspace.onDidChangeWorkspaceFolders((event) => {
        for (const service of this.services.values()) {
          if (event.removed.some((folder) => folder.uri.toString() === service.folder.uri.toString())) this.invalidate(service);
        }
        void this.enqueue(async () => {
          for (const service of [...this.services.values()]) {
            if (event.removed.some((folder) => folder.uri.toString() === service.folder.uri.toString())) await this.remove(service);
          }
          await this.startOpenDocuments();
        });
      }),
      vscode.workspace.onDidChangeConfiguration((event) => {
        const affected = (service: Service): boolean => {
          const settings = service.family === "verible"
            ? ["hdlToolkit.languageServices.enabled", "hdlToolkit.verible.path", "hdlToolkit.verible.serverArgs"]
            : ["hdlToolkit.languageServices.enabled", "hdlToolkit.vhdlLs.path"];
          return settings.some((setting) => event.affectsConfiguration(setting, service.folder.uri));
        };
        for (const service of this.services.values()) if (affected(service)) this.invalidate(service);
        void this.enqueue(async () => {
          for (const service of [...this.services.values()]) {
            if (affected(service)) await this.remove(service);
          }
          await this.startOpenDocuments();
        });
      }),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (!event.affectsConfiguration("hdlToolkit.validation.verible.enabled")) return;
        for (const service of [...this.services.values()]) {
          if (
            service.family !== "verible"
            || !event.affectsConfiguration(
              "hdlToolkit.validation.verible.enabled",
              service.folder.uri,
            )
          ) {
            continue;
          }
          const enabled = vscode.workspace
            .getConfiguration("hdlToolkit", service.folder.uri)
            .get<boolean>("validation.verible.enabled", true);
          if (!enabled) {
            this.clearVeribleDiagnostics(service);
            continue;
          }
          const serviceKey = key(service.folder, service.family);
          const folder = service.folder;
          this.invalidate(service);
          void this.enqueue(async () => {
            const current = this.services.get(serviceKey);
            if (current) await this.remove(current);
            await this.startOpenDocuments(folder, "verible");
          });
        }
      }),
      vscode.workspace.onDidGrantWorkspaceTrust(() => { void this.enqueue(() => this.startOpenDocuments()); }),
    );
    void this.enqueue(() => this.startOpenDocuments());
  }

  public ensureDocument(document: vscode.TextDocument): Promise<void> {
    return this.enqueue(() => this.ensure(document));
  }

  public reports(): readonly LanguageServiceReport[] {
    return [...this.services.values()].map((service) => ({
      ...service.report,
      registeredFormattingFeatures: [
        service.client?.getFeature("textDocument/formatting") ? "textDocument/formatting" : undefined,
        service.client?.getFeature("textDocument/rangeFormatting") ? "textDocument/rangeFormatting" : undefined,
        service.client?.getFeature("textDocument/onTypeFormatting") ? "textDocument/onTypeFormatting" : undefined,
      ].filter((method): method is string => method !== undefined),
      serverInfo: service.client?.initializeResult?.serverInfo,
      fileOperationNotifications: service.fileOperationNotifications.map((operation) => ({ ...operation, uris: [...operation.uris] })),
      rejectedRenameCount: service.rejectedRenameCount,
      lastRejectedRenameTargets: [...service.lastRejectedRenameTargets],
    }));
  }

  public async doctor(): Promise<object> {
    await this.serial;
    const roots = (vscode.workspace.workspaceFolders ?? []).map((folder) => ({
      root: folder.uri.toString(),
      enabled: vscode.workspace.getConfiguration("hdlToolkit", folder.uri).get<boolean>("languageServices.enabled", true),
      native: native(folder.uri),
    }));
    const report = { trusted: vscode.workspace.isTrusted, roots, services: this.reports() };
    this.log(`Language services: ${JSON.stringify(report)}`);
    return report;
  }

  public restart(resource?: vscode.Uri): Promise<void> {
    return this.enqueue(async () => {
      const folder = resource ? vscode.workspace.getWorkspaceFolder(resource) : undefined;
      for (const service of [...this.services.values()]) {
        if (folder === undefined || folder.uri.toString() === service.folder.uri.toString()) await this.remove(service);
      }
      await this.startOpenDocuments(folder);
    });
  }

  public dispose(): void { void this.shutdown(); }

  public async shutdown(): Promise<void> {
    if (!this.disposed) {
      this.disposed = true;
      for (const subscription of this.subscriptions.splice(0)) subscription.dispose();
      // Interrupt initialization immediately, before waiting for the serial queue.
      for (const service of this.services.values()) {
        service.stopping = true;
        if (service.report.state === "starting") this.kill(service);
      }
    }
    await this.serial;
    await Promise.all([...this.services.values()].map((service) => this.remove(service)));
  }

  private enqueue(task: () => Promise<void>): Promise<void> {
    const next = this.serial.then(async () => { if (!this.disposed) await task(); });
    this.serial = next.catch((error: unknown) => this.log(`Language service operation failed: ${String(error)}`));
    return this.serial;
  }

  private async startOpenDocuments(
    folder?: vscode.WorkspaceFolder,
    family?: LanguageFamily,
  ): Promise<void> {
    for (const document of vscode.workspace.textDocuments) {
      if (family && familyOf(document.languageId) !== family) continue;
      if (
        !folder
        || vscode.workspace.getWorkspaceFolder(document.uri)?.uri.toString()
          === folder.uri.toString()
      ) {
        await this.ensure(document);
      }
    }
  }

  private async ensure(document: vscode.TextDocument): Promise<void> {
    const family = familyOf(document.languageId);
    const folder = vscode.workspace.getWorkspaceFolder(document.uri);
    if (this.disposed || !vscode.workspace.isTrusted || !family || !folder || !native(document.uri) || !native(folder.uri)) return;
    const configuration = vscode.workspace.getConfiguration("hdlToolkit", folder.uri);
    if (!configuration.get<boolean>("languageServices.enabled", true) || this.services.has(key(folder, family))) return;
    const service: Service = {
      folder,
      family,
      stopping: false,
      subscriptions: [],
      fileOperationNotifications: [],
      rejectedRenameCount: 0,
      lastRejectedRenameTargets: [],
      publishedDiagnosticUris: new Map(),
      report: { root: folder.uri.toString(), family, state: "starting", restarts: 0, generation: ++this.generation, formatting: false },
    };
    this.services.set(key(folder, family), service);
    try {
      const resolution = family === "verible"
        ? await this.resolveInstalled(
          "verible",
          "verible-verilog-ls",
          configuration.get<string>("verible.path", ""),
        )
        : await this.resolveVhdl(configuration.get<string>("vhdlLs.path", ""));
      if (!resolution.executable) {
        service.report = { ...service.report, state: "missing", diagnostic: resolution.diagnostic };
        this.log(`${family} unavailable in ${folder.name}: ${resolution.diagnostic}`);
        return;
      }
      service.report = { ...service.report, executable: resolution.executable, source: resolution.source };
      const rawArgs: unknown = family === "verible" ? configuration.get<unknown>("verible.serverArgs", []) : ["--silent"];
      if (!Array.isArray(rawArgs) || rawArgs.some((argument) => typeof argument !== "string" || argument.includes("\0"))) throw new Error("verible.serverArgs must be an array of strings without NUL characters.");
      const args = [...(family === "verible" ? ["--rules_config_search=true"] : []), ...rawArgs] as string[];
      if (family === "vhdl") {
        const libraries = path.resolve(path.dirname(resolution.executable), "..", "vhdl_libraries", "vhdl_ls.toml");
        if (await this.isFile(libraries)) {
          // VHDL-LS 0.88's implementation appends vhdl_ls.toml itself, despite
          // its CLI help describing this option as a config file path.
          args.push("--libraries", path.dirname(libraries));
          service.report = { ...service.report, standardLibraries: libraries };
        }
      }
      if (this.disposed || service.stopping) return;
      const owns = (uri: vscode.Uri): boolean => native(uri)
        && vscode.workspace.getWorkspaceFolder(uri)?.uri.toString() === folder.uri.toString();
      const fromProtocol = (value: string): vscode.Uri => {
        const uri = vscode.Uri.parse(value);
        const normalized = uri.scheme === "file"
          ? uri.with({ path: path.posix.normalize(uri.path) })
          : uri;
        return folder.uri.scheme === "vscode-remote" && normalized.scheme === "file"
          ? folder.uri.with({ path: normalized.path, query: "", fragment: "" })
          : normalized;
      };
      const toProtocol = (uri: vscode.Uri): string => uri.scheme === "vscode-remote"
        ? vscode.Uri.file(uri.fsPath).toString() : uri.toString();
      const foreignDocument = (params: unknown): boolean => {
        const uri = (params as { textDocument?: { uri?: string } } | undefined)?.textDocument?.uri;
        return typeof uri === "string" && !owns(fromProtocol(uri));
      };
      const ownsProtocolUri = (uri: string): boolean => owns(fromProtocol(uri));
      const client: ScopedLanguageClient = new ScopedLanguageClient(
        `hdlToolkit.${family}.${service.report.generation}`, `${family === "vhdl" ? "VHDL-LS" : "Verible"} (${folder.name})`,
        async () => {
          if (this.disposed || service.stopping || !vscode.workspace.isTrusted) throw new Error("Language service start cancelled.");
          const child = spawn(resolution.executable!, args, { cwd: folder.uri.fsPath, shell: false, windowsHide: true, detached: process.platform !== "win32", stdio: "pipe" });
          service.child = child;
          service.report = { ...service.report, pid: child.pid, state: "starting" };
          clearTimeout(service.initializationTimer);
          service.initializationTimer = setTimeout(() => {
            this.log(`${family} initialization exceeded 15 seconds.`);
            service.stopping = true;
            service.report = { ...service.report, state: "failed", diagnostic: "Server initialization exceeded 15 seconds." };
            this.kill(service);
          }, 15_000);
          service.initializationTimer.unref();
          // Observe spawn errors before handing transports to languageclient.
          // A path can disappear or become non-executable after resolution.
          return await new Promise<ChildProcess>((resolve, reject) => {
            child.once("error", reject);
            child.once("spawn", () => resolve(child));
          });
        },
        {
          workspaceFolder: folder,
          uriConverters: { code2Protocol: toProtocol, protocol2Code: fromProtocol },
          documentSelector: (family === "vhdl" ? ["vhdl"] : ["verilog", "systemverilog"]).map((language) => ({
            language, scheme: folder.uri.scheme, pattern: `${folder.uri.fsPath.replaceAll("\\", "/").replace(/[\[\]{}*?]/g, "[$&]")}/**/*`,
          })),
          outputChannel: this.channel,
          diagnosticCollectionName: `hdlToolkit.${family}.${service.report.generation}`,
          revealOutputChannelOn: RevealOutputChannelOn.Never,
          initializationFailedHandler: () => false,
          errorHandler: {
            error: () => ({ action: ErrorAction.Continue }),
            closed: () => {
              if (this.disposed || service.stopping) return { action: CloseAction.DoNotRestart };
              const retry = service.report.restarts < 1;
              service.report = { ...service.report, state: retry ? "starting" : "failed",
                restarts: service.report.restarts + (retry ? 1 : 0), diagnostic: retry ? "Server exited; restarting once." : "Server exited again; use Restart Language Services to retry." };
              this.log(`${family} ${folder.name}: ${service.report.diagnostic}`);
              return { action: retry ? CloseAction.Restart : CloseAction.DoNotRestart };
            },
          },
          middleware: {
            provideDefinition: async (document, position, token, next) => {
              const result = await next(document, position, token);
              if (result && (!Array.isArray(result) || result.length > 0)) return result;
              return this.navigationFallback?.definition(document, position, token) ?? result;
            },
            provideHover: async (document, position, token, next) => {
              const result = await next(document, position, token);
              return resolveHoverResult(result, token.isCancellationRequested,
                () => this.navigationFallback?.hover(document, position, token));
            },
            sendRequest: async (type, params, token, next) => {
              const method = typeof type === "string" ? type : type.method;
              const scoped = filterWorkspaceFiles(method, params, ownsProtocolUri);
              if ((params !== undefined && scoped === undefined) || foreignDocument(scoped)) return null as never;
              const result = await next(type, scoped, token);
              if (method === "textDocument/rename") {
                const boundary = checkRenameBoundary(result as WorkspaceEdit | null, ownsProtocolUri);
                if (!boundary.allowed) {
                  service.rejectedRenameCount += 1;
                  service.lastRejectedRenameTargets = boundary.targets;
                  const message = "Rename refused: the result includes file resource operations or edits outside the owning workspace root. No edits were returned. Shared-library navigation is available; rename shared libraries manually.";
                  this.log(message);
                  throw new Error(message);
                }
              }
              return result;
            },
            sendNotification: async (type, next, params) => {
              const method = typeof type === "string" ? type : type.method;
              const scoped = filterWorkspaceFiles(method, params, ownsProtocolUri);
              if ((params !== undefined && scoped === undefined) || foreignDocument(scoped)) return;
              await next(type, scoped);
              if (FILE_OPERATION_METHODS.has(method)) {
                const notification = { method, uris: fileOperationUris(scoped) };
                service.fileOperationNotifications.push(notification);
                if (service.fileOperationNotifications.length > 16) service.fileOperationNotifications.shift();
                this.log(`${family} (${folder.name}) sent ${method}: ${JSON.stringify(notification.uris)}`);
              }
            },
            handleDiagnostics: (uri, diagnostics, next) => {
              if (!owns(uri)) return;
              service.diagnosticPublisher = next;
              const enabled = family !== "verible"
                || vscode.workspace
                  .getConfiguration("hdlToolkit", folder.uri)
                  .get<boolean>("validation.verible.enabled", true);
              if (!enabled) {
                service.publishedDiagnosticUris.set(uri.toString(), uri);
                next(uri, []);
                return;
              }
              const converted = diagnostics.map((diagnostic) => {
                diagnostic.source = family === "vhdl" ? "VHDL-LS" : "Verible";
                return diagnostic;
              });
              if (converted.length === 0) {
                service.publishedDiagnosticUris.delete(uri.toString());
              } else {
                service.publishedDiagnosticUris.set(uri.toString(), uri);
              }
              next(uri, converted);
            },
            handleRegisterCapability: async (params, next) => {
              for (const registration of params.registrations) {
                if (!FILE_OPERATION_METHODS.has(registration.method)) continue;
                const options = registration.registerOptions as { filters?: { scheme?: string | null }[] } | undefined;
                for (const filter of options?.filters ?? []) if (filter.scheme === null) delete filter.scheme;
              }
              await next({ registrations: params.registrations.filter((item) => !BLOCKED_METHODS.has(item.method)
                && !(family === "verible" && item.method === "textDocument/rename")) }, CancellationToken.None);
            },
            workspace: {
              configuration: (params, token, next) => next({ items: params.items.map((item) => ({ ...item, scopeUri: item.scopeUri ?? folder.uri.toString() })) }, token),
            },
            provideRenameEdits: async (doc, position, newName, token, next) => {
              const rename = client.initializeResult?.capabilities.renameProvider;
              if (family !== "vhdl" || !owns(doc.uri) || typeof rename !== "object" || !rename.prepareProvider) return null;
              const prepared = await client.sendRequest("textDocument/prepareRename", { textDocument: { uri: toProtocol(doc.uri) }, position }, token);
              return prepared ? next(doc, position, newName, token) : null;
            },
          },
        },
      );
      service.client = client;
      service.subscriptions.push(client.onDidChangeState((event) => {
        if (event.newState === State.Running) {
          clearTimeout(service.initializationTimer);
          service.report = { ...service.report, state: "running", diagnostic: undefined, capabilities: client.initializeResult?.capabilities };
          this.log(`${family} running for ${folder.name} (pid ${String(service.child?.pid)}). LSP formatting disabled.`);
        }
      }));
      const configPattern = family === "vhdl" ? "**/vhdl_ls.toml" : "**/{verible.filelist,.rules.verible_lint}";
      const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, configPattern));
      const changed = (): void => {
        this.invalidate(service);
        void this.enqueue(async () => {
          if (this.services.get(key(folder, family)) !== service) return;
          await this.remove(service);
          await this.startOpenDocuments(folder);
        });
      };
      service.subscriptions.push(watcher, watcher.onDidChange(changed), watcher.onDidCreate(changed), watcher.onDidDelete(changed));
      await client.start();
    } catch (error) {
      service.report = { ...service.report, state: "failed", diagnostic: error instanceof Error ? error.message : String(error) };
      this.log(`${family} failed in ${folder.name}: ${service.report.diagnostic}`);
      this.kill(service);
      clearTimeout(service.initializationTimer);
    }
  }

  private async resolveVhdl(explicit: string): Promise<{ executable?: string; source?: string; diagnostic?: string }> {
    if (!explicit.trim()) {
      return this.resolveInstalled("vhdl-ls", "vhdl_ls");
    }
    const executable = path.resolve(explicit.trim());
    try {
      if (!await this.isFile(executable)) throw new Error("not a regular file");
      await access(executable, process.platform === "win32" ? constants.F_OK : constants.X_OK);
      return { executable, source: "explicit" };
    } catch {
      return { diagnostic: `Configured hdlToolkit.vhdlLs.path is not an executable file: ${executable}. No fallback or download was attempted.` };
    }
  }

  private async resolveInstalled(
    toolId: string,
    executableName: string,
    explicitDirectory?: string,
  ): Promise<Awaited<ReturnType<ToolResolver["resolve"]>>> {
    return this.resolveTool
      ? await this.resolveTool(toolId, executableName, explicitDirectory)
      : await this.resolver.resolve({
        name: executableName,
        ...(explicitDirectory === undefined ? {} : { explicitDirectory }),
      });
  }

  private async isFile(file: string): Promise<boolean> {
    try { return (await stat(file)).isFile(); } catch { return false; }
  }

  private kill(service: Service): void {
    const child = service.child;
    if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
    if (process.platform === "win32") {
      const killer = spawn(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"), ["/PID", String(child.pid), "/T", "/F"], { shell: false, windowsHide: true, stdio: "ignore" });
      killer.on("error", () => child.kill());
    } else {
      try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
    }
  }

  private invalidate(service: Service): void {
    service.stopping = true;
    if (service.report.state === "starting") this.kill(service);
  }

  private clearVeribleDiagnostics(service: Service): void {
    if (service.family !== "verible") return;
    const publish = service.diagnosticPublisher;
    if (publish) {
      for (const uri of service.publishedDiagnosticUris.values()) {
        publish(uri, []);
      }
    }
    service.publishedDiagnosticUris.clear();
  }

  private async remove(service: Service): Promise<void> {
    service.stopping = true;
    clearTimeout(service.initializationTimer);
    for (const subscription of service.subscriptions.splice(0)) subscription.dispose();
    try { await service.client?.stop(2000); } catch (error) { this.log(`Stopping ${service.family}: ${String(error)}`); }
    this.kill(service);
    service.report = { ...service.report, state: "stopped" };
    if (this.services.get(key(service.folder, service.family)) === service) this.services.delete(key(service.folder, service.family));
  }
}
