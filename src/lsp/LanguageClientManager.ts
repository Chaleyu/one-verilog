import { spawn, type ChildProcess } from "node:child_process";
import * as path from "node:path";
import { realpath, stat } from "node:fs/promises";
import { SLANG_BUILD_FILE } from "../project/SlangPlan";
import * as vscode from "vscode";
import { CloseAction, ErrorAction, State, RevealOutputChannelOn, CancellationToken, type ServerCapabilities, type WorkspaceEdit } from "vscode-languageclient/node";
import {
  ToolResolver,
  type ToolResolutionProvider,
} from "../core/ToolResolver";
import { BLOCKED_METHODS, ScopedLanguageClient } from "./ScopedLanguageClient";
import { FILE_OPERATION_METHODS, filterWorkspaceFiles, fileOperationUris, checkRenameBoundary } from "./RootBoundary";
import { resolveHoverResult } from "../navigation/HoverResult";

export type LanguageFamily = "verible" | "slang";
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
  readonly slangBuild?: string | null;
  readonly lastDefinition?: "server" | "built-in" | "empty";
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

const SV_LANGUAGES: readonly string[] = ["verilog", "systemverilog"];

function native(uri: vscode.Uri): boolean {
  return uri.scheme === "file" || uri.scheme === "vscode-remote";
}

export class LanguageClientManager implements vscode.Disposable {
  private readonly stateChanges = new vscode.EventEmitter<vscode.Uri>();
  public readonly onBackendChange = this.stateChanges.event;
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

  public hasNavigationCapability(document: vscode.TextDocument, kind: "definition" | "hover" | "completion"): boolean {
    if (!SV_LANGUAGES.includes(document.languageId) || !native(document.uri)) return false;
    const folder = vscode.workspace.getWorkspaceFolder(document.uri);
    if (!folder) return false;
    const service = this.services.get(folder.uri.toString());
    return service?.report.state === "running"
      && !service.stopping
      && Boolean(service.report.capabilities?.[`${kind}Provider`]);
  }

  public constructor(
    private readonly channel: vscode.OutputChannel,
    private readonly log: (message: string) => void,
    private readonly resolveTool?: ToolResolutionProvider,
  ) {}

  public activate(): void {
    this.subscriptions.push(
      this.stateChanges,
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
          const settings = [
            "OneHDL.languageServices.enabled",
            "OneHDL.languageServices.backend",
            ...(vscode.workspace.getConfiguration("OneHDL", service.folder.uri).get("languageServices.backend") === "verible"
              ? [] : ["OneHDL.languageServices.slangServerPath"]),
            ...(service.family === "verible" ? ["OneHDL.verible.path", "OneHDL.verible.serverArgs"] : []),
          ];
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
        if (!event.affectsConfiguration("OneHDL.validation.verible.enabled")) return;
        for (const service of [...this.services.values()]) {
          if (
            service.family !== "verible"
            || !event.affectsConfiguration(
              "OneHDL.validation.verible.enabled",
              service.folder.uri,
            )
          ) {
            continue;
          }
          const enabled = vscode.workspace
            .getConfiguration("OneHDL", service.folder.uri)
            .get<boolean>("validation.verible.enabled", true);
          if (!enabled) {
            this.clearVeribleDiagnostics(service);
            continue;
          }
          const serviceKey = service.folder.uri.toString();
          const folder = service.folder;
          this.invalidate(service);
          void this.enqueue(async () => {
            const current = this.services.get(serviceKey);
            if (current) await this.remove(current);
            await this.startOpenDocuments(folder);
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

  public runningBackend(root: string): LanguageFamily | undefined {
    const service = this.services.get(root);
    return service?.report.state === "running" && !service.stopping ? service.family : undefined;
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
      enabled: vscode.workspace.getConfiguration("OneHDL", folder.uri).get<boolean>("languageServices.enabled", true),
      native: native(folder.uri),
      backend: vscode.workspace.getConfiguration("OneHDL", folder.uri).get<string>("languageServices.backend", "auto"),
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
  ): Promise<void> {
    for (const document of vscode.workspace.textDocuments) {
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
    const folder = vscode.workspace.getWorkspaceFolder(document.uri);
    if (this.disposed || !vscode.workspace.isTrusted || !SV_LANGUAGES.includes(document.languageId) || !folder || !native(document.uri) || !native(folder.uri)) return;
    const configuration = vscode.workspace.getConfiguration("OneHDL", folder.uri);
    if (!configuration.get<boolean>("languageServices.enabled", true) || this.services.has(folder.uri.toString())) return;
    const preference = configuration.get<string>("languageServices.backend", "auto");
    const slangDirectory = configuration.get<string>("languageServices.slangServerPath", "").trim();
    const slang = preference === "verible" ? undefined
      : await this.resolveInstalled("slang-server", "slang-server", slangDirectory);
    if (this.disposed || document.isClosed || !vscode.workspace.isTrusted
      || vscode.workspace.getWorkspaceFolder(document.uri)?.uri.toString() !== folder.uri.toString()) return;
    const family: LanguageFamily = preference === "slang" || slang?.executable ? "slang" : "verible";
    const label = family === "slang" ? "Slang" : "Verible";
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
    this.services.set(folder.uri.toString(), service);
    try {
      const resolution = family === "slang" && slang ? slang : await this.resolveInstalled(
        "verible",
        "verible-verilog-ls",
        configuration.get<string>("verible.path", ""),
      );
      if (!resolution.executable) {
        const diagnostic = family === "slang"
          ? `slang-server not found in ${slangDirectory || "PATH"}. Using built-in navigation.`
          : resolution.diagnostic;
        service.report = { ...service.report, state: "missing", diagnostic };
        this.log(`${family} unavailable in ${folder.name}: ${diagnostic}`);
        return;
      }
      service.report = { ...service.report, executable: resolution.executable, source: resolution.source };
      const args: string[] = [];
      if (family === "verible") {
        const rawArgs = configuration.get<unknown>("verible.serverArgs", []);
        if (!Array.isArray(rawArgs) || rawArgs.some((argument) => typeof argument !== "string" || argument.includes("\0"))) {
          throw new Error("verible.serverArgs must be an array of strings without NUL characters.");
        }
        args.push("--rules_config_search=true", ...rawArgs);
      }
      if (this.disposed || service.stopping) return;
      const owns = (uri: vscode.Uri): boolean => native(uri)
        && vscode.workspace.getWorkspaceFolder(uri)?.uri.toString() === folder.uri.toString();
      // Slang canonicalizes source paths, while VS Code keeps the opened folder spelling.
      const canonicalRoot = family === "slang" ? await realpath(folder.uri.fsPath) : folder.uri.fsPath;
      const fromProtocol = (value: string): vscode.Uri => {
        const uri = vscode.Uri.parse(value);
        let normalized = uri.scheme === "file"
          ? uri.with({ path: path.posix.normalize(uri.path) })
          : uri;
        if (canonicalRoot !== folder.uri.fsPath && normalized.scheme === "file" && !normalized.authority) {
          const relative = path.relative(canonicalRoot, normalized.fsPath);
          if (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) {
            const mapped = vscode.Uri.file(path.join(folder.uri.fsPath, relative));
            normalized = normalized.with({ path: mapped.path });
          }
        }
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
        `OneHDL.${family}.${service.report.generation}`, `${label} (${folder.name})`,
        async () => {
          if (this.disposed || service.stopping || !vscode.workspace.isTrusted) throw new Error("Language service start cancelled.");
          const child = spawn(resolution.executable!, args, { cwd: folder.uri.fsPath, shell: false, windowsHide: true, detached: process.platform !== "win32", stdio: "pipe" });
          service.child = child;
          service.report = { ...service.report, pid: child.pid, state: "starting", slangBuild: undefined, lastDefinition: undefined };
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
          documentSelector: SV_LANGUAGES.map((language) => ({
            language, scheme: folder.uri.scheme, pattern: `${folder.uri.fsPath.replaceAll("\\", "/").replace(/[\[\]{}*?]/g, "[$&]")}/**/*`,
          })),
          outputChannel: this.channel,
          diagnosticCollectionName: `OneHDL.${family}.${service.report.generation}`,
          revealOutputChannelOn: RevealOutputChannelOn.Never,
          initializationFailedHandler: () => false,
          errorHandler: {
            error: () => ({ action: ErrorAction.Continue }),
            closed: () => {
              if (this.disposed || service.stopping) return { action: CloseAction.DoNotRestart };
              const retry = service.report.restarts < 1;
              service.report = { ...service.report, state: retry ? "starting" : "failed",
                restarts: service.report.restarts + (retry ? 1 : 0), diagnostic: retry ? "Server exited; restarting once." : "Server exited again; use Restart Language Services to retry." };
              this.stateChanges.fire(folder.uri);
              this.log(`${family} ${folder.name}: ${service.report.diagnostic}`);
              return { action: retry ? CloseAction.Restart : CloseAction.DoNotRestart };
            },
          },
          middleware: {
            provideDefinition: async (document, position, token, next) => {
              const result = await next(document, position, token);
              if (result && (!Array.isArray(result) || result.length > 0)) {
                service.report = { ...service.report, lastDefinition: "server" };
                return result;
              }
              const local = await this.navigationFallback?.definition(document, position, token);
              service.report = { ...service.report, lastDefinition: local?.length ? "built-in" : "empty" };
              return local ?? result;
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
              if (service.stopping || !owns(uri)) return;
              service.diagnosticPublisher = next;
              const enabled = family === "slang" || vscode.workspace
                .getConfiguration("OneHDL", folder.uri)
                .get<boolean>("validation.verible.enabled", true);
              if (!enabled) {
                service.publishedDiagnosticUris.set(uri.toString(), uri);
                next(uri, []);
                return;
              }
              const converted = diagnostics.map((diagnostic) => {
                diagnostic.source = label;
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
                && (family !== "verible" || item.method !== "textDocument/rename")) }, CancellationToken.None);
            },
            workspace: {
              configuration: (params, token, next) => next({ items: params.items.map((item) => ({ ...item, scopeUri: item.scopeUri ?? folder.uri.toString() })) }, token),
            },
          },
        },
      );
      service.client = client;
      if (family === "slang") {
        // Linux and remote mounts can miss a watcher event immediately after
        // .slang is created. Sample before launch, then check only the build
        // file acknowledged by this server. No polling of project sources.
        const buildUri = vscode.Uri.joinPath(folder.uri, SLANG_BUILD_FILE);
        const stamp = async () => {
          try {
            const info = await stat(buildUri.fsPath, { bigint: true });
            return [info.ino, info.mtimeNs, info.ctimeNs, info.size].join("/");
          } catch (error) {
            return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : undefined;
          }
        };
        const loaded = await stamp();
        if (this.disposed || service.stopping) return;
        let checking = false;
        const timer = setInterval(async () => {
          if (checking || service.stopping || service.report.state !== "running" ||
              service.report.slangBuild !== SLANG_BUILD_FILE || !owns(buildUri)) return;
          checking = true;
          try {
            const current = await stamp();
            if (current === undefined || loaded === undefined || current === loaded || service.stopping ||
                service.report.slangBuild !== SLANG_BUILD_FILE || !owns(buildUri)) return;
            this.invalidate(service);
            await this.enqueue(async () => {
              if (this.services.get(folder.uri.toString()) !== service) return;
              await this.remove(service);
              await this.startOpenDocuments(folder);
            });
          } finally { checking = false; }
        }, 1000);
        timer.unref();
        service.subscriptions.push({ dispose: () => clearInterval(timer) });
        service.subscriptions.push(client.onNotification("slang/setConfig", (config: { build?: unknown }) => {
          if (!service.stopping && config) {
            service.report = { ...service.report, slangBuild: typeof config.build === "string" ? config.build : null };
          }
        }));
      }
      service.subscriptions.push(client.onDidChangeState((event) => {
        if (event.newState === State.Running) {
          clearTimeout(service.initializationTimer);
          service.report = { ...service.report, state: "running", diagnostic: undefined, capabilities: client.initializeResult?.capabilities };
          this.stateChanges.fire(folder.uri);
          this.log(`${family} running for ${folder.name} (pid ${String(service.child?.pid)}). LSP formatting disabled.`);
        }
      }));
      if (family === "verible") {
        const configPattern = "**/{verible.filelist,.rules.verible_lint}";
        const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, configPattern));
        const changed = (uri: vscode.Uri): void => {
          if (!owns(uri)) return;
          this.invalidate(service);
          void this.enqueue(async () => {
            if (this.services.get(folder.uri.toString()) !== service) return;
            await this.remove(service);
            await this.startOpenDocuments(folder);
          });
        };
        service.subscriptions.push(watcher, watcher.onDidChange(changed), watcher.onDidCreate(changed), watcher.onDidDelete(changed));
      }
      await client.start();
    } catch (error) {
      service.report = { ...service.report, state: "failed", diagnostic: error instanceof Error ? error.message : String(error) };
      this.log(`${family} failed in ${folder.name}: ${service.report.diagnostic}`);
      this.kill(service);
      clearTimeout(service.initializationTimer);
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
    if (this.services.get(service.folder.uri.toString()) === service) {
      this.services.delete(service.folder.uri.toString());
      if (!this.disposed) this.stateChanges.fire(service.folder.uri);
    }
  }
}

// Share the bundled JSON-RPC implementation without registering a second set of editor providers.
export { createProtocolConnection } from "vscode-languageclient/node";
