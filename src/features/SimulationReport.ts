import * as vscode from "vscode";
import * as path from "node:path";
import { realpath, stat } from "node:fs/promises";
import { isWithinRoot } from "../project/PathUtils";
import type { TestResult } from "../project/SimulationResults";

function sourceUri(folder: vscode.WorkspaceFolder, file: string): vscode.Uri {
  return folder.uri.with({ path:vscode.Uri.file(file).path });
}

async function stamp(file: string): Promise<string> {
  const info = await stat(file,{ bigint:true });
  return [info.ino,info.size,info.mtimeNs,info.ctimeNs].join("/");
}

export async function waveSnapshot(folder: vscode.WorkspaceFolder): Promise<Map<string,string>> {
  const root = await realpath(folder.uri.fsPath);
  const files = await vscode.workspace.findFiles(new vscode.RelativePattern(folder,"**/*.{vcd,fst,VCD,FST}"),
    "**/{.git,node_modules,.research}/**",1001);
  if (files.length > 1000) throw new Error("Too many waveforms for reliable change detection (limit 1000).");
  const entries = new Map<string,string>();
  for (const uri of files) {
    if (vscode.workspace.getWorkspaceFolder(uri)?.uri.toString() !== folder.uri.toString()) continue;
    if (isWithinRoot(root,await realpath(uri.fsPath))) entries.set(uri.fsPath,await stamp(uri.fsPath));
  }
  return entries;
}

interface Entry extends vscode.QuickPickItem {
  run: () => Promise<unknown>;
}

export class SimulationReport implements vscode.Disposable {
  private readonly history = new Map<string,TestResult[]>();
  private readonly diagnostics = vscode.languages.createDiagnosticCollection("one-verilog-simulation");
  private readonly output = vscode.window.createOutputChannel("one-verilog · Simulation");
  private readonly listeners = [
    vscode.commands.registerCommand("hdlToolkit.project.simulationResults", async () => {
      const folders = (vscode.workspace.workspaceFolders ?? []).filter(f => this.history.has(f.uri.toString()));
      const folder = folders.length === 1 ? folders[0] : (await vscode.window.showQuickPick(
        folders.map(f=>({label:f.name,detail:f.uri.fsPath,folder:f})),{title:"Simulation results"}))?.folder;
      if (folder) await this.show(folder);
      else if (!folders.length) void vscode.window.showInformationMessage("No simulation results in this session.");
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(e => {
      for (const folder of e.removed) this.reset(folder);
    }),
    vscode.workspace.onDidChangeTextDocument(event => {
      if (!event.contentChanges.length || !/\.s?v[h]?$/i.test(event.document.fileName)) return;
      const folder = vscode.workspace.getWorkspaceFolder(event.document.uri);
      if (folder) this.invalidate(folder);
    }),
  ];

  public dispose(): void {
    for (const listener of this.listeners) listener.dispose();
    this.diagnostics.dispose();
    this.output.dispose();
    this.history.clear();
  }

  private invalidate(folder: vscode.WorkspaceFolder): void {
    for (const result of this.history.get(folder.uri.toString()) ?? []) {
      if (result.stale) continue;
      result.stale = true;
      for (const step of result.steps) for (const item of step.diagnostics) this.diagnostics.delete(sourceUri(folder,item.path));
    }
  }

  public reset(folder: vscode.WorkspaceFolder): void {
    this.invalidate(folder);
    this.history.delete(folder.uri.toString());
  }

  public add(folder: vscode.WorkspaceFolder, result: TestResult): void {
    const key = folder.uri.toString();
    const records = this.history.get(key) ?? [];
    records.push(result);
    this.history.set(key,records);
    for (const step of result.steps) {
      this.output.appendLine(`[${folder.name}] ${step.label} · ${step.status} · ${step.elapsedMs} ms · exit ${step.exitCode ?? "—"}`);
      this.output.appendLine(step.output);
      if (result.stale) continue;
      for (const item of step.diagnostics) {
        const uri = sourceUri(folder,item.path);
        if (vscode.workspace.getWorkspaceFolder(uri)?.uri.toString() !== key) continue;
        const line = item.line-1;
        const severity = item.severity === "error" ? vscode.DiagnosticSeverity.Error :
          item.severity === "warning" ? vscode.DiagnosticSeverity.Warning : vscode.DiagnosticSeverity.Information;
        const diagnostic = new vscode.Diagnostic(new vscode.Range(line,0,line,1),item.message,severity);
        diagnostic.source = "Simulation · " + result.name;
        this.diagnostics.set(uri,[...(this.diagnostics.get(uri) ?? []),diagnostic]);
      }
    }
    this.output.show(true);
  }

  public async show(folder: vscode.WorkspaceFolder): Promise<void> {
    const entries: Entry[] = [];
    for (const result of this.history.get(folder.uri.toString()) ?? []) {
      for (const step of result.steps) {
        entries.push({label:step.label,description:`${step.status} · ${step.elapsedMs} ms · exit ${step.exitCode ?? "—"}${result.stale ? " · stale" : ""}`,
          detail:result.causes.map(f=>path.relative(folder.uri.fsPath,f)).join(", "),
          run:async () => this.output.show()});
        if (result.stale) continue;
        for (const item of step.diagnostics) {
          const uri = sourceUri(folder,item.path);
          if (vscode.workspace.getWorkspaceFolder(uri)?.uri.toString() !== folder.uri.toString()) continue;
          entries.push({label:"$(go-to-file) " + item.message,description:result.name,
            detail:path.relative(folder.uri.fsPath,item.path)+":"+item.line,run:async () => {
              if (result.stale) throw new Error("Source changed. Run the test again.");
              return vscode.window.showTextDocument(uri,{ selection:new vscode.Range(item.line-1,0,item.line-1,0) });
            }});
        }
      }
      for (const [file,version] of result.waves) {
        entries.push({label:"$(pulse) " + path.relative(folder.uri.fsPath,file), description:result.name,
          run:async () => {
            if (!vscode.workspace.isTrusted || !isWithinRoot(await realpath(folder.uri.fsPath),await realpath(file)) ||
                await stamp(file) !== version) throw new Error("Waveform changed or is unavailable. Run the test again.");
            const command = /\.fst$/i.test(file) ? "openFst" : "openVcdWaveform";
            return vscode.commands.executeCommand("hdlToolkit.waveform."+command,sourceUri(folder,file));
          }});
      }
    }
    const item = await vscode.window.showQuickPick(entries,{title:"Simulation · " + folder.name, matchOnDetail:true});
    if (item) await item.run();
  }
}
