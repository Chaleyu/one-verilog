import * as vscode from "vscode";
import { fileURLToPath } from "node:url";
import * as path from "node:path";
import { nativeUri, sameFile, type CoreReport, type Location } from "../project/CoreProject";
import type { LiveHierarchyController } from "./LiveHierarchyController";
import type { ProjectWorkspaceController } from "./ProjectWorkspaceController";

export type Compiler = "slang" | "verilator" | "iverilog" | "ghdl" | "bsc";
type Group = "sv" | "ghdl" | "bsc";
export type CompilerInput = Pick<CoreReport,"schema" | "rootUri" | "revision" | "inputDigest" | "snapshotDigest" | "openVersions"> & {
  xpr?: string;
  sources: {path:string}[];
};

function groupFor(file: string): Group | undefined {
  if (/\.vhdl?$/iu.test(file) || path.basename(file) === "vhdl.f") return "ghdl";
  if (/\.bsv$/iu.test(file) || path.basename(file) === "bsv.f") return "bsc";
  if (/\.(s?vh?|vl|f|fl|xpr)$/iu.test(file)) return "sv";
  return undefined;
}

function toolsFor(group: Group) {
  return projectTools().filter(t => group === "sv" ? t !== "ghdl" && t !== "bsc" : t === group);
}

function runKey(uri: vscode.Uri, group: Group) {
  return group + ":" + uri.toString();
}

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
    x === "slang" || x === "iverilog" || x === "verilator" || x === "ghdl" || x === "bsc"))];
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
      const group = groupFor(doc.fileName);
      const root = vscode.workspace.getWorkspaceFolder(doc.uri);
      if (group && root) this.clear(runKey(root.uri,group));
      if (root && /\.xpr$/iu.test(doc.fileName)) {
        this.clear(runKey(root.uri,"ghdl"));
        this.clear(runKey(root.uri,"bsc"));
      }
    };
    const changed = (uri: vscode.Uri, group: Group) => {
      const key = runKey(uri,group);
      const pending = this.saves.get(key);
      this.clear(key);
      if (pending) this.schedule(pending,group);
    };
    const files = vscode.workspace.createFileSystemWatcher("**/*.{[vV][hH][dD],[vV][hH][dD][lL],[bB][sS][vV],[xX][pP][rR],f}");
    const disk = (uri:vscode.Uri) => {
      const group = groupFor(uri.fsPath);
      const root = vscode.workspace.getWorkspaceFolder(uri);
      if (root && group && group !== "sv") changed(root.uri,group);
      if (root && /\.xpr$/iu.test(uri.fsPath)) {
        changed(root.uri,"ghdl");
        changed(root.uri,"bsc");
      }
    };
    this.subscriptions = [
      files, files.onDidCreate(disk),files.onDidChange(disk),files.onDidDelete(disk),
      live.onStopped(() => this.reset()),
      projects.onRootChanged(uri => changed(uri,"sv")),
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
        const group = groupFor(doc.fileName);
        if (!group || /\.(f|fl|xpr)$/iu.test(doc.fileName) || !toolsFor(group).length) return;
        const root = vscode.workspace.getWorkspaceFolder(doc.uri);
        if (!root) return;
        this.schedule(root,group);
      }),
      vscode.commands.registerCommand("OneHDL.core.checkProject", () => {
        const uri = vscode.window.activeTextEditor?.document.uri;
        const root = uri ? vscode.workspace.getWorkspaceFolder(uri) : vscode.workspace.workspaceFolders?.[0];
        if (!root || !projectTools().length)
          return vscode.window.showWarningMessage("Select an HDL workspace and enable OneHDL.core.projectDiagnostics in User Settings.");
        const group = uri && groupFor(uri.fsPath);
        const groups: Group[] = group ? [group] : ["sv","ghdl","bsc"];
        const selected = groups.filter(g => toolsFor(g).length);
        if (!selected.length) return vscode.window.showWarningMessage("Enable a compiler for the active language in OneHDL.core.projectDiagnostics.");
        return Promise.all(selected.map(g => this.check(root,true,g)));
      }),
    ];
  }

  private schedule(root: vscode.WorkspaceFolder, group: Group) {
    const key = runKey(root.uri,group);
    this.clear(key);
    this.saves.set(key,root);
    this.timers.set(key, setTimeout(() => void this.check(root,false,group), 400));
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

  private async check(root: vscode.WorkspaceFolder, manual: boolean, group: Group) {
    const key = runKey(root.uri,group);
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
      if (group === "sv" && !await this.projects.waitForScheduledChanges(root.uri)) return;
      if (!current()) return;
      const xpr = this.projects.boundXpr(root);
      const graph = group === "sv" ? await this.projects.coreProject(root.uri)
        : await this.live.compilerProject(root,group,xpr && path.relative(root.uri.fsPath,xpr));
      if (!current()) return;
      const results = new Map<string, vscode.Diagnostic[]>();
      const members = new Set(graph.sources.map(s => nativeUri(path.resolve(root.uri.fsPath,s.path))));
      for (const doc of vscode.workspace.textDocuments) {
        const file = nativeUri(doc.uri.fsPath);
        if (doc.isDirty && group !== "sv" && file === nativeUri(path.join(root.uri.fsPath,group === "ghdl" ? "vhdl.f":"bsv.f")))
          throw new Error("Save the compiler file list before checking.");
        if (doc.isDirty && members.has(file) && graph.openVersions[file] !== doc.version)
          throw new Error("Save or synchronize modified project sources before checking.");
      }
      await Promise.all(toolsFor(group).map(async tool => {
        const job = new vscode.CancellationTokenSource();
        run.jobs.add(job);
        try {
          const report = await this.live.compile(graph,tool,job);
          if (!current()) return;
          for (const [file, items] of Object.entries(report.editorDiagnostics)) {
            if (!members.has(file) || !sameFile(file, nativeUri(fileURLToPath(file)))) continue;
            const uri = root.uri.with({path: vscode.Uri.file(fileURLToPath(file)).path});
            if (vscode.workspace.getWorkspaceFolder(uri)?.uri.toString() !== root.uri.toString()) continue;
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
