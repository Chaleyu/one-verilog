import * as vscode from "vscode";
import { fileURLToPath } from "node:url";
import * as path from "node:path";
import { nativeUri, sameFile, type CoreReport, type Location } from "../project/CoreProject";
import type { LiveHierarchyController } from "./LiveHierarchyController";
import type { ProjectWorkspaceController } from "./ProjectWorkspaceController";

export type Compiler = "slang" | "verilator" | "iverilog";
interface Message {
  range: Location["range"];
  message: string;
  severity: number;
  source: string;
  code?: string;
}
export interface CompilerReport {
  schema: number;
  tool: Compiler;
  project: Pick<CoreReport,"revision" | "rootUri" | "inputDigest" | "snapshotDigest">;
  status: string;
  stderr: string;
  editorDiagnostics: Record<string, Message[]>;
}

// Only the user's machine setting can grant access to a compiler.
export function projectTools(): Compiler[] {
  const value = vscode.workspace.getConfiguration("OneHDL").inspect<unknown>("core.projectDiagnostics")?.globalValue;
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((x): x is Compiler =>
    x === "slang" || x === "iverilog" || x === "verilator"))];
}

interface Run {
  keys: Set<vscode.Uri>;
  jobs: Set<vscode.CancellationTokenSource>;
}

export class CoreDiagnostics implements vscode.Disposable {
  private readonly runs = new Map<string, Run>();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly saves = new Map<string, vscode.WorkspaceFolder>();
  private readonly subscriptions: vscode.Disposable[];
  private readonly diagnostics = vscode.languages.createDiagnosticCollection("one-hdl-project");
  private disposed = false;

  constructor(private readonly projects: ProjectWorkspaceController,
              private readonly live: LiveHierarchyController,
              private readonly log: (message:string) => void) {
    const invalidate = (doc: vscode.TextDocument) => {
      if (!/\.(s?vh?|vl|f|fl|xpr)$/iu.test(doc.fileName)) return;
      const root = vscode.workspace.getWorkspaceFolder(doc.uri);
      if (root) this.clear(root.uri.toString());
    };
    this.subscriptions = [
      live.onStopped(() => this.reset()),
      projects.onRootChanged(uri => {
        const key = uri.toString();
        const pending = this.saves.get(key);
        this.clear(key);
        if (pending) this.schedule(pending);
      }),
      vscode.workspace.onDidChangeTextDocument(e => { if (e.contentChanges.length) invalidate(e.document); }),
      vscode.workspace.onDidCloseTextDocument(invalidate),
      vscode.workspace.onDidOpenTextDocument(invalidate),
      vscode.workspace.onDidChangeWorkspaceFolders(() => this.reset()),
      vscode.workspace.onDidChangeConfiguration(e => {
        if (e.affectsConfiguration("OneHDL.core.projectDiagnostics")) {
          this.reset();
          live.restart();
        }
      }),
      vscode.workspace.onDidSaveTextDocument(doc => {
        if (!projectTools().length || !["systemverilog","verilog"].includes(doc.languageId)) return;
        const root = vscode.workspace.getWorkspaceFolder(doc.uri);
        if (!root) return;
        this.schedule(root);
      }),
      vscode.commands.registerCommand("OneHDL.core.checkProject", () => {
        const uri = vscode.window.activeTextEditor?.document.uri;
        const root = uri ? vscode.workspace.getWorkspaceFolder(uri) : vscode.workspace.workspaceFolders?.[0];
        if (!root || !projectTools().length)
          return vscode.window.showWarningMessage("Select an HDL workspace and enable OneHDL.core.projectDiagnostics in User Settings.");
        return this.check(root, true);
      }),
    ];
  }

  private schedule(root: vscode.WorkspaceFolder) {
    const key = root.uri.toString();
    this.clear(key);
    this.saves.set(key,root);
    this.timers.set(key, setTimeout(() => void this.check(root, false), 400));
  }

  private clear(key: string, cancelSave = true) {
    if (cancelSave) {
      clearTimeout(this.timers.get(key));
      this.timers.delete(key);
      this.saves.delete(key);
    }
    const run = this.runs.get(key);
    this.runs.delete(key);
    if (!run) return;
    for (const job of run.jobs) job.cancel();
    for (const uri of run.keys) this.diagnostics.delete(uri);
  }

  private async check(root: vscode.WorkspaceFolder, manual: boolean) {
    const key = root.uri.toString();
    this.clear(key,manual);
    if (this.disposed || !vscode.workspace.isTrusted) return;
    const run: Run = { keys: new Set(), jobs: new Set() };
    this.runs.set(key, run);
    const current = () => this.runs.get(key) === run && vscode.workspace.isTrusted && !this.disposed;
    const fail = (message: string) => {
      if (!current()) return;
      this.log("Core project diagnostics · " + message);
      if (manual) void vscode.window.showWarningMessage(message);
    };
    try {
      if (!await this.projects.waitForScheduledChanges(root.uri) || !current()) return;
      const graph = await this.projects.coreProject(root.uri);
      if (!current()) return;
      const results = new Map<string, vscode.Diagnostic[]>();
      const members = new Set(graph.sources.map(s => nativeUri(path.resolve(root.uri.fsPath,s.path))));
      for (const doc of vscode.workspace.textDocuments) {
        const file = nativeUri(doc.uri.fsPath);
        if (doc.isDirty && members.has(file) && graph.openVersions[file] !== doc.version)
          throw new Error("Save or synchronize modified project sources before checking.");
      }
      await Promise.all(projectTools().map(async tool => {
        const job = new vscode.CancellationTokenSource();
        run.jobs.add(job);
        try {
          const report = await this.live.compile(graph,tool,job);
          if (!current()) return;
          for (const [file, items] of Object.entries(report.editorDiagnostics)) {
            if (!members.has(file) || !sameFile(file, nativeUri(fileURLToPath(file)))) continue;
            const uri = root.uri.with({path: vscode.Uri.file(fileURLToPath(file)).path});
            if (vscode.workspace.getWorkspaceFolder(uri)?.uri.toString() !== key) continue;
            const group = results.get(file) ?? [];
            for (const item of items) {
              const {start,end} = item.range;
              const diagnostic = new vscode.Diagnostic(new vscode.Range(start.line,start.character,end.line,end.character),
                item.message, item.severity - 1);
              diagnostic.source = item.source;
              diagnostic.code = item.code;
              group.push(diagnostic);
            }
            results.set(file,group);
            run.keys.add(uri);
            this.diagnostics.set(uri,group);
          }
          if (report.status !== "success" && !Object.keys(report.editorDiagnostics).length)
            fail(tool + " · " + report.status + " " + report.stderr.split("\n")[0]);
        } catch (e) {
          fail(tool + " · " + String(e));
        } finally {
          run.jobs.delete(job);
          job.dispose();
        }
      }));
    } catch (e) {
      fail(String(e));
    } finally {
      if (current()) {
        this.saves.delete(key);
        this.timers.delete(key);
      }
    }
  }

  private reset() {
    for (const key of [...this.timers.keys(), ...this.runs.keys()]) this.clear(key);
  }

  dispose() {
    this.disposed = true;
    this.reset();
    this.diagnostics.dispose();
    this.subscriptions.forEach(s => s.dispose());
  }
}
