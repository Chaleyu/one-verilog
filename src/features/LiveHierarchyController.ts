import * as vscode from "vscode";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createProtocolConnection } from "../lsp/LanguageClientManager";
import { liveFile, type Structure, type LiveFile } from "../project/LiveHierarchy";

type Connection = ReturnType<typeof createProtocolConnection>;
type Changes = readonly vscode.TextDocumentContentChangeEvent[];
const languages = new Set(["verilog", "systemverilog"]);
const limit = 2 * 1024 * 1024;

async function executable(context: vscode.ExtensionContext): Promise<string> {
  const dir = context.asAbsolutePath("resources/one-hdl");
  const name = process.platform === "win32" ? "one-hdl-lsp.exe" : "one-hdl-lsp";
  const manifest = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8"));
  const binary = await readFile(join(dir, name));
  const digest = createHash("sha256").update(binary).digest("hex");
  if (manifest.version !== context.extension.packageJSON.version || manifest.file !== name ||
      manifest.sha256 !== digest) throw new Error("One HDL native server integrity check failed");
  // VSIX installation may discard the executable bit. Keep the extension read-only.
  if (process.platform === "win32") return join(dir, name);
  const cache = join(context.globalStorageUri.fsPath, "native", digest);
  await mkdir(cache, { recursive: true });
  const file = join(cache, name);
  try {
    await writeFile(file, binary, { mode: 0o755, flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    if (createHash("sha256").update(await readFile(file)).digest("hex") !== digest) {
      throw new Error("Cached One HDL server does not match this build");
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
  private failed = false;

  public constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly publish: (uri: string, file?: LiveFile) => void,
    private readonly log: (message: string) => void,
  ) {
    const reset = () => {
      this.stop();
      this.failed = false;
      for (const doc of vscode.workspace.textDocuments) this.sync(doc);
    };
    this.listeners.push(
      vscode.workspace.onDidOpenTextDocument(doc => this.sync(doc)),
      vscode.workspace.onDidChangeTextDocument(event => {
        if (event.contentChanges.length) this.sync(event.document, event.contentChanges);
      }),
      vscode.workspace.onDidSaveTextDocument(doc => this.sync(doc)),
      vscode.workspace.onDidCloseTextDocument(doc => this.close(doc.uri.toString())),
      vscode.workspace.onDidGrantWorkspaceTrust(reset),
      vscode.workspace.onDidChangeWorkspaceFolders(reset),
    );
    reset();
  }

  private async start(epoch: number): Promise<Connection> {
    const binary = await executable(this.context);
    if (epoch !== this.epoch || !vscode.workspace.isTrusted) throw new Error("Workspace changed");
    const child = this.server = spawn(binary, [], { windowsHide: true, stdio: "pipe" });
    const rpc = this.connection = createProtocolConnection(child.stdout, child.stdin);
    child.stderr.resume();
    child.once("error", error => this.fail(epoch, error));
    child.stdin.on("error", error => this.fail(epoch, error));
    rpc.onClose(() => this.fail(epoch, new Error("Native connection closed")));
    rpc.onNotification("textDocument/publishDiagnostics", () => {});
    rpc.onNotification("window/logMessage", () => {});
    rpc.listen();
    const roots = (vscode.workspace.workspaceFolders ?? []).map(f => ({ name: f.name, uri: f.uri.toString() }));
    const result = await this.request<{ capabilities: { experimental?: { OneHDLStructure?: number } } }>(
      rpc, "initialize", { processId: process.pid, capabilities: {}, workspaceFolders: roots,
        rootUri: null, initializationOptions: { fileLists: [] } });
    if (result.capabilities.experimental?.OneHDLStructure !== 1) throw new Error("Unsupported structure protocol");
    await rpc.sendNotification("initialized", {});
    this.log("One HDL Rust backend ready (structure v1, open documents only).");
    return rpc;
  }

  private async request<T>(rpc: Connection, method: string, params: object): Promise<T> {
    let timeout: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([rpc.sendRequest<T>(method, params), new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error(method + " timed out")), 5000);
      })]);
    } finally { clearTimeout(timeout); }
  }

  private sync(doc: vscode.TextDocument, changes?: Changes): void {
    const uri = doc.uri.toString();
    const folder = vscode.workspace.getWorkspaceFolder(doc.uri);
    if (this.disposed || this.failed || !vscode.workspace.isTrusted || !folder ||
        !languages.has(doc.languageId) || !["file", "vscode-remote"].includes(doc.uri.scheme)) return;
    if (doc.lineCount > 100000 || doc.offsetAt(doc.lineAt(doc.lineCount - 1).range.end) > limit) {
      this.close(uri);
      return;
    }
    const epoch = this.epoch;
    const version = doc.version;
    const ready = this.ready ??= this.start(epoch);
    void ready.then(async rpc => {
      if (epoch !== this.epoch || doc.isClosed || version !== doc.version) return;
      const previous = this.open.get(uri);
      this.open.set(uri, version);
      const textDocument = { uri, version };
      if (previous === undefined) {
        await rpc.sendNotification("textDocument/didOpen", {
          textDocument: { ...textDocument, languageId: doc.languageId, text: doc.getText() },
        });
      } else if (previous !== version) {
        const contentChanges = changes && changes.length === 1 && previous + 1 === version
          ? changes.map(({ range, text }) => ({ range: { start: range.start, end: range.end }, text }))
          : [{ text: doc.getText() }];
        await rpc.sendNotification("textDocument/didChange", { textDocument, contentChanges });
      }
      if (epoch !== this.epoch || doc.isClosed || version !== doc.version) return;
      clearTimeout(this.timers.get(uri));
      this.timers.set(uri, setTimeout(() => {
        this.timers.delete(uri);
        void this.request<Structure | null>(rpc, "OneHDL/structure", { uri }).then(result => {
          if (epoch !== this.epoch || doc.isClosed || version !== doc.version || this.open.get(uri) !== version) return;
          const file = result && result.version === version && result.uri === uri
            ? liveFile(folder.uri.fsPath, doc.uri.fsPath, doc.languageId as "verilog" | "systemverilog",
              doc.isDirty, doc.getText(), result) : undefined;
          this.publish(uri, file);
        }).catch(error => this.fail(epoch, error));
      }, 75));
    }).catch(error => this.fail(epoch, error));
  }

  private close(uri: string): void {
    if (!this.open.delete(uri)) return;
    clearTimeout(this.timers.get(uri));
    this.timers.delete(uri);
    this.publish(uri);
    const epoch = this.epoch;
    void this.connection?.sendNotification("textDocument/didClose", { textDocument: { uri } })
      .catch(error => this.fail(epoch, error));
  }

  private fail(epoch: number, error: unknown): void {
    if (epoch !== this.epoch) return;
    this.log("One HDL live hierarchy unavailable. Using saved index. " + String(error));
    this.failed = true;
    this.stop();
  }

  private stop(): void {
    this.epoch++;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    for (const uri of this.open.keys()) this.publish(uri);
    this.open.clear();
    this.connection?.dispose();
    this.server?.kill();
    this.server = undefined;
    this.connection = undefined;
    this.ready = undefined;
  }

  public dispose(): void {
    this.disposed = true;
    for (const listener of this.listeners) listener.dispose();
    this.stop();
  }
}
