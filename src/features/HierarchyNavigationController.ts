import * as vscode from "vscode";

import {
  buildHierarchyNavigation,
  findCurrentDeclaration,
  type HierarchyDirection,
  type HierarchyNavigationDeclaration,
  type HierarchyNavigationTarget,
} from "../project/HierarchyNavigation";
import type { StaticDeclaration } from "../project/ProjectTypes";
import type { ProjectWorkspaceController } from "./ProjectWorkspaceController";

/**
 * Jump from the current module/entity to a parent instance or a child module/entity.
 * The graph comes from the static index, so no simulator or language server is needed.
 */
export class HierarchyNavigationController implements vscode.Disposable {
  private readonly subscriptions: vscode.Disposable[] = [];

  public constructor(
    private readonly projects: ProjectWorkspaceController,
    private readonly log: (message: string) => void,
  ) {
    this.subscriptions.push(
      vscode.commands.registerCommand("OneVerilog.hierarchy.goParent", () => this.navigate("parent")),
      vscode.commands.registerCommand("OneVerilog.hierarchy.goChild", () => this.navigate("child")),
      vscode.commands.registerCommand("OneVerilog.hierarchy.cycle", () => this.cycle()),
    );
  }

  public dispose(): void {
    for (const subscription of this.subscriptions.splice(0).reverse()) subscription.dispose();
  }

  private context(): {
    readonly declarations: readonly StaticDeclaration[];
    readonly current: HierarchyNavigationDeclaration | undefined;
    readonly editor: vscode.TextEditor;
  } | undefined {
    const editor = vscode.window.activeTextEditor;
    if (editor === undefined || !["verilog", "systemverilog", "vhdl"].includes(editor.document.languageId)) return undefined;
    const declarations = this.projects.declarations(editor.document.uri);
    if (declarations.length === 0) return undefined;
    const current = findCurrentDeclaration(declarations, editor.document.uri.fsPath, editor.document.offsetAt(editor.selection.active));
    return { declarations, current, editor };
  }

  private async navigate(direction: HierarchyDirection): Promise<void> {
    const context = this.context();
    if (context?.current === undefined) {
      void vscode.window.showInformationMessage("Place the cursor inside an indexed module/entity first.");
      return;
    }
    const index = buildHierarchyNavigation(context.declarations);
    const targets = direction === "parent"
      ? index.parentTargets(context.current)
      : index.childTargets(context.current);
    await this.pickAndOpen(targets, direction);
  }

  private async cycle(): Promise<void> {
    const context = this.context();
    if (context?.current === undefined) {
      void vscode.window.showInformationMessage("Place the cursor inside an indexed module/entity first.");
      return;
    }
    const index = buildHierarchyNavigation(context.declarations);
    const next = index.cycleTarget(context.current, "child")
      ?? index.cycleTarget(context.current, "parent");
    if (next === undefined) {
      void vscode.window.showInformationMessage("No sibling/parent/child declaration is available for cycling.");
      return;
    }
    await this.open(next);
  }

  private async pickAndOpen(
    targets: readonly HierarchyNavigationTarget[],
    direction: HierarchyDirection,
  ): Promise<void> {
    if (targets.length === 0) {
      void vscode.window.showInformationMessage(`No ${direction} declaration was found in the static index.`);
      return;
    }
    if (targets.length === 1) {
      await this.open(targets[0]!);
      return;
    }
    const selected = await vscode.window.showQuickPick(
      targets.map((target) => ({
        label: `${target.declarationKind} ${target.declarationName}`,
        description: `${target.instanceName} · ${vscode.workspace.asRelativePath(target.filePath)}:${target.line + 1}`,
        target,
      })),
      { placeHolder: `Select ${direction} declaration` },
    );
    if (selected !== undefined) await this.open(selected.target);
  }

  private async open(target: HierarchyNavigationTarget): Promise<void> {
    try {
      const document = await vscode.workspace.openTextDocument(vscode.Uri.file(target.filePath));
      const position = new vscode.Position(target.line, target.column);
      const editor = await vscode.window.showTextDocument(document, {
        preview: false,
        selection: new vscode.Range(position, position),
      });
      editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
      this.log(`hierarchy ${target.direction}: ${target.declarationName} (${vscode.workspace.asRelativePath(target.filePath)}:${target.line + 1})`);
    } catch (error) {
      this.log(`hierarchy navigation failed: ${String(error)}`);
      void vscode.window.showWarningMessage(`Unable to open ${target.filePath}: ${String(error)}`);
    }
  }
}
