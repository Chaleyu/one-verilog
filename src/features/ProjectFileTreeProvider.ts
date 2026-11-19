import * as vscode from "vscode";
import type { ProjectManager } from "../project/ProjectManager";
import {
  buildProjectFileTree,
  type ProjectFileTreeDirectoryNode,
  type ProjectFileTreeNode,
  type ProjectFileTreeSourceNode,
} from "../project/ProjectFileTreeModel";
import type {
  ProjectSnapshot,
  ProjectSourceFile,
} from "../project/ProjectTypes";

interface ProjectEntry {
  readonly manager: ProjectManager;
  readonly folder: vscode.WorkspaceFolder;
}

function originLabel(source: ProjectSourceFile): string {
  if (source.origin === "compiler-filelist") return "compiler filelist";
  if (source.origin === "verible-filelist") return "verible filelist";
  if (source.origin === "vhdl-library") {
    return source.libraryNames?.length
      ? source.libraryNames.join(", ")
      : "VHDL library";
  }
  if (source.origin === "vivado-project") {
    return source.generated === true ? "Vivado project · generated" : "Vivado project";
  }
  return "scan";
}

function rootDescription(snapshot: ProjectSnapshot, sources: number): string {
  if (snapshot.status === "ready" || snapshot.status === "missing-tool") {
    return `${String(sources)} project sources`;
  }
  return snapshot.status === "indexing" ? "indexing…" : snapshot.status;
}

export class ProjectFilesRootItem extends vscode.TreeItem {
  public constructor(
    public readonly manager: ProjectManager,
    public readonly folder: vscode.WorkspaceFolder,
  ) {
    super(folder.name, vscode.TreeItemCollapsibleState.Expanded);
    this.id = `files:root:${folder.uri.toString()}`;
    this.contextValue = "hdlToolkit.projectFilesRoot";
    this.update();
  }

  public update(): void {
    const snapshot = this.manager.snapshot();
    const context = this.manager.compilationContext();
    this.label = this.folder.name;
    this.collapsibleState = vscode.TreeItemCollapsibleState.Expanded;
    this.description = rootDescription(snapshot, context?.orderedSources.length ?? 0);
    this.iconPath = new vscode.ThemeIcon(
      snapshot.status === "missing-tool" ? "warning" : "root-folder",
    );
    this.tooltip = new vscode.MarkdownString([
      `**${this.folder.name}**`,
      "",
      `Root: \`${this.folder.uri.toString()}\``,
      `Status: ${snapshot.status}`,
      `Project sources: ${String(context?.orderedSources.length ?? 0)}`,
    ].join("\n"));
  }
}

export class ProjectFilesDirectoryItem extends vscode.TreeItem {
  public constructor(
    public readonly record: ProjectFileTreeDirectoryNode,
    public readonly folder: vscode.WorkspaceFolder,
  ) {
    super(record.name, vscode.TreeItemCollapsibleState.Collapsed);
    this.id = `files:dir:${folder.uri.toString()}:${record.relativePath}`;
    this.contextValue = "hdlToolkit.projectFilesDirectory";
    this.iconPath = new vscode.ThemeIcon("folder");
  }
}

export class ProjectFilesSourceItem extends vscode.TreeItem {
  public constructor(
    public readonly record: ProjectFileTreeSourceNode,
    public readonly folder: vscode.WorkspaceFolder,
  ) {
    super(record.name, vscode.TreeItemCollapsibleState.None);
    const source = record.source;
    this.id = `files:source:${folder.uri.toString()}:${record.relativePath}`;
    this.contextValue = "hdlToolkit.projectFilesSource";
    this.resourceUri = vscode.Uri.file(source.path);
    this.description = originLabel(source);
    this.iconPath = new vscode.ThemeIcon("file-code");
    this.command = {
      command: "hdlToolkit.openProjectLocation",
      title: "Open HDL project source",
      arguments: [this.resourceUri, 0, 0],
    };
    this.tooltip = new vscode.MarkdownString([
      `**${record.name}**`,
      "",
      `Language: \`${source.language}\``,
      `Origin: \`${source.origin}\``,
      source.libraryNames?.length
        ? `Libraries: \`${source.libraryNames.join(", ")}\``
        : undefined,
      `Source: \`${source.path}\``,
    ].filter((line): line is string => line !== undefined).join("\n"));
  }
}

export class ProjectFilesStatusItem extends vscode.TreeItem {
  public constructor(
    public readonly root: string,
    public readonly generation: number,
    message: string,
  ) {
    super(message, vscode.TreeItemCollapsibleState.None);
    this.id = `files:status:${root}:${String(generation)}`;
    this.contextValue = "hdlToolkit.projectFilesStatus";
    this.iconPath = new vscode.ThemeIcon("info");
  }
}

export type ProjectFileTreeElement =
  | ProjectFilesRootItem
  | ProjectFilesDirectoryItem
  | ProjectFilesSourceItem
  | ProjectFilesStatusItem;

export class ProjectFileTreeDataProvider
implements vscode.TreeDataProvider<ProjectFileTreeElement> {
  private readonly changed =
    new vscode.EventEmitter<ProjectFileTreeElement | undefined>();
  public readonly onDidChangeTreeData = this.changed.event;
  private projects = new Map<string, ProjectEntry>();
  private rootItems = new Map<string, ProjectFilesRootItem>();

  public setProjects(projects: readonly ProjectEntry[]): void {
    const nextProjects = new Map(projects.map((entry) =>
      [entry.folder.uri.toString(), entry]));
    const nextRootItems = new Map<string, ProjectFilesRootItem>();
    for (const [key, entry] of nextProjects) {
      const existing = this.rootItems.get(key);
      if (existing?.manager === entry.manager && existing.folder === entry.folder) {
        existing.update();
        nextRootItems.set(key, existing);
      } else {
        nextRootItems.set(key, new ProjectFilesRootItem(entry.manager, entry.folder));
      }
    }
    this.projects = nextProjects;
    this.rootItems = nextRootItems;
    this.changed.fire(undefined);
  }

  public refreshAll(): void {
    this.changed.fire(undefined);
  }

  public refreshRoot(root: string): void {
    const entry = [...this.projects.values()].find((candidate) =>
      candidate.manager.snapshot().root === root);
    if (!entry) {
      this.changed.fire(undefined);
      return;
    }
    const item = this.rootItems.get(entry.folder.uri.toString());
    if (!item || item.manager !== entry.manager || item.folder !== entry.folder) {
      this.changed.fire(undefined);
      return;
    }
    item.update();
    this.changed.fire(item);
  }

  public getTreeItem(element: ProjectFileTreeElement): vscode.TreeItem {
    return element;
  }

  public getChildren(
    element?: ProjectFileTreeElement,
  ): ProjectFileTreeElement[] {
    if (!element) {
      return [...this.rootItems.values()]
        .sort((left, right) =>
          left.folder.name.localeCompare(right.folder.name))
        .map((item) => {
          item.update();
          return item;
        });
    }
    if (element instanceof ProjectFilesRootItem) {
      const snapshot = element.manager.snapshot();
      const context = element.manager.compilationContext();
      if (
        !context
        || (snapshot.status !== "ready" && snapshot.status !== "missing-tool")
      ) {
        return [new ProjectFilesStatusItem(
          snapshot.root,
          snapshot.generation,
          snapshot.status === "ready"
            ? "No project sources indexed."
            : `Project sources unavailable while ${snapshot.status}.`,
        )];
      }
      const result: ProjectFileTreeElement[] = buildProjectFileTree(
        element.folder.uri.fsPath,
        context.orderedSources,
      ).map((node) => this.item(node, element.folder));
      if (result.length === 0) {
        result.push(new ProjectFilesStatusItem(
          snapshot.root,
          snapshot.generation,
          "No project sources indexed.",
        ));
      }
      return result;
    }
    if (element instanceof ProjectFilesDirectoryItem) {
      return element.record.children.map((node) =>
        this.item(node, element.folder));
    }
    return [];
  }

  public getParent(): undefined {
    return undefined;
  }

  public dispose(): void {
    this.changed.dispose();
  }

  private item(
    node: ProjectFileTreeNode,
    folder: vscode.WorkspaceFolder,
  ): ProjectFilesDirectoryItem | ProjectFilesSourceItem {
    return node.kind === "directory"
      ? new ProjectFilesDirectoryItem(node, folder)
      : new ProjectFilesSourceItem(node, folder);
  }
}
