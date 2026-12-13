import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import * as path from "node:path";

import {
  backendDescriptor,
  resolveValidationExecutable,
  VALIDATION_BACKENDS,
  ValidationManager,
} from "../validation";
import type {
  ValidationBackendId,
  ValidationConfiguration,
  ValidationDiagnostic,
  ValidationLanguage,
  ValidationProjectPlan,
  ValidationRequest,
  ValidationRunResult,
} from "../validation/types";
import {
  backendConfiguration,
  type ValidationAvailabilityReport,
  type ValidationBackendUserConfiguration,
  type ValidationCompilationContext,
  type ValidationDiagnosticSink,
  type ValidationHostCommandHandlers,
  type ValidationHostDocument,
  type ValidationHostOptions,
  type ValidationHostRoot,
  type ValidationHostRunOutcome,
  type ValidationHostRunState,
  type ValidationHostRunner,
  type ValidationLastRun,
} from "./types";

interface RootRuntime {
  readonly root: ValidationHostRoot;
  readonly sinks: Map<ValidationBackendId, ValidationDiagnosticSink>;
  readonly versions: Map<ValidationBackendId, number>;
  readonly stops: Map<ValidationBackendId, number>;
  readonly lastRuns: Map<ValidationBackendId, ValidationLastRun>;
  projectGeneration: number | undefined;
}

interface BackendRunToken {
  readonly root: ValidationHostRoot;
  readonly backendId: ValidationBackendId;
  readonly requestVersion: number;
  readonly projectGeneration: number;
  readonly documentVersion: number;
  readonly documentUri?: string;
}

const NATIVE_SCHEMES = ["file", "vscode-remote"] as const;

export class ValidationHost {
  private readonly roots = new Map<string, RootRuntime>();
  private readonly runner: ValidationHostRunner;
  private readonly ownsRunner: boolean;
  private readonly platform: NodeJS.Platform;
  private readonly environment: NodeJS.ProcessEnv;
  private readonly backendTimeoutMs: number;
  private readonly allowedRootSchemes: ReadonlySet<string>;
  private readonly lspOverrides = new Map<string, boolean>();
  private disposed = false;

  public constructor(private readonly options: ValidationHostOptions) {
    this.runner = options.runner ?? new ValidationManager(
      {
        backends: {},
        maxConcurrency: options.maxConcurrency ?? 2,
      },
      {
        platform: options.platform,
        environment: options.environment,
        defaultTimeoutMs: options.backendTimeoutMs ?? 30_000,
      },
    );
    this.ownsRunner = options.ownsRunner ?? options.runner === undefined;
    this.platform = options.platform ?? process.platform;
    this.environment = options.environment ?? process.env;
    this.backendTimeoutMs = options.backendTimeoutMs ?? 30_000;
    this.allowedRootSchemes = new Set(
      options.allowedRootSchemes ?? NATIVE_SCHEMES,
    );
    this.setRoots(options.roots);
  }

  public setRoots(roots: readonly ValidationHostRoot[]): void {
    this.assertActive();
    const desired = new Map(roots.map((root) => [root.key, root]));
    for (const key of [...this.roots.keys()]) {
      if (!desired.has(key)) this.removeRootInternal(key);
    }
    for (const root of desired.values()) {
      const existing = this.roots.get(root.key);
      if (existing) {
        if (
          existing.root.fsPath !== root.fsPath
          || existing.root.uri !== root.uri
          || existing.root.scheme !== root.scheme
        ) {
          this.removeRootInternal(root.key);
        } else {
          continue;
        }
      }
      this.roots.set(root.key, {
        root,
        sinks: new Map(),
        versions: new Map(),
        stops: new Map(),
        lastRuns: new Map(),
        projectGeneration: undefined,
      });
    }
  }

  public setVeribleDiagnosticsEnabled(
    enabled: boolean,
    rootKey?: string,
  ): void {
    this.assertActive();
    this.lspOverrides.set(rootKey ?? "*", enabled);
  }

  public isVeribleDiagnosticsEnabled(rootKey?: string): boolean {
    if (rootKey !== undefined) {
      const configured = this.lspOverrides.get(rootKey);
      if (configured !== undefined) return configured;
    }
    const global = this.lspOverrides.get("*");
    if (global !== undefined) return global;
    if (!rootKey) return false;
    const runtime = this.roots.get(rootKey);
    return runtime
      ? this.options.veribleDiagnosticsEnabled?.(runtime.root) ?? false
      : false;
  }

  public async validateDocument(
    document: ValidationHostDocument,
    trigger: "manual" | "save" = "manual",
  ): Promise<readonly ValidationHostRunOutcome[]> {
    this.assertActive();
    const runtime = this.roots.get(document.rootKey);
    if (!runtime) {
      return [this.outcomeWithoutRuntime(document.rootKey, "blocked", "The document root is no longer active.")];
    }
    const blocking = this.blockingReason(runtime.root);
    if (blocking) {
      return this.clearAndReportBlocked(runtime.root, blocking.message);
    }
    const stops = new Map(runtime.stops);
    const context = await this.options.readProjectContext(runtime.root);
    if (this.roots.get(runtime.root.key) !== runtime) return [];
    const contextProblem = this.contextProblem(runtime.root, context, document.fsPath);
    if (contextProblem || !context) {
      return this.clearAndReportContextUnavailable(
        runtime.root,
        contextProblem ?? "Compilation context is unavailable.",
      );
    }
    runtime.projectGeneration = context.generation;
    const target = context.orderedFiles.find((file) =>
      samePath(this.rootPath(runtime.root, file.path), document.fsPath, this.platform));
    if (!target) {
      return this.clearAndReportContextUnavailable(
        runtime.root,
        `The saved target is absent from the authoritative compilation order: ${document.fsPath}`,
      );
    }
    const outcomes = await this.runTargets(runtime.root, context, [{
      path: document.fsPath,
      language: document.languageId,
    }], stops, document);
    if (trigger !== "save") return outcomes;

    // A late filesystem notification can advance the index while the CLI runs.
    // Retry once on the new snapshot, never superseding a stop, edit or newer request.
    const current = (outcome: ValidationHostRunOutcome) =>
      !this.disposed && this.roots.get(document.rootKey) === runtime &&
      runtime.versions.get(outcome.backendId) === outcome.requestVersion &&
      runtime.stops.get(outcome.backendId) === stops.get(outcome.backendId) &&
      this.options.documentVersion(document.uri) === document.version;
    const stale = outcomes.filter(outcome => outcome.state === "stale" && current(outcome));
    const generation = this.options.currentProjectGeneration?.(runtime.root);
    if (!stale.length || generation === undefined || generation <= context.generation) return outcomes;
    const latest = await this.options.readProjectContext(runtime.root);
    if (!latest || latest.generation <= context.generation ||
        this.blockingReason(runtime.root) || this.contextProblem(runtime.root, latest, document.fsPath) ||
        !latest.orderedFiles.some(file => samePath(
          this.rootPath(runtime.root, file.path), document.fsPath, this.platform))) return outcomes;
    return Promise.all(outcomes.map(outcome => {
      if (!stale.includes(outcome) || !current(outcome) ||
          !this.enabledBackendIds(runtime.root).includes(outcome.backendId)) return outcome;
      runtime.projectGeneration = latest.generation;
      return this.runBackend(runtime.root, latest, outcome.backendId, document.fsPath, document);
    }));
  }

  public async validateRoot(
    rootKey?: string,
  ): Promise<readonly ValidationHostRunOutcome[]> {
    this.assertActive();
    const roots = rootKey === undefined
      ? [...this.roots.values()]
      : [this.roots.get(rootKey)].filter(
        (runtime): runtime is RootRuntime => runtime !== undefined,
      );
    const outcomes = await Promise.all(roots.map(async (runtime) => {
      const blocking = this.blockingReason(runtime.root);
      if (blocking) {
        return this.clearAndReportBlocked(runtime.root, blocking.message);
      }
      const stops = new Map(runtime.stops);
      const context = await this.options.readProjectContext(runtime.root);
      if (this.roots.get(runtime.root.key) !== runtime) return [];
      const contextProblem = this.contextProblem(runtime.root, context);
      if (!context || contextProblem) {
        return this.clearAndReportContextUnavailable(
          runtime.root,
          contextProblem ?? "Compilation context is unavailable.",
        );
      }
      runtime.projectGeneration = context.generation;
      const targets = this.uniqueLanguageTargets(runtime.root, context);
      if (targets.length === 0) {
        return this.clearAndReportContextUnavailable(
          runtime.root,
          "The authoritative compilation context has no HDL source target.",
        );
      }
      return await this.runTargets(runtime.root, context, targets, stops);
    }));
    return outcomes.flat();
  }

  public stop(rootKey?: string, backendId?: ValidationBackendId): void {
    if (this.disposed) return;
    const runtimes = rootKey === undefined
      ? [...this.roots.values()]
      : [this.roots.get(rootKey)].filter(
        (runtime): runtime is RootRuntime => runtime !== undefined,
      );
    for (const runtime of runtimes) {
      if (backendId === undefined) {
        this.runner.cancelRoot(runtime.root.fsPath);
        for (const id of VALIDATION_BACKENDS.map((descriptor) => descriptor.id)) {
          runtime.stops.set(id, (runtime.stops.get(id) ?? 0) + 1);
          this.invalidateBackend(runtime, id, "cancelled", "Validation stopped.");
        }
        continue;
      }
      this.runner.cancel(runtime.root.fsPath, backendId);
      runtime.stops.set(backendId, (runtime.stops.get(backendId) ?? 0) + 1);
      this.invalidateBackend(runtime, backendId, "cancelled", "Validation stopped.");
    }
  }

  public clearBackend(
    rootKey: string,
    backendId: ValidationBackendId,
  ): void {
    if (this.disposed) return;
    const runtime = this.roots.get(rootKey);
    if (!runtime) return;
    this.runner.cancel(runtime.root.fsPath, backendId);
    this.invalidateBackend(runtime, backendId, "cancelled", "Validation results cleared.");
  }

  public handleConfigurationChange(
    rootKey: string | undefined,
    backendId: ValidationBackendId,
  ): void {
    if (this.disposed) return;
    const runtimes = rootKey === undefined
      ? [...this.roots.values()]
      : [this.roots.get(rootKey)].filter(
        (runtime): runtime is RootRuntime => runtime !== undefined,
      );
    for (const runtime of runtimes) {
      this.runner.cancel(runtime.root.fsPath, backendId);
      this.invalidateBackend(
        runtime,
        backendId,
        "cancelled",
        "Configuration changed; this backend's prior results were cleared.",
      );
    }
  }

  public handleEnvironmentChange(): void {
    if (this.disposed) return;
    for (const runtime of this.roots.values()) {
      this.runner.cancelRoot(runtime.root.fsPath);
      for (const backendId of VALIDATION_BACKENDS.map((item) => item.id)) {
        this.invalidateBackend(
          runtime,
          backendId,
          "cancelled",
          "Workspace trust changed; validation results were cleared.",
        );
      }
    }
  }

  public handleRootsChanged(roots: readonly ValidationHostRoot[]): void {
    this.setRoots(roots);
  }

  public projectGenerationDidChange(rootKey: string, generation: number): void {
    if (this.disposed) return;
    const runtime = this.roots.get(rootKey);
    if (!runtime) return;
    runtime.projectGeneration = generation;
    this.runner.cancelRoot(runtime.root.fsPath);
    for (const backendId of VALIDATION_BACKENDS.map((item) => item.id)) {
      const sink = runtime.sinks.get(backendId);
      if (!sink) continue;
      sink.clear();
      runtime.versions.set(backendId, (runtime.versions.get(backendId) ?? 0) + 1);
    }
  }

  public availability(
    rootKey?: string,
  ): readonly ValidationAvailabilityReport[] {
    this.assertActive();
    const runtimes = rootKey === undefined
      ? [...this.roots.values()]
      : [this.roots.get(rootKey)].filter(
        (runtime): runtime is RootRuntime => runtime !== undefined,
      );
    return runtimes.flatMap((runtime) =>
      VALIDATION_BACKENDS.map((descriptor) =>
        this.backendAvailability(runtime, descriptor.id)));
  }

  public commandHandlers(): ValidationHostCommandHandlers {
    return {
      "OneHDL.validation.runDocument": (document) =>
        document
          ? this.validateDocument(document)
          : Promise.resolve([]),
      "OneHDL.validation.runAll": (rootKey) => this.validateRoot(rootKey),
      "OneHDL.validation.stop": (rootKey, backendId) =>
        this.stop(rootKey, backendId),
      "OneHDL.validation.availability": (rootKey) =>
        this.availability(rootKey),
    };
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const key of [...this.roots.keys()]) this.removeRootInternal(key);
    this.roots.clear();
    if (this.ownsRunner) this.runner.dispose();
  }

  private async runTargets(
    root: ValidationHostRoot,
    context: ValidationCompilationContext,
    targets: readonly { readonly path: string; readonly language: ValidationLanguage }[],
    stops: ReadonlyMap<ValidationBackendId, number>,
    document?: ValidationHostDocument,
  ): Promise<readonly ValidationHostRunOutcome[]> {
    const backendIds = this.enabledBackendIds(root);
    const jobs: Promise<ValidationHostRunOutcome>[] = [];
    for (const backendId of backendIds) {
      const descriptor = backendDescriptor(backendId);
      const target = targets.find((item) =>
        descriptor.languages.includes(item.language));
      if (!target) continue;
      // A stop while waiting for the index must also cancel work not yet launched.
      if (this.roots.get(root.key)?.stops.get(backendId) !== stops.get(backendId)) {
        jobs.push(Promise.resolve(this.outcomeWithoutRuntime(root.key, "cancelled", "Validation stopped.", backendId)));
        continue;
      }
      jobs.push(this.runBackend(root, context, backendId, target.path, document));
    }
    return await Promise.all(jobs);
  }

  private async runBackend(
    root: ValidationHostRoot,
    context: ValidationCompilationContext,
    backendId: ValidationBackendId,
    targetPath: string,
    document?: ValidationHostDocument,
  ): Promise<ValidationHostRunOutcome> {
    const runtime = this.roots.get(root.key);
    if (!runtime) {
      return this.outcomeWithoutRuntime(
        root.key,
        "blocked",
        "The validation root is no longer active.",
        backendId,
      );
    }
    const requestVersion = this.nextVersion(runtime, backendId);
    this.runner.cancel(root.fsPath, backendId);
    const user = this.readUserConfiguration(root, backendId);
    if (!user.enabled) {
      return this.recordOutcome(runtime, {
        backendId,
        state: "disabled",
        message: "Backend is disabled.",
        diagnostics: [],
      });
    }
    if (user.problems?.length) {
      runtime.sinks.get(backendId)?.clear();
      return this.recordOutcome(runtime, {
        backendId,
        requestVersion,
        state: "invalid-configuration",
        message: user.problems.join(" "),
        diagnostics: [],
      });
    }
    const token: BackendRunToken = {
      root,
      backendId,
      requestVersion,
      projectGeneration: context.generation,
      documentVersion: document?.version ?? 0,
      documentUri: document?.uri,
    };
    let contentHash: string;
    try {
      contentHash = await sha256File(targetPath);
    } catch (error) {
      runtime.sinks.get(backendId)?.clear();
      return this.recordOutcome(runtime, {
        backendId,
        requestVersion,
        state: "failed",
        message:
          `Unable to hash the saved validation target: `
          + `${error instanceof Error ? error.message : String(error)}`,
        diagnostics: [],
      });
    }
    const request = createRequest(
      root,
      context,
      targetPath,
      requestVersion,
      contentHash,
      document,
    );
    let result: ValidationRunResult | undefined;
    try {
      const executable = !user.path.trim() && user.resolveDefault ? await user.resolveDefault() : user.path;
      const stale = this.staleReason(runtime, token) ?? this.blockingReason(root)?.message;
      if (stale) return this.staleOutcome(token, stale);
      const configuration: ValidationConfiguration = {
        backends: {
          [backendId]: backendConfiguration({ ...user, path: executable }, this.backendTimeoutMs),
        },
        maxConcurrency: this.options.maxConcurrency ?? 2,
      };
      const batch = await this.runner.validate(request, [backendId], configuration);
      result = batch.results.find((item) => item.backendId === backendId);
      if (!result) {
        runtime.sinks.get(backendId)?.clear();
        return this.recordOutcome(runtime, {
          backendId,
          requestVersion,
          projectGeneration: context.generation,
          documentVersion: document?.version,
          state: "failed",
          message: "Validation manager returned no result for the requested backend.",
          diagnostics: [],
        });
      }
    } catch (error) {
      const stale = this.staleReason(runtime, token);
      if (stale) return this.staleOutcome(token, stale);
      runtime.sinks.get(backendId)?.clear();
      return this.recordOutcome(runtime, {
        backendId,
        requestVersion,
        projectGeneration: context.generation,
        documentVersion: document?.version,
        state: "failed",
        message: error instanceof Error ? error.message : String(error),
        diagnostics: [],
      });
    }

    const staleReason = this.staleReason(runtime, token);
    if (staleReason) return this.staleOutcome(token, staleReason, result);
    const sink = this.sinkFor(runtime, backendId);
    sink.replace(result.diagnostics);
    return this.recordOutcome(runtime, {
      backendId,
      requestVersion,
      projectGeneration: context.generation,
      documentVersion: document?.version,
      state: result.status,
      message: result.failure?.message ?? result.skipReason,
      diagnostics: result.diagnostics,
      result,
      published: true,
    });
  }

  private staleOutcome(token: BackendRunToken, message: string, result?: ValidationRunResult): ValidationHostRunOutcome {
    return {
      rootKey: token.root.key, rootPath: token.root.fsPath, backendId: token.backendId,
      requestVersion: token.requestVersion, projectGeneration: token.projectGeneration,
      documentVersion: token.documentUri ? token.documentVersion : undefined,
      state: "stale", message, diagnostics: [], result, published: false, completedAt: Date.now(),
    };
  }

  private staleReason(
    runtime: RootRuntime,
    token: BackendRunToken,
  ): string | undefined {
    if (this.disposed) return "Validation host was disposed.";
    if (runtime.versions.get(token.backendId) !== token.requestVersion) {
      return "A newer request replaced this backend result.";
    }
    const currentGeneration = this.options.currentProjectGeneration?.(
      token.root,
    );
    if (
      (currentGeneration !== undefined
        && currentGeneration !== token.projectGeneration)
      || (runtime.projectGeneration !== undefined
        && runtime.projectGeneration !== token.projectGeneration)
    ) {
      return "The project generation changed before validation completed.";
    }
    if (token.documentUri !== undefined) {
      const currentVersion = this.options.documentVersion(token.documentUri);
      if (currentVersion !== token.documentVersion) {
        return "The editor document version changed before validation completed.";
      }
    }
    return undefined;
  }

  private backendAvailability(
    runtime: RootRuntime,
    backendId: ValidationBackendId,
  ): ValidationAvailabilityReport {
    const descriptor = backendDescriptor(backendId);
    const user = this.readUserConfiguration(runtime.root, backendId);
    const lspOwned = (
      backendId === "verible-syntax"
      || backendId === "verible-lint"
    ) && this.isVeribleDiagnosticsEnabled(runtime.root.key);
    const common = {
      rootKey: runtime.root.key,
      rootPath: runtime.root.fsPath,
      backendId,
      displayName: descriptor.displayName,
      enabled: user.enabled,
      lspOwned,
      descriptor,
      ...(runtime.lastRuns.get(backendId)
        ? { lastRun: runtime.lastRuns.get(backendId) }
        : {}),
    };
    const blocking = this.blockingReason(runtime.root);
    if (blocking) {
      return {
        ...common,
        state: blocking.code,
        message: blocking.message,
      };
    }
    if (user.problems?.length) {
      return {
        ...common,
        state: "invalid-configuration",
        message: user.problems.join(" "),
      };
    }
    if (!user.enabled) {
      return {
        ...common,
        state: lspOwned ? "lsp-owned" : "disabled",
        message: lspOwned
          ? "Diagnostics are provided by the existing Verible language service; external CLI validation is disabled."
          : "External validation backend is disabled.",
      };
    }
    if (user.resolveDefault && !user.lastResolvedDefault) {
      return { ...common, state: "available", message: "Bundled tool will be verified on first use." };
    }
    const resolution = resolveValidationExecutable({
      backendId,
      configuration: backendConfiguration({ ...user, path: user.path || user.lastResolvedDefault || "" }, this.backendTimeoutMs),
      environment: this.environment,
      platform: this.platform,
    });
    if (resolution.failureCode || (!resolution.executable && !resolution.batchScript)) {
      return {
        ...common,
        state: "tool-missing",
        message: resolution.diagnostic ?? `${descriptor.displayName} is unavailable.`,
      };
    }
    return {
      ...common,
      state: "available",
      executable: resolution.executable,
      batchScript: resolution.batchScript,
      message: resolution.batchScript
        ? "Backend is available through the safe Windows batch launcher."
        : "Backend is available.",
    };
  }

  private blockingReason(
    root: ValidationHostRoot,
  ): { readonly code: "trust-blocked" | "virtual-blocked"; readonly message: string } | undefined {
    if (!this.allowedRootSchemes.has(root.scheme)) {
      return {
        code: "virtual-blocked",
        message: `Validation requires a native root; URI scheme ${root.scheme} is virtual.`,
      };
    }
    if (!this.options.isTrusted()) {
      return {
        code: "trust-blocked",
        message: "Workspace trust is required before running validation tools.",
      };
    }
    return undefined;
  }

  private contextProblem(
    root: ValidationHostRoot,
    context: ValidationCompilationContext | undefined,
    targetPath?: string,
  ): string | undefined {
    if (!context) return "The shared compilation context is not available yet.";
    if (
      !Number.isSafeInteger(context.generation)
      || context.generation <= 0
    ) {
      return "The shared compilation context has an invalid generation.";
    }
    if (!context.complete) {
      return context.reason
        ?? "The shared compilation context is incomplete; file order would be ambiguous.";
    }
    if (context.orderedFiles.length === 0) {
      return "The shared compilation context has no ordered source files.";
    }
    if (targetPath === undefined) return undefined;
    return context.orderedFiles.some((file) =>
      samePath(this.rootPath(root, file.path), targetPath, this.platform))
      ? undefined
      : `The target is absent from the authoritative compilation order: ${targetPath}`;
  }

  private uniqueLanguageTargets(
    root: ValidationHostRoot,
    context: ValidationCompilationContext,
  ): readonly { readonly path: string; readonly language: ValidationLanguage }[] {
    const result: { path: string; language: ValidationLanguage }[] = [];
    const languages = new Set<ValidationLanguage>();
    for (const file of context.orderedFiles) {
      if (languages.has(file.language)) continue;
      languages.add(file.language);
      result.push({
        path: this.rootPath(root, file.path),
        language: file.language,
      });
    }
    return result;
  }

  private enabledBackendIds(root: ValidationHostRoot): readonly ValidationBackendId[] {
    return VALIDATION_BACKENDS
      .filter((descriptor) =>
        this.readUserConfiguration(root, descriptor.id).enabled)
      .map((descriptor) => descriptor.id);
  }

  private readUserConfiguration(
    root: ValidationHostRoot,
    backendId: ValidationBackendId,
  ): ValidationBackendUserConfiguration {
    try {
      return this.options.readBackendConfiguration(root, backendId);
    } catch (error) {
      return {
        enabled: false,
        path: "",
        args: [],
        problems: [
          `Unable to read ${backendId} configuration: `
          + `${error instanceof Error ? error.message : String(error)}`,
        ],
      };
    }
  }

  private nextVersion(runtime: RootRuntime, backendId: ValidationBackendId): number {
    const version = (runtime.versions.get(backendId) ?? 0) + 1;
    runtime.versions.set(backendId, version);
    return version;
  }

  private invalidateBackend(
    runtime: RootRuntime,
    backendId: ValidationBackendId,
    status: ValidationHostRunState,
    message: string,
  ): void {
    runtime.versions.set(backendId, (runtime.versions.get(backendId) ?? 0) + 1);
    runtime.sinks.get(backendId)?.clear();
    runtime.lastRuns.set(backendId, {
      status,
      requestVersion: runtime.versions.get(backendId) ?? 0,
      message,
      completedAt: Date.now(),
    });
  }

  private sinkFor(
    runtime: RootRuntime,
    backendId: ValidationBackendId,
  ): ValidationDiagnosticSink {
    const existing = runtime.sinks.get(backendId);
    if (existing) return existing;
    const sink = this.options.createDiagnosticSink?.(
      runtime.root,
      backendId,
    ) ?? NOOP_SINK;
    runtime.sinks.set(backendId, sink);
    return sink;
  }

  private recordOutcome(
    runtime: RootRuntime,
    input: {
      readonly backendId: ValidationBackendId;
      readonly state: ValidationHostRunState;
      readonly message?: string;
      readonly diagnostics: readonly ValidationDiagnostic[];
      readonly requestVersion?: number;
      readonly projectGeneration?: number;
      readonly documentVersion?: number;
      readonly result?: ValidationRunResult;
      readonly published?: boolean;
    },
  ): ValidationHostRunOutcome {
    const outcome: ValidationHostRunOutcome = {
      rootKey: runtime.root.key,
      rootPath: runtime.root.fsPath,
      backendId: input.backendId,
      state: input.state,
      requestVersion:
        input.requestVersion
        ?? runtime.versions.get(input.backendId)
        ?? 0,
      projectGeneration: input.projectGeneration,
      documentVersion: input.documentVersion,
      diagnostics: input.diagnostics,
      message: input.message,
      result: input.result,
      published: input.published ?? false,
      completedAt: Date.now(),
    };
    runtime.lastRuns.set(input.backendId, lastRun(outcome));
    return outcome;
  }

  private clearAndReportBlocked(
    root: ValidationHostRoot,
    message: string,
  ): readonly ValidationHostRunOutcome[] {
    const runtime = this.roots.get(root.key);
    if (!runtime) return [];
    return this.enabledBackendIds(root).map((backendId) => {
      this.invalidateBackend(runtime, backendId, "blocked", message);
      return this.recordOutcome(runtime, {
        backendId,
        state: "blocked",
        message,
        diagnostics: [],
      });
    });
  }

  private clearAndReportContextUnavailable(
    root: ValidationHostRoot,
    message: string,
  ): readonly ValidationHostRunOutcome[] {
    const runtime = this.roots.get(root.key);
    if (!runtime) return [];
    return this.enabledBackendIds(root).map((backendId) => {
      this.invalidateBackend(
        runtime,
        backendId,
        "project-context-unavailable",
        message,
      );
      return this.recordOutcome(runtime, {
        backendId,
        state: "project-context-unavailable",
        message,
        diagnostics: [],
      });
    });
  }

  private outcomeWithoutRuntime(
    rootKey: string,
    state: ValidationHostRunState,
    message: string,
    backendId: ValidationBackendId = "verible-syntax",
  ): ValidationHostRunOutcome {
    return {
      rootKey,
      rootPath: "",
      backendId,
      state,
      requestVersion: 0,
      diagnostics: [],
      message,
      published: false,
      completedAt: Date.now(),
    };
  }

  private rootPath(root: ValidationHostRoot, filePath: string): string {
    return path.normalize(
      path.isAbsolute(filePath)
        ? filePath
        : path.resolve(root.fsPath, filePath),
    );
  }

  private removeRootInternal(rootKey: string): void {
    const runtime = this.roots.get(rootKey);
    if (!runtime) return;
    this.runner.cancelRoot(runtime.root.fsPath);
    for (const sink of runtime.sinks.values()) sink.dispose();
    runtime.sinks.clear();
    runtime.versions.clear();
    runtime.lastRuns.clear();
    this.roots.delete(rootKey);
  }

  private assertActive(): void {
    if (this.disposed) throw new Error("ValidationHost has been disposed.");
  }
}

function createRequest(
  root: ValidationHostRoot,
  context: ValidationCompilationContext,
  targetPath: string,
  requestVersion: number,
  contentHash: string,
  document?: ValidationHostDocument,
): ValidationRequest {
  const plan: ValidationProjectPlan = {
    schemaVersion: 1,
    root: root.fsPath,
    orderedFiles: context.orderedFiles.map((file) => ({
      path: path.normalize(
        path.isAbsolute(file.path)
          ? file.path
          : path.resolve(root.fsPath, file.path),
      ),
      language: file.language,
    })),
    includeDirectories: context.includeDirectories,
    defines: context.defines,
    libraries: context.libraries,
    targetPath,
  };
  return {
    plan,
    requestVersion,
    savedSnapshot: {
      documentVersion: document?.version ?? 0,
      contentHash,
      dirty: document?.isDirty ?? false,
      ...(context.fileHashes
        ? { fileHashes: context.fileHashes }
        : {}),
    },
    dirtyPolicy: "skip",
  };
}

function lastRun(outcome: ValidationHostRunOutcome): ValidationLastRun {
  return {
    status: outcome.state,
    requestVersion: outcome.requestVersion,
    projectGeneration: outcome.projectGeneration,
    documentVersion: outcome.documentVersion,
    message: outcome.message,
    completedAt: outcome.completedAt,
  };
}

function samePath(
  left: string,
  right: string,
  platform: NodeJS.Platform,
): boolean {
  const normalizedLeft = path.normalize(path.resolve(left));
  const normalizedRight = path.normalize(path.resolve(right));
  return platform === "win32"
    ? normalizedLeft.toLowerCase() === normalizedRight.toLowerCase()
    : normalizedLeft === normalizedRight;
}

async function sha256File(filePath: string): Promise<string> {
  const content = await readFile(filePath);
  return createHash("sha256").update(content).digest("hex");
}

const NOOP_SINK: ValidationDiagnosticSink = {
  clear: () => undefined,
  replace: () => undefined,
  dispose: () => undefined,
};
