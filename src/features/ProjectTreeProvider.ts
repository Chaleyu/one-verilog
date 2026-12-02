import * as path from "node:path";
import * as vscode from "vscode";

import { hierarchyTreeDescription } from "../project/HierarchyPresentation";
import {
  buildProjectTree,
  type ProjectTreeModelNode,
} from "../project/VivadoProjectTree";
import type { VivadoProjectModel } from "../project/VivadoProject";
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
    public vivado?: VivadoProjectModel,
  ) {
    super(vivado?.projectName ?? folder.name, vscode.TreeItemCollapsibleState.Expanded);
    this.id = `root:${folder.uri.toString()}`;
    this.contextValue = "hdlToolkit.projectRoot";
    this.update();
  }

  public update(vivado: VivadoProjectModel | undefined = this.vivado): void {
    this.vivado = vivado;
    const snapshot = this.manager.snapshot();
    this.label = vivado?.projectName ?? this.folder.name;
    this.collapsibleState = vscode.TreeItemCollapsibleState.Expanded;
    this.description = vivado === undefined
      ? this.descriptionFor(snapshot)
      : `${path.basename(vivado.xprPath)}${vivado.top === undefined ? "" : ` · ${vivado.top}`}`;
    this.tooltip = new vscode.MarkdownString([
      `**${vivado?.projectName ?? this.folder.name}**`,
      "",
      `Root: \`${this.folder.uri.toString()}\``,
      vivado === undefined ? undefined : `Vivado project: \`${vivado.xprPath}\``,
      vivado?.part === undefined ? undefined : `Part: \`${vivado.part}\``,
      vivado?.top === undefined ? undefined : `Top: \`${vivado.top}\``,
      `Status: ${snapshot.status}`,
      `Declarations: ${String(snapshot.declarations.length)}`,
      snapshot.durationMs !== undefined ? `Duration: ${String(snapshot.durationMs)} ms` : undefined,
    ].filter((line): line is string => line !== undefined).join("\n"));
    this.iconPath = new vscode.ThemeIcon(
      vivado !== undefined ? "file-code"
        : snapshot.status === "ready" ? "folder"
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
  readonly model?: ProjectTreeModelNode;
}

export class ProjectHierarchyItem extends vscode.TreeItem {
  public constructor(
    public readonly manager: ProjectManager,
    public readonly record: ProjectTreeRecord,
  ) {
    const snapshot = manager.snapshot();
    const model = record.model;
    const children = model?.children ?? record.node.children;
    super(model?.label ?? record.node.label, children.length > 0
      ? vscode.TreeItemCollapsibleState.Collapsed
      : vscode.TreeItemCollapsibleState.None);
    this.id = `${snapshot.root}:${model?.id ?? record.node.key}`;
    this.contextValue = model?.artifact !== undefined
      ? "hdlToolkit.projectArtifact"
      : record.node.instance === undefined
        ? "hdlToolkit.projectDeclaration"
        : "hdlToolkit.projectInstance";
    const sourcePath = model?.path ?? record.instance?.filePath ?? record.declaration?.filePath;
    this.description = model !== undefined && model.kind !== "instance"
      ? model.description
      : hierarchyTreeDescription(
        record.node.state,
        record.node.detail,
        sourcePath,
      );
    if (model?.artifact !== undefined) {
      this.iconPath = new vscode.ThemeIcon(
        "package",
        new vscode.ThemeColor(model.artifact === "Block Design" ? "charts.orange" : "charts.purple"),
      );
    } else if (record.node.inactive === true
      || record.instance?.elaboration === "conditional"
      || record.instance?.origin === "generate") {
      this.iconPath = new vscode.ThemeIcon(
        "circle-slash",
        new vscode.ThemeColor("disabledForeground"),
      );
    } else if (record.node.state !== "resolved") {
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
      record.node.inactive === true
        ? "Inactive preprocessor branch: gray ghost, not elaborated."
        : record.instance?.origin === "generate"
          ? "Generate region: static CST candidate only; elaboration is not inferred."
          : undefined,
      record.instance !== undefined && record.instance.parameterBindings.length > 0
        ? `Parameter overrides: \`${record.instance.parameterBindings.map((binding) =>
          `${binding.name ?? `#${String(binding.position)}`}=${binding.expression.text}`).join(", ")}\``
        : undefined,
      record.instance !== undefined && record.instance.connections.length > 0
        ? `Connections: \`${record.instance.connections.slice(0, 12).map((connection) =>
          `${connection.portName ?? `#${String(connection.position)}`}=${connection.expression.text}`).join(", ")}${record.instance.connections.length > 12 ? ", …" : ""}\``
        : undefined,
      declarationWidth(record.declaration),
      model?.artifact === undefined
        ? undefined
        : `${model.artifact} internals are not statically elaborated.`,
      sourcePath
        ? `Source: \`${sourcePath}\``
        : undefined,
    ].filter((line): line is string => line !== undefined).join("\n"));
  }
}

/** Section/group/file/artifact item in the Vivado-style or fallback tree. */
export class ProjectModelItem extends vscode.TreeItem {
  public constructor(
    public readonly manager: ProjectManager,
    public readonly folder: vscode.WorkspaceFolder,
    public readonly model: ProjectTreeModelNode,
  ) {
    super(model.label, model.children.length > 0
      ? vscode.TreeItemCollapsibleState.Collapsed
      : vscode.TreeItemCollapsibleState.None);
    this.id = `tree:${folder.uri.toString()}:${model.id}`;
    this.contextValue = model.kind === "section"
      ? "hdlToolkit.projectSection"
      : model.kind === "group"
        ? "hdlToolkit.projectGroup"
        : model.artifact !== undefined
          ? "hdlToolkit.projectArtifact"
          : "hdlToolkit.projectFile";
    this.description = model.description;
    if (model.path !== undefined) {
      this.resourceUri = vscode.Uri.file(model.path);
      this.command = {
        command: "hdlToolkit.openProjectLocation",
        title: "Open project source",
        arguments: [this.resourceUri, 0, 0],
      };
    }
    this.iconPath = model.artifact !== undefined
      ? new vscode.ThemeIcon(
        "package",
        new vscode.ThemeColor(model.artifact === "Block Design" ? "charts.orange" : "charts.purple"),
      )
      : new vscode.ThemeIcon(
        model.kind === "section" ? "library" : model.kind === "group" ? "folder" : "file-code",
      );
    this.tooltip = new vscode.MarkdownString([
      `**${model.label}**`,
      "",
      model.description,
      model.path === undefined ? undefined : `Source: \`${model.path}\``,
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
  | ProjectModelItem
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

function declarationWidth(declaration: StaticDeclaration | undefined): string | undefined {
  if (declaration === undefined) return undefined;
  const text = [declaration.ports.map((port) => port.typeText ?? "").join(" "), declaration.parameters.map((parameter) => parameter.typeText ?? "").join(" ")].join(" ");
  const widths = [...text.matchAll(/\[[^\]]+\]/gu)].map((match) => match[0]);
  return widths.length === 0 ? undefined : `Dimensions: \`${[...new Set(widths)].slice(0, 8).join(" ")}\``;
}

function folderFor(item: ProjectHierarchyItem): vscode.WorkspaceFolder {
  const root = item.manager.snapshot().root;
  return vscode.workspace.workspaceFolders?.find((folder) =>
    folder.uri.fsPath === root)
    ?? { uri: vscode.Uri.file(root), name: path.basename(root), index: 0 };
}

export class ProjectTreeDataProvider
implements vscode.TreeDataProvider<ProjectTreeElement> {
  private readonly changed = new vscode.EventEmitter<ProjectTreeElement | undefined>();
  public readonly onDidChangeTreeData = this.changed.event;
  private managers = new Map<string, { readonly manager: ProjectManager; readonly folder: vscode.WorkspaceFolder }>();
  private rootItems = new Map<string, ProjectRootItem>();

  public setProjects(
    projects: readonly {
      readonly manager: ProjectManager;
      readonly folder: vscode.WorkspaceFolder;
      readonly vivado?: VivadoProjectModel;
    }[],
  ): void {
    const nextManagers = new Map(projects.map((item) =>
      [item.folder.uri.toString(), item]));
    const nextRootItems = new Map<string, ProjectRootItem>();
    for (const [key, item] of nextManagers) {
      const existing = this.rootItems.get(key);
      if (existing?.manager === item.manager
        && existing.folder === item.folder
        && existing.vivado === item.vivado) {
        existing.update(item.vivado);
        nextRootItems.set(key, existing);
      } else {
        nextRootItems.set(key, new ProjectRootItem(item.manager, item.folder, item.vivado));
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

  /** Find the currently rendered tree item whose source file is `uri`. */
  public findItemForFile(uri: vscode.Uri): ProjectTreeElement | undefined {
    const target = path.resolve(uri.fsPath);
    const seen = new Set<string>();
    const visit = (item: ProjectTreeElement): ProjectTreeElement | undefined => {
      if (seen.has(item.id ?? "")) return undefined;
      seen.add(item.id ?? "");
      if (item instanceof ProjectModelItem
        && item.model.path !== undefined
        && path.resolve(item.model.path) === target) return item;
      if (item instanceof ProjectHierarchyItem) {
        const candidates = [
          item.record.model?.path,
          item.record.instance?.filePath,
          item.record.declaration?.filePath,
        ].filter((value): value is string => value !== undefined);
        if (candidates.some((value) => path.resolve(value) === target)) return item;
      }
      for (const child of this.getChildren(item)) {
        const found = visit(child);
        if (found !== undefined) return found;
      }
      return undefined;
    };
    for (const root of this.rootItems.values()) {
      const found = visit(root);
      if (found !== undefined) return found;
    }
    return undefined;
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
      const model = buildProjectTree({
        root: element.folder.uri.fsPath,
        snapshot,
        hierarchy: element.manager.hierarchy(),
        ...(element.vivado === undefined ? {} : { project: element.vivado }),
      });
      return model.map((node) => this.item(node, element.manager, element.folder));
    }
    if (element instanceof ProjectModelItem) {
      return element.model.children.map((node) =>
        this.item(node, element.manager, element.folder));
    }
    if (element instanceof ProjectHierarchyItem) {
      if (element.record.model !== undefined) {
        return element.record.model.children.map((node) =>
          this.item(node, element.manager, folderFor(element)));
      }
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

  private item(
    node: ProjectTreeModelNode,
    manager: ProjectManager,
    folder: vscode.WorkspaceFolder,
  ): ProjectTreeElement {
    if (node.kind === "instance" || node.kind === "artifact") {
      if (node.hierarchy === undefined) {
        return new ProjectModelItem(manager, folder, node);
      }
      const record = instanceRecord(manager, node.hierarchy);
      return new ProjectHierarchyItem(
        manager,
        { ...record, model: node },
      );
    }
    return new ProjectModelItem(manager, folder, node);
  }

  public getParent(): undefined {
    return undefined;
  }

  public dispose(): void {
    this.changed.dispose();
  }
}
