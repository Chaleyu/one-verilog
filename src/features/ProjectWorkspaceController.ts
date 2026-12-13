import { browseDesign } from "./MixedHierarchy";
import { verifyEdit, type EditContext } from "./VerifiedEdit";
import { fileURLToPath } from "node:url";
import { coreInput, compareDeclarations, type Target } from "../project/CoreProject";
import { CoreDiagnostics } from "./CoreDiagnostics";
import { ScalaHardwareController } from "./ScalaHardwareController";
import { LiveHierarchyController } from "./LiveHierarchyController";
import { testsForChanges, coveredChanges, DependencyCache, reconcileTests } from "../project/ChangedTests";
import { canonicalPath, isWithinRoot } from "../project/PathUtils";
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
  analyzeImpact,
  type AffectedTestbench,
} from "../project/ImpactAnalysis";
import {
  auditVivadoProject,
  type VivadoProjectAuditReport,
} from "../project/VivadoProjectAudit";
import {
  buildVivadoCompileArgvFragments,
  buildVivadoCompileDatabase,
  renderVivadoCompileFilelist,
  type VivadoCompileDatabase,
} from "../project/VivadoCompileDatabase";
import { parseNavigationSource } from "../navigation/NavigationIndex";
import type { NavigationSource } from "../navigation/SourceModel";
import {
  planRename, type RenameFileEdits,
  type RenamePlan,
} from "../refactor/RenamePlanner";
import {
  planAddPort,
  type AddPortPlan,
} from "../refactor/AddPortPlanner";
import { renderHierarchyMarkdown } from "../project/HierarchyExport";
import {
  buildVivadoRepairTcl,
  type VivadoRepairTclPlan,
} from "../project/VivadoRepairTcl";
import {
  parseVivadoBlockDesign,
  renderVivadoBlockDesignMarkdown,
} from "../project/VivadoBlockDesign";
import {
  applyVivadoProjectConfiguration,
  isVivadoProjectPath,
  maxVivadoProjectFileBytes,
  parseVivadoProject,
  type VivadoProjectModel,
} from "../project/VivadoProject";
import {
  ProjectTreeDataProvider,
  ProjectHierarchyItem,
  type ProjectTreeMode,
  type ProjectTreeElement,
} from "./ProjectTreeProvider";
import type { SlangController } from "./SlangController";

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
  readonly edits: AbortController;
  undo?: { files:readonly RenameFileEdits[]; transaction:Awaited<ReturnType<typeof verifyEdit>> };
  readonly saved: Set<string>;
  readonly dependencies: DependencyCache;
  readonly folder: vscode.WorkspaceFolder;
  readonly manager: ProjectManager;
  readonly subscriptions: vscode.Disposable[];
  readonly timers: Map<string, { timer: NodeJS.Timeout; queued: Promise<void>; release: () => void }>;
}

function clearPendingChanges(runtime: RootRuntime): void {
  for (const pending of runtime.timers.values()) {
    clearTimeout(pending.timer);
    pending.release();
  }
  runtime.timers.clear();
}

function nativeWorkspace(uri: vscode.Uri): boolean {
  return uri.scheme === "file" || uri.scheme === "vscode-remote";
}

function topStateKey(folder: vscode.WorkspaceFolder): string {
  return `OneHDL.project.top:${folder.uri.toString()}`;
}

function vivadoProjectStateKey(folder: vscode.WorkspaceFolder): string {
  return `OneHDL.vivado.project:${folder.uri.toString()}`;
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
  const generated = project.sources.filter((source) => source.generated === true).length;
  const parts = [
    `${String(verilog)} Verilog/SystemVerilog HDL source${verilog === 1 ? "" : "s"}`,
  ];
  if (generated > 0) parts.push(`${String(generated)} generated`);
  if ((project.ipFiles?.length ?? 0) > 0) {
    parts.push(`${String(project.ipFiles?.length)} IP`);
  }
  if ((project.blockDesignFiles?.length ?? 0) > 0) {
    parts.push(`${String(project.blockDesignFiles?.length)} block design`);
  }
  return parts.join(", ");
}

export class ProjectWorkspaceController implements vscode.Disposable {
  private live?: LiveHierarchyController;
  private readonly revisions = new Map<string, number>();

  public enableLiveHierarchy(): void {
    if (this.live) return;
    this.live = new LiveHierarchyController(
      this.context,
      (uri, file) => {
        if (!this.disposed) this.provider.updateBuffer(uri, file);
      },
      this.log,
    );
    this.listeners.push(new CoreDiagnostics(this, this.live, this.log), new ScalaHardwareController(this.live), this.live);
  }

  public coreStatus() {
    return this.live?.status();
  }
  public restartCore() {
    this.live?.restart();
  }

  public async coreDesign(resource: vscode.Uri, target: Target = "design") {
    const folder = vscode.workspace.getWorkspaceFolder(resource);
    if (!folder || !this.live) throw new Error("Select an HDL workspace.");
    const xpr = this.boundXpr(folder);
    return this.live.design(folder, target, xpr && path.relative(folder.uri.fsPath,xpr));
  }

  public async coreProject(resource?: vscode.Uri, target: Target = "design", changed?: readonly string[]) {
    const runtime = this.runtimeFor(resource) ?? (resource ? undefined : this.singleRoot());
    if (!runtime || !this.live || !vscode.workspace.isTrusted)
      throw new Error("Select a trusted One HDL workspace.");
    const { folder, manager } = runtime;
    const snapshot = manager.snapshot();
    if (!["ready", "missing-tool"].includes(snapshot.status) || runtime.timers.size) {
      throw new Error("Project index is changing. Refresh the project and retry.");
    }
    const key = folder.uri.toString();
    const revision = (this.revisions.get(key) ?? 0) + 1;
    this.revisions.set(key, revision);
    const model = this.vivadoProject(folder);
    const top = manager.topDeclarationId();
    const input = coreInput(
      snapshot,
      manager.compilationContext(),
      model,
      target,
      target === "design" ? (top ? manager.declaration(top)?.name : model?.top) : undefined,
      revision,
    );
    const report = await this.live.project(folder, input, [...(changed ?? runtime.saved)]);
    if (
      this.disposed ||
      manager.snapshot() !== snapshot ||
      manager.topDeclarationId() !== top ||
      this.revisions.get(key) !== revision ||
      runtime.timers.size ||
      !vscode.workspace.isTrusted ||
      this.runtimeFor(folder.uri) !== runtime
    )
      throw new Error("Superseded project. Retry with the current inputs.");
    return { ...report, comparison: compareDeclarations(snapshot, report) };
  }

  private async showCoreProject() {
    const target = await vscode.window.showQuickPick(["design", "simulation"], {
      title: "One HDL · Core project",
    });
    if (target !== "design" && target !== "simulation") return;
    const report = await this.coreProject(vscode.window.activeTextEditor?.document.uri, target);
    const document = await vscode.workspace.openTextDocument({
      language: "json",
      content: JSON.stringify(report, null, 2),
    });
    await vscode.window.showTextDocument(document, { preview: true });
  }

  private async navigateCore(references: boolean) {
    const editor = vscode.window.activeTextEditor;
    if (!editor || !this.live) return;
    const doc = editor.document;
    const runtime = this.runtimeFor(doc.uri);
    if (!runtime || !["verilog", "systemverilog"].includes(doc.languageId)) return;
    const position = editor.selection.active,
      version = doc.version;
    const result = await this.coreProject(doc.uri);
    const epoch = this.coreStatus()?.epoch;
    const locations = await this.live.locations(doc, position, references);
    if (
      doc.isClosed ||
      version !== doc.version ||
      epoch !== this.coreStatus()?.epoch ||
      this.revisions.get(runtime.folder.uri.toString()) !== result.revision
    )
      return;
    const allowed = new Set(result.sources.map((unit) => canonicalPath(path.resolve(runtime.folder.uri.fsPath, unit.path))));
    const safe = locations.flatMap((loc) => {
      const file = fileURLToPath(loc.uri);
      if (!allowed.has(canonicalPath(file)) || !isWithinRoot(runtime.folder.uri.fsPath, file)) return [];
      const uri = runtime.folder.uri.with({ path: vscode.Uri.file(file).path });
      if (this.runtimeFor(uri) !== runtime) return [];
      const { start, end } = loc.range;
      return [
        new vscode.Location(uri, new vscode.Range(start.line, start.character, end.line, end.character)),
      ];
    });
    if (!safe.length) {
      void vscode.window.showInformationMessage(
        "One HDL · No unambiguous structural result. Check the Core project report.",
      );
    } else if (!references && safe.length === 1) {
      await vscode.window.showTextDocument(safe[0].uri, { selection: safe[0].range });
    } else {
      await vscode.commands.executeCommand("editor.action.showReferences", doc.uri, position, safe);
    }
  }

  private readonly changed = new vscode.EventEmitter<vscode.Uri>();
  public readonly onRootChanged = this.changed.event;
  private readonly provider = new ProjectTreeDataProvider();
  private readonly view: vscode.TreeView<ProjectTreeElement>;
  private readonly roots = new Map<string, RootRuntime>();
  private readonly listeners: vscode.Disposable[] = [];
  private readonly commandSubscriptions: vscode.Disposable[] = [];
  private readonly pendingVivadoProjects = new Set<string>();
  private readonly vivadoFileStamps = new Map<string, string>();
  private selectedTreeItem: vscode.TreeItem | undefined;
  private revealTimer: NodeJS.Timeout | undefined;
  private disposed = false;

  public constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly channel: vscode.OutputChannel,
    private readonly log: (message: string) => void,
    private readonly indexerFactory: () => StaticProjectIndexer = () => new VeribleStaticIndexer(),
  ) {
    this.view = vscode.window.createTreeView("OneHDL.project", {
      treeDataProvider: this.provider,
      showCollapseAll: true,
    });
    this.registerCommands();
    this.listeners.push(
      this.view,
      this.provider,
      this.view.onDidChangeSelection((event) => {
        const item = event.selection[0];
        this.selectedTreeItem = item ? this.provider.getTreeItem(item) : undefined;
      }),
      vscode.window.onDidChangeActiveTextEditor((editor) => {
        if (editor !== undefined) this.scheduleReveal(editor.document.uri);
      }),
      vscode.workspace.onDidChangeWorkspaceFolders(() => this.reconcileRoots(true)),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (
          event.affectsConfiguration("OneHDL.project.exclude")
          || event.affectsConfiguration("OneHDL.verible.path")
          || event.affectsConfiguration("OneHDL.tools.timeoutMs")
        ) {
          for (const runtime of this.roots.values()) {
            if (
              event.affectsConfiguration("OneHDL.project.exclude", runtime.folder.uri)
              || event.affectsConfiguration("OneHDL.verible.path", runtime.folder.uri)
              || event.affectsConfiguration("OneHDL.tools.timeoutMs", runtime.folder.uri)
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
          runtime.saved.add(document.uri.fsPath);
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
    return runtime ? (this.provider.projected(runtime.manager)?.nodes ?? runtime.manager.hierarchy()) : [];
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

  /** Include saves already waiting for the file watcher debounce in the validation snapshot. */
  public async waitForScheduledChanges(resource: vscode.Uri): Promise<boolean> {
    const runtime = this.runtimeFor(resource);
    if (!runtime) return false;
    do {
      await Promise.all(Array.from(runtime.timers.values(), pending => pending.queued));
      await runtime.manager.whenIdle();
      if (this.disposed || this.runtimeFor(resource) !== runtime) return false;
      // A watcher can enqueue a second change during the first index pass.
    } while (runtime.timers.size > 0);
    return true;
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

  /** Top source declaration selected for the static hierarchy. */
  public topDeclaration(resource?: vscode.Uri): StaticDeclaration | undefined {
    this.reconcileRoots();
    const runtime = this.runtimeFor(resource) ?? this.singleRoot();
    if (!runtime) return undefined;
    const topId = runtime.manager.topDeclarationId();
    return topId === undefined ? undefined : runtime.manager.declaration(topId);
  }

  /** Constraint files recorded by the bound Vivado project. */
  public vivadoConstraintFiles(resource?: vscode.Uri): readonly string[] {
    this.reconcileRoots();
    const runtime = this.runtimeFor(resource);
    if (!runtime) return [];
    return this.vivadoProject(runtime.folder)?.constraintFiles ?? [];
  }

  public async refresh(resource?: vscode.Uri): Promise<readonly ProjectRootReport[]> {
    this.reconcileRoots();
    const runtime = this.runtimeFor(resource);
    if (runtime) await runtime.manager.refresh("refresh hierarchy command");
    else await Promise.all([...this.roots.values()].map(({ manager }) => manager.refresh("refresh hierarchy command")));
    this.provider.refreshAll();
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
    this.changed.fire(runtime.folder.uri);
    this.provider.refreshRoot(snapshot.root);
  }

  public async clearTop(resource?: vscode.Uri): Promise<void> {
    const runtime = this.runtimeFor(resource) ?? this.singleRoot();
    if (!runtime) return;
    await this.context.workspaceState.update(topStateKey(runtime.folder), undefined);
    this.changed.fire(runtime.folder.uri);
    this.provider.refreshRoot(runtime.manager.snapshot().root);
  }

  public attachSlang(slang: SlangController): vscode.Disposable {
    this.provider.slang = slang;
    const listener = slang.onDidChangeTreeData(() => {
      const active = [...this.roots.values()].some(root => slang.target(root.folder));
      void vscode.commands.executeCommand("setContext", "OneHDL.hasSlangDesign", active);
      this.provider.refreshAll();
    });
    return new vscode.Disposable(() => {
      listener.dispose();
      this.provider.slang = undefined;
    });
  }

  private async setTreeMode(mode: ProjectTreeMode): Promise<void> {
    this.provider.mode = mode;
    this.selectedTreeItem = undefined;
    this.view.description = mode === "files" ? (vscode.env.language.startsWith("zh") ? "目录" : "Files") : undefined;
    this.provider.refreshAll();
    await Promise.all([
      vscode.commands.executeCommand("setContext", "OneHDL.fileMode", mode === "files"),
      vscode.commands.executeCommand("setContext", "OneHDL.staticMode", mode === "static"),
    ]);
    await vscode.commands.executeCommand("OneHDL.project.focus");
  }

  public async showElaboration(folder: vscode.WorkspaceFolder): Promise<void> {
    await this.setTreeMode("hierarchy");
    const target = this.provider.focusTarget(folder);
    if (target) await this.view.reveal(target, { expand: true, focus: true, select: true });
  }

  public async revealTop(resource?: vscode.Uri): Promise<void> {
    const runtime = this.runtimeFor(resource) ?? this.singleRoot();
    if (runtime) await this.showElaboration(runtime.folder);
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
      if (runtime) {
        try {
          await this.showElaboration(folder);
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

  public async testsForChanges(folder: vscode.WorkspaceFolder, active?: vscode.Uri) {
    const runtime = this.runtimeFor(folder.uri);
    if (!runtime || !vscode.workspace.isTrusted) throw new Error("Open a trusted native HDL project first.");
    const changed = active ? [active.fsPath] : [...runtime.saved];
    const checkSaved = () => {
      if (vscode.workspace.textDocuments.some(d => d.isDirty && this.runtimeFor(d.uri) === runtime &&
          /\.(s?vh?|vl|vhdl?|fl?|xpr)$/i.test(d.fileName))) throw new Error("Save changed project files before running tests.");
    };
    checkSaved();
    if (runtime.timers.size || runtime.manager.snapshot().status !== "ready") {
      clearPendingChanges(runtime);
      await runtime.manager.refresh("analyze saved test changes");
    }
    const snapshot = runtime.manager.snapshot();
    if (snapshot.status !== "ready" || snapshot.truncated) throw new Error("Refresh the complete project index before running tests.");
    const ensureCurrent = () => {
      checkSaved();
      if (!vscode.workspace.isTrusted || runtime.timers.size || this.runtimeFor(folder.uri) !== runtime ||
          runtime.manager.snapshot().generation !== snapshot.generation || runtime.manager.snapshot().status !== "ready") {
        throw new Error("Project changed. Review affected tests again.");
      }
    };
    const sources = await runtime.dependencies.collect(
      snapshot.sources.filter(s => s.language !== "vhdl").map(s=>s.path),ensureCurrent);
    const analysis = analyzeImpact(snapshot.declarations);
    const context = runtime.manager.compilationContext();
    if (!context) throw new Error("No current compilation context.");
    const local = testsForChanges(analysis,sources,context.includeDirectories,changed);
    const graph = changed.length ? await this.coreProject(folder.uri,"simulation",changed).catch(error=>{
      this.log("Core impact unavailable: "+String(error));
      return undefined;
    }) : undefined;
    ensureCurrent();
    const {tests,reasons}=reconcileTests(analysis,local,changed,graph?.testImpact,snapshot.root);
    const acknowledge = (completed: string[]) => {
      ensureCurrent();
      if(reasons.length)return;
      for (const file of coveredChanges(tests,completed)) runtime.saved.delete(file);
    };
    return { tests, reasons, ensureCurrent, acknowledge };
  }

  /** Testbenches that depend on a file, without opening a report. */
  public affectedTestbenches(
    resource?: vscode.Uri,
  ): readonly AffectedTestbench[] {
    const runtime = this.runtimeFor(resource) ?? this.singleRoot();
    const target = resource ?? vscode.window.activeTextEditor?.document.uri;
    if (!runtime || !target) return [];
    return analyzeImpact(runtime.manager.snapshot().declarations)
      .affectedTestbenchesByFile(target.fsPath);
  }

  /**
   * Read-only reverse-dependency view for the active file or an explicit URI.
   * Reports the testbenches that depend on the changed declarations.
   */
  public async showTestImpact(
    resource?: vscode.Uri,
  ): Promise<readonly AffectedTestbench[] | undefined> {
    const runtime = this.runtimeFor(resource) ?? this.singleRoot();
    if (!runtime) {
      void vscode.window.showWarningMessage("No HDL project root is available.");
      return undefined;
    }
    const target = resource ?? vscode.window.activeTextEditor?.document.uri;
    if (!target) {
      void vscode.window.showWarningMessage(
        "Open an HDL file before running Test Impact.",
      );
      return undefined;
    }
    if (runtime.manager.snapshot().status !== "ready") {
      await runtime.manager.refresh("test impact analysis");
    }
    const snapshot = runtime.manager.snapshot();
    const analysis = analyzeImpact(snapshot.declarations);
    const changed = analysis.declarationsInFile(target.fsPath);
    const affected = analysis.affectedTestbenchesByFile(target.fsPath);
    const unresolved = analysis.edges.filter((edge) => edge.outcome === "unresolved").length;
    const ambiguous = analysis.edges.filter((edge) => edge.outcome === "ambiguous").length;
    const lines = [
      "# HDL Test Impact",
      "",
      `Changed file: \`${path.relative(runtime.folder.uri.fsPath, target.fsPath) || target.fsPath}\``,
      `Changed declarations: ${String(changed.length)}`,
      `Affected testbenches: ${String(affected.length)}`,
      "",
    ];
    if (changed.length > 0) {
      lines.push("## Changed declarations", "");
      for (const declaration of changed) {
        lines.push(`- \`${declaration.name}\` (${declaration.kind})`);
      }
      lines.push("");
    }
    if (affected.length === 0) {
      lines.push(
        "No testbench depends on this file through resolved static instances.",
        "",
      );
    } else {
      lines.push("## Affected testbenches", "");
      for (const testbench of affected) {
        lines.push(
          `- \`${testbench.name}\` — ${path.relative(runtime.folder.uri.fsPath, testbench.filePath)}`,
          `  - ${testbench.chainText}`,
        );
      }
      lines.push("");
    }
    lines.push(
      "## Static-model limits",
      "",
      `- unresolved instance edges: ${String(unresolved)}`,
      `- ambiguous instance edges: ${String(ambiguous)}`,
      "- source-level only; generate/elaboration and simulation coverage are not inferred.",
    );
    const document = await vscode.workspace.openTextDocument({
      language: "markdown",
      content: lines.join("\n"),
    });
    await vscode.window.showTextDocument(document, { preview: true });
    return affected;
  }

  /**
   * Preview adding one ANSI port to the active module/interface. Instance
   * connections are deliberately not guessed; the user must review them.
   */
  public async previewAddPort(): Promise<AddPortPlan | undefined> {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      void vscode.window.showWarningMessage("Open a module/interface declaration first.");
      return undefined;
    }
    const language = editor.document.languageId;
    if (language !== "verilog" && language !== "systemverilog") {
      void vscode.window.showWarningMessage("Add Port currently supports Verilog/SystemVerilog ANSI headers.");
      return undefined;
    }
    const portText = await vscode.window.showInputBox({
      prompt: "ANSI port declaration, e.g. input logic ready",
      placeHolder: "input logic ready",
      validateInput: (value) => value.trim() === "" ? "Enter a port declaration." : undefined,
    });
    if (portText === undefined || portText.trim() === "") return undefined;
    const parsed = parseNavigationSource(
      editor.document.uri.toString(),
      editor.document.getText(),
      language,
    );
    const offset = editor.document.offsetAt(editor.selection.active);
    const plan = planAddPort({
      source: parsed,
      declarationOffset: offset,
      portText,
    });
    if (!plan.ok) {
      void vscode.window.showWarningMessage(`Add Port refused: ${plan.refusal.message}`);
      return plan;
    }
    const runtime=this.runtimeFor(editor.document.uri);
    if(!runtime)throw new Error("Open a trusted indexed project to verify the port edit.");
    const transaction=await verifyEdit(this.editContext(runtime),[{
      uri:editor.document.uri.toString(), edits:[{...plan.preview.edit,kind:"declaration"}]
    }]);
    const content = [
      "# Add Port Preview",
      "Checked by "+transaction.version+" · "+transaction.id,
      "",
      plan.preview.summary,
      "",
      "## Warning",
      "",
      ...plan.preview.warnings.map((warning) => `- ${warning}`),
      "",
      "```systemverilog",
      editor.document.getText().slice(0, plan.preview.edit.start)
        + plan.preview.edit.newText
        + editor.document.getText().slice(plan.preview.edit.end),
      "```",
    ].join("\n");
    const preview = await vscode.workspace.openTextDocument({
      language: "markdown",
      content,
    });
    await vscode.window.showTextDocument(preview, { preview: true });
    const decision = await vscode.window.showWarningMessage(
      "Apply the port declaration edit? Instance connections still need manual review.",
      { modal: true },
      "Apply Port Edit",
    );
    if (decision !== "Apply Port Edit") return plan;
    await transaction.apply();
    runtime.undo=undefined;
    void vscode.window.showInformationMessage("Port declaration compiled. Review and connect each instance manually.");
    return plan;
  }

  /**
   * Preview a conservative rename using the parsed navigation model. Never
   * writes: the caller must explicitly apply the preview after reviewing it.
   */
  public async previewRename(
    resource?: vscode.Uri,
  ): Promise<RenamePlan | undefined> {
    const editor = vscode.window.activeTextEditor;
    const targetUri = resource ?? editor?.document.uri;
    if (!targetUri || !editor || editor.document.uri.toString() !== targetUri.toString()) {
      void vscode.window.showWarningMessage(
        "Open the declaration to rename in the active editor first.",
      );
      return undefined;
    }
    const runtime = this.runtimeFor(targetUri);
    if (!runtime) {
      void vscode.window.showWarningMessage("No HDL project root is available.");
      return undefined;
    }
    const language = editor.document.languageId;
    if (language !== "verilog" && language !== "systemverilog") {
      void vscode.window.showWarningMessage(
        "Rename preview is available for Verilog and SystemVerilog documents.",
      );
      return undefined;
    }
    const offset = editor.document.offsetAt(editor.selection.active);
    const targetSource = parseNavigationSource(
      targetUri.toString(),
      editor.document.getText(),
      language,
    );
    const token = targetSource.tokens.find((item) =>
      item.identifier && item.start <= offset && offset < item.end);
    if (!token) {
      void vscode.window.showWarningMessage(
        "Place the cursor on a declaration or identifier before renaming.",
      );
      return undefined;
    }
    const newName = await vscode.window.showInputBox({
      prompt: `Rename ${token.text} to`,
      value: token.text,
      validateInput: (value) => {
        if (value.trim() === "") return "Enter a non-empty identifier.";
        if (value === token.text) return "The new name is unchanged.";
        return undefined;
      },
    });
    if (newName === undefined || newName === token.text) return undefined;

    if (runtime.manager.snapshot().status !== "ready") {
      await runtime.manager.refresh("rename preview");
    }
    const snapshot = runtime.manager.snapshot();
    if (snapshot.status !== "ready" || snapshot.truncated || runtime.timers.size || !vscode.workspace.isTrusted ||
        snapshot.diagnostics.some(d => d.severity === "error" || d.code === "unresolved-include")) {
      throw new Error("Rename requires a trusted, complete project index. Resolve index errors and refresh first.");
    }
    const sources: NavigationSource[] = [];
    const texts = new Map<string, string>();
    const base = await fs.promises.realpath(snapshot.root);
    for (const source of snapshot.sources) {
      const uri = runtime.folder.uri.with({ path: vscode.Uri.file(source.path).path });
      if (!isWithinRoot(base,await fs.promises.realpath(source.path)) || this.runtimeFor(uri) !== runtime) {
        throw new Error("Rename cannot span project roots: " + source.path);
      }
      const text = await this.bufferText(uri);
      texts.set(uri.toString(), text);
      sources.push(parseNavigationSource(uri.toString(),text,source.language));
    }
    if (texts.get(targetUri.toString()) !== targetSource.text) throw new Error("Selection changed. Review the declaration again.");
    const plan = planRename({
      sources,
      target: {
        uri: targetUri.toString(),
        name: token.text,
        offset: token.start,
      },
      newName,
    });
    if (!plan.ok) {
      const detail = plan.refusal.candidates?.length
        ? ` Candidates: ${plan.refusal.candidates.map((item) => item.declaration).join("; ")}`
        : "";
      void vscode.window.showWarningMessage(
        `Rename refused: ${plan.refusal.message}.${detail}`,
      );
      return plan;
    }
    const transaction=await verifyEdit(this.editContext(runtime),plan.preview.files,plan.preview);
    const lines = [
      "# Rename Preview",
      "Checked by "+transaction.version+" · "+transaction.id,
      "",
      `\`${plan.preview.oldName}\` → \`${plan.preview.newName}\``,
      "",
      plan.preview.summary,
      "",
    ];
    for (const file of plan.preview.files) {
      lines.push(`## ${file.uri}`, "");
      const text = texts.get(file.uri) ?? "";
      for (const edit of file.edits) {
        const line = text.slice(0, edit.start).split("\n").length;
        lines.push(
          `- line ${String(line)}: \`${edit.oldText}\` → \`${edit.newText}\` (${edit.kind})`,
        );
      }
      lines.push("");
    }
    const previewDocument = await vscode.workspace.openTextDocument({
      language: "markdown",
      content: lines.join("\n"),
    });
    await vscode.window.showTextDocument(previewDocument, { preview: true });
    const decision = await vscode.window.showWarningMessage(
      `Apply rename to ${String(plan.preview.fileCount)} file(s)?`,
      { modal: true },
      "Apply Rename",
    );
    if (decision !== "Apply Rename") return plan;
    await transaction.apply();
    runtime.undo={files:plan.preview.files,transaction};
    void vscode.window.showInformationMessage("Rename compiled. Review the files or use Undo Last HDL Rename.");
    return plan;
  }

  private async bufferText(uri: vscode.Uri): Promise<string> {
    const doc = vscode.workspace.textDocuments.find(d => d.uri.toString() === uri.toString());
    return doc ? doc.getText() : fs.promises.readFile(uri.fsPath,"utf8");
  }

  private editContext(runtime:RootRuntime):EditContext {
    const {folder,manager}=runtime;
    const generation=manager.snapshot().generation;
    const selected=manager.topDeclarationId();
    const slang=this.provider.slang;
    if(!slang)throw new Error("Slang compiler is unavailable.");
    return {folder,signal:runtime.edits.signal,
      current:()=> !this.disposed && this.runtimeFor(folder.uri)===runtime && !runtime.timers.size &&
        manager.snapshot().generation===generation && manager.snapshot().status==="ready" &&
        !manager.snapshot().truncated && manager.topDeclarationId()===selected,
      report:()=>this.coreProject(folder.uri,"simulation"),compiler:()=>slang.compiler(folder)};
  }

  private async undoRename(): Promise<void> {
    const runtime = this.runtimeFor() ?? this.singleRoot() ?? this.runtimeFor((await vscode.window.showWorkspaceFolderPick())?.uri);
    const undo = runtime?.undo;
    if (!runtime || !undo) {
      void vscode.window.showInformationMessage("No HDL rename to undo in this project.");
      return;
    }
    const choice = await vscode.window.showWarningMessage("Undo last HDL rename in " + runtime.folder.name + "?",
      { modal:true, detail:undo.files.map(f => vscode.Uri.parse(f.uri).fsPath).join("\n") }, "Undo Rename");
    if (choice !== "Undo Rename" || runtime.undo !== undo) return;
    await undo.transaction.apply(true);
    runtime.undo = undefined;
  }

  /** Render the static hierarchy and port table as a read-only Markdown document. */
  public async exportHierarchyDocumentation(
    resource?: vscode.Uri,
  ): Promise<string | undefined> {
    const runtime = this.runtimeFor(resource) ?? this.singleRoot();
    if (!runtime) {
      void vscode.window.showWarningMessage("No HDL project root is available.");
      return undefined;
    }
    if (runtime.manager.snapshot().status !== "ready") {
      await runtime.manager.refresh("hierarchy documentation export");
    }
    const snapshot = runtime.manager.snapshot();
    const content = renderHierarchyMarkdown(
      runtime.manager.hierarchy(),
      snapshot.declarations,
      {
        title: `HDL Hierarchy — ${runtime.folder.name}`,
        root: runtime.folder.uri.fsPath,
        includePorts: true,
      },
    );
    const document = await vscode.workspace.openTextDocument({
      language: "markdown",
      content,
    });
    await vscode.window.showTextDocument(document, { preview: true });
    return content;
  }

  /** Review-only Tcl repair preview from the current drift audit. */
  public async showVivadoRepairTcl(
    resource?: vscode.Uri,
  ): Promise<VivadoRepairTclPlan | undefined> {
    const project = this.boundVivadoProject(resource);
    if (!project) return undefined;
    const audit = auditVivadoProject(project);
    const addFileSet = project.sources[0]?.fileSet ?? "sources_1";
    let addFiles: readonly string[] = [];
    if (audit.untracked.length > 0) {
      const include = await vscode.window.showInformationMessage(
        `The audit found ${String(audit.untracked.length)} HDL file(s) on disk that are not recorded in the .xpr. Include an add_files suggestion in the review-only Tcl preview?`,
        { modal: true },
        "Include Suggestions",
        "No-op Preview",
      );
      if (include === "Include Suggestions") addFiles = audit.untracked;
    }
    const plan = buildVivadoRepairTcl({
      projectDirectory: project.projectDirectory,
      ...(project.xprPath === undefined ? {} : { xprPath: project.xprPath }),
      projectName: project.projectName,
      ...(project.part === undefined ? {} : { part: project.part }),
      ...(project.top === undefined ? {} : { top: project.top }),
      entries: audit.entries,
      diagnostics: project.diagnostics,
    }, addFiles.length === 0 ? {} : {
      addFiles,
      addFileSet,
    });
    const content = [
      "# Vivado Repair Tcl Preview",
      "",
      plan.explanation,
      "",
      "```tcl",
      plan.script.trimEnd(),
      "```",
      "",
      "## Blocked items",
      "",
      ...(plan.blocked.length === 0
        ? ["- none"]
        : plan.blocked.map((item) => `- ${item.path}: ${item.reason} — ${item.message}`)),
      "",
      "## Notes",
      "",
      ...(plan.notes.length === 0 ? ["- none"] : plan.notes.map((note) => `- ${note}`)),
      "",
      "This preview is never executed and does not modify the .xpr.",
    ].join("\n");
    const document = await vscode.workspace.openTextDocument({ language: "markdown", content });
    await vscode.window.showTextDocument(document, { preview: true });
    return plan;
  }

  /** Read and summarize recorded .bd block designs without executing Vivado. */
  public async showBlockDesignSummaries(
    resource?: vscode.Uri,
  ): Promise<readonly string[]> {
    const project = this.boundVivadoProject(resource);
    if (!project) return [];
    const files = project.blockDesignFiles ?? [];
    if (files.length === 0) {
      void vscode.window.showInformationMessage("This Vivado project records no .bd block designs.");
      return [];
    }
    const sections: string[] = [
      `# Block Design Summary — ${project.projectName}`,
      "",
      "Read-only JSON summary; connectivity is not claimed.",
      "",
    ];
    for (const file of files) {
      let text = "";
      try {
        text = await fs.promises.readFile(file.path, "utf8");
      } catch (error) {
        sections.push(
          `## ${path.basename(file.path)}`,
          "",
          `Unable to read: ${error instanceof Error ? error.message : String(error)}`,
          "",
        );
        continue;
      }
      const summary = parseVivadoBlockDesign(text, { filePath: file.path });
      sections.push(renderVivadoBlockDesignMarkdown(summary), "");
    }
    const content = sections.join("\n");
    const document = await vscode.workspace.openTextDocument({ language: "markdown", content });
    await vscode.window.showTextDocument(document, { preview: true });
    return files.map((file) => file.path);
  }

  /** Read-only drift audit of the bound Vivado project against disk. */
  public async auditVivadoProject(
    resource?: vscode.Uri,
  ): Promise<VivadoProjectAuditReport | undefined> {
    const project = this.boundVivadoProject(resource);
    if (!project) return undefined;
    const report = auditVivadoProject(project);
    const lines = [
      "# Vivado Project Drift Audit",
      "",
      `Project: \`${project.projectName}\``,
      `Top: ${project.top ?? "unknown"}`,
      `Part: ${project.part ?? "unknown"}`,
      "",
      `- recorded entries: ${String(report.counts.recorded)}`,
      `- HDL sources: ${String(report.counts.hdl)}`,
      `- constraints: ${String(report.counts.constraints)}`,
      `- IP files: ${String(report.counts.ip)}`,
      `- block designs: ${String(report.counts.blockDesign)}`,
      `- missing: ${String(report.counts.missing)}`,
      `- outside root: ${String(report.counts.outsideRoot)}`,
      `- untracked HDL: ${String(report.counts.untracked)}`,
      "",
    ];
    const appendEntries = (title: string, entries: readonly { path: string }[]): void => {
      if (entries.length === 0) return;
      lines.push(`## ${title}`, "");
      for (const entry of entries) lines.push(`- \`${entry.path}\``);
      lines.push("");
    };
    appendEntries("Missing", report.missing);
    appendEntries("Outside root", report.outsideRoot);
    if (report.untracked.length > 0) {
      lines.push("## Untracked HDL", "");
      for (const filePath of report.untracked) lines.push(`- \`${filePath}\``);
      lines.push("");
    }
    if (report.diagnostics.length > 0) {
      lines.push("## Diagnostics", "");
      for (const item of report.diagnostics) {
        lines.push(`- ${item.severity}: ${item.message}`);
      }
      lines.push("");
    }
    lines.push(
      "This audit is read-only. It does not start Vivado or modify the .xpr.",
    );
    const document = await vscode.workspace.openTextDocument({
      language: "markdown",
      content: lines.join("\n"),
    });
    await vscode.window.showTextDocument(document, { preview: true });
    return report;
  }

  /** Read-only compile database and filelist derived from the bound Vivado project. */
  public async showVivadoCompileDatabase(
    resource?: vscode.Uri,
  ): Promise<VivadoCompileDatabase | undefined> {
    const project = this.boundVivadoProject(resource);
    if (!project) return undefined;
    const database = buildVivadoCompileDatabase(project);
    const filelist = renderVivadoCompileFilelist(database);
    const argv = buildVivadoCompileArgvFragments(database);
    const content = [
      "# Vivado Compile Database",
      "",
      `Project: \`${project.projectName}\``,
      `Top: ${database.top ?? "unknown"}`,
      "",
      "## Filelist",
      "",
      "```text",
      filelist.trimEnd(),
      "```",
      "",
      "## Slang argv fragments",
      "",
      "```json",
      JSON.stringify(argv, null, 2),
      "```",
      "",
      "## JSON",
      "",
      "```json",
      JSON.stringify(database, null, 2),
      "```",
      "",
    ].join("\n");
    const document = await vscode.workspace.openTextDocument({
      language: "markdown",
      content,
    });
    await vscode.window.showTextDocument(document, { preview: true });
    return database;
  }

  /** Root key for a bound Vivado project, used by cross-feature commands. */
  public vivadoRootKey(resource?: vscode.Uri): string | undefined {
    const folder = resource === undefined
      ? this.runtimeFor()?.folder ?? this.singleRoot()?.folder
      : vscode.workspace.getWorkspaceFolder(resource);
    return folder === undefined || this.vivadoProject(folder) === undefined
      ? undefined
      : folder.uri.toString();
  }

  public boundXpr(folder: vscode.WorkspaceFolder): string | undefined {
    return this.vivadoProject(folder)?.xprPath;
  }

  private boundVivadoProject(
    resource?: vscode.Uri,
  ): VivadoProjectModel | undefined {
    const folder = resource === undefined
      ? this.runtimeFor()?.folder ?? this.singleRoot()?.folder
      : vscode.workspace.getWorkspaceFolder(resource);
    const project = folder === undefined ? undefined : this.vivadoProject(folder);
    if (!project) {
      void vscode.window.showWarningMessage(
        "No Vivado .xpr project is bound to this workspace. Run Open Vivado Project first.",
      );
    }
    return project;
  }

  /** Read-only JSON view of the bound Vivado project, including IP/BD artifacts. */
  public async showVivadoProjectSummary(
    resource?: vscode.Uri,
  ): Promise<VivadoProjectModel | undefined> {
    const folder = resource === undefined
      ? this.runtimeFor()?.folder ?? this.singleRoot()?.folder
      : vscode.workspace.getWorkspaceFolder(resource);
    const project = folder === undefined ? undefined : this.vivadoProject(folder);
    if (!project) {
      void vscode.window.showWarningMessage(
        "No Vivado .xpr project is bound to this workspace. Run Open Vivado Project first.",
      );
      return undefined;
    }
    const document = await vscode.workspace.openTextDocument({
      language: "json",
      content: `${JSON.stringify({
        xprPath: project.xprPath,
        projectName: project.projectName,
        part: project.part,
        top: project.top,
        sources: project.sources,
        constraintFiles: project.constraintFiles,
        ipFiles: project.ipFiles ?? [],
        blockDesignFiles: project.blockDesignFiles ?? [],
        includeDirectories: project.includeDirectories,
        defines: project.defines,
        diagnostics: project.diagnostics,
      }, null, 2)}\n`,
    });
    await vscode.window.showTextDocument(document, { preview: true });
    return project;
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
    this.provider.setProjects([...this.roots.values()].map(({ manager, folder: rootFolder }) => ({
      manager,
      folder: rootFolder,
      ...(this.vivadoProject(rootFolder) === undefined
        ? {}
        : { vivado: this.vivadoProject(rootFolder) }),
    })));
    this.provider.refreshAll();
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
      .getConfiguration("OneHDL", uri)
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

  private scheduleReveal(uri: vscode.Uri): void {
    if (this.disposed) return;
    if (this.revealTimer !== undefined) clearTimeout(this.revealTimer);
    this.revealTimer = setTimeout(() => {
      this.revealTimer = undefined;
      void this.revealFileInTree(uri);
    }, 150);
    this.revealTimer.unref?.();
  }

  private async revealFileInTree(uri: vscode.Uri): Promise<void> {
    if (this.disposed || !this.view.visible) return;
    const item = this.provider.findItemForFile(uri);
    if (item === undefined) return;
    try {
      await this.view.reveal(item, { expand: true, focus: false, select: false });
    } catch (error) {
      this.log(`Project tree reveal failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  public dispose(): void {
    if (this.disposed) return;
    this.changed.dispose();
    this.disposed = true;
    if (this.revealTimer !== undefined) {
      clearTimeout(this.revealTimer);
      this.revealTimer = undefined;
    }
    for (const subscription of [...this.listeners, ...this.commandSubscriptions].reverse()) {
      subscription.dispose();
    }
    for (const runtime of this.roots.values()) {
      clearPendingChanges(runtime);
      for (const subscription of runtime.subscriptions) subscription.dispose();
      runtime.edits.abort();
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
        clearPendingChanges(runtime);
        for (const subscription of runtime.subscriptions) subscription.dispose();
        runtime.edits.abort();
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
    this.provider.setProjects([...this.roots.values()].map(({ manager, folder }) => ({
      manager,
      folder,
      ...(this.vivadoProject(folder) === undefined
        ? {}
        : { vivado: this.vivadoProject(folder) }),
    })));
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
          exclude: vscode.workspace.getConfiguration("OneHDL", folder.uri).get<string[]>("project.exclude", []),
          signal,
        });
        return applyVivadoProjectConfiguration(base, this.vivadoProject(folder));
      },
      exclude: () => vscode.workspace.getConfiguration("OneHDL", folder.uri).get<string[]>("project.exclude", []),
      explicitVeribleDirectory: () => vscode.workspace.getConfiguration("OneHDL", folder.uri).get<string>("verible.path", ""),
      timeoutMs: () => vscode.workspace.getConfiguration("OneHDL", folder.uri).get<number>("tools.timeoutMs", 10_000),
      nativeToolsAllowed: () => vscode.workspace.isTrusted,
      indexer: this.indexerFactory(),
      getTopDeclarationId,
      maxFiles: 10_000,
      log: this.log,
      onDidUpdate: (snapshot) => {
        this.changed.fire(folder.uri);
        this.provider.refreshRoot(snapshot.root);
      },
    });
    const runtime: RootRuntime = {
      folder,
      manager,
      subscriptions: [],
      timers: new Map(),
      edits: new AbortController(),
      saved: new Set(),
      dependencies: new DependencyCache(),
    };
    runtimeRef.current = runtime;
    const pattern = "**/{*.v,*.vh,*.vl,*.sv,*.svh,*.vhd,*.vhdl,*.f,verible.filelist}";
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, pattern));
    const schedule = (uri: vscode.Uri, kind: ProjectChange["kind"]): void => {
      // This derived response file is not an input to the static project index.
      if (path.relative(folder.uri.fsPath, uri.fsPath) === path.join(".slang", "one-hdl", "project.f")) return;
      const current = runtimeRef.current;
      if (!current) return;
      this.schedule(current, uri, { kind, filePath: uri.fsPath });
    };
    runtime.subscriptions.push(
      watcher,
      watcher.onDidCreate((uri) => schedule(uri, "create")),
      watcher.onDidChange((uri) => schedule(uri, /(?:verible\.filelist|\.f)$/i.test(uri.fsPath)
        ? "configuration"
        : "change")),
      watcher.onDidDelete((uri) => schedule(uri, /(?:verible\.filelist|\.f)$/i.test(uri.fsPath)
        ? "configuration"
        : "delete")),
    );
    return runtime;
  }

  private schedule(runtime: RootRuntime, uri: vscode.Uri, change: ProjectChange): void {
    runtime.dependencies.invalidate(uri.fsPath);
    const key = `${change.kind}:${uri.toString()}`;
    const existing = runtime.timers.get(key);
    if (existing) clearTimeout(existing.timer);
    // Coalesced save and watcher notifications share one queue barrier.
    let release!: () => void;
    const queued = existing?.queued ?? new Promise<void>(resolve => { release = resolve; });
    const timer = setTimeout(() => {
      runtime.timers.delete(key);
      void runtime.manager.applyChange(change).finally(() => {
        this.provider.refreshRoot(runtime.manager.snapshot().root);
      });
      pending.release();
    }, 150);
    timer.unref();
    const pending = { timer, queued, release: existing?.release ?? release };
    runtime.timers.set(key, pending);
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
      vscode.commands.registerCommand("OneHDL.openProjectLocation", async (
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
      vscode.commands.registerCommand("OneHDL.project.jumpToSelected", async () => {
        const selected = this.selectedTreeItem;
        if (selected === undefined) {
          void vscode.window.showInformationMessage("Select a project-tree node first.");
          return;
        }
        const command = selected.command;
        if (command === undefined) {
          void vscode.window.showInformationMessage("The selected tree node has no source location.");
          return;
        }
        await vscode.commands.executeCommand(
          command.command,
          ...(command.arguments ?? []),
        );
      }),
      vscode.commands.registerCommand("OneHDL.project.showFiles", () => this.setTreeMode("files")),
      vscode.commands.registerCommand("OneHDL.project.showHierarchy", () => this.setTreeMode("hierarchy")),
      vscode.commands.registerCommand("OneHDL.project.showStatic", () => this.setTreeMode("static")),
      vscode.commands.registerCommand("OneHDL.core.designHierarchy", () => browseDesign(this)),
      vscode.commands.registerCommand("OneHDL.core.report", () => this.showCoreProject()),
      vscode.commands.registerCommand("OneHDL.core.definition", () => this.navigateCore(false)),
      vscode.commands.registerCommand("OneHDL.core.references", () => this.navigateCore(true)),
      vscode.commands.registerCommand("OneHDL.core.restart", () => this.restartCore()),
      vscode.commands.registerCommand("OneHDL.refreshHierarchy", async () => {
        const report = await this.refresh();
        this.channel.appendLine(`Hierarchy refresh: ${JSON.stringify(report)}`);
        return report;
      }),
      vscode.commands.registerCommand("OneHDL.setTop", async (item?: ProjectTreeElement) => {
        if (item instanceof ProjectHierarchyItem && item.record.declaration) {
          const folder = [...this.roots.values()].find(root => root.manager === item.manager)?.folder;
          if (!folder) return;
          if (!item.manager.declaration(item.record.declaration.id)) {
            void vscode.window.showInformationMessage("Save and index this module before setting it as top.");
            return;
          }
          await this.setTop(folder.uri, item.record.declaration.id);
          await this.revealTop(folder.uri);
          return;
        }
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
      vscode.commands.registerCommand("OneHDL.project.exportHierarchy", async (
        resource?: vscode.Uri,
      ) => this.exportHierarchyDocumentation(resource)),
      vscode.commands.registerCommand("OneHDL.project.clearChanges", async () => {
        const runtime = this.runtimeFor() ?? this.singleRoot() ?? this.runtimeFor((await vscode.window.showWorkspaceFolderPick())?.uri);
        if (runtime) {
          runtime.saved.clear();
          void vscode.window.showInformationMessage("Cleared saved HDL changes for " + runtime.folder.name);
        }
      }),
      vscode.commands.registerCommand("OneHDL.project.showTestImpact", async (
        resource?: vscode.Uri,
      ) => this.showTestImpact(resource)),
      vscode.commands.registerCommand("OneHDL.refactor.undoRename", () => this.undoRename()),
      vscode.commands.registerCommand("OneHDL.refactor.previewRename", async (
        resource?: vscode.Uri,
      ) => this.previewRename(resource)),
      vscode.commands.registerCommand("OneHDL.refactor.previewAddPort", async () =>
        this.previewAddPort()),
      vscode.commands.registerCommand("OneHDL.clearTop", async () => {
        await this.clearTop();
        this.provider.refreshAll();
      }),
      vscode.commands.registerCommand("OneHDL.initializeProject", async () => {
        const runtime = this.runtimeFor() ?? this.singleRoot();
        if (!runtime) {
          void vscode.window.showWarningMessage("Initialize Project requires a workspace root.");
          return [];
        }
        const previews = await this.initializeProjectPreviews(runtime.folder.uri);
        if (previews.length === 0) {
          void vscode.window.showInformationMessage(
            `No Verilog/SystemVerilog source files were found in ${runtime.folder.name}.`,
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
      vscode.commands.registerCommand("OneHDL.vivado.openProject", async (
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
      vscode.commands.registerCommand("OneHDL.vivado.clearProject", async (
        resource?: vscode.Uri,
      ) => {
        await this.clearVivadoProject(resource);
      }),
      vscode.commands.registerCommand("OneHDL.vivado.showProjectSummary", async (
        resource?: vscode.Uri,
      ) => this.showVivadoProjectSummary(resource)),
      vscode.commands.registerCommand("OneHDL.vivado.auditProject", async (
        resource?: vscode.Uri,
      ) => this.auditVivadoProject(resource)),
      vscode.commands.registerCommand("OneHDL.vivado.previewRepairTcl", async (
        resource?: vscode.Uri,
      ) => this.showVivadoRepairTcl(resource)),
      vscode.commands.registerCommand("OneHDL.vivado.showBlockDesigns", async (
        resource?: vscode.Uri,
      ) => this.showBlockDesignSummaries(resource)),
      vscode.commands.registerCommand("OneHDL.vivado.showCompileDatabase", async (
        resource?: vscode.Uri,
      ) => this.showVivadoCompileDatabase(resource)),
      vscode.commands.registerCommand("OneHDL.vivado.openProjectFolder", async () => {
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
