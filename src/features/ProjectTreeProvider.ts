import * as vscode from "vscode";

import { hierarchyTreeDescription } from "../project/HierarchyPresentation";
import type { ProjectManager } from "../project/ProjectManager";
import type {
  HierarchyNode,
  ProjectSnapshot,
  StaticDeclaration,
  StaticInstance,
} from "../project/ProjectTypes";

export class ProjectRootItem extends vscode.TreeItem {
  public constructor(
    public readonly manager: ProjectManager,
    public readonly folder: vscode.WorkspaceFolder,
  ) {
    super(folder.name, vscode.TreeItemCollapsibleState.Expanded);
    this.id = `root:${folder.uri.toString()}`;
    this.contextValue = "hdlToolkit.projectRoot";
    this.update();
  }

  public update(): void {
    const snapshot = this.manager.snapshot();
    this.label = this.folder.name;
    this.collapsibleState = vscode.TreeItemCollapsibleState.Expanded;
    this.description = this.descriptionFor(snapshot);
    this.tooltip = new vscode.MarkdownString([
      `**${this.folder.name}**`,
      "",
      `Root: \`${this.folder.uri.toString()}\``,
      `Status: ${snapshot.status}`,
      `Declarations: ${String(snapshot.declarations.length)}`,
      snapshot.durationMs !== undefined ? `Duration: ${String(snapshot.durationMs)} ms` : undefined,
    ].filter((line): line is string => line !== undefined).join("\n"));
    this.iconPath = new vscode.ThemeIcon(
      snapshot.status === "ready" ? "folder"
        : snapshot.status === "missing-tool" ? "warning"
          : snapshot.status === "failed" ? "error"
            : "loading~spin",
    );
  }

  private descriptionFor(snapshot: ProjectSnapshot): string {
    if (snapshot.status === "indexing") return "indexing…";
    if (snapshot.status === "missing-tool") return "SV index unavailable";
    if (snapshot.status === "cancelled") return "cancelled";
    if (snapshot.status === "failed") return "index failed";
    if (snapshot.status === "idle") return "not indexed";
    return `${String(snapshot.declarations.length)} declarations`;
  }
}

export interface ProjectTreeRecord {
  readonly manager: ProjectManager;
  readonly node: HierarchyNode;
  readonly declaration?: StaticDeclaration;
  readonly instance?: StaticInstance;
  readonly parentFile?: string;
}

export class ProjectHierarchyItem extends vscode.TreeItem {
  public constructor(
    public readonly manager: ProjectManager,
    public readonly record: ProjectTreeRecord,
  ) {
    const snapshot = manager.snapshot();
    super(record.node.label, record.node.children.length > 0
      ? vscode.TreeItemCollapsibleState.Collapsed
      : vscode.TreeItemCollapsibleState.None);
    this.id = `${snapshot.root}:${record.node.key}`;
    this.contextValue = record.node.instance === undefined
      ? "hdlToolkit.projectDeclaration"
      : "hdlToolkit.projectInstance";
    const sourcePath = record.instance?.filePath ?? record.declaration?.filePath;
    this.description = hierarchyTreeDescription(
      record.node.state,
      record.node.detail,
      sourcePath,
    );
    if (record.node.state !== "resolved") {
      this.iconPath = new vscode.ThemeIcon(
        record.node.state === "cycle" ? "sync"
          : record.node.state === "ambiguous" ? "warning"
            : "question",
      );
    } else if (record.node.instance?.origin === "generate") {
      this.iconPath = new vscode.ThemeIcon("warning", new vscode.ThemeColor("problemsWarningIcon.foreground"));
    } else {
      this.iconPath = new vscode.ThemeIcon(record.node.instance ? "symbol-method" : "symbol-module");
    }
    const sourceSpan = record.instance?.nameSpan ?? record.declaration?.nameSpan;
    if (sourcePath && sourceSpan) {
      this.command = {
        command: "hdlToolkit.openProjectLocation",
        title: "Open source location",
        arguments: [vscode.Uri.file(sourcePath), sourceSpan.start.line, sourceSpan.start.column],
      };
    }
    this.tooltip = new vscode.MarkdownString([
      `**${record.node.label}**`,
      "",
      record.node.detail,
      record.instance
        ? `Instance type: \`${record.instance.typeName || "unknown"}\``
        : undefined,
      record.instance?.library
        ? `Library: \`${record.instance.library}\``
        : undefined,
      record.instance?.architecture
        ? `Architecture: \`${record.instance.architecture}\``
        : undefined,
      record.instance?.origin === "generate"
        ? "Generate region: static CST candidate only; elaboration is not inferred."
        : undefined,
      sourcePath
        ? `Source: \`${sourcePath}\``
        : undefined,
    ].filter((line): line is string => line !== undefined).join("\n"));
  }
}

export class ProjectStatusItem extends vscode.TreeItem {
  public constructor(
    public readonly manager: ProjectManager,
    message: string,
  ) {
    super(message, vscode.TreeItemCollapsibleState.None);
    this.id = `status:${manager.snapshot().root}:${manager.snapshot().generation}`;
    this.contextValue = "hdlToolkit.projectStatus";
    this.iconPath = new vscode.ThemeIcon(
      manager.snapshot().status === "missing-tool" ? "warning" : "info",
    );
  }
}

export type ProjectTreeElement =
  | ProjectRootItem
  | ProjectHierarchyItem
  | ProjectStatusItem;

function declarationFor(
  manager: ProjectManager,
  node: HierarchyNode,
): StaticDeclaration | undefined {
  return manager.declaration(node.declarationId);
}

function instanceRecord(
  manager: ProjectManager,
  node: HierarchyNode,
  parentFile?: string,
): ProjectTreeRecord {
  return {
    manager,
    node,
    declaration: declarationFor(manager, node),
    instance: node.instance,
    parentFile,
  };
}

function statusMessage(snapshot: ProjectSnapshot): string | undefined {
  if (snapshot.status === "missing-tool") {
    return "SystemVerilog index unavailable: verible-verilog-syntax is missing or native tools are disabled.";
  }
  if (snapshot.status === "cancelled") return "Project indexing cancelled.";
  if (snapshot.status === "failed") return "Project indexing failed; see one-verilog-toolkit log.";
  if (snapshot.status === "indexing") return "Indexing project…";
  if (snapshot.status === "ready" && snapshot.declarations.length === 0) {
    return "No HDL declarations indexed.";
  }
  return undefined;
}

export class ProjectTreeDataProvider
implements vscode.TreeDataProvider<ProjectTreeElement> {
  private readonly changed = new vscode.EventEmitter<ProjectTreeElement | undefined>();
  public readonly onDidChangeTreeData = this.changed.event;
  private managers = new Map<string, { readonly manager: ProjectManager; readonly folder: vscode.WorkspaceFolder }>();
  private rootItems = new Map<string, ProjectRootItem>();

  public setProjects(
    projects: readonly { readonly manager: ProjectManager; readonly folder: vscode.WorkspaceFolder }[],
  ): void {
    const nextManagers = new Map(projects.map((item) =>
      [item.folder.uri.toString(), item]));
    const nextRootItems = new Map<string, ProjectRootItem>();
    for (const [key, item] of nextManagers) {
      const existing = this.rootItems.get(key);
      if (existing?.manager === item.manager && existing.folder === item.folder) {
        existing.update();
        nextRootItems.set(key, existing);
      } else {
        nextRootItems.set(key, new ProjectRootItem(item.manager, item.folder));
      }
    }
    this.managers = nextManagers;
    this.rootItems = nextRootItems;
    this.changed.fire(undefined);
  }

  public refreshAll(): void {
    this.changed.fire(undefined);
  }

  public refreshRoot(root: string): void {
    const item = [...this.managers.values()].find((candidate) =>
      candidate.manager.snapshot().root === root);
    if (!item) {
      this.changed.fire(undefined);
      return;
    }
    const rootItem = this.rootItems.get(item.folder.uri.toString());
    if (!rootItem || rootItem.manager !== item.manager || rootItem.folder !== item.folder) {
      this.changed.fire(undefined);
      return;
    }
    rootItem.update();
    this.changed.fire(rootItem);
  }

  public getTreeItem(element: ProjectTreeElement): vscode.TreeItem {
    return element;
  }

  public getChildren(element?: ProjectTreeElement): ProjectTreeElement[] {
    if (!element) {
      return [...this.rootItems.values()]
        .sort((left, right) => left.folder.name.localeCompare(right.folder.name))
        .map((item) => {
          item.update();
          return item;
        });
    }
    if (element instanceof ProjectRootItem) {
      const snapshot = element.manager.snapshot();
      const hierarchy = element.manager.hierarchy();
      const result: ProjectTreeElement[] = hierarchy.map((node) =>
        new ProjectHierarchyItem(
          element.manager,
          instanceRecord(element.manager, node),
        ));
      const status = statusMessage(snapshot);
      if (status) result.push(new ProjectStatusItem(element.manager, status));
      return result;
    }
    if (element instanceof ProjectHierarchyItem) {
      return element.record.node.children.map((node) =>
        new ProjectHierarchyItem(
          element.manager,
          instanceRecord(
            element.manager,
            node,
            element.record.instance?.filePath,
          ),
        ));
    }
    return [];
  }

  public getParent(): undefined {
    return undefined;
  }

  public dispose(): void {
    this.changed.dispose();
  }
}
