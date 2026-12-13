import type { DesignReport } from "./MixedHierarchy";
import * as vscode from "vscode";
import { projectTools, type Compiler, type CompilerReport, type CompilerInput } from "./CoreDiagnostics";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createProtocolConnection } from "../lsp/LanguageClientManager";
import {
  checkReport,
  nativeUri,
  sameFile,
  type CoreInput,
  type CoreReport,
  type Location,
} from "../project/CoreProject";
import { liveFile, type Structure, type LiveFile } from "../project/LiveHierarchy";

type Connection = ReturnType<typeof createProtocolConnection>;
type Changes = readonly vscode.TextDocumentContentChangeEvent[];
const languages = new Set(["verilog", "systemverilog"]);
function packageBuffer(doc:vscode.TextDocument) {
  return /\.(vhdl?|bsv)$/iu.test(doc.fileName);
}
function scalaBuffer(doc: vscode.TextDocument): boolean {
  return doc.languageId === "scala" || (doc.languageId === "plaintext" && doc.uri.path.endsWith(".scala"));
}
const limit = 2 * 1024 * 1024;

class PermanentFault extends Error {}
class RequestTimeout extends Error {}

function nativeFolder(folder: vscode.WorkspaceFolder) {
  return (
    ["file", "vscode-remote"].includes(folder.uri.scheme) &&
    !(vscode.workspace.workspaceFolders ?? []).some(
      (other) =>
        other !== folder &&
        (other.uri.scheme !== folder.uri.scheme || other.uri.authority !== folder.uri.authority) &&
        sameFile(nativeUri(other.uri.fsPath), nativeUri(folder.uri.fsPath)),
    )
  );
}

async function executable(context: vscode.ExtensionContext): Promise<string> {
  const dir = context.asAbsolutePath("resources/one-hdl");
  const name = process.platform === "win32" ? "one-hdl-lsp.exe" : "one-hdl-lsp";
  const manifest = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8"));
  const binary = await readFile(join(dir, name));
  const digest = createHash("sha256").update(binary).digest("hex");
  if (
    manifest.version !== context.extension.packageJSON.version ||
    manifest.file !== name ||
    manifest.sha256 !== digest
  )
    throw new PermanentFault("integrity");
  // VSIX installation may discard the executable bit. Keep the extension read-only.
  if (process.platform === "win32") return join(dir, name);
  const cache = join(context.globalStorageUri.fsPath, "native", digest);
  await mkdir(cache, { recursive: true });
  const file = join(cache, name);
  try {
    await writeFile(file, binary, { mode: 0o755, flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    if (
      createHash("sha256")
        .update(await readFile(file))
        .digest("hex") !== digest
    ) {
      throw new PermanentFault("cache-integrity");
    }
    await chmod(file, 0o755);
  }
  return file;
}

/** Standalone LSP transport. The extension owns project membership, Slang and formatting. */
export class LiveHierarchyController implements vscode.Disposable {
  private readonly listeners: vscode.Disposable[] = [];
  private readonly open = new Map<string, number>();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private server?: ChildProcessWithoutNullStreams;
  private connection?: Connection;
  private ready?: Promise<Connection>;
  private epoch = 0;
  private disposed = false;
  private phase: "idle" | "starting" | "ready" | "backoff" | "unavailable" | "disposed" = "idle";
  private retry?: NodeJS.Timeout;
  private stable?: NodeJS.Timeout;
  private attempts = 0;
  private cause?: string;
  private supportsProject = false;
  private readonly stopped = new vscode.EventEmitter<void>();
  public readonly onStopped = this.stopped.event;
  private supportsDiagnostics = false;
  private supportsDesign = false;
  private supportsPackages = false;
  private supportsScala = false;
  private supportsMap = false;
  private revision = 0;
  private readonly failures = new Map<string, string>();
  private readonly jobs = new Map<string, vscode.CancellationTokenSource>();
  private readonly pending = new Set<vscode.CancellationTokenSource>();

  public constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly publish: (uri: string, file?: LiveFile) => void,
    private readonly log: (message: string) => void,
  ) {
    this.listeners.push(
      vscode.workspace.onDidOpenTextDocument((doc) => this.sync(doc)),
      vscode.workspace.onDidChangeTextDocument((e) => {
        if (e.contentChanges.length) this.sync(e.document, e.contentChanges);
      }),
      vscode.workspace.onDidSaveTextDocument((doc) => this.sync(doc)),
      vscode.workspace.onDidCloseTextDocument((doc) => this.close(doc.uri.toString())),
      vscode.workspace.onDidGrantWorkspaceTrust(() => this.restart()),
      vscode.workspace.onDidChangeWorkspaceFolders(() => this.restart()),
    );
    const files = vscode.workspace.createFileSystemWatcher("**/*.scala");
    const changed = (uri: vscode.Uri, type: number) => {
      const folder = vscode.workspace.getWorkspaceFolder(uri);
      if (!folder || !nativeFolder(folder) || !this.supportsScala || !vscode.workspace.isTrusted) return;
      this.revision++;
      void this.connection?.sendNotification("workspace/didChangeWatchedFiles", {
        changes: [{ uri: nativeUri(uri.fsPath), type }],
      }).catch((error: Error) => this.log("Scala watcher: " + error.message));
    };
    this.listeners.push(files, files.onDidCreate(u => changed(u, 1)),
      files.onDidChange(u => changed(u, 2)), files.onDidDelete(u => changed(u, 3)));
    this.replay();
  }

  public status() {
    return {
      state: vscode.workspace.isTrusted ? this.phase : "untrusted",
      reason: this.cause,
      pid: this.server?.pid,
      attempts: this.attempts,
      epoch: this.epoch,
      projectV1: this.supportsProject,
      scalaHardware: this.supportsScala,
      editorMapV1: this.supportsMap,
      documents: this.open.size,
      pending: this.pending.size,
      fallback: [...this.failures].map(([uri, reason]) => ({ uri, reason })),
    };
  }

  public restart(): void {
    if (this.disposed) return;
    this.stop();
    this.attempts = 0;
    this.cause = undefined;
    this.replay();
  }

  private replay(): void {
    this.phase = "idle";
    for (const doc of vscode.workspace.textDocuments) this.sync(doc);
  }

  private connect(): Promise<Connection> {
    if (
      this.disposed ||
      !vscode.workspace.isTrusted ||
      this.phase === "backoff" ||
      this.phase === "unavailable"
    ) {
      return Promise.reject(new Error("Core unavailable"));
    }
    if (!this.ready) {
      this.phase = "starting";
      const epoch = this.epoch;
      this.ready = this.start(epoch).catch((error) => {
        this.fail(epoch, error);
        throw error;
      });
    }
    return this.ready;
  }

  private async start(epoch: number): Promise<Connection> {
    const binary = await executable(this.context);
    if (epoch !== this.epoch || !vscode.workspace.isTrusted) throw new Error("Workspace changed");
    const child = (this.server = spawn(binary, [], { windowsHide: true, stdio: "pipe",
      env: { ...process.env, ONE_HDL_LSP_TOOLS: projectTools().join(",") },
    }));
    const rpc = (this.connection = createProtocolConnection(child.stdout, child.stdin));
    child.stderr.resume();
    child.once("error", (error) => this.fail(epoch, error));
    child.once("exit", () => this.fail(epoch, new Error("exit")));
    child.stdin.on("error", (error) => this.fail(epoch, error));
    rpc.onClose(() => this.fail(epoch, new Error("closed")));
    rpc.onNotification("textDocument/publishDiagnostics", () => {});
    rpc.onNotification("window/logMessage", () => {});
    rpc.listen();
    const roots = (vscode.workspace.workspaceFolders ?? [])
      .filter(nativeFolder)
      .map((f) => ({ name: f.name, uri: nativeUri(f.uri.fsPath) }));
    const info = await this.request<{
      serverInfo?: { version?: string };
      capabilities?: {
        experimental?: {
          OneHDLStructure?: number;
          OneHDLProject?: number;
          OneHDLProjectDiagnostics?: number;
          OneHDLDesign?: number;
          OneHDLCompilerProject?: number;
          OneHDLChisel?: number;
          OneHDLSpinalHDL?: number;
          OneHDLEditorMap?: number;
        };
      };
    }>(rpc, "initialize", {
      processId: process.pid,
      capabilities: {},
      workspaceFolders: roots,
      rootUri: null,
      initializationOptions: { fileLists: [], scalaWithoutFileLists: true },
    });
    if (info?.capabilities?.experimental?.OneHDLStructure !== 1) throw new PermanentFault("protocol");
    if (info.serverInfo?.version !== this.context.extension.packageJSON.version)
      throw new PermanentFault("version");
    await rpc.sendNotification("initialized", {});
    if (epoch !== this.epoch) throw new Error("Superseded");
    this.supportsProject = info.capabilities.experimental.OneHDLProject === 1;
    const caps = info.capabilities.experimental;
    this.supportsDesign = caps.OneHDLDesign === 1;
    this.supportsPackages = caps.OneHDLCompilerProject === 1;
    this.supportsDiagnostics = caps.OneHDLProjectDiagnostics === 1;
    this.supportsScala = caps.OneHDLChisel === 1 && caps.OneHDLSpinalHDL === 1;
    this.supportsMap = caps.OneHDLEditorMap === 1;
    this.phase = "ready";
    this.cause = undefined;
    this.stable = setTimeout(() => {
      this.attempts = 0;
    }, 30000);
    this.log("One HDL Rust backend ready (structure v1).");
    return rpc;
  }

  private async request<T>(
    rpc: Connection,
    method: string,
    params: object,
    token = new vscode.CancellationTokenSource(),
  ): Promise<T> {
    this.pending.add(token);
    let timer: NodeJS.Timeout | undefined;
    let listener: vscode.Disposable | undefined;
    try {
      return await Promise.race([
        rpc.sendRequest<T>(method, params, token.token),
        new Promise<never>((_, reject) => {
          listener = token.token.onCancellationRequested(() => reject(new Error("Cancelled")));
          timer = setTimeout(() => {
            reject(new RequestTimeout(method));
            token.cancel();
          }, method === "OneHDL/projectTool" ? 65000 : method === "OneHDL/design" ? 30000 : 5000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
      listener?.dispose();
      this.pending.delete(token);
      token.dispose();
    }
  }

  public async project(folder: vscode.WorkspaceFolder, input: CoreInput, changed: string[]) {
    if (!nativeFolder(folder)) throw new Error("Unsupported workspace");
    const rpc = await this.connect();
    if (!this.supportsProject) throw new Error("Core project v1 unavailable");
    const root = folder.uri.fsPath;
    const report = await this.request<CoreReport>(rpc, "OneHDL/project", {
      rootUri: nativeUri(root),
      input,
      changed: changed.map(nativeUri),
    });
    if (this.connection !== rpc) throw new Error("Superseded project");
    checkReport(report, root, input);
    for (const doc of vscode.workspace.textDocuments) {
      if (
        vscode.workspace.getWorkspaceFolder(doc.uri)?.uri.toString() !== folder.uri.toString() ||
        !languages.has(doc.languageId)
      )
        continue;
      const uri = nativeUri(doc.uri.fsPath);
      const version = report.openVersions[uri];
      if (version !== undefined && version !== doc.version)
        throw new Error("Superseded document. Retry the query.");
    }
    return report;
  }

  public async design(folder: vscode.WorkspaceFolder, target: DesignReport["target"], xpr?: string) {
    if (!nativeFolder(folder) || !vscode.workspace.isTrusted) throw new Error("Unsupported workspace");
    const rpc = await this.connect();
    if (!this.supportsDesign) throw new Error("Core mixed design unavailable");
    const rootUri = nativeUri(folder.uri.fsPath);
    const report = await this.request<DesignReport>(rpc,"OneHDL/design",{rootUri, target, xpr});
    if (rpc !== this.connection || report.schema !== 1 || report.rootUri !== rootUri || report.target !== target)
      throw new Error("Superseded design report");
    const members = new Set(report.sourceUris);
    for (const doc of vscode.workspace.textDocuments) {
      if (vscode.workspace.getWorkspaceFolder(doc.uri)?.uri.toString() !== folder.uri.toString()) continue;
      const key = nativeUri(doc.uri.fsPath);
      if (doc.isDirty && (/(?:\.(xpr|f|fl)|bsv-rtl\.lock\.json)$/iu.test(doc.fileName) || (members.has(key) && report.openVersions[key] !== doc.version)))
        throw new Error("Save changed manifests or synchronize HDL files first.");
    }
    return report;
  }

  public async compilerProject(folder:vscode.WorkspaceFolder, tool:"ghdl"|"bsc", xpr?:string) {
    if (!nativeFolder(folder) || !vscode.workspace.isTrusted) throw new Error("Unsupported workspace");
    const rpc = await this.connect();
    if (!this.supportsPackages) throw new Error("Core compiler project unavailable");
    const rootUri = nativeUri(folder.uri.fsPath);
    const report = await this.request<CompilerInput>(rpc,"OneHDL/compilerProject",{rootUri,tool,xpr});
    if (rpc !== this.connection || report.schema !== 1 || report.rootUri !== rootUri)
      throw new Error("Superseded compiler project");
    return {...report,xpr};
  }

  public async compile(report: CompilerInput, tool: Compiler, token: vscode.CancellationTokenSource) {
    const rpc = await this.connect();
    if (!this.supportsDiagnostics || !report.snapshotDigest || !vscode.workspace.isTrusted
        || token.token.isCancellationRequested) throw new Error("Core project diagnostics unavailable");
    const {rootUri, revision, inputDigest, snapshotDigest} = report;
    const result = await this.request<CompilerReport>(rpc, "OneHDL/projectTool",
      { tool, rootUri, revision, inputDigest, snapshotDigest, xpr: report.xpr }, token);
    if (rpc !== this.connection || result.schema !== 1 || result.tool !== tool ||
        result.project?.revision !== revision || result.project.rootUri !== rootUri ||
        result.project.inputDigest !== inputDigest || result.project.snapshotDigest !== snapshotDigest)
      throw new Error("Superseded compiler report");
    return result;
  }

  public async locations(doc: vscode.TextDocument, position: vscode.Position, references: boolean) {
    const folder = vscode.workspace.getWorkspaceFolder(doc.uri);
    if (!folder || !nativeFolder(folder)) return [];
    const rpc = await this.connect();
    const result = await this.request<Location | Location[] | null>(
      rpc,
      references ? "textDocument/references" : "textDocument/definition",
      { textDocument: { uri: nativeUri(doc.uri.fsPath) }, position, context: { includeDeclaration: false } },
    );
    if (this.connection !== rpc) return [];
    return result === null ? [] : Array.isArray(result) ? result : [result];
  }

  /** Use the verified, shared Core process and its synchronized document versions. */
  public async hardware<T>(doc: vscode.TextDocument, method: string, params: object,
    cancellation?: vscode.CancellationToken): Promise<T | undefined> {
    const folder = vscode.workspace.getWorkspaceFolder(doc.uri);
    if (!folder || !nativeFolder(folder) || !vscode.workspace.isTrusted || doc.isClosed) return;
    const version = doc.version, revision = this.revision;
    try {
      const rpc = await this.connect();
      if (!this.supportsScala || (method === "textDocument/implementation" && !this.supportsMap)
        || this.open.get(doc.uri.toString()) !== version || cancellation?.isCancellationRequested) return;
      const token = new vscode.CancellationTokenSource();
      const cancel = cancellation?.onCancellationRequested(() => token.cancel());
      try {
        const result = await this.request<T>(rpc, method, params, token);
        if (this.connection === rpc && revision === this.revision && !doc.isClosed && version === doc.version
          && !cancellation?.isCancellationRequested && vscode.workspace.isTrusted) return result;
      } finally {
        cancel?.dispose();
      }
    } catch (error) {
      if (!cancellation?.isCancellationRequested) this.log("Scala hardware: " + String(error));
    }
    return undefined;
  }

  private sync(doc: vscode.TextDocument, changes?: Changes): void {
    const key = doc.uri.toString();
    const folder = vscode.workspace.getWorkspaceFolder(doc.uri);
    if (
      this.disposed ||
      !vscode.workspace.isTrusted ||
      !folder ||
      !nativeFolder(folder) ||
      (!languages.has(doc.languageId) && !scalaBuffer(doc) && !packageBuffer(doc)) ||
      doc.isClosed ||
      doc.uri.scheme !== folder.uri.scheme ||
      doc.uri.authority !== folder.uri.authority ||
      this.phase === "backoff" ||
      this.phase === "unavailable"
    )
      return;
    this.revision++;
    // UTF-8 uses at most three bytes per UTF-16 code unit. Small edits avoid a full buffer copy.
    const units = doc.offsetAt(doc.lineAt(doc.lineCount - 1).range.end);
    if (doc.lineCount > 100000 || units > limit || (units * 3 > limit && Buffer.byteLength(doc.getText()) > limit)) {
      this.close(key);
      this.failures.set(key, "oversize");
      return;
    }
    const uri = nativeUri(doc.uri.fsPath);
    const version = doc.version;
    const epoch = this.epoch;
    const current = () => epoch === this.epoch && !doc.isClosed && version === doc.version;
    this.cancel(key);
    void this.connect()
      .then(async (rpc) => {
        if (!current() || (scalaBuffer(doc) && !this.supportsScala)) return;
        const previous = this.open.get(key);
        this.open.set(key, version);
        const textDocument = { uri, version };
        if (previous === undefined) {
          await rpc.sendNotification("textDocument/didOpen", {
            textDocument: { ...textDocument, languageId: doc.languageId, text: doc.getText() },
          });
        } else if (previous !== version) {
          const contentChanges =
            changes && changes.length === 1 && previous + 1 === version
              ? changes.map(({ range, text }) => ({ range: { start: range.start, end: range.end }, text }))
              : [{ text: doc.getText() }];
          await rpc.sendNotification("textDocument/didChange", { textDocument, contentChanges });
        }
        if (!current() || scalaBuffer(doc) || packageBuffer(doc)) return;
        this.cancel(key);
        this.timers.set(
          key,
          setTimeout(() => {
            this.timers.delete(key);
            if (!current()) return;
            const job = new vscode.CancellationTokenSource();
            this.jobs.set(key, job);
            void this.request<Structure | null>(rpc, "OneHDL/structure", { uri }, job)
              .then((result) => {
                if (!current() || this.jobs.get(key) !== job || this.open.get(key) !== version) return;
                if (result && (result.version !== version || !sameFile(result.uri, uri))) {
                  this.failures.set(key, "mismatched-response");
                  this.publish(key);
                  return;
                }
                const file = result
                  ? liveFile(
                      folder.uri.fsPath,
                      doc.uri.fsPath,
                      doc.languageId as "verilog" | "systemverilog",
                      doc.isDirty,
                      doc.getText(),
                      result,
                    )
                  : undefined;
                if (file) this.failures.delete(key);
                else
                  this.failures.set(
                    key,
                    !result ? "missing-document" : result.hasErrors ? "syntax" : "unsupported-structure",
                  );
                this.publish(key, file);
              })
              .catch((error) => {
                if (!current() || this.jobs.get(key) !== job) return;
                this.failures.set(
                  key,
                  error instanceof RequestTimeout ? "structure-timeout" : "structure-error",
                );
                this.publish(key);
              })
              .finally(() => {
                if (this.jobs.get(key) === job) this.jobs.delete(key);
              });
          }, 75),
        );
      })
      .catch((error) => this.fail(epoch, error));
  }

  private cancel(key: string): void {
    clearTimeout(this.timers.get(key));
    this.timers.delete(key);
    this.jobs.get(key)?.cancel();
    this.jobs.delete(key);
  }

  private close(key: string): void {
    this.cancel(key);
    this.failures.delete(key);
    if (!this.open.delete(key)) return;
    this.revision++;
    this.publish(key);
    const epoch = this.epoch;
    const uri = nativeUri(vscode.Uri.parse(key).fsPath);
    void this.connection
      ?.sendNotification("textDocument/didClose", { textDocument: { uri } })
      .catch((error) => this.fail(epoch, error));
  }

  private fail(epoch: number, error: unknown): void {
    if (epoch !== this.epoch || this.disposed) return;
    const code = (error as NodeJS.ErrnoException)?.code;
    this.cause =
      error instanceof PermanentFault
        ? error.message
        : code === "ENOENT"
          ? "missing"
          : code === "EACCES"
            ? "permission"
            : error instanceof SyntaxError
              ? "manifest"
              : error instanceof RequestTimeout
                ? "startup-timeout"
                : "connection";
    this.stop();
    const transient = this.cause === "connection" || this.cause === "startup-timeout";
    this.phase = transient && this.attempts < 3 ? "backoff" : "unavailable";
    this.log("One HDL Core: " + this.cause + "; " + this.phase + ". Using saved index.");
    if (this.phase === "backoff") {
      this.retry = setTimeout(() => this.replay(), 1000 * 2 ** this.attempts++);
    }
  }

  private stop(): void {
    this.stopped.fire();
    this.epoch++;
    clearTimeout(this.retry);
    clearTimeout(this.stable);
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
    for (const token of this.pending) token.cancel();
    this.jobs.clear();
    for (const uri of this.open.keys()) this.publish(uri);
    this.open.clear();
    this.failures.clear();
    this.connection?.dispose();
    this.server?.kill();
    this.server = undefined;
    this.connection = undefined;
    this.ready = undefined;
    this.supportsProject = false;
    this.supportsDesign = false;
    this.supportsPackages = false;
    this.supportsDiagnostics = false;
    this.supportsScala = false;
    this.supportsMap = false;
  }

  public dispose(): void {
    this.disposed = true;
    for (const listener of this.listeners) listener.dispose();
    this.stop();
    this.stopped.dispose();
    this.phase = "disposed";
  }
}
