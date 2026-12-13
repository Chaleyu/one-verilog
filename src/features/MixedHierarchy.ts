import * as vscode from "vscode";
import { nativeUri, type Location, type Target } from "../project/CoreProject";
import type { ProjectWorkspaceController } from "./ProjectWorkspaceController";

export interface DesignReport {
  schema: number;
  rootUri: string;
  xpr: string | null;
  target: Target;
  snapshotDigest: string;
  openVersions: Record<string, number>;
  sources: {path: string; language: string; library: string}[];
  sourceUris: string[];
  nodes: {source: number; kind: string; name: string; selection: Location["range"]}[];
  edges: {source: number; from: number | null; target: string; kind: string;
    instance: string | null; state: string; candidates: number[]; crossLanguage: boolean}[];
  roots: number[];
  topCandidates: number[];
  cycles: number[][];
  completeness: string;
  issues: string[];
}

interface Choice extends vscode.QuickPickItem {
  id?: number;
  action?: "back" | "open";
}

// Expand just one level at a time. An instance path can revisit a shared node
// but recursive edges must not create an unbounded picker.
export async function browseDesign(projects: ProjectWorkspaceController) {
  const resource = vscode.window.activeTextEditor?.document.uri;
  const folder = resource && vscode.workspace.getWorkspaceFolder(resource)
    || (vscode.workspace.workspaceFolders?.length === 1 ? vscode.workspace.workspaceFolders[0]
      : await vscode.window.showWorkspaceFolderPick());
  if (!folder) return;
  try {
    const target = await vscode.window.showQuickPick(
      [{ label: "Design", target: "design" as const }, { label: "Simulation (Vivado)", target: "simulation" as const }],
      { title: "Mixed HDL Hierarchy", placeHolder: folder.name });
    if (!target) return;
    const report = await projects.coreDesign(folder.uri, target.target);
    const { nodes, edges, roots, topCandidates } = report;
    const path: number[] = [];
    const entry = (id: number, prefix = ""): Choice => {
      const n = nodes[id];
      const file = report.sources[n.source];
      return { id, label: prefix + n.name, description: [file.language, file.library || "work", n.kind].join(" · "),
        detail: file.path + " · " + (n.selection.start.line + 1) };
    };
    while (true) {
      const current = path.at(-1);
      const choices: Choice[] = [];
      if (current === undefined) {
        for (const id of new Set([...topCandidates, ...roots, ...nodes.keys()])) {
          choices.push(entry(id,topCandidates.includes(id) ? "$(target) " : roots.includes(id) ? "$(symbol-module) " : ""));
        }
      } else {
        choices.push({label:"$(arrow-left) Back",action:"back"},
          {...entry(current,"$(go-to-file) Open "),action:"open"});
        for (const e of edges) {
          if (e.from !== current && !(e.kind === "import" && e.source === nodes[current].source)) continue;
          const prefix = (e.instance ?? e.kind) + " → ";
          if (!e.candidates.length) choices.push({ label: prefix + e.target, description: "Unresolved" });
          for (const child of e.candidates) {
            const reason = path.includes(child) ? "Cycle" : e.state === "ambiguous" ? "Candidate" : "";
            choices.push(entry(child,prefix + (reason ? "[" + reason + "] " : "")));
          }
        }
      }
      if (!choices.length) {
        void vscode.window.showWarningMessage(report.issues[0] ?? "No HDL declarations in the selected project.");
        return;
      }
      const choice = await vscode.window.showQuickPick(choices,{
        title: [folder.name, ...path.map(i => nodes[i].name)].join(" / "),
        placeHolder: report.issues[0] ?? (report.completeness + " · " + report.cycles.length + " cycles"),
        matchOnDetail: true,
      });
      if (!choice) return;
      if (choice.action === "back") { path.pop(); continue; }
      if (choice.id === undefined) continue;
      if (choice.action === "open") {
        const now = await projects.coreDesign(folder.uri, target.target);
        if (now.snapshotDigest !== report.snapshotDigest) throw new Error("Project changed. Reopen the hierarchy.");
        const node = nodes[choice.id];
        const uri = vscode.Uri.joinPath(folder.uri,report.sources[node.source].path);
        if (nativeUri(uri.fsPath) !== report.sourceUris[node.source] ||
          vscode.workspace.getWorkspaceFolder(uri)?.uri.toString() !== folder.uri.toString())
          throw new Error("Source outside active project.");
        const { start, end } = node.selection;
        await vscode.window.showTextDocument(uri,{ selection: new vscode.Range(start.line,start.character,end.line,end.character) });
        return;
      }
      if (!path.includes(choice.id)) path.push(choice.id);
    }
  } catch (error) {
    void vscode.window.showWarningMessage("Mixed HDL hierarchy · " + String(error));
  }
}
