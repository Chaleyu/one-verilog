import * as vscode from "vscode";
import { runSimulationSteps, type SimulationStep } from "../project/ChangedTests";
import type { ProjectWorkspaceController } from "./ProjectWorkspaceController";
import type { GenerationController } from "./GenerationController";

// Subscribe before launch so a short-lived compiler cannot race the listener.
// Task end without a process result (including cancellation) must fail closed.
export async function runStep(folder: vscode.WorkspaceFolder, step: SimulationStep): Promise<number | undefined> {
  const task = new vscode.Task(
    { type:"one-verilog-simulation", task:step.label }, folder, step.label, "one-verilog",
    new vscode.ProcessExecution(step.command,step.args ?? [],{ cwd:step.options?.cwd ?? folder.uri.fsPath }),[],
  );
  task.presentationOptions = { reveal:vscode.TaskRevealKind.Always, panel:vscode.TaskPanelKind.Dedicated, clear:true };
  const early = new Map<vscode.TaskExecution,number | undefined>();
  let running: vscode.TaskExecution | undefined;
  let finish: (code: number | undefined) => void;
  const result = new Promise<number | undefined>(resolve => { finish = resolve; });
  function ended(execution: vscode.TaskExecution, code?: number): void {
    if (execution === running) finish(code);
    else if (!running && !early.has(execution)) early.set(execution,code);
  }
  const processEnd = vscode.tasks.onDidEndTaskProcess(e => ended(e.execution,e.exitCode));
  const taskEnd = vscode.tasks.onDidEndTask(e => ended(e.execution));
  try {
    running = await vscode.tasks.executeTask(task);
    return early.has(running) ? early.get(running) : await result;
  } finally {
    processEnd.dispose();
    taskEnd.dispose();
  }
}

export class AffectedTestRunner {
  private readonly running = new Set<string>();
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
    if (this.running.has(key)) throw new Error("An affected-test run is already active in this project.");
    this.running.add(key);
    try {
      const changes = await this.projects.testsForChanges(folder,saved ? undefined : resource);
      const affected = changes.tests;
      if (!affected.length) {
        void vscode.window.showInformationMessage("No matching tests. Save HDL changes and check the project dependencies.");
        return false;
      }
      const choices = affected.map(test => ({ label:test.name, description:test.chainText,
        detail:test.filePath + " · " + test.causes.join(", "), test }));
      const selection = await vscode.window.showQuickPick(choices, {
        title:"Review affected tests", canPickMany:true, matchOnDetail:true, placeHolder:"Select one or more tests to preview",
      });
      if (!selection?.length) return false;
      for (const {test} of selection) {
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
        await runSimulationSteps(template.tasks,step => {
          changes.ensureCurrent();
          return runStep(folder,step);
        });
      }
      void vscode.window.showInformationMessage("Completed " + selection.length + " test(s) with zero exit codes. Review simulation output.");
      return true;
    } finally {
      this.running.delete(key);
    }
  }
}
