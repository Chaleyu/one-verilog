import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import {
  loadNativeProjectConfiguration,
} from "../project/NativeProjectConfiguration";
import { ProjectManager } from "../project/ProjectManager";
import {
  createProjectInitializationPreviews,
  type ProjectInitializationPreview,
} from "../project/ProjectInitialization";
import {
  resolveHistoricalTop,
  resolveTopDeclaration,
  type TopDeclarationReference,
} from "../project/StaticProjectIndex";
import type {
  HierarchyNode,
  ProjectChange,
  ProjectCompilationContext,
  ProjectConfiguration,
  ProjectSnapshot,
  ProjectSourceFile,
  StaticDeclaration,
} from "../project/ProjectTypes";
import {
  VeribleStaticIndexer,
  type StaticProjectIndexer,
} from "../project/VeribleStaticIndexer";
import {
  applyVivadoProjectConfiguration,
  isVivadoProjectPath,
  maxVivadoProjectFileBytes,
  parseVivadoProject,
  type VivadoProjectModel,
} from "../project/VivadoProject";
import {
  ProjectTreeDataProvider,
  ProjectRootItem,
  type ProjectTreeElement,
} from "./ProjectTreeProvider";
import {
  ProjectFileTreeDataProvider,
  type ProjectFileTreeElement,
} from "./ProjectFileTreeProvider";

export interface ProjectRootReport {
  readonly root: string;
  readonly name: string;
  readonly status: ProjectSnapshot["status"];
  readonly generation: number;
  readonly declarations: number;
  readonly sources: number;
  readonly diagnostics: number;
  readonly truncated: boolean;
  readonly durationMs?: number;
  readonly topDeclarationId?: string;
}

interface RootRuntime {
  readonly folder: vscode.WorkspaceFolder;
  readonly manager: ProjectManager;
  readonly subscriptions: vscode.Disposable[];
  readonly timers: Map<string, NodeJS.Timeout>;
}

function nativeWorkspace(uri: vscode.Uri): boolean {
  return uri.scheme === "file" || uri.scheme === "vscode-remote";
}

function topStateKey(folder: vscode.WorkspaceFolder): string {
  return `hdlToolkit.project.top:${folder.uri.toString()}`;
}

function vivadoProjectStateKey(folder: vscode.WorkspaceFolder): string {
  return `hdlToolkit.vivado.project:${folder.uri.toString()}`;
}

function isVivadoProjectModel(value: unknown): value is VivadoProjectModel {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<VivadoProjectModel>;
  return typeof candidate.xprPath === "string"
    && typeof candidate.projectDirectory === "string"
    && typeof candidate.projectName === "string"
    && Array.isArray(candidate.sources)
    && Array.isArray(candidate.constraintFiles)
    && Array.isArray(candidate.includeDirectories)
    && Array.isArray(candidate.defines)
    && Array.isArray(candidate.diagnostics);
}

function vivadoProjectSummary(project: VivadoProjectModel): string {
  const verilog = project.sources.filter((source) =>
    source.language === "verilog" || source.language === "systemverilog").length;
  const vhdl = project.sources.length - verilog;
  return `${String(project.sources.length)} HDL sources (${String(verilog)} Verilog/SystemVerilog, ${String(vhdl)} VHDL)`;
}

function contributesTreeView(
  context: vscode.ExtensionContext,
  viewId: string,
): boolean {
  const contributes = context.extension?.packageJSON.contributes as
    | { readonly views?: Record<string, readonly { readonly id?: string }[]> }
    | undefined;
  return Object.values(contributes?.views ?? {})
    .some((views) => views.some((view) => view.id === viewId));
}

export class ProjectWorkspaceController implements vscode.Disposable {
  private readonly provider = new ProjectTreeDataProvider();
  private readonly filesProvider = new ProjectFileTreeDataProvider();
  private readonly view: vscode.TreeView<ProjectTreeElement>;
  private readonly filesView?: vscode.TreeView<ProjectFileTreeElement>;
  private readonly roots = new Map<string, RootRuntime>();
  private readonly listeners: vscode.Disposable[] = [];
  private readonly commandSubscriptions: vscode.Disposable[] = [];
  private readonly pendingVivadoProjects = new Set<string>();
  private readonly vivadoFileStamps = new Map<string, string>();
  private disposed = false;

  public constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly channel: vscode.OutputChannel,
    private readonly log: (message: string) => void,
    private readonly indexerFactory: () => StaticProjectIndexer = () => new VeribleStaticIndexer(),
  ) {
    this.view = vscode.window.createTreeView("hdlToolkit.project", {
      treeDataProvider: this.provider,
      showCollapseAll: true,
    });
    if (contributesTreeView(this.context, "hdlToolkit.projectFiles")) {
      this.filesView = vscode.window.createTreeView("hdlToolkit.projectFiles", {
        treeDataProvider: this.filesProvider,
        showCollapseAll: true,
      });
    }
    this.registerCommands();
    this.listeners.push(
      this.view,
      this.provider,
      this.filesProvider,
      vscode.workspace.onDidChangeWorkspaceFolders(() => this.reconcileRoots(true)),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (
          event.affectsConfiguration("hdlToolkit.project.exclude")
          || event.affectsConfiguration("hdlToolkit.verible.path")
          || event.affectsConfiguration("hdlToolkit.tools.timeoutMs")
        ) {
          for (const runtime of this.roots.values()) {
            if (
              event.affectsConfiguration("hdlToolkit.project.exclude", runtime.folder.uri)
              || event.affectsConfiguration("hdlToolkit.verible.path", runtime.folder.uri)
              || event.affectsConfiguration("hdlToolkit.tools.timeoutMs", runtime.folder.uri)
            ) {
              void runtime.manager.refresh("configuration changed");
            }
          }
        }
      }),
      vscode.workspace.onDidGrantWorkspaceTrust(() => {
        for (const runtime of this.roots.values()) void runtime.manager.refresh("workspace trust changed");
      }),
      vscode.workspace.onDidSaveTextDocument((document) => {
        if (isVivadoProjectPath(document.uri.fsPath)) {
          const folder = vscode.workspace.getWorkspaceFolder(document.uri);
          if (folder && this.vivadoProject(folder) !== undefined) {
            void this.openVivadoProject(document.uri, "saved");
          } else {
            void this.maybeOpenVivadoProject(document.uri);
          }
          return;
        }
        const runtime = this.runtimeFor(document.uri);
        if (runtime && [
          "verilog",
          "systemverilog",
          "vhdl",
        ].includes(document.languageId)) {
          this.schedule(runtime, document.uri, { kind: "change", filePath: document.uri.fsPath });
        }
      }),
      vscode.workspace.onDidOpenTextDocument((document) => {
        if (isVivadoProjectPath(document.uri.fsPath)) {
          void this.maybeOpenVivadoProject(document.uri);
        }
      }),
      vscode.window.onDidChangeActiveTextEditor((editor) => {
        if (editor && isVivadoProjectPath(editor.document.uri.fsPath)) {
          void this.maybeOpenVivadoProject(editor.document.uri);
        }
      }),
      vscode.workspace.onDidRenameFiles((event) => {
        for (const file of event.files) {
          const oldRuntime = this.runtimeFor(file.oldUri);
          const newRuntime = this.runtimeFor(file.newUri);
          if (oldRuntime && oldRuntime === newRuntime) {
            this.schedule(oldRuntime, file.newUri, {
              kind: "rename",
              filePath: file.newUri.fsPath,
              oldFilePath: file.oldUri.fsPath,
            });
            continue;
          }
          if (oldRuntime) {
            this.schedule(oldRuntime, file.oldUri, {
              kind: "delete",
              filePath: file.oldUri.fsPath,
            });
          }
          if (newRuntime) {
            this.schedule(newRuntime, file.newUri, {
              kind: "create",
              filePath: file.newUri.fsPath,
            });
          }
        }
      }),
    );
    if (this.filesView) this.listeners.push(this.filesView);
    this.reconcileRoots();
    const active = vscode.window.activeTextEditor?.document.uri;
    if (active && isVivadoProjectPath(active.fsPath)) {
      void this.maybeOpenVivadoProject(active);
    }
  }

  public reports(): readonly ProjectRootReport[] {
    this.reconcileRoots();
    return [...this.roots.values()]
      .sort((left, right) => left.folder.name.localeCompare(right.folder.name))
      .map(({ folder, manager }) => {
        const snapshot = manager.snapshot();
        return {
          root: folder.uri.toString(),
          name: folder.name,
          status: snapshot.status,
          generation: snapshot.generation,
          declarations: snapshot.declarations.length,
          sources: snapshot.sources.length,
          diagnostics: snapshot.diagnostics.length,
          truncated: snapshot.truncated,
          durationMs: snapshot.durationMs,
          topDeclarationId: manager.topDeclarationId(),
        };
      });
  }

  public hierarchy(resource?: vscode.Uri): readonly HierarchyNode[] {
    this.reconcileRoots();
    const runtime = this.runtimeFor(resource) ?? this.singleRoot();
    return runtime?.manager.hierarchy() ?? [];
  }

  public declarations(resource?: vscode.Uri): readonly StaticDeclaration[] {
    this.reconcileRoots();
    const runtime = this.runtimeFor(resource) ?? this.singleRoot();
    if (!runtime) return [];
    const snapshot = runtime.manager.snapshot();
    return snapshot.status === "ready" || snapshot.status === "missing-tool"
      ? snapshot.declarations
      : [];
  }

  public sources(resource?: vscode.Uri): readonly ProjectSourceFile[] {
    this.reconcileRoots();
    const runtime = this.runtimeFor(resource) ?? this.singleRoot();
    if (!runtime) return [];
    const snapshot = runtime.manager.snapshot();
    return snapshot.status === "ready" || snapshot.status === "missing-tool"
      ? snapshot.sources
      : [];
  }

  public configuration(resource?: vscode.Uri): ProjectConfiguration | undefined {
    this.reconcileRoots();
    const runtime = this.runtimeFor(resource) ?? this.singleRoot();
    if (!runtime) return undefined;
    const snapshot = runtime.manager.snapshot();
    return snapshot.status === "ready" || snapshot.status === "missing-tool"
      ? runtime.manager.configuration()
      : undefined;
  }

  public compilationContext(
    resource?: vscode.Uri,
  ): ProjectCompilationContext | undefined {
    this.reconcileRoots();
    const runtime = this.runtimeFor(resource) ?? this.singleRoot();
    if (!runtime) return undefined;
    const snapshot = runtime.manager.snapshot();
    return snapshot.status === "ready" || snapshot.status === "missing-tool"
      ? runtime.manager.compilationContext()
      : undefined;
  }

  public async refresh(resource?: vscode.Uri): Promise<readonly ProjectRootReport[]> {
    this.reconcileRoots();
    const runtime = this.runtimeFor(resource);
    if (runtime) await runtime.manager.refresh("refresh hierarchy command");
    else await Promise.all([...this.roots.values()].map(({ manager }) => manager.refresh("refresh hierarchy command")));
    this.provider.refreshAll();
    this.filesProvider.refreshAll();
    return this.reports();
  }

  public async setTop(
    resource: vscode.Uri | undefined,
    declarationNameOrId: string,
  ): Promise<void> {
    this.reconcileRoots();
    const runtime = this.runtimeFor(resource) ?? this.singleRoot();
    if (!runtime) throw new Error("Set Top requires a workspace root.");
    const snapshot = runtime.manager.snapshot();
    let declaration: StaticDeclaration;
    try {
      declaration = resolveTopDeclaration(snapshot.declarations, declarationNameOrId);
    } catch (error) {
      throw new Error(
        `${error instanceof Error ? error.message : String(error)} Root: ${runtime.folder.name}.`,
      );
    }
    const storedTop: TopDeclarationReference = {
      id: declaration.id,
      name: declaration.name,
      kind: declaration.kind,
      language: declaration.language,
      filePath: declaration.filePath,
    };
    await this.context.workspaceState.update(topStateKey(runtime.folder), storedTop);
    this.provider.refreshRoot(snapshot.root);
  }

  public async clearTop(resource?: vscode.Uri): Promise<void> {
    const runtime = this.runtimeFor(resource) ?? this.singleRoot();
    if (!runtime) return;
    await this.context.workspaceState.update(topStateKey(runtime.folder), undefined);
    this.provider.refreshRoot(runtime.manager.snapshot().root);
  }

  public async revealTop(resource?: vscode.Uri): Promise<void> {
    const runtime = this.runtimeFor(resource) ?? this.singleRoot();
    if (!runtime) return;
    await this.view.reveal(new ProjectRootItem(runtime.manager, runtime.folder), {
      expand: true,
      focus: true,
      select: true,
    });
  }

  public async initializeProjectPreviews(
    resource?: vscode.Uri,
  ): Promise<readonly ProjectInitializationPreview[]> {
    const runtime = this.runtimeFor(resource) ?? this.singleRoot();
    if (!runtime) throw new Error("Initialize Project requires a workspace root.");
    await runtime.manager.refresh("initialize project preview");
    const snapshot = runtime.manager.snapshot();
    return createProjectInitializationPreviews(
      runtime.folder.uri.fsPath,
      snapshot.sources,
    ).map((preview) => ({
      ...preview,
      exists: fs.existsSync(preview.targetPath),
    }));
  }

  /**
   * Parse a Vivado .xpr project, make its folder available in the workspace,
   * and bind the project's explicit HDL sources to that root.
   */
  public async openVivadoProject(
    uri: vscode.Uri,
    reason: "auto" | "command" | "saved" = "command",
  ): Promise<VivadoProjectModel | undefined> {
    if (!isVivadoProjectPath(uri.fsPath)) {
      if (reason === "command") {
        void vscode.window.showWarningMessage("Select a Vivado .xpr project file first.");
      }
      return undefined;
    }
    const key = uri.toString();
    if (this.pendingVivadoProjects.has(key)) return undefined;
    this.pendingVivadoProjects.add(key);
    try {
      const metadata = await fs.promises.stat(uri.fsPath);
      if (!metadata.isFile()) throw new Error(`Not a regular file: ${uri.fsPath}`);
      if (metadata.size > maxVivadoProjectFileBytes()) {
        throw new Error(
          `Vivado project is larger than the ${String(maxVivadoProjectFileBytes() / (1024 * 1024))} MiB safety limit.`,
        );
      }
      const stamp = `${String(metadata.mtimeMs)}:${String(metadata.size)}`;
      const existingFolder = vscode.workspace.getWorkspaceFolder(uri);
      const existingProject = existingFolder === undefined
        ? undefined
        : this.vivadoProject(existingFolder);
      if (
        reason === "auto"
        && existingProject?.xprPath === path.resolve(uri.fsPath)
        && this.vivadoFileStamps.get(key) === stamp
      ) {
        return existingProject;
      }
      const text = await fs.promises.readFile(uri.fsPath, "utf8");
      const project = parseVivadoProject(text.replace(/^\uFEFF/u, ""), uri.fsPath);
      const folder = await this.ensureVivadoWorkspaceFolder(uri);
      await this.context.workspaceState.update(vivadoProjectStateKey(folder), project);
      this.vivadoFileStamps.set(key, stamp);
      this.reconcileRoots();
      let runtime = this.roots.get(folder.uri.toString());
      if (!runtime) {
        await new Promise<void>((resolve) => setTimeout(resolve, 50));
        this.reconcileRoots();
        runtime = this.roots.get(folder.uri.toString());
      }
      if (runtime) await runtime.manager.refresh("Vivado project opened");
      await this.applyVivadoProjectTop(folder, project.top);
      this.provider.refreshAll();
      this.filesProvider.refreshAll();
      if (runtime) {
        try {
          await this.view.reveal(
            new ProjectRootItem(runtime.manager, folder),
            { expand: true, focus: true, select: true },
          );
          await vscode.commands.executeCommand("hdlToolkit.project.focus");
        } catch (error) {
          this.log(`Vivado project bound, but the module tree could not be revealed: ${
            error instanceof Error ? error.message : String(error)
          }`);
        }
      }
      const summary = `Vivado project ${project.projectName}: ${vivadoProjectSummary(project)}${
        project.part === undefined ? "" : `, part ${project.part}`
      }.`;
      this.log(`${summary} Folder: ${folder.uri.fsPath}`);
      if (reason === "command") {
        void vscode.window.showInformationMessage(summary);
      } else {
        void vscode.window.setStatusBarMessage(summary, 5000);
      }
      return project;
    } catch (error) {
      const message = `Unable to open the Vivado project: ${
        error instanceof Error ? error.message : String(error)
      }`;
      this.log(message);
      void vscode.window.showErrorMessage(message);
      return undefined;
    } finally {
      this.pendingVivadoProjects.delete(key);
    }
  }

  public async clearVivadoProject(uri?: vscode.Uri): Promise<void> {
    const target = uri ?? vscode.window.activeTextEditor?.document.uri;
    const folder = target === undefined
      ? this.runtimeFor()?.folder ?? this.singleRoot()?.folder
      : vscode.workspace.getWorkspaceFolder(target);
    if (!folder) {
      void vscode.window.showWarningMessage("No Vivado project binding to clear in this workspace.");
      return;
    }
    await this.context.workspaceState.update(vivadoProjectStateKey(folder), undefined);
    const runtime = this.runtimeFor(folder.uri);
    if (runtime) await runtime.manager.refresh("Vivado project cleared");
    this.provider.refreshAll();
    this.filesProvider.refreshAll();
    void vscode.window.showInformationMessage(
      `Cleared the Vivado project binding for ${folder.name}. Source discovery returns to native filelists and scanning.`,
    );
  }

  private vivadoProject(folder: vscode.WorkspaceFolder): VivadoProjectModel | undefined {
    const stored = this.context.workspaceState.get<unknown>(vivadoProjectStateKey(folder));
    return isVivadoProjectModel(stored) ? stored : undefined;
  }

  private async maybeOpenVivadoProject(uri: vscode.Uri): Promise<void> {
    const enabled = vscode.workspace
      .getConfiguration("hdlToolkit", uri)
      .get<boolean>("vivado.autoOpenProject", true);
    if (!enabled) return;
    await this.openVivadoProject(uri, "auto");
  }

  private async ensureVivadoWorkspaceFolder(
    uri: vscode.Uri,
  ): Promise<vscode.WorkspaceFolder> {
    const existing = vscode.workspace.getWorkspaceFolder(uri);
    if (existing) return existing;
    const directory = path.dirname(uri.fsPath);
    const folderUri = uri.with({
      path: path.posix.dirname(uri.path),
      query: "",
      fragment: "",
    });
    const folderName = path.posix.basename(folderUri.path);
    const folders = vscode.workspace.workspaceFolders ?? [];
    const accepted = vscode.workspace.updateWorkspaceFolders(
      folders.length,
      0,
      { uri: folderUri, name: folderName },
    );
    if (!accepted) {
      throw new Error(`VS Code declined to add the project folder: ${directory}`);
    }
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const folder = vscode.workspace.getWorkspaceFolder(folderUri);
      if (folder) return folder;
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`Timed out waiting for the project folder: ${directory}`);
  }

  private async applyVivadoProjectTop(
    folder: vscode.WorkspaceFolder,
    top: string | undefined,
  ): Promise<void> {
    if (top === undefined || top.trim() === "") return;
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const runtime = this.runtimeFor(folder.uri);
      const declarations = runtime?.manager.snapshot().declarations ?? [];
      if (declarations.some((declaration) =>
        declaration.name === top
        && (declaration.kind === "module" || declaration.kind === "entity"))) {
        break;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 100));
    }
    try {
      await this.setTop(folder.uri, top);
    } catch (error) {
      const message = `Vivado top '${top}' was not found in the indexed sources of ${folder.name}: ${
        error instanceof Error ? error.message : String(error)
      }`;
      this.log(message);
      void vscode.window.showWarningMessage(message);
    }
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const subscription of [...this.listeners, ...this.commandSubscriptions].reverse()) {
      subscription.dispose();
    }
    for (const runtime of this.roots.values()) {
      for (const timer of runtime.timers.values()) clearTimeout(timer);
      for (const subscription of runtime.subscriptions) subscription.dispose();
      runtime.manager.dispose();
    }
    this.roots.clear();
  }

  private reconcileRoots(refreshExisting = false): void {
    if (this.disposed) return;
    const folders = (vscode.workspace.workspaceFolders ?? []).filter((folder) =>
      nativeWorkspace(folder.uri));
    const desired = new Set(folders.map((folder) => folder.uri.toString()));
    for (const [key, runtime] of [...this.roots.entries()]) {
      if (!desired.has(key)) {
        for (const timer of runtime.timers.values()) clearTimeout(timer);
        for (const subscription of runtime.subscriptions) subscription.dispose();
        runtime.manager.dispose();
        this.roots.delete(key);
      }
    }
    const created: RootRuntime[] = [];
    for (const folder of folders) {
      if (!this.roots.has(folder.uri.toString())) {
        const runtime = this.createRoot(folder);
        this.roots.set(folder.uri.toString(), runtime);
        created.push(runtime);
      }
    }
    this.provider.setProjects([...this.roots.values()].map(({ manager, folder }) => ({ manager, folder })));
    this.filesProvider.setProjects(
      [...this.roots.values()].map(({ manager, folder }) => ({ manager, folder })),
    );
    for (const runtime of created) void runtime.manager.refresh("workspace opened");
    if (refreshExisting) {
      for (const runtime of this.roots.values()) {
        if (!created.includes(runtime)) void runtime.manager.refresh("workspace ownership changed");
      }
    }
  }

  private createRoot(folder: vscode.WorkspaceFolder): RootRuntime {
    const runtimeRef: { current?: RootRuntime } = {};
    let manager: ProjectManager;
    const clearStaleTop = (message: string): undefined => {
      void this.context.workspaceState.update(topStateKey(folder), undefined);
      void vscode.window.showWarningMessage(message);
      return undefined;
    };
    const getTopDeclarationId = (): string | undefined => {
      const stored = this.context.workspaceState.get<string | TopDeclarationReference>(topStateKey(folder));
      if (!stored) return undefined;
      const snapshot = manager.snapshot();
      const declarations = snapshot.declarations;
      if (typeof stored === "string") {
        const exact = declarations.find((item) => item.id === stored);
        if (exact) return exact.id;
        if (snapshot.status !== "ready" || snapshot.truncated) return undefined;
        return clearStaleTop(
          `The saved hierarchy top for ${folder.name} no longer exists. Choose a top again.`,
        );
      }
      const resolved = resolveHistoricalTop(declarations, stored);
      if (resolved.declaration) {
        if (!resolved.migrated) return resolved.declaration.id;
        if (snapshot.status !== "ready" || snapshot.truncated) return undefined;
        const migrated: TopDeclarationReference = {
          ...stored,
          id: resolved.declaration.id,
          filePath: resolved.declaration.filePath,
        };
        void this.context.workspaceState.update(topStateKey(folder), migrated);
        return migrated.id;
      }
      if (snapshot.status !== "ready" || snapshot.truncated) return undefined;
      return clearStaleTop(
        `${resolved.staleMessage ?? `The saved hierarchy top for ${folder.name} is stale.`} Choose a top again.`,
      );
    };
    const ownsScanPath = (candidate: string): boolean =>
      vscode.workspace.getWorkspaceFolder(folder.uri.with({ path: vscode.Uri.file(candidate).path }))?.uri.toString() === folder.uri.toString();
    manager = new ProjectManager({
      root: folder.uri.fsPath,
      ownsScanPath,
      configuration: async (signal) => {
        const base = await loadNativeProjectConfiguration({
          root: folder.uri.fsPath,
          ownsScanPath,
          exclude: vscode.workspace.getConfiguration("hdlToolkit", folder.uri).get<string[]>("project.exclude", []),
          signal,
        });
        return applyVivadoProjectConfiguration(base, this.vivadoProject(folder));
      },
      exclude: () => vscode.workspace.getConfiguration("hdlToolkit", folder.uri).get<string[]>("project.exclude", []),
      explicitVeribleDirectory: () => vscode.workspace.getConfiguration("hdlToolkit", folder.uri).get<string>("verible.path", ""),
      timeoutMs: () => vscode.workspace.getConfiguration("hdlToolkit", folder.uri).get<number>("tools.timeoutMs", 10_000),
      nativeToolsAllowed: () => vscode.workspace.isTrusted,
      indexer: this.indexerFactory(),
      getTopDeclarationId,
      maxFiles: 10_000,
      log: this.log,
      onDidUpdate: (snapshot) => {
        this.provider.refreshRoot(snapshot.root);
        this.filesProvider.refreshRoot(snapshot.root);
      },
    });
    const runtime: RootRuntime = {
      folder,
      manager,
      subscriptions: [],
      timers: new Map(),
    };
    runtimeRef.current = runtime;
    const pattern = "**/{*.v,*.vh,*.vl,*.sv,*.svh,*.vhd,*.vhdl,*.f,verible.filelist,vhdl_ls.toml}";
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, pattern));
    const schedule = (uri: vscode.Uri, kind: ProjectChange["kind"]): void => {
      const current = runtimeRef.current;
      if (!current) return;
      this.schedule(current, uri, { kind, filePath: uri.fsPath });
    };
    runtime.subscriptions.push(
      watcher,
      watcher.onDidCreate((uri) => schedule(uri, "create")),
      watcher.onDidChange((uri) => schedule(uri, /(?:verible\.filelist|vhdl_ls\.toml|\.f)$/i.test(uri.fsPath)
        ? "configuration"
        : "change")),
      watcher.onDidDelete((uri) => schedule(uri, /(?:verible\.filelist|vhdl_ls\.toml|\.f)$/i.test(uri.fsPath)
        ? "configuration"
        : "delete")),
    );
    return runtime;
  }

  private schedule(runtime: RootRuntime, uri: vscode.Uri, change: ProjectChange): void {
    const key = `${change.kind}:${uri.toString()}`;
    const existing = runtime.timers.get(key);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      runtime.timers.delete(key);
      void runtime.manager.applyChange(change).finally(() => {
        this.provider.refreshRoot(runtime.manager.snapshot().root);
      });
    }, 150);
    timer.unref();
    runtime.timers.set(key, timer);
  }

  private runtimeFor(resource?: vscode.Uri): RootRuntime | undefined {
    if (this.roots.size === 0) this.reconcileRoots();
    const uri = resource ?? vscode.window.activeTextEditor?.document.uri;
    if (!uri) return undefined;
    const folder = vscode.workspace.getWorkspaceFolder(uri);
    return folder ? this.roots.get(folder.uri.toString()) : undefined;
  }

  private singleRoot(): RootRuntime | undefined {
    return this.roots.size === 1 ? this.roots.values().next().value : undefined;
  }

  private registerCommands(): void {
    this.commandSubscriptions.push(
      vscode.commands.registerCommand("hdlToolkit.openProjectLocation", async (
        uri: vscode.Uri,
        line: number,
        column: number,
      ) => {
        const position = new vscode.Position(Math.max(0, line), Math.max(0, column));
        await vscode.window.showTextDocument(uri, {
          selection: new vscode.Range(position, position),
          preview: true,
        });
      }),
      vscode.commands.registerCommand("hdlToolkit.refreshHierarchy", async () => {
        const report = await this.refresh();
        this.channel.appendLine(`Hierarchy refresh: ${JSON.stringify(report)}`);
        return report;
      }),
      vscode.commands.registerCommand("hdlToolkit.setTop", async () => {
        const runtime = this.runtimeFor() ?? this.singleRoot();
        if (!runtime) {
          void vscode.window.showWarningMessage("Set Top requires a workspace root.");
          return;
        }
        const declarations = runtime.manager.snapshot().declarations
          .filter((declaration) => declaration.kind === "module" || declaration.kind === "entity");
        if (declarations.length === 0) {
          void vscode.window.showWarningMessage(`No top candidates are indexed in ${runtime.folder.name}.`);
          return;
        }
        const selected = await vscode.window.showQuickPick(
          declarations.map((declaration) => ({
            label: declaration.name,
            description: `${declaration.kind} · ${path.relative(runtime.folder.uri.fsPath, declaration.filePath)}`,
            declaration,
          })),
          {
            title: `Set Top — ${runtime.folder.name}`,
            placeHolder: "Choose a source-level root for the static hierarchy",
            matchOnDescription: true,
          },
        );
        if (selected) {
          await this.setTop(runtime.folder.uri, selected.declaration.id);
          await this.revealTop(runtime.folder.uri);
        }
      }),
      vscode.commands.registerCommand("hdlToolkit.clearTop", async () => {
        await this.clearTop();
        this.provider.refreshAll();
      }),
      vscode.commands.registerCommand("hdlToolkit.initializeProject", async () => {
        const runtime = this.runtimeFor() ?? this.singleRoot();
        if (!runtime) {
          void vscode.window.showWarningMessage("Initialize Project requires a workspace root.");
          return [];
        }
        const previews = await this.initializeProjectPreviews(runtime.folder.uri);
        if (previews.length === 0) {
          void vscode.window.showInformationMessage(
            `No Verilog/SystemVerilog or VHDL source files were found in ${runtime.folder.name}.`,
          );
          return [];
        }
        const selected = await vscode.window.showQuickPick(
          previews.map((preview) => ({
            label: preview.fileName,
            description: preview.exists
              ? "existing file — preview only; it will not be overwritten"
              : "generated preview — save explicitly to use",
            preview,
          })),
          { title: `Initialize Project — ${runtime.folder.name}` },
        );
        if (selected) {
          const document = await vscode.workspace.openTextDocument({
            content: selected.preview.content,
            language: selected.preview.fileName.endsWith(".toml") ? "toml" : "plaintext",
          });
          await vscode.window.showTextDocument(document, {
            preview: true,
            preserveFocus: false,
          });
          void vscode.window.showInformationMessage(
            selected.preview.exists
              ? `${selected.preview.fileName} already exists. The preview was not written.`
              : `Preview for ${selected.preview.fileName}. Save only after reviewing it.`,
          );
        }
        return previews;
      }),
      vscode.commands.registerCommand("hdlToolkit.vivado.openProject", async (
        resource?: vscode.Uri,
      ) => {
        const target = resource
          ?? (isVivadoProjectPath(vscode.window.activeTextEditor?.document.uri.fsPath ?? "")
            ? vscode.window.activeTextEditor?.document.uri
            : undefined);
        if (!target) {
          void vscode.window.showWarningMessage(
            "Open or select a Vivado .xpr project file before running this command.",
          );
          return undefined;
        }
        return await this.openVivadoProject(target, "command");
      }),
      vscode.commands.registerCommand("hdlToolkit.vivado.clearProject", async (
        resource?: vscode.Uri,
      ) => {
        await this.clearVivadoProject(resource);
      }),
      vscode.commands.registerCommand("hdlToolkit.vivado.openProjectFolder", async () => {
        const folder = this.runtimeFor()?.folder ?? this.singleRoot()?.folder;
        if (!folder) {
          void vscode.window.showWarningMessage("No project folder is open.");
          return;
        }
        await vscode.commands.executeCommand("revealFileInOS", folder.uri);
      }),
    );
  }
}
