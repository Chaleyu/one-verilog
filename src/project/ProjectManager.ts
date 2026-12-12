import * as path from "node:path";
import { readFile } from "node:fs/promises";
import { findConditionalInstances, preprocessConditionals } from "./Preprocessor";
import {
  discoverProjectSources,
} from "./FileDiscovery";
import { canonicalPath, pathsEqual } from "./PathUtils";
import { buildHierarchy, findDeclaration, indexDiagnostics } from "./StaticProjectIndex";
import type {
  HierarchyNode,
  ParsedDesignFile,
  ProjectChange,
  ProjectCompilationContext,
  ProjectConfiguration,
  ProjectDiagnostic,
  ProjectSnapshot,
  ProjectSourceFile,
  StaticDeclaration,
  StaticInstance,
} from "./ProjectTypes";
import type {
  StaticIndexContext,
  StaticProjectIndexer,
} from "./VeribleStaticIndexer";

export interface ProjectManagerOptions {
  readonly root: string;
  readonly ownsScanPath?: (candidate: string) => boolean;
  readonly configuration: (signal: AbortSignal) => Promise<ProjectConfiguration>;
  readonly exclude: () => readonly string[];
  readonly explicitVeribleDirectory: () => string;
  readonly timeoutMs: () => number;
  readonly nativeToolsAllowed: () => boolean;
  readonly indexer: StaticProjectIndexer;
  readonly getTopDeclarationId: () => string | undefined;
  readonly log?: (message: string) => void;
  readonly maxFiles?: number;
  readonly onDidUpdate?: (snapshot: ProjectSnapshot) => void;
}

async function attachInactiveInstances(
  files: readonly ParsedDesignFile[],
  defines: readonly string[],
  signal: AbortSignal,
): Promise<readonly ParsedDesignFile[]> {
  const rawByDeclaration = new Map<string, StaticInstance[]>();
  const inactiveLinesByFile = new Map<string, ReadonlySet<number>>();
  for (const file of files) {
    if (signal.aborted) break;
    if (file.language === "vhdl") continue;
    let text: string;
    try {
      text = await readFile(file.filePath, "utf8");
    } catch {
      continue;
    }
    const conditional = preprocessConditionals(text, defines);
    if (conditional.conditionalLines.size === 0) continue;
    inactiveLinesByFile.set(file.filePath, conditional.inactiveLines);
    for (const ghost of findConditionalInstances(
      { path: file.filePath, text },
      defines,
    )) {
      const key = `${ghost.filePath}\0${ghost.declarationName}`;
      const values = rawByDeclaration.get(key) ?? [];
      values.push(ghost.instance);
      rawByDeclaration.set(key, values);
    }
  }
  if (rawByDeclaration.size === 0) return files;
  return files.map((file) => ({
    ...file,
    declarations: file.declarations.map((declaration) => {
      const key = `${file.filePath}\0${declaration.name}`;
      const raw = rawByDeclaration.get(key) ?? [];
      const inactiveLines = inactiveLinesByFile.get(file.filePath);
      if (inactiveLines === undefined) return declaration;
      const activeCst = declaration.instances.filter((instance) =>
        !inactiveLines.has(instance.declarationSpan.start.line + 1));
      const inactiveCst = declaration.instances
        .filter((instance) => inactiveLines.has(instance.declarationSpan.start.line + 1))
        .map((instance): StaticInstance => ({
          ...instance,
          inactive: true,
          elaboration: "conditional",
        }));
      const activeRaw = raw.filter((instance) =>
        instance.inactive !== true
        && !activeCst.some((existing) =>
          existing.name === instance.name && existing.typeName === instance.typeName));
      const inactiveRaw = raw.filter((instance) =>
        instance.inactive === true
        && !inactiveCst.some((existing) =>
          existing.name === instance.name && existing.typeName === instance.typeName));
      const inactive = [...inactiveCst, ...inactiveRaw];
      return {
        ...declaration,
        instances: [...activeCst, ...activeRaw],
        ...(inactive.length === 0 ? {} : { inactiveInstances: inactive }),
      };
    }),
  }))
}
export class ProjectManager {
  private current: ProjectSnapshot;
  private currentConfiguration: ProjectConfiguration | undefined;
  private currentCompilationContext: ProjectCompilationContext | undefined;
  private files: readonly ParsedDesignFile[] = [];
  private sourceFiles: readonly ProjectSourceFile[] = [];
  private indexDiagnostics: readonly ProjectDiagnostic[] = [];
  private generation = 0;
  private active: AbortController | undefined;
  private activeKind: "refresh" | "change" | undefined;
  private readonly changeControllers = new Set<AbortController>();
  private serial: Promise<void> = Promise.resolve();
  private hierarchyCache:
    | { readonly key: string; readonly nodes: readonly HierarchyNode[]; readonly diagnostics: readonly ProjectDiagnostic[] }
    | undefined;

  public constructor(private readonly options: ProjectManagerOptions) {
    this.current = {
      root: path.resolve(options.root),
      generation: 0,
      status: "idle",
      sources: [],
      declarations: [],
      diagnostics: [],
      truncated: false,
    };
  }

  public snapshot(): ProjectSnapshot {
    return this.current;
  }

  public configuration(): ProjectConfiguration | undefined {
    return this.currentConfiguration;
  }

  public compilationContext(): ProjectCompilationContext | undefined {
    return this.currentCompilationContext;
  }

  public hierarchy(): readonly HierarchyNode[] {
    const top = this.options.getTopDeclarationId();
    const key = `${String(this.current.generation)}\0${top ?? ""}`;
    if (this.hierarchyCache?.key !== key) {
      const result = buildHierarchy(this.current.declarations, top);
      this.hierarchyCache = { key, nodes: result.nodes, diagnostics: result.diagnostics };
      const existing = new Set(this.current.diagnostics.map((item) => `${item.code}\0${item.filePath ?? ""}\0${item.span?.start.offset ?? -1}\0${item.message}`));
      const additions = result.diagnostics.filter((item) =>
        !existing.has(`${item.code}\0${item.filePath ?? ""}\0${item.span?.start.offset ?? -1}\0${item.message}`));
      if (additions.length > 0) {
        this.current = {
          ...this.current,
          diagnostics: [...this.current.diagnostics, ...additions],
        };
      }
    }
    return this.hierarchyCache.nodes;
  }

  public declaration(id: string | undefined): StaticDeclaration | undefined {
    return findDeclaration(this.current.declarations, id);
  }

  public topDeclarationId(): string | undefined {
    return this.options.getTopDeclarationId();
  }

  public refresh(reason = "refresh"): Promise<void> {
    this.active?.abort();
    for (const controller of this.changeControllers) controller.abort();
    const controller = new AbortController();
    this.active = controller;
    this.activeKind = "refresh";
    const task = this.enqueue(async () => {
      if (controller.signal.aborted) return;
      this.active = controller;
      this.activeKind = "refresh";
      const generation = ++this.generation;
      const startedAt = Date.now();
      this.current = {
        ...this.current,
        generation,
        status: "indexing",
        startedAt,
        completedAt: undefined,
        durationMs: undefined,
      };
      this.notify();
      this.options.log?.(`${this.current.root}: ${reason} started (generation ${String(generation)}).`);
      try {
        await this.rebuild(generation, controller.signal);
      } catch (error) {
        if (controller.signal.aborted) {
          this.current = {
            ...this.current,
            generation,
            status: "cancelled",
            completedAt: Date.now(),
            durationMs: Date.now() - startedAt,
            diagnostics: [...this.current.diagnostics, {
              code: "cancelled",
              severity: "info",
              message: "Project indexing was cancelled.",
            }],
          };
          this.notify();
          return;
        }
        this.current = {
          ...this.current,
          generation,
          status: "failed",
          completedAt: Date.now(),
          durationMs: Date.now() - startedAt,
          diagnostics: [...this.current.diagnostics, {
            code: "parse-error",
            severity: "error",
            message: error instanceof Error ? error.message : String(error),
          }],
        };
        this.notify();
      } finally {
        if (this.active === controller) {
          this.active = undefined;
          this.activeKind = undefined;
        }
      }
    });
    return task;
  }

  public applyChange(change: ProjectChange): Promise<void> {
    if (this.activeKind === "refresh") this.active?.abort();
    const controller = new AbortController();
    this.changeControllers.add(controller);
    const task = this.enqueue(async () => {
      if (controller.signal.aborted) {
        this.changeControllers.delete(controller);
        return;
      }
      this.active = controller;
      this.activeKind = "change";
      const generation = ++this.generation;
      const startedAt = Date.now();
      const previousStatus = this.current.status;
      try {
        this.current = { ...this.current, generation, status: "indexing", startedAt };
        this.notify();
        if (change.kind === "configuration" || previousStatus !== "ready") {
          await this.rebuild(generation, controller.signal);
          return;
        }
        const oldKey = canonicalPath(change.oldFilePath ?? change.filePath);
        const existing = this.sourceFiles.find((file) => canonicalPath(file.path) === oldKey);
        if (!existing && change.kind !== "delete") {
          await this.rebuild(generation, controller.signal);
          return;
        }
        if (change.kind === "delete") {
          this.files = this.files.filter((file) => canonicalPath(file.filePath) !== oldKey);
          this.sourceFiles = this.sourceFiles.filter((file) => canonicalPath(file.path) !== oldKey);
        } else if (change.kind === "rename") {
          this.files = this.files.filter((file) => canonicalPath(file.filePath) !== oldKey);
          const renamed = {
            ...existing!,
            path: path.resolve(change.filePath),
          };
          this.sourceFiles = this.sourceFiles.map((file) =>
            canonicalPath(file.path) === oldKey ? renamed : file);
          await this.indexInto(renamed, controller.signal);
        } else {
          const updated = { ...existing!, path: path.resolve(change.filePath) };
          this.sourceFiles = this.sourceFiles.map((file) =>
            canonicalPath(file.path) === oldKey ? updated : file);
          this.files = this.files.filter((file) => canonicalPath(file.filePath) !== oldKey);
          await this.indexInto(updated, controller.signal);
        }
        this.publish(generation, startedAt, false);
      } catch (error) {
        if (controller.signal.aborted) {
          this.current = { ...this.current, generation, status: "cancelled", completedAt: Date.now() };
          this.notify();
          return;
        }
        const filePath = change.filePath;
        this.indexDiagnostics = [...this.indexDiagnostics.filter((item) => !pathsEqual(item.filePath ?? "", filePath)), {
          code: "parse-error",
          severity: "error",
          message: `${filePath}: ${error instanceof Error ? error.message : String(error)}`,
          filePath,
        }];
        this.publish(generation, startedAt, false);
      } finally {
        this.changeControllers.delete(controller);
        if (this.active === controller) {
          this.active = undefined;
          this.activeKind = undefined;
        }
      }
    });
    return task;
  }

  public dispose(): void {
    this.active?.abort();
    for (const controller of this.changeControllers) controller.abort();
    this.options.indexer.dispose();
  }

  public whenIdle(): Promise<void> {
    return this.serial;
  }

  private enqueue(task: () => Promise<void>): Promise<void> {
    const next = this.serial.then(task);
    this.serial = next.catch((error: unknown) => {
      this.options.log?.(`${this.current.root}: project operation failed: ${String(error)}`);
    });
    return this.serial;
  }

  private async rebuild(generation: number, signal: AbortSignal): Promise<void> {
    const configuration = await this.options.configuration(signal);
    if (signal.aborted) throw new Error("Project indexing was cancelled.");
    const discovered = await discoverProjectSources({
      root: this.options.root,
      ownsScanPath: this.options.ownsScanPath,
      configuration,
      exclude: this.options.exclude(),
      maxFiles: this.options.maxFiles,
      signal,
    });
    if (signal.aborted) throw new Error("Project indexing was cancelled.");
    const indexed = await this.indexFiles(discovered.sources, signal);
    if (signal.aborted) throw new Error("Project indexing was cancelled.");
    this.currentConfiguration = configuration;
    this.currentCompilationContext = discovered;
    this.sourceFiles = discovered.sources;
    this.files = await attachInactiveInstances(
      indexed.files,
      configuration.defines ?? [],
      signal,
    );
    this.indexDiagnostics = [
      ...discovered.diagnostics,
      ...indexed.diagnostics,
    ];
    this.publish(
      generation,
      this.current.startedAt ?? Date.now(),
      discovered.truncated || indexed.truncated,
      indexed.unavailable ? "missing-tool" : "ready",
    );
  }

  private async indexFiles(
    files: readonly ProjectSourceFile[],
    signal: AbortSignal,
  ): Promise<Awaited<ReturnType<StaticProjectIndexer["indexFiles"]>>> {
    const context: StaticIndexContext = {
      root: this.options.root,
      explicitVeribleDirectory: this.options.explicitVeribleDirectory(),
      timeoutMs: this.options.timeoutMs(),
      signal,
      nativeToolsAllowed: this.options.nativeToolsAllowed(),
    };
    return await this.options.indexer.indexFiles(files, context);
  }

  private async indexInto(source: ProjectSourceFile, signal: AbortSignal): Promise<void> {
    const indexed = await this.indexFiles([source], signal);
    this.files = await attachInactiveInstances(
      [...this.files, ...indexed.files],
      this.currentConfiguration?.defines ?? [],
      signal,
    );
    this.indexDiagnostics = [
      ...this.indexDiagnostics.filter((item) => !pathsEqual(item.filePath ?? "", source.path)),
      ...indexed.diagnostics,
    ];
  }

  private publish(
    generation: number,
    startedAt: number,
    truncated: boolean,
    status: "ready" | "missing-tool" = "ready",
  ): void {
    const declarations = this.files
      .flatMap((file) => file.declarations)
      .sort((left, right) =>
        left.filePath.localeCompare(right.filePath)
        || left.nameSpan.start.offset - right.nameSpan.start.offset);
    const completedAt = Date.now();
    this.current = {
      root: path.resolve(this.options.root),
      generation,
      status,
      startedAt,
      completedAt,
      durationMs: completedAt - startedAt,
      sources: this.sourceFiles,
      declarations,
      diagnostics: [...this.indexDiagnostics, ...indexDiagnostics(this.files)],
      topDeclarationId: this.topDeclarationId(),
      truncated,
    };
    if (this.currentCompilationContext) {
      this.currentCompilationContext = {
        ...this.currentCompilationContext,
        sources: this.sourceFiles,
        orderedSources: this.sourceFiles,
      };
    }
    this.hierarchyCache = undefined;
    this.options.log?.(
      `${this.current.root}: indexed ${String(declarations.length)} declarations from ${String(this.sourceFiles.length)} files in ${String(this.current.durationMs)} ms.`,
    );
    this.notify();
  }

  private notify(): void {
    this.options.onDidUpdate?.(this.current);
  }
}
