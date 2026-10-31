import * as path from "node:path";
import { writeFile } from "node:fs/promises";

import {
  ToolRunError,
  ToolRunner,
} from "../core/ToolRunner";
import {
  backendDescriptor,
  buildValidationCommands,
  ValidationArgumentError,
} from "./backends";
import {
  createValidationPlan,
  targetLanguage,
  ValidationPlanError,
} from "./plan";
import {
  buildValidationInvocation,
  resolveValidationExecutable,
} from "./launcher";
import { parseBackendOutput } from "./parsers";
import { AbortError, Semaphore } from "./semaphore";
import {
  VALIDATION_BACKEND_IDS,
  type ValidationBackendConfiguration,
  type ValidationBackendId,
  type ValidationBatchResult,
  type ValidationCommand,
  type ValidationCommandOutput,
  type ValidationConfiguration,
  type ValidationDiagnostic,
  type ValidationFailure,
  type ValidationInvocation,
  type ValidationProcessRunner,
  type ValidationRequest,
  type ValidationRunResult,
} from "./types";
import {
  createValidationWorkDirectory,
  ensureDirectories,
  removeValidationWorkDirectory,
  sha256File,
} from "./workspace";

export interface ValidationManagerOptions {
  readonly runner?: ValidationProcessRunner;
  readonly platform?: NodeJS.Platform;
  readonly environment?: NodeJS.ProcessEnv;
  readonly defaultTimeoutMs?: number;
  readonly defaultMaxOutputBytes?: number;
}

interface ActiveLease {
  readonly key: string;
  readonly requestVersion: number;
  readonly controller: AbortController;
}

interface RawRunData {
  readonly outputs: ValidationCommandOutput[];
  readonly failure?: ValidationFailure;
}

interface CommandExecution {
  readonly output: ValidationCommandOutput;
  readonly failure?: ValidationFailure;
}

interface ExpectedSnapshotHash {
  readonly path: string;
  readonly contentHash: string;
}

async function materializeResponseFile(
  workDirectory: string,
  responseFile: NonNullable<ValidationCommand["responseFile"]>,
): Promise<void> {
  const root = path.resolve(workDirectory);
  const target = path.resolve(responseFile.path);
  const relative = path.relative(root, target);
  if (
    relative === ""
    || relative === ".."
    || relative.startsWith(`..${path.sep}`)
    || path.isAbsolute(relative)
  ) {
    throw new ValidationArgumentError(
      `Validation response file escaped its work directory: ${target}`,
    );
  }
  await writeFile(target, responseFile.content, {
    encoding: "utf8",
    flag: "wx",
  });
}

function rootKey(root: string, platform: NodeJS.Platform): string {
  const normalized = path.normalize(path.resolve(root));
  return platform === "win32" ? normalized.toLowerCase() : normalized;
}

function leaseKey(
  root: string,
  backendId: ValidationBackendId,
  platform: NodeJS.Platform,
): string {
  return `${rootKey(root, platform)}\0${backendId}`;
}

function assertPositiveVersion(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${label} must be a positive safe integer.`);
  }
}

function failureCode(
  error: ToolRunError,
): ValidationFailure["code"] {
  return error.code;
}

function outputJoin(outputs: readonly ValidationCommandOutput[], stream: "stdout" | "stderr"): string {
  return outputs
    .map((output) => output[stream])
    .filter((value) => value.length > 0)
    .join("\n");
}

function emptyResult(
  request: ValidationRequest,
  backendId: ValidationBackendId,
  status: ValidationRunResult["status"],
  options: {
    readonly failure?: ValidationFailure;
    readonly skipReason?: ValidationRunResult["skipReason"];
  } = {},
): ValidationRunResult {
  const now = Date.now();
  return {
    root: request.plan.root,
    backendId,
    requestVersion: request.requestVersion,
    documentVersion: request.savedSnapshot.documentVersion,
    startedAt: now,
    completedAt: now,
    durationMs: 0,
    status,
    diagnosticBasis: "saved-file",
    diagnostics: [],
    stdout: "",
    stderr: "",
    exitCode: null,
    invocations: [],
    commandOutputs: [],
    workDirectoryRemoved: true,
    ...(options.failure ? { failure: options.failure } : {}),
    ...(options.skipReason ? { skipReason: options.skipReason } : {}),
  };
}

export class ValidationManager {
  private readonly runner: ValidationProcessRunner;
  private readonly ownsRunner: boolean;
  private readonly platform: NodeJS.Platform;
  private readonly environment: NodeJS.ProcessEnv;
  private readonly defaultTimeoutMs: number;
  private readonly defaultMaxOutputBytes: number;
  private readonly active = new Map<string, ActiveLease>();
  private readonly semaphore: Semaphore;
  private disposed = false;

  public constructor(
    private readonly configuration: ValidationConfiguration,
    options: ValidationManagerOptions = {},
  ) {
    const maximum = configuration.maxConcurrency ?? 2;
    this.semaphore = new Semaphore(maximum);
    this.ownsRunner = options.runner === undefined;
    this.runner = options.runner ?? new ToolRunner();
    this.platform = options.platform ?? process.platform;
    this.environment = options.environment ?? process.env;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 30_000;
    this.defaultMaxOutputBytes =
      options.defaultMaxOutputBytes ?? 32 * 1024 * 1024;
  }

  /**
   * Runs one request across the selected backends. Pass only the backends that
   * changed when a save updates a subset; this keeps cancellation per
   * root+backend. The request version remains monotonic per backend. Supplying
   * a per-root configuration keeps one host-level manager and its global
   * concurrency limit while allowing independent backend settings per root.
   * The per-request configuration controls backends and path mapping; the
   * manager constructor owns the global maxConcurrency limit.
   */
  public async validate(
    request: ValidationRequest,
    backendIds: readonly ValidationBackendId[] = VALIDATION_BACKEND_IDS,
    configuration: ValidationConfiguration = this.configuration,
  ): Promise<ValidationBatchResult> {
    if (this.disposed) {
      throw new Error("ValidationManager has been disposed.");
    }
    assertPositiveVersion(request.requestVersion, "requestVersion");
    if (
      !Number.isSafeInteger(request.savedSnapshot.documentVersion)
      || request.savedSnapshot.documentVersion < 0
    ) {
      throw new RangeError("documentVersion must be a non-negative safe integer.");
    }
    if (!/^[a-f0-9]{64}$/i.test(request.savedSnapshot.contentHash)) {
      throw new TypeError("savedSnapshot.contentHash must be a SHA-256 hex digest.");
    }
    const plan = createValidationPlan({
      root: request.plan.root,
      orderedFiles: request.plan.orderedFiles,
      includeDirectories: request.plan.includeDirectories,
      defines: request.plan.defines,
      libraries: request.plan.libraries,
      targetPath: request.plan.targetPath,
    });
    const normalizedRequest: ValidationRequest = { ...request, plan };
    const expectedHashes = this.expectedSnapshotHashes(normalizedRequest);
    const uniqueIds = [...new Set(backendIds)];
    const dirtyPolicy = request.dirtyPolicy ?? "skip";
    const snapshotFailure = await this.verifySnapshot(
      normalizedRequest,
      dirtyPolicy,
      expectedHashes,
    );

    const results = await Promise.all(
      uniqueIds.map((backendId) =>
        this.runBackend(
          normalizedRequest,
          backendId,
          dirtyPolicy,
          snapshotFailure,
          configuration,
          expectedHashes,
        )),
    );
    return {
      root: plan.root,
      requestVersion: request.requestVersion,
      results,
    };
  }

  public cancel(
    root: string,
    backendId: ValidationBackendId,
    requestVersion?: number,
  ): boolean {
    const key = leaseKey(root, backendId, this.platform);
    const lease = this.active.get(key);
    if (!lease || (
      requestVersion !== undefined
      && lease.requestVersion !== requestVersion
    )) {
      return false;
    }
    lease.controller.abort();
    this.active.delete(key);
    return true;
  }

  public cancelRoot(root: string): void {
    const keyPrefix = `${rootKey(root, this.platform)}\0`;
    for (const [key, lease] of this.active) {
      if (!key.startsWith(keyPrefix)) continue;
      lease.controller.abort();
      this.active.delete(key);
    }
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const lease of this.active.values()) {
      lease.controller.abort();
    }
    this.active.clear();
    if (this.ownsRunner && "dispose" in this.runner) {
      (this.runner as ToolRunner).dispose();
    }
  }

  private async verifySnapshot(
    request: ValidationRequest,
    dirtyPolicy: ValidationRequest["dirtyPolicy"],
    expectedHashes: ReadonlyMap<string, ExpectedSnapshotHash>,
  ): Promise<ValidationFailure | undefined> {
    if (request.savedSnapshot.dirty && dirtyPolicy !== "validate-saved-file") {
      return undefined;
    }
    return await this.verifyExpectedHashes(expectedHashes);
  }

  private expectedSnapshotHashes(
    request: ValidationRequest,
  ): ReadonlyMap<string, ExpectedSnapshotHash> {
    const keyFor = (filePath: string): string => {
      const normalized = path.normalize(filePath);
      return this.platform === "win32" ? normalized.toLowerCase() : normalized;
    };
    if (!request.plan.orderedFiles.some((file) =>
      keyFor(file.path) === keyFor(request.plan.targetPath))) {
      throw new TypeError("The target is not present in the validation plan.");
    }
    const expected = new Map<string, ExpectedSnapshotHash>();
    expected.set(keyFor(request.plan.targetPath), {
      path: request.plan.targetPath,
      contentHash: request.savedSnapshot.contentHash,
    });
    for (const item of request.savedSnapshot.fileHashes ?? []) {
      if (!/^[a-f0-9]{64}$/i.test(item.contentHash)) {
        throw new TypeError(
          `savedSnapshot.fileHashes contains an invalid SHA-256 digest for ${item.path}.`,
        );
      }
      const resolved = path.normalize(
        path.isAbsolute(item.path)
          ? item.path
          : path.resolve(request.plan.root, item.path),
      );
      const key = keyFor(resolved);
      const existing = expected.get(key);
      if (
        existing
        && existing.contentHash.toLowerCase()
          !== item.contentHash.toLowerCase()
      ) {
        throw new TypeError(
          `Saved snapshot hashes conflict for ${resolved}.`,
        );
      }
      expected.set(key, {
        path: resolved,
        contentHash: item.contentHash,
      });
    }
    return expected;
  }

  private async verifyExpectedHashes(
    expectedHashes: ReadonlyMap<string, ExpectedSnapshotHash>,
    signal?: AbortSignal,
  ): Promise<ValidationFailure | undefined> {
    try {
      for (const expected of expectedHashes.values()) {
        const hash = await sha256File(expected.path, signal);
        if (hash.toLowerCase() === expected.contentHash.toLowerCase()) {
          continue;
        }
        return {
          code: "stale-snapshot",
          message:
            `Saved snapshot hash mismatch for ${expected.path}; diagnostics were discarded.`,
        };
      }
      return undefined;
    } catch (error) {
      if (signal?.aborted) {
        return {
          code: "aborted",
          message: "Saved snapshot verification was cancelled.",
        };
      }
      return {
        code: "snapshot-read",
        message:
          `Unable to read the saved validation snapshot: `
          + `${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  private beginLease(
    request: ValidationRequest,
    backendId: ValidationBackendId,
  ): ActiveLease | undefined {
    const key = leaseKey(request.plan.root, backendId, this.platform);
    const previous = this.active.get(key);
    if (previous?.requestVersion === request.requestVersion) {
      return undefined;
    }
    if (
      previous
      && previous.requestVersion > request.requestVersion
    ) {
      return undefined;
    }
    previous?.controller.abort();
    const lease: ActiveLease = {
      key,
      requestVersion: request.requestVersion,
      controller: new AbortController(),
    };
    this.active.set(key, lease);
    return lease;
  }

  private releaseLease(lease: ActiveLease): void {
    if (this.active.get(lease.key) === lease) {
      this.active.delete(lease.key);
    }
  }

  private async runBackend(
    request: ValidationRequest,
    backendId: ValidationBackendId,
    dirtyPolicy: ValidationRequest["dirtyPolicy"],
    snapshotFailure: ValidationFailure | undefined,
    configuration: ValidationConfiguration,
    expectedHashes: ReadonlyMap<string, ExpectedSnapshotHash>,
  ): Promise<ValidationRunResult> {
    const lease = this.beginLease(request, backendId);
    if (!lease) {
      return emptyResult(request, backendId, "cancelled", {
        skipReason: "older-request",
      });
    }
    const startedAt = Date.now();
    const timing = (): Pick<
      ValidationRunResult,
      "startedAt" | "completedAt" | "durationMs"
    > => {
      const completedAt = Date.now();
      return { startedAt, completedAt, durationMs: completedAt - startedAt };
    };

    const config = configuration.backends[backendId];
    if (!config?.enabled) {
      this.releaseLease(lease);
      return emptyResult(request, backendId, "disabled");
    }
    if (request.savedSnapshot.dirty && dirtyPolicy !== "validate-saved-file") {
      this.releaseLease(lease);
      return emptyResult(request, backendId, "skipped", {
        skipReason: "dirty-document",
      });
    }
    if (snapshotFailure) {
      this.releaseLease(lease);
      return emptyResult(request, backendId, "failed", {
        failure: snapshotFailure,
      });
    }

    const descriptor = backendDescriptor(backendId);
    if (!descriptor.languages.includes(targetLanguage(request.plan))) {
      this.releaseLease(lease);
      return emptyResult(request, backendId, "unsupported-language");
    }

    const resolution = resolveValidationExecutable({
      backendId,
      configuration: config,
      environment: this.environment,
      platform: this.platform,
    });
    if (
      resolution.failureCode
      || (!resolution.executable && !resolution.batchScript)
    ) {
      this.releaseLease(lease);
      return emptyResult(request, backendId, "unavailable", {
        failure: {
          code: "tool-missing",
          message: resolution.diagnostic ?? `${descriptor.displayName} is unavailable.`,
        },
      });
    }

    let workDirectory: string;
    try {
      workDirectory = await createValidationWorkDirectory();
    } catch (error) {
      this.releaseLease(lease);
      return emptyResult(request, backendId, "failed", {
        failure: {
          code: "workspace",
          message:
            `Unable to create a validation work directory: `
            + `${error instanceof Error ? error.message : String(error)}`,
        },
      });
    }

    let raw: RawRunData = { outputs: [] };
    let workDirectoryRemoved = false;
    try {
      const commands = buildValidationCommands(
        backendId,
        request.plan,
        config,
        workDirectory,
        this.platform,
      );
      for (const validationCommand of commands) {
        if (lease.controller.signal.aborted) {
          raw = {
            ...raw,
            failure: { code: "aborted", message: "Validation was cancelled." },
          };
          break;
        }
        await ensureDirectories(validationCommand.requiredDirectories ?? []);
        let release: (() => void) | undefined;
        try {
          release = await this.semaphore.acquire(lease.controller.signal);
        } catch (error) {
          if (error instanceof AbortError) {
            raw = {
              ...raw,
              failure: { code: "aborted", message: error.message },
            };
            break;
          }
          throw error;
        }

        try {
          if (validationCommand.responseFile) {
            await materializeResponseFile(
              workDirectory,
              validationCommand.responseFile,
            );
          }
          const invocation = buildValidationInvocation(
            resolution,
            validationCommand.args,
            workDirectory,
          );
          const execution = await this.runCommand(
            invocation,
            config,
            lease.controller.signal,
          );
          raw = {
            outputs: [...raw.outputs, execution.output],
            ...(execution.failure
              ? { failure: execution.failure }
              : execution.output.exitCode !== 0
                ? {
                    failure: {
                      code: "exit" as const,
                      message:
                        `Validation command exited with code `
                        + `${String(execution.output.exitCode)}.`,
                      exitCode: execution.output.exitCode,
                    },
                  }
                : {}),
          };
        } finally {
          release();
          release = undefined;
        }
        if (raw.failure) break;
      }
    } catch (error) {
      const failure: ValidationFailure =
        error instanceof ToolRunError
          ? {
              code: failureCode(error),
              message: error.message,
              exitCode: error.details.exitCode ?? null,
            }
          : error instanceof ValidationArgumentError
            ? { code: "invalid-arguments", message: error.message }
            : error instanceof ValidationPlanError
              ? { code: "invalid-plan", message: error.message }
              : {
                  code: "spawn",
                  message: error instanceof Error ? error.message : String(error),
                };
      raw = { ...raw, failure };
    } finally {
      workDirectoryRemoved = await removeValidationWorkDirectory(workDirectory);
    }

    let result: ValidationRunResult;
    try {
      if (
        !lease.controller.signal.aborted
        && this.active.get(lease.key) === lease
        && (
          !request.savedSnapshot.dirty
          || dirtyPolicy === "validate-saved-file"
        )
      ) {
        const afterRunFailure = await this.verifyExpectedHashes(
          expectedHashes,
          lease.controller.signal,
        );
        if (afterRunFailure) {
          raw = {
            ...raw,
            failure: {
              ...afterRunFailure,
              exitCode: raw.failure?.exitCode,
            },
          };
        }
      }

      const isCurrent =
        !lease.controller.signal.aborted
        && this.active.get(lease.key) === lease;
      const stdout = outputJoin(raw.outputs, "stdout");
      const stderr = outputJoin(raw.outputs, "stderr");
      if (!isCurrent) {
        result = {
          root: request.plan.root,
          backendId,
          requestVersion: request.requestVersion,
          documentVersion: request.savedSnapshot.documentVersion,
          ...timing(),
          status: "cancelled",
          diagnosticBasis: "saved-file",
          diagnostics: [],
          stdout,
          stderr,
          exitCode: raw.outputs.at(-1)?.exitCode ?? null,
          invocations: raw.outputs.map((output) => output.invocation),
          commandOutputs: raw.outputs,
          workDirectory,
          workDirectoryRemoved,
          ...(raw.failure ? { failure: raw.failure } : {}),
        };
      } else {
        let diagnostics: readonly ValidationDiagnostic[] = [];
        if (
          raw.failure?.code !== "stale-snapshot"
          && raw.failure?.code !== "snapshot-read"
        ) {
          try {
            diagnostics = raw.outputs.flatMap((output) =>
              parseBackendOutput(
                backendId,
                output.stdout,
                output.stderr,
                {
                  baseDirectory: output.invocation.cwd,
                  mapPath: configuration.mapDiagnosticPath,
                },
              ));
          } catch (error) {
            raw = {
              ...raw,
              failure: {
                code: "parse-output",
                message:
                  `Unable to parse ${backendId} output: `
                  + `${error instanceof Error ? error.message : String(error)}`,
              },
            };
          }
        }
        const status: ValidationRunResult["status"] =
          raw.failure?.code === "aborted"
            ? "cancelled"
            : raw.failure
              ? "failed"
              : "completed";
        result = {
          root: request.plan.root,
          backendId,
          requestVersion: request.requestVersion,
          documentVersion: request.savedSnapshot.documentVersion,
          ...timing(),
          status,
          diagnosticBasis: "saved-file",
          diagnostics,
          stdout,
          stderr,
          exitCode: raw.outputs.at(-1)?.exitCode ?? null,
          invocations: raw.outputs.map((output) => output.invocation),
          commandOutputs: raw.outputs,
          workDirectory,
          workDirectoryRemoved,
          ...(raw.failure ? { failure: raw.failure } : {}),
        };
      }
    } finally {
      this.releaseLease(lease);
    }

    return result;
  }

  private async runCommand(
    invocation: ValidationInvocation,
    configuration: ValidationBackendConfiguration,
    signal: AbortSignal,
  ): Promise<CommandExecution> {
    try {
      const result = await this.runner.run({
        executable: invocation.executable,
        args: invocation.args,
        cwd: invocation.cwd,
        env: {
          ...this.environment,
          ...configuration.environment,
          ...invocation.environment,
        },
        timeoutMs: configuration.timeoutMs ?? this.defaultTimeoutMs,
        maxOutputBytes:
          configuration.maxOutputBytes ?? this.defaultMaxOutputBytes,
        signal,
      });
      return {
        output: {
          invocation,
          stdout: result.stdout,
          stderr: result.stderr,
          exitCode: result.exitCode,
        },
      };
    } catch (error) {
      if (error instanceof ToolRunError) {
        return {
          output: {
            invocation,
            stdout: error.details.stdout ?? "",
            stderr: error.details.stderr ?? "",
            exitCode: error.details.exitCode ?? null,
          },
          failure: {
            code: failureCode(error),
            message: error.message,
            exitCode: error.details.exitCode ?? null,
          },
        };
      }
      throw error;
    }
  }
}
