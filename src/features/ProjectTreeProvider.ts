import { canonicalPath } from "../project/PathUtils";
import { projectLiveTree, type LiveFile } from "../project/LiveHierarchy";
import * as path from "node:path";
import * as vscode from "vscode";

import type { SlangController, SlangRow } from "./SlangController";
import {
  ProjectFileTreeDataProvider,
  ProjectFilesRootItem,
  ProjectFilesDirectoryItem,
  type ProjectFileTreeElement,
} from "./ProjectFileTreeProvider";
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
    this.contextValue = "OneHDL.projectRoot";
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
    super(model?.kind === "artifact" ? model.label : record.node.label, children.length > 0
      ? vscode.TreeItemCollapsibleState.Collapsed
      : vscode.TreeItemCollapsibleState.None);
    this.id = `${snapshot.root}:${model?.id ?? record.node.key}`;
    this.contextValue = model?.artifact !== undefined
      ? "OneHDL.projectArtifact"
      : record.node.instance === undefined
        ? "OneHDL.projectDeclaration"
        : "OneHDL.projectInstance";
    const sourcePath = model?.path ?? record.instance?.filePath ?? record.declaration?.filePath;
    this.description = model?.artifact !== undefined
      ? model.description
      : hierarchyTreeDescription(
        record.node.state,
        record.instance ? record.node.detail : undefined,
        record.declaration?.filePath ?? sourcePath,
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
    } else {
      this.iconPath = new vscode.ThemeIcon(record.node.instance ? "symbol-method" : "symbol-module");
      if (!record.node.instance && children.length && record.node.declarationId === manager.topDeclarationId()) {
        this.collapsibleState = vscode.TreeItemCollapsibleState.Expanded;
      }
    }
    const sourceSpan = record.instance?.nameSpan ?? record.declaration?.nameSpan;
    if (sourcePath && sourceSpan) {
      this.command = {
        command: "OneHDL.openProjectLocation",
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
      ? "OneHDL.projectSection"
      : model.kind === "group"
        ? "OneHDL.projectGroup"
        : model.artifact !== undefined
          ? "OneHDL.projectArtifact"
          : "OneHDL.projectFile";
    this.description = model.description;
    if (model.kind === "section") {
      const zh = vscode.env.language.startsWith("zh");
      const design = model.id === "section:design";
      const constraints = model.id === "section:constraints";
      if (zh) this.label = design ? "设计源" : constraints ? "约束" : "仿真源";
      if (design) this.collapsibleState = vscode.TreeItemCollapsibleState.Expanded;
      this.iconPath = new vscode.ThemeIcon(design ? "circuit-board" : constraints ? "settings-gear" : "beaker");
    }
    if (model.path !== undefined) {
      this.resourceUri = vscode.Uri.file(model.path);
      this.command = {
        command: "OneHDL.openProjectLocation",
        title: "Open project source",
        arguments: [this.resourceUri, 0, 0],
      };
    }
    this.iconPath ??= model.artifact !== undefined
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
    this.contextValue = "OneHDL.projectStatus";
    this.iconPath = new vscode.ThemeIcon(
      manager.snapshot().status === "missing-tool" ? "warning" : "info",
    );
  }
}

export type ProjectTreeElement =
  | ProjectRootItem
  | ProjectHierarchyItem
  | ProjectModelItem
  | ProjectStatusItem
  | ProjectFileTreeElement
  | SlangRow;

export type ProjectTreeMode = "hierarchy" | "static" | "files";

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
  private readonly live = new Map<string, LiveFile>();
  private readonly pendingRoots = new Set<string>();
  private readonly projection = new WeakMap<ProjectManager, {
    snapshot: ProjectSnapshot;
    top?: string;
    tree: ReturnType<typeof projectLiveTree>;
  }>();

  public updateBuffer(uri: string, file?: LiveFile): void {
    const previous = this.live.get(uri);
    if (!previous && !file) return;
    if (file) this.live.set(uri, file);
    else this.live.delete(uri);
    const root = file?.root ?? previous?.root;
    if (!root) return;
    const key = canonicalPath(root);
    const item = [...this.managers.values()].find(candidate =>
      canonicalPath(candidate.manager.snapshot().root) === key);
    if (item) this.projection.delete(item.manager);
    if (this.pendingRoots.has(key)) return;
    this.pendingRoots.add(key);
    queueMicrotask(() => {
      this.pendingRoots.delete(key);
      if (item && this.managers.get(item.folder.uri.toString()) === item) this.refreshRoot(root);
    });
  }

  public projected(manager: ProjectManager) {
    if (this.mode !== "hierarchy" || !this.live.size) return undefined;
    const snapshot = manager.snapshot();
    const top = manager.topDeclarationId();
    const cached = this.projection.get(manager);
    if (cached?.snapshot === snapshot && cached.top === top) return cached.tree;
    const tree = projectLiveTree(snapshot, top, this.live.values());
    this.projection.set(manager, { snapshot, top, tree });
    return tree;
  }

  public mode: ProjectTreeMode = "hierarchy";
  public slang?: SlangController;
  private readonly files = new ProjectFileTreeDataProvider();
  private readonly parents = new WeakMap<ProjectTreeElement, ProjectTreeElement>();
  private managers = new Map<string, { readonly manager: ProjectManager; readonly folder: vscode.WorkspaceFolder }>();
  private rootItems = new Map<string, ProjectRootItem>();

  public setProjects(
    projects: readonly {
      readonly manager: ProjectManager;
      readonly folder: vscode.WorkspaceFolder;
      readonly vivado?: VivadoProjectModel;
    }[],
  ): void {
    // Read-only queries also reconcile workspace roots. Preserve the selection
    // and expanded rows unless the list of roots or an XPR binding changed.
    if (projects.length === this.rootItems.size && projects.every(({ manager, folder, vivado }) => {
      const current = this.rootItems.get(folder.uri.toString());
      return current?.manager === manager && current.folder === folder && current.vivado === vivado;
    })) return;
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
      canonicalPath(candidate.manager.snapshot().root) === canonicalPath(root));
    if (!item) {
      this.changed.fire(undefined);
      return;
    }
    this.projection.delete(item.manager);
    const rootItem = this.rootItems.get(item.folder.uri.toString());
    if (!rootItem || rootItem.manager !== item.manager || rootItem.folder !== item.folder) {
      this.changed.fire(undefined);
      return;
    }
    rootItem.update();
    this.changed.fire(this.rootItems.size === 1 ? undefined : rootItem);
  }

  public findItemForFile(uri: vscode.Uri): ProjectTreeElement | undefined {
    const target = path.resolve(uri.fsPath);
    const folder = vscode.workspace.getWorkspaceFolder(uri);
    const visit = (item: ProjectTreeElement): ProjectTreeElement | undefined => {
      if ("review" in item) {
        // Only walk scopes here. Materializing every signal on an editor change is expensive.
        if (item.scope?.definition?.file === target || item.site?.file === target) return item;
        if (!item.scope || !this.slang) return undefined;
        for (const child of this.slang.scopeChildren(item)) {
          this.parents.set(child, item);
          const found = visit(child);
          if (found) return found;
        }
        return undefined;
      }
      if (item.resourceUri && path.resolve(item.resourceUri.fsPath) === target) return item;
      if (item instanceof ProjectHierarchyItem &&
          item.record.declaration?.filePath === target) return item;
      for (const child of this.getChildren(item)) {
        const found = visit(child);
        if (found) return found;
      }
      return undefined;
    };
    for (const item of this.getChildren()) {
      if (item instanceof ProjectRootItem && folder && item.folder.uri.toString() !== folder.uri.toString()) continue;
      const found = visit(item);
      if (found) return found;
    }
    return undefined;
  }

  public getTreeItem(element: ProjectTreeElement): vscode.TreeItem {
    if ("review" in element) return this.slang?.getTreeItem(element) ?? new vscode.TreeItem(element.label);
    return element;
  }

  public getChildren(element?: ProjectTreeElement): ProjectTreeElement[] {
    const result = this.children(element);
    if (element) for (const item of result) this.parents.set(item, element);
    return result;
  }

  /** Skip the redundant workspace level when the tree owns just one project. */
  private children(element?: ProjectTreeElement): ProjectTreeElement[] {
    if (!element) {
      const roots = [...this.rootItems.values()].sort((a,b) => a.folder.name.localeCompare(b.folder.name));
      for (const item of roots) item.update();
      return roots.length === 1 ? this.children(roots[0]) : roots;
    }
    if ("review" in element) return this.slang?.getChildren(element) ?? [];
    if (element instanceof ProjectFilesDirectoryItem) return this.files.getChildren(element);
    if (element instanceof ProjectRootItem) {
      const { manager, folder, vivado } = element;
      const snapshot = manager.snapshot();
      if (this.mode === "files") {
        return this.files.getChildren(new ProjectFilesRootItem(manager, folder));
      }
      const target = this.mode === "hierarchy" ? this.slang?.target(folder) : undefined;
      const live = this.projected(manager);
      const sources = buildProjectTree({
        root: folder.uri.fsPath,
        snapshot: { ...snapshot, declarations: live?.declarations ?? snapshot.declarations, topDeclarationId: manager.topDeclarationId() },
        hierarchy: live?.nodes ?? manager.hierarchy(),
        project: vivado,
      });
      const sections: ProjectTreeModelNode[] = vivado ? [...sources] : [];
      if (!vivado) {
        sections.push({ kind: "section", id: "section:design", label: "Design Sources", children: sources });
      }
      if (target && !sections.some(section => section.id === "section:" + target)) {
        const compiled: ProjectTreeModelNode = {
          kind: "section", id: "section:" + target,
          label: target === "simulation" ? "Simulation Sources" : "Design Sources", children: [],
        };
        if (target === "design") sections.unshift(compiled);
        else sections.push(compiled);
      }
      const result = sections.map(model => {
        const item = new ProjectModelItem(manager, folder, model);
        if (target && model.id === "section:" + target) {
          item.description = "Slang";
          item.collapsibleState = vscode.TreeItemCollapsibleState.Expanded;
        } else if (model.id === "section:design") {
          item.description = live ? (vscode.env.language.startsWith("zh") ? "Tree-sitter · 实时" : "Tree-sitter · live") : snapshot.status === "ready"
            ? (vscode.env.language.startsWith("zh") ? "静态" : "Static")
            : element.description;
        }
        const stale = this.mode === "hierarchy" && this.slang?.staleTarget?.(folder);
        if (stale && model.id === "section:" + stale) {
          const label = vscode.env.language.startsWith("zh") ? "Slang 已过期" : "Slang stale";
          item.description = [item.description, label].filter(Boolean).join(" · ");
        }
        return item;
      });
      return result.length ? result : [new ProjectStatusItem(manager, "No project sources indexed.")];
    }
    if (element instanceof ProjectModelItem) {
      const { manager, folder, model } = element;
      if (model.kind === "section" && this.mode === "hierarchy" && this.slang &&
          model.id === "section:" + this.slang.target(folder)) {
        // Keep auxiliary files, but replace static roots with the compiled hierarchy in place.
        const extra = model.id === "section:simulation" ? []
          : model.children.filter(node => !node.hierarchy && node.kind !== "instance");
        const rows = this.slang.getChildren(undefined, folder);
        if (rows.length) return [...rows, ...extra.map(node => this.item(node, manager, folder))];
      }
      if (model.id === "section:design" && !model.children.length) {
        return this.files.getChildren(new ProjectFilesRootItem(manager, folder));
      }
      return model.children.map(node => this.item(node, manager, folder));
    }
    if (element instanceof ProjectHierarchyItem) {
      if (element.record.model !== undefined) {
        return element.record.model.children.map((node) =>
          this.item(node, element.manager, folderFor(element)));
      }
      return element.record.node.children.map((node) =>
        new ProjectHierarchyItem(element.manager, instanceRecord(element.manager, node, element.record.instance?.filePath)));
    }
    return [];
  }

  public focusTarget(folder: vscode.WorkspaceFolder): ProjectTreeElement | undefined {
    const roots = this.getChildren();
    const root = roots.find(item => item instanceof ProjectRootItem && item.folder.uri.toString() === folder.uri.toString());
    const sections = root ? this.getChildren(root) : roots;
    const target = this.mode === "hierarchy" ? this.slang?.target(folder) : undefined;
    const section = sections.find(item => item instanceof ProjectModelItem &&
      item.model.id === "section:" + (target ?? "design")) ?? sections[0];
    if (!section) return root;
    const entries = this.getChildren(section);
    return entries.find(item => "review" in item || item instanceof ProjectHierarchyItem) ?? section;
  }

  private item(
    node: ProjectTreeModelNode,
    manager: ProjectManager,
    folder: vscode.WorkspaceFolder,
  ): ProjectTreeElement {
    if (node.hierarchy !== undefined) {
      const record = instanceRecord(manager, node.hierarchy);
      return new ProjectHierarchyItem(
        manager,
        { ...record, model: node, declaration: this.projected(manager)?.byId.get(node.hierarchy.declarationId ?? "") ?? record.declaration },
      );
    }
    return new ProjectModelItem(manager, folder, node);
  }

  public getParent(item: ProjectTreeElement): ProjectTreeElement | undefined {
    return this.parents.get(item);
  }

  public dispose(): void {
    this.live.clear();
    this.files.dispose();
    this.changed.dispose();
  }
}
