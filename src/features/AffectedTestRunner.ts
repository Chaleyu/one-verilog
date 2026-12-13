import * as vscode from "vscode";
import { type SimulationStep } from "../project/ChangedTests";
import type { ProjectWorkspaceController } from "./ProjectWorkspaceController";
import type { GenerationController } from "./GenerationController";

import { changedWaves, executeSimulationStep, type TestResult } from "../project/SimulationResults";
import { SimulationReport, waveSnapshot } from "./SimulationReport";

export class AffectedTestRunner implements vscode.Disposable {
  private readonly reports = new SimulationReport();
  private readonly active = new Map<string,AbortController>();
  private readonly folders = vscode.workspace.onDidChangeWorkspaceFolders(e => {
    for (const folder of e.removed) this.active.get(folder.uri.toString())?.abort();
  });

  public dispose(): void {
    for (const job of this.active.values()) job.abort();
    this.folders.dispose();
    this.reports.dispose();
  }

  constructor(private readonly projects: ProjectWorkspaceController, private readonly generation: GenerationController) {}

  public async run(saved: boolean): Promise<boolean> {
    const resource = vscode.window.activeTextEditor?.document.uri;
    const activeFolder = resource && vscode.workspace.getWorkspaceFolder(resource);
    if (!saved && !activeFolder) throw new Error("Open a project file to run its affected tests.");
    const folder = activeFolder ?? await vscode.window.showWorkspaceFolderPick();
    if (!folder) return false;
    const key = folder.uri.toString();
    if (!vscode.workspace.isTrusted || !["file","vscode-remote"].includes(folder.uri.scheme)) {
      throw new Error("Simulation requires a trusted native workspace.");
    }
    if (this.active.has(key)) throw new Error("An affected-test run is already active in this project.");
    const job = new AbortController();
    this.active.set(key,job);
    try {
      const changes = await this.projects.testsForChanges(folder,saved ? undefined : resource);
      const affected = changes.tests;
      if(changes.reasons.length)void vscode.window.showWarningMessage(
        "Widen regression and review dynamic tests. Saved changes stay pending. "+changes.reasons.join(", "));
      if (!affected.length) {
        void vscode.window.showInformationMessage("No matching tests. Save HDL changes and check the project dependencies.");
        return false;
      }
      const choices = affected.map(test => ({ label:test.name, description:test.chainText,
        detail:test.corePaths?.length ? test.corePaths.map(chain=>chain.join(" → ")).join(" | ") :
          test.filePath + " · " + test.causes.join(", "), test }));
      const selection = await vscode.window.showQuickPick(choices, {
        title:changes.reasons.length?"Review wider regression":"Review affected tests", canPickMany:true, matchOnDetail:true, placeHolder:"Select one or more tests to preview",
      });
      if (!selection?.length) return false;
      let started = false;
      for (const {test} of selection) {
        job.signal.throwIfAborted();
        changes.ensureCurrent();
        const preview = await this.generation.previewSimulationTask({
          declarationId:test.declarationId, resource:folder.uri.with({ path:vscode.Uri.file(test.filePath).path }),
        });
        if (!preview) return false;
        if (preview.rootUri?.toString() !== key) throw new Error("Simulation preview changed workspace root.");
        const template = JSON.parse(preview.content) as { tasks: SimulationStep[] };
        const answer = await vscode.window.showWarningMessage("Compile and run " + test.name + " in " + folder.name + "?",
          { modal:true, detail:template.tasks.map(t => t.label + " · " + t.command).join("\n") }, "Run Test");
        if (answer !== "Run Test") return false;
        if (preview.document.getText().replaceAll("\r\n","\n") !== preview.content.replaceAll("\r\n","\n")) throw new Error("Task preview changed. Review the generated tasks again.");
        if (!started) {
          this.reports.reset(folder);
          started = true;
        }
        const result: TestResult = {name:test.name, causes:test.causes, steps:[], waves:new Map()};
        let before:Map<string,string>|undefined;
        let success = false;
        try {
          success = await vscode.window.withProgress({ location:vscode.ProgressLocation.Notification,
            title:"Simulation · " + test.name, cancellable:true }, async (progress,token) => {
            const cancel = token.onCancellationRequested(() => job.abort());
            try {
              if (!template.tasks.length) throw new Error("Empty simulation task list.");
              for (const task of template.tasks) {
                changes.ensureCurrent();
                if(task===template.tasks[template.tasks.length-1])before=await this.waves(folder);
                job.signal.throwIfAborted();
                changes.ensureCurrent();
                progress.report({message:task.label});
                const step = await executeSimulationStep(folder.uri.fsPath,task,job.signal);
                result.steps.push(step);
                changes.ensureCurrent();
                if (step.status !== "passed") return false;
              }
              return true;
            } finally { cancel.dispose(); }
          });
        } catch (error) {
          result.stale = true;
          throw error;
        } finally {
          if (before && !job.signal.aborted && !result.stale) {
            const after = await this.waves(folder);
            if (after) result.waves = changedWaves(before,after);
          }
          if (vscode.workspace.workspaceFolders?.some(f => f.uri.toString() === key) && this.active.get(key) === job) {
            this.reports.add(folder,result);
          }
        }
        if (!success) {
          if (!job.signal.aborted) await this.reports.show(folder);
          return false;
        }
      }
      changes.ensureCurrent();
      if (saved) changes.acknowledge(selection.map(s=>s.test.declarationId));
      await this.reports.show(folder);
      return true;
    } finally {
      this.active.delete(key);
    }
  }

  private async waves(folder: vscode.WorkspaceFolder) {
    try { return await waveSnapshot(folder); }
    catch (error) {
      void vscode.window.showWarningMessage("Waveform scan skipped: " + String(error));
      return undefined;
    }
  }
}
