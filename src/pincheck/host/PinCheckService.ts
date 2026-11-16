import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import * as path from "node:path";

import {
  ToolRunError,
  ToolRunner,
} from "../../core/ToolRunner";
import {
  buildPinCheckVivadoTclInvocation,
  executePinCheckTclStage,
  type PinCheckProcessRunner,
  type PinCheckVivadoTclInvocation,
} from "../runner";
import { loadPinCheckConfig } from "../config";
import {
  loadPinCheckPins,
  type PinCheckXlsxAdapter,
} from "../parser";
import { loadPinCheckXlsxAdapter } from "../xlsx";
import type {
  PinCheckConfig,
  PinCheckFinding,
  PinCheckPin,
  PinCheckReport,
  PinCheckStageName,
  PinCheckStageStatus,
} from "../types";
import {
  checkPinCheck,
  preparePinCheck,
  type PinCheckStaticResult,
} from "../operations";
import {
  parseDeviceQueryFiles,
  writeDeviceSnapshot,
} from "../device";
import {
  collectPinCheckImplementation,
  expectedBindingsFromConfig,
} from "../evidence";
import {
  createOwnedPinCheckOutput,
  type OwnedPinCheckOutput,
} from "../ownership";
import {
  writePreparedPinCheckBundle,
  type PreparedPinCheckBundle,
} from "../prepare";
import { createPinCheckReport, writePinCheckReports } from "../report";
import { validatePinCheck } from "../rules";
import type {
  DeviceSnapshot,
  PinCheckRunAuthorization,
  PinCheckVivadoVersion,
} from "../types";
import { buildVivadoRunOptions } from "./VivadoLauncher";
import {
  PIN_CHECK_HOST_RULE_IDS,
  type PinCheckFailure,
  type PinCheckHostOperation,
  type PinCheckPrepareHostResult,
  type PinCheckPreflightOptions,
  type PinCheckQueryHostResult,
  type PinCheckQueryRequest,
  type PinCheckReportFiles,
  type PinCheckRunHostResult,
  type PinCheckRunRequest,
  type PinCheckServiceOptions,
  type PinCheckStageExecution,
  type PinCheckStaticHostResult,
  type VivadoExecutableResolution,
} from "./types";
import {
  createPinCheckRuntimeWorkspace,
  disposePinCheckRuntimeWorkspace,
  transferPinCheckRuntimeEvidence,
  writePinCheckRuntimeProvenance,
  type PinCheckRuntimeEvidenceTransfer,
  type PinCheckRuntimeWorkspace,
} from "./RuntimeWorkspace";

const DEFAULT_QUERY_TIMEOUT_MS = 300_000;
const DEFAULT_STAGE_TIMEOUT_SECONDS = 7_200;
const MAX_OUTPUT_BYTES = 32 * 1024 * 1024;

interface ActiveOperation {
  readonly kind: PinCheckHostOperation;
  readonly controller: AbortController;
  readonly detachExternal: () => void;
}

interface StaticContext {
  readonly config: PinCheckConfig;
  readonly pins: readonly PinCheckPin[];
  readonly checked?: PinCheckStaticResult;
  readonly findings: readonly PinCheckFinding[];
}

interface QueryExecution {
  readonly snapshot: DeviceSnapshot;
  readonly devicePath: string;
  readonly actualVivado: PinCheckVivadoVersion;
  readonly stdout: string;
  readonly stderr: string;
}

export class PinCheckService {
  private readonly runner: PinCheckProcessRunner;
  private readonly now: () => Date;
  private readonly createToken: () => string;
  private readonly active = new Map<string, ActiveOperation>();
  private disposed = false;

  public constructor(private readonly options: PinCheckServiceOptions) {
    this.runner = options.runner ?? new ToolRunner();
    this.now = options.now ?? (() => new Date());
    this.createToken = options.createToken ?? randomUUID;
  }

  public async check(
    configPath: string,
    options: PinCheckPreflightOptions = {},
  ): Promise<PinCheckStaticHostResult> {
    const rootKey = options.rootKey ?? this.defaultRootKey(configPath);
    const lease = this.beginOperation("check", rootKey, options.signal);
    try {
      return {
        state: "checked",
        result: await this.checkInternal(configPath, lease.controller.signal),
      };
    } finally {
      this.endOperation(rootKey, lease);
    }
  }

  public async prepare(
    configPath: string,
    stageTimeoutSeconds?: number,
    options: PinCheckPreflightOptions = {},
  ): Promise<PinCheckPrepareHostResult> {
    const rootKey = options.rootKey ?? this.defaultRootKey(configPath);
    const lease = this.beginOperation("prepare", rootKey, options.signal);
    try {
      return await this.prepareInternal(
        configPath,
        stageTimeoutSeconds,
        lease.controller.signal,
      );
    } finally {
      this.endOperation(rootKey, lease);
    }
  }

  public activeRootKeys(): readonly string[] {
    return [...this.active.keys()];
  }

  public stop(rootKey: string): boolean {
    const operation = this.active.get(rootKey);
    if (operation === undefined) return false;
    operation.controller.abort();
    return true;
  }

  public stopAll(): void {
    for (const operation of this.active.values()) {
      operation.controller.abort();
    }
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stopAll();
    for (const operation of this.active.values()) {
      operation.detachExternal();
    }
    this.active.clear();
  }

  public async query(
    request: PinCheckQueryRequest,
  ): Promise<PinCheckQueryHostResult> {
    const lease = this.beginOperation("query", request.rootKey, request.signal);
    let context: StaticContext | undefined;
    let owned: OwnedPinCheckOutput | undefined;
    let versionStageDirectory: string | undefined;
    let queryStageDirectory: string | undefined;
    let actualVivado: PinCheckVivadoVersion | undefined;
    let capturedStdout = "";
    let capturedStderr = "";
    try {
      context = await this.loadStaticContext(
        request.configPath,
        lease.controller.signal,
      );
      owned = this.createOwnedOutput(request.outputParentDirectory, "query");
      versionStageDirectory = this.createStageDirectory(
        owned.directory,
        "version-stage",
      );
      queryStageDirectory = this.createStageDirectory(
        owned.directory,
        "query-stage",
      );
      const timeoutMs = Math.min(
        validTimeout(request.timeoutMs, DEFAULT_QUERY_TIMEOUT_MS),
        DEFAULT_QUERY_TIMEOUT_MS,
      );
      const version = await this.executeVersionProbe(
        request.vivado,
        request.authorization,
        context.config,
        versionStageDirectory,
        timeoutMs,
        lease.controller.signal,
      );
      actualVivado = version.version;
      capturedStdout += version.stdout;
      capturedStderr += version.stderr;
      throwIfAborted(lease.controller.signal, "Pin-check query was cancelled.");
      const queryExecution = await this.executeQuery(
        request.vivado,
        request.authorization,
        context.config,
        owned,
        queryStageDirectory,
        timeoutMs,
        lease.controller.signal,
      );
      actualVivado = queryExecution.actualVivado;
      capturedStdout += queryExecution.stdout;
      capturedStderr += queryExecution.stderr;
      this.writeLog(
        versionStageDirectory,
        "stage-transcript.log",
        version.stdout,
        version.stderr,
      );
      this.writeLog(
        queryStageDirectory,
        "stage-transcript.log",
        queryExecution.stdout,
        queryExecution.stderr,
      );
      const deviceFindings = validatePinCheck(
        context.config,
        context.pins,
        queryExecution.snapshot,
      );
      const findings = context.checked === undefined
        ? [...context.findings, ...deviceFindings]
        : deviceFindings;
      const report = createPinCheckReport({
        config: context.config,
        pins: context.pins,
        findings,
        stages: {
          static: findings.some((finding) => finding.severity === "error")
            ? "failed"
            : "completed",
          device_query: "completed",
          project_generation: "not_run",
          ip_generation: "not_run",
          implementation: "not_run",
          drc: "not_run",
        },
        actualVivado: queryExecution.actualVivado,
        generatedAt: this.now(),
        artifacts: {
          device: queryExecution.devicePath,
          versionStage: versionStageDirectory,
          queryStage: queryStageDirectory,
        },
      });
      const reports = this.writeReports(owned.directory, report);
      return {
        state: "completed",
        outputDirectory: owned.directory,
        report,
        reports,
        actualVivado: queryExecution.actualVivado,
        snapshot: queryExecution.snapshot,
        devicePath: queryExecution.devicePath,
        stdout: `${version.stdout}${queryExecution.stdout}`,
        stderr: `${version.stderr}${queryExecution.stderr}`,
      };
    } catch (error) {
      if (context === undefined || owned === undefined) {
        throw error;
      }
      this.writeLogIfMissing(
        versionStageDirectory ?? owned.directory,
        "stage-transcript.log",
        executionStdout(error),
        executionStderr(error),
      );
      this.writeLogIfMissing(
        queryStageDirectory ?? owned.directory,
        "stage-transcript.log",
        executionStdout(error),
        executionStderr(error),
      );
      const failure = this.toFailure("PINCHECK_QUERY_FAILED", error, lease.controller.signal);
      const findings = [...context.findings, failure.finding];
      const report = createPinCheckReport({
        config: context.config,
        pins: context.pins,
        findings,
        stages: {
          static: context.findings.some((finding) => finding.severity === "error")
            ? "failed"
            : "completed",
          device_query: failure.cancelled
            ? "unavailable_or_failed"
            : "failed",
          project_generation: "not_run",
          ip_generation: "not_run",
          implementation: "not_run",
          drc: "not_run",
        },
        generatedAt: this.now(),
      });
      const reports = this.writeReports(owned.directory, report);
      return {
        state: failure.cancelled ? "cancelled" : "failed",
        outputDirectory: owned.directory,
        report,
        reports,
        actualVivado: actualVivado ?? null,
        stdout: capturedStdout || executionStdout(error),
        stderr: capturedStderr || executionStderr(error),
        error: errorMessage(error),
      };
    } finally {
      this.endOperation(request.rootKey, lease);
    }
  }

  public async run(
    request: PinCheckRunRequest,
  ): Promise<PinCheckRunHostResult> {
    const lease = this.beginOperation("run", request.rootKey, request.signal);
    let prepared: PinCheckPrepareHostResult | undefined;
    let owned: OwnedPinCheckOutput | undefined;
    let implementationDirectory: string | undefined;
    let versionStageDirectory: string | undefined;
    let deviceOutput: OwnedPinCheckOutput | undefined;
    let actualVivado: PinCheckVivadoVersion | undefined;
    let devicePath: string | undefined;
    let effectiveFindings: readonly PinCheckFinding[] = [];
    let implementationExitCode: number | undefined;
    let collectionPassed: boolean | undefined;
    let capturedStdout = "";
    let capturedStderr = "";
    try {
      const stageTimeoutSeconds = validStageTimeout(request.stageTimeoutSeconds);
      prepared = await this.prepareInternal(
        request.configPath,
        stageTimeoutSeconds,
        lease.controller.signal,
      );
      owned = this.createOwnedOutput(request.outputParentDirectory, "run");
      implementationDirectory = path.join(owned.directory, "implementation");
      if (prepared.state === "failed" || prepared.result.bundle === undefined) {
        const reports = this.writeReports(owned.directory, prepared.result.report);
        return {
          state: "failed",
          outputDirectory: owned.directory,
          report: prepared.result.report,
          reports,
          actualVivado: null,
          stdout: "",
          stderr: "",
          error: "Pin-check static rules blocked implementation.",
        };
      }
      writePreparedPinCheckBundle(implementationDirectory, prepared.result.bundle);
      versionStageDirectory = this.createStageDirectory(
        owned.directory,
        "version-stage",
      );
      const overallTimeoutMs = validTimeout(
        request.timeoutMs,
        (stageTimeoutSeconds * 2 + 120) * 1_000,
      );
      const versionAndQueryTimeoutMs = Math.min(
        overallTimeoutMs,
        DEFAULT_QUERY_TIMEOUT_MS,
      );
      const version = await this.executeVersionProbe(
        request.vivado,
        request.authorization,
        prepared.result.config,
        versionStageDirectory,
        versionAndQueryTimeoutMs,
        lease.controller.signal,
      );
      actualVivado = version.version;
      capturedStdout += version.stdout;
      capturedStderr += version.stderr;
      throwIfAborted(lease.controller.signal, "Pin-check run was cancelled.");
      this.writeLog(
        versionStageDirectory,
        "stage-transcript.log",
        version.stdout,
        version.stderr,
      );
      deviceOutput = this.createOwnedOutput(owned.directory, "device");
      const query = await this.executeQuery(
        request.vivado,
        request.authorization,
        prepared.result.config,
        deviceOutput,
        deviceOutput.directory,
        versionAndQueryTimeoutMs,
        lease.controller.signal,
      );
      actualVivado = query.actualVivado;
      devicePath = query.devicePath;
      capturedStdout += query.stdout;
      capturedStderr += query.stderr;
      throwIfAborted(lease.controller.signal, "Pin-check run was cancelled.");
      this.writeLog(
        deviceOutput.directory,
        "stage-transcript.log",
        query.stdout,
        query.stderr,
      );
      const deviceFindings = validatePinCheck(
        prepared.result.config,
        prepared.result.pins,
        query.snapshot,
      );
      effectiveFindings = deviceFindings;
      if (deviceFindings.some((finding) => finding.severity === "error")) {
        const report = createPinCheckReport({
          config: prepared.result.config,
          pins: prepared.result.pins,
          findings: deviceFindings,
          stages: {
            static: "completed",
            device_query: "completed",
            project_generation: "prepared",
            ip_generation: "not_run",
            implementation: "not_run",
            drc: "not_run",
          },
          actualVivado: query.actualVivado,
          generatedAt: this.now(),
        });
        const reports = this.writeReports(owned.directory, report);
        return {
          state: "failed",
          outputDirectory: owned.directory,
          report,
          reports,
          actualVivado: query.actualVivado,
          implementationDirectory,
          devicePath: query.devicePath,
          stdout: `${version.stdout}${query.stdout}`,
          stderr: `${version.stderr}${query.stderr}`,
          error: "Exact device snapshot contains static pin errors.",
        };
      }

      const execution = await this.executeImplementationStage(
        implementationDirectory,
        prepared.result.bundle,
        request.vivado,
        request.authorization,
        overallTimeoutMs,
        lease.controller.signal,
      );
      implementationExitCode = execution.exitCode;
      capturedStdout += execution.stdout;
      capturedStderr += execution.stderr;
      this.writeLog(
        implementationDirectory,
        "stage-transcript.log",
        execution.stdout,
        execution.stderr,
      );
      const collection = collectPinCheckImplementation({
        directory: implementationDirectory,
        returnCode: execution.exitCode,
        expectedPins: prepared.result.pins,
        expectedBindings: expectedBindingsFromConfig(prepared.result.config),
        part: prepared.result.config.part,
        vivadoVersion: prepared.result.config.vivadoVersion,
      });
      const findings: PinCheckFinding[] = [
        ...deviceFindings,
        ...collection.findings,
      ];
      if (execution.cancelled) {
        findings.push({
          severity: "error",
          rule: PIN_CHECK_HOST_RULE_IDS[0],
          message: execution.error ?? "Pin-check implementation was cancelled.",
          ports: [],
          evidence: "execution",
        });
      } else if (execution.error !== undefined) {
        findings.push({
          severity: "error",
          rule: PIN_CHECK_HOST_RULE_IDS[1],
          message: execution.error,
          ports: [],
          evidence: "execution",
        });
      }
      const implemented =
        collection.passed
        && execution.exitCode === 0
        && execution.error === undefined
        && !execution.cancelled;
      collectionPassed = implemented;
      const stages: Readonly<Record<PinCheckStageName, PinCheckStageStatus>> = {
        static: "completed",
        device_query: "completed",
        project_generation: "prepared",
        ip_generation: implementationSucceededBeforeEvidence(execution)
          ? "completed"
          : "failed",
        implementation: implemented ? "completed" : "failed",
        drc: implemented ? "completed" : "failed",
      };
      const report = createPinCheckReport({
        config: prepared.result.config,
        pins: prepared.result.pins,
        findings,
        stages,
        actualVivado: query.actualVivado,
        generatedAt: this.now(),
        artifacts: {
          implementation: implementationDirectory,
          device: query.devicePath,
        },
      });
      const reports = this.writeReports(owned.directory, report);
      return {
        state: implemented
          ? "completed"
          : execution.cancelled
            ? "cancelled"
            : "failed",
        outputDirectory: owned.directory,
        report,
        reports,
        actualVivado: query.actualVivado,
        implementationDirectory,
        devicePath: query.devicePath,
        stdout: `${version.stdout}${query.stdout}${execution.stdout}`,
        stderr: `${version.stderr}${query.stderr}${execution.stderr}`,
        ...(implemented
          ? {}
          : {
            error:
              execution.error
              ?? `Implementation did not pass (exit ${String(execution.exitCode)}).`,
          }),
      };
    } catch (error) {
      if (
        prepared === undefined
        || owned === undefined
        || implementationDirectory === undefined
      ) {
        throw error;
      }
      this.writeLogIfMissing(
        implementationDirectory,
        "stage-transcript.log",
        executionStdout(error),
        executionStderr(error),
      );
      if (deviceOutput !== undefined) {
        this.writeLogIfMissing(
          deviceOutput.directory,
          "stage-transcript.log",
          executionStdout(error),
          executionStderr(error),
        );
      }
      if (versionStageDirectory !== undefined) {
        this.writeLogIfMissing(
          versionStageDirectory,
          "stage-transcript.log",
          executionStdout(error),
          executionStderr(error),
        );
      }
      const failure = this.toFailure(
        "PINCHECK_HOST_FAILED",
        error,
        lease.controller.signal,
      );
      const report = createPinCheckReport({
        config: prepared.result.config,
        pins: prepared.result.pins,
        findings: [
          ...(effectiveFindings.length > 0
            ? effectiveFindings
            : prepared.result.findings),
          failure.finding,
        ],
        stages: {
          static: "completed",
          device_query: devicePath !== undefined
            ? "completed"
            : actualVivado !== undefined
              ? "failed"
              : "unavailable_or_failed",
          project_generation: "prepared",
          ip_generation: implementationExitCode === undefined
            ? "not_run"
            : implementationExitCode === 0
              ? "completed"
              : "failed",
          implementation: collectionPassed === true
            ? "completed"
            : implementationExitCode === undefined
              ? "not_run"
              : "failed",
          drc: collectionPassed === true
            ? "completed"
            : implementationExitCode === undefined
              ? "not_run"
              : "failed",
        },
        actualVivado,
        generatedAt: this.now(),
        artifacts: {
          implementation: implementationDirectory,
          ...(devicePath === undefined ? {} : { device: devicePath }),
        },
      });
      const reports = this.writeReports(owned.directory, report);
      return {
        state: failure.cancelled ? "cancelled" : "failed",
        outputDirectory: owned.directory,
        report,
        reports,
        actualVivado: actualVivado ?? null,
        implementationDirectory,
        ...(devicePath === undefined ? {} : { devicePath }),
        stdout: capturedStdout || executionStdout(error),
        stderr: capturedStderr || executionStderr(error),
        error: errorMessage(error),
      };
    } finally {
      this.endOperation(request.rootKey, lease);
    }
  }

  private async checkInternal(
    configPath: string,
    signal: AbortSignal,
  ): Promise<PinCheckStaticResult> {
    throwIfAborted(signal, "Pin-check check was cancelled.");
    const config = loadPinCheckConfig(configPath);
    const xlsx = await this.loadXlsxAdapter(config, signal);
    throwIfAborted(signal, "Pin-check check was cancelled.");
    return checkPinCheck(configPath, {
      ...(xlsx === undefined ? {} : { xlsx }),
    });
  }

  private async prepareInternal(
    configPath: string,
    stageTimeoutSeconds: number | undefined,
    signal: AbortSignal,
  ): Promise<PinCheckPrepareHostResult> {
    throwIfAborted(signal, "Pin-check prepare was cancelled.");
    const config = loadPinCheckConfig(configPath);
    const xlsx = await this.loadXlsxAdapter(config, signal);
    throwIfAborted(signal, "Pin-check prepare was cancelled.");
    const result = preparePinCheck(configPath, this.options.resourcesRoot, {
      ...(stageTimeoutSeconds === undefined ? {} : { stageTimeoutSeconds }),
      ...(xlsx === undefined ? {} : { xlsx }),
    });
    return { state: result.state, result };
  }

  private async loadXlsxAdapter(
    config: PinCheckConfig,
    signal: AbortSignal,
  ): Promise<PinCheckXlsxAdapter | undefined> {
    if (path.extname(config.pinsPath).toLowerCase() !== ".xlsx") {
      return undefined;
    }
    return await loadPinCheckXlsxAdapter(config.pinsPath, {
      ...(config.sheet === undefined ? {} : { sheet: config.sheet }),
      columns: config.columns,
      signal,
    });
  }

  private async loadStaticContext(
    configPath: string,
    signal: AbortSignal,
  ): Promise<StaticContext> {
    const config = loadPinCheckConfig(configPath);
    let xlsx: PinCheckXlsxAdapter | undefined;
    try {
      xlsx = await this.loadXlsxAdapter(config, signal);
      const checked = checkPinCheck(configPath, {
        ...(xlsx === undefined ? {} : { xlsx }),
      });
      return {
        config: checked.config,
        pins: checked.pins,
        checked,
        findings: checked.findings,
      };
    } catch (error) {
      if (signal.aborted) throw error;
      let pins: readonly PinCheckPin[] = [];
      try {
        pins = loadPinCheckPins(config.pinsPath, config.columns, {
          ...(config.sheet === undefined ? {} : { sheet: config.sheet }),
          ...(xlsx === undefined ? {} : { xlsx }),
        });
      } catch {
        pins = [];
      }
      return {
        config,
        pins,
        findings: [{
          severity: "error",
          rule: PIN_CHECK_HOST_RULE_IDS[1],
          message: `Static pin-check input failed: ${errorMessage(error)}`,
          ports: [],
          evidence: "static",
        }],
      };
    }
  }

  private defaultRootKey(configPath: string): string {
    return path.dirname(path.resolve(configPath));
  }

  private async executeVersionProbe(
    vivado: VivadoExecutableResolution,
    authorization: PinCheckRunAuthorization,
    config: PinCheckConfig,
    stageDirectory: string,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<PinCheckStageExecution & { readonly version: PinCheckVivadoVersion }> {
    const execution = await this.executeTclStage(
      "query",
      buildPinCheckVivadoTclInvocation(
        path.join(this.options.resourcesRoot, "version.tcl"),
      ),
      vivado,
      authorization,
      stageDirectory,
      timeoutMs,
      signal,
    );
    if (
      execution.exitCode !== 0
      || execution.error !== undefined
      || execution.cancelled
    ) {
      throw new PinCheckHostError(
        "PINCHECK_VERSION_PROBE_FAILED",
        execution.error ?? `Vivado version probe exited ${String(execution.exitCode)}.`,
        execution.stdout,
        execution.stderr,
      );
    }
    const match = /^PINCHECK_VIVADO_VERSION=(.+)$/mu.exec(execution.stdout);
    const actual = match?.[1]?.trim();
    if (actual !== config.vivadoVersion) {
      throw new PinCheckHostError(
        PIN_CHECK_HOST_RULE_IDS[3],
        `Configured Vivado ${config.vivadoVersion}; observed ${actual ?? "unknown"}.`,
        execution.stdout,
        execution.stderr,
      );
    }
    return {
      ...execution,
      version: config.vivadoVersion,
    };
  }

  private async executeImplementationStage(
    evidenceDirectory: string,
    bundle: PreparedPinCheckBundle,
    vivado: VivadoExecutableResolution,
    authorization: PinCheckRunAuthorization,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<PinCheckStageExecution> {
    const runtime = this.createRuntimeWorkspace();
    const runtimeImplementationDirectory = runtime === undefined
      ? evidenceDirectory
      : path.join(runtime.rootDirectory, "i");
    let execution: PinCheckStageExecution | undefined;
    let primaryError: unknown;
    try {
      if (runtime !== undefined) {
        writePreparedPinCheckBundle(
          runtimeImplementationDirectory,
          bundle,
        );
      }
      execution = await this.executeTclStage(
        "run",
        buildPinCheckVivadoTclInvocation(
          path.join(runtimeImplementationDirectory, "implement.tcl"),
        ),
        vivado,
        authorization,
        runtimeImplementationDirectory,
        timeoutMs,
        signal,
      );
    } catch (error) {
      primaryError = error;
    }
    const runtimeFailure = runtime === undefined
      ? undefined
      : this.finalizeRuntimeWorkspace(
        runtime,
        [{
          sourceDirectory: runtimeImplementationDirectory,
          destinationDirectory: evidenceDirectory,
        }],
        path.dirname(evidenceDirectory),
        "runtime-provenance-run.json",
      );
    if (primaryError !== undefined) {
      if (runtimeFailure === undefined) throw primaryError;
      throw new PinCheckHostError(
        "PINCHECK_RUNTIME_EVIDENCE_FAILED",
        `${errorMessage(primaryError)}; ${runtimeFailure}`,
        executionStdout(primaryError),
        executionStderr(primaryError),
      );
    }
    if (execution === undefined) {
      throw new PinCheckHostError(
        "PINCHECK_RUNTIME_EVIDENCE_FAILED",
        "Vivado implementation did not produce a process result.",
      );
    }
    if (runtimeFailure === undefined) return execution;
    return {
      ...execution,
      error: execution.error === undefined
        ? runtimeFailure
        : `${execution.error}; ${runtimeFailure}`,
    };
  }

  private async executeQuery(
    vivado: VivadoExecutableResolution,
    authorization: PinCheckRunAuthorization,
    config: PinCheckConfig,
    output: OwnedPinCheckOutput,
    stageDirectory: string,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<QueryExecution> {
    const runtime = this.createRuntimeWorkspace();
    const runtimeOutputDirectory = runtime === undefined
      ? output.directory
      : path.join(runtime.rootDirectory, "o");
    const sharesRuntimeStageDirectory = runtime !== undefined
      && path.resolve(stageDirectory) === path.resolve(output.directory);
    const runtimeStageDirectory = runtime === undefined
      ? stageDirectory
      : sharesRuntimeStageDirectory
        ? runtimeOutputDirectory
        : path.join(runtime.rootDirectory, "s");
    let execution: PinCheckStageExecution | undefined;
    let primaryError: unknown;
    try {
      if (runtime !== undefined) {
        if (!sharesRuntimeStageDirectory) {
          mkdirSync(runtimeStageDirectory, { recursive: false });
        }
        createOwnedPinCheckOutput(
          runtimeOutputDirectory,
          output.token as ReturnType<typeof randomUUID>,
        );
      }
      execution = await this.executeTclStage(
        "query",
        buildPinCheckVivadoTclInvocation(
          path.join(this.options.resourcesRoot, "query.tcl"),
          [
            config.part,
            runtimeOutputDirectory,
            config.vivadoVersion,
            output.token,
          ],
        ),
        vivado,
        authorization,
        runtimeStageDirectory,
        timeoutMs,
        signal,
      );
    } catch (error) {
      primaryError = error;
    }
    const runtimeFailure = runtime === undefined
      ? undefined
      : this.finalizeRuntimeWorkspace(
        runtime,
        [
          ...(sharesRuntimeStageDirectory
            ? []
            : [{
              sourceDirectory: runtimeStageDirectory,
              destinationDirectory: stageDirectory,
            }]),
          {
            sourceDirectory: runtimeOutputDirectory,
            destinationDirectory: output.directory,
          },
        ],
        path.dirname(stageDirectory),
        "runtime-provenance-query.json",
      );
    if (primaryError !== undefined) {
      if (runtimeFailure === undefined) throw primaryError;
      throw new PinCheckHostError(
        "PINCHECK_RUNTIME_EVIDENCE_FAILED",
        `${errorMessage(primaryError)}; ${runtimeFailure}`,
        executionStdout(primaryError),
        executionStderr(primaryError),
      );
    }
    if (execution === undefined) {
      throw new PinCheckHostError(
        "PINCHECK_QUERY_FAILED",
        "Vivado query did not produce a process result.",
      );
    }
    if (runtimeFailure !== undefined) {
      throw new PinCheckHostError(
        "PINCHECK_RUNTIME_EVIDENCE_FAILED",
        runtimeFailure,
        execution.stdout,
        execution.stderr,
      );
    }
    if (
      execution.exitCode !== 0
      || execution.error !== undefined
      || execution.cancelled
    ) {
      throw new PinCheckHostError(
        "PINCHECK_QUERY_FAILED",
        execution.error ?? `Vivado query exited ${String(execution.exitCode)}.`,
        execution.stdout,
        execution.stderr,
      );
    }
    const snapshot = parseDeviceQueryFiles(
      readText(output.directory, "device_meta.tsv"),
      readText(output.directory, "package_properties.tsv"),
      config.part,
      config.vivadoVersion,
    );
    const devicePath = path.join(output.directory, "device.json");
    writeDeviceSnapshot(devicePath, snapshot);
    return {
      snapshot,
      devicePath,
      actualVivado: config.vivadoVersion,
      stdout: execution.stdout,
      stderr: execution.stderr,
    };
  }

  private async executeTclStage(
    operation: "query" | "run",
    invocation: PinCheckVivadoTclInvocation,
    vivado: VivadoExecutableResolution,
    authorization: PinCheckRunAuthorization,
    cwd: string,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<PinCheckStageExecution> {
    if (signal.aborted) {
      return {
        exitCode: -1,
        stdout: "",
        stderr: "",
        cancelled: true,
        error: "Pin-check operation was cancelled before tool execution.",
      };
    }
    try {
      const result = await executePinCheckTclStage({
        operation,
        authorization,
        invocation,
        runner: this.runner,
        launcher: (candidate, limits) =>
          buildVivadoRunOptions(vivado, candidate.argv, {
            cwd: limits.cwd,
            timeoutMs: limits.timeoutMs,
            maxOutputBytes: limits.maxOutputBytes,
            ...(limits.signal === undefined ? {} : { signal: limits.signal }),
          }),
        cwd,
        timeoutMs,
        maxOutputBytes: MAX_OUTPUT_BYTES,
        signal,
      });
      return {
        result,
        exitCode: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
        cancelled: false,
      };
    } catch (error) {
      const cancelled = signal.aborted
        || (error instanceof ToolRunError && error.code === "aborted");
      return {
        exitCode:
          error instanceof ToolRunError
            ? error.details.exitCode ?? -1
            : -1,
        stdout:
          error instanceof ToolRunError
            ? error.details.stdout ?? ""
            : "",
        stderr:
          error instanceof ToolRunError
            ? error.details.stderr ?? ""
            : "",
        cancelled,
        error: errorMessage(error),
      };
    }
  }

  private createStageDirectory(parent: string, name: string): string {
    const directory = path.join(parent, name);
    mkdirSync(directory, { recursive: false });
    return directory;
  }

  private createRuntimeWorkspace(): PinCheckRuntimeWorkspace | undefined {
    return createPinCheckRuntimeWorkspace({
      ...(this.options.platform === undefined
        ? {}
        : { platform: this.options.platform }),
      ...(this.options.runtimeParentDirectory === undefined
        ? {}
        : { parentDirectory: this.options.runtimeParentDirectory }),
    });
  }

  private finalizeRuntimeWorkspace(
    workspace: PinCheckRuntimeWorkspace,
    transfers: readonly PinCheckRuntimeEvidenceTransfer[],
    provenanceDirectory: string,
    provenanceFileName: string,
  ): string | undefined {
    const errors: string[] = [];
    for (const transfer of transfers) {
      if (!existsSync(transfer.sourceDirectory)) {
        errors.push(
          `Runtime evidence source is missing: ${
            transfer.sourceDirectory
          }`,
        );
        continue;
      }
      try {
        transferPinCheckRuntimeEvidence(workspace, transfer);
      } catch (error) {
        errors.push(errorMessage(error));
      }
    }
    const evidenceTransferCompleted = errors.length === 0;
    let cleanupCompleted = false;
    if (evidenceTransferCompleted) {
      try {
        disposePinCheckRuntimeWorkspace(workspace);
        cleanupCompleted = true;
      } catch (error) {
        errors.push(errorMessage(error));
      }
    } else {
      errors.push(
        `Owned runtime retained for evidence recovery: ${
          workspace.rootDirectory
        }`,
      );
    }
    try {
      writePinCheckRuntimeProvenance({
        workspace,
        provenanceDirectory,
        fileName: provenanceFileName,
        evidenceTransferCompleted,
        cleanupCompleted,
        ...(errors.length === 0
          ? {}
          : { error: errors.join("; ") }),
        generatedAt: this.now(),
      });
    } catch (error) {
      errors.push(errorMessage(error));
    }
    return errors.length === 0 ? undefined : errors.join("; ");
  }

  private createOwnedOutput(
    outputParentDirectory: string,
    prefix: string,
  ): OwnedPinCheckOutput {
    const token = this.createToken();
    const stamp = this.now().toISOString().replace(/[:.]/gu, "-");
    // The ownership token is deterministic in tests and may repeat across
    // service instances. The directory name needs independent uniqueness.
    const directoryId = randomUUID();
    return createOwnedPinCheckOutput(
      path.join(outputParentDirectory, `${prefix}-${stamp}-${directoryId}`),
      token as ReturnType<typeof randomUUID>,
    );
  }

  private writeLog(
    directory: string,
    name: string,
    stdout: string,
    stderr: string,
  ): void {
    writeFileSync(
      path.join(directory, name),
      [
        "--- stdout ---",
        stdout,
        "--- stderr ---",
        stderr,
        "",
      ].join("\n"),
      { encoding: "utf8", flag: "wx" },
    );
  }

  private writeLogIfMissing(
    directory: string,
    name: string,
    stdout: string,
    stderr: string,
  ): void {
    if (
      stdout.length === 0
      && stderr.length === 0
    ) {
      return;
    }
    const target = path.join(directory, name);
    if (existsSync(target)) return;
    this.writeLog(directory, name, stdout, stderr);
  }

  private writeReports(
    directory: string,
    report: PinCheckReport,
  ): PinCheckReportFiles {
    return {
      directory,
      files: writePinCheckReports(directory, report),
    };
  }

  private beginOperation(
    kind: PinCheckHostOperation,
    rootKey: string,
    externalSignal?: AbortSignal,
  ): ActiveOperation {
    if (this.disposed) {
      throw new PinCheckHostError(
        "PINCHECK_SERVICE_DISPOSED",
        "Pin-check service has been disposed.",
      );
    }
    if (this.active.has(rootKey)) {
      throw new PinCheckHostError(
        "PINCHECK_OPERATION_ACTIVE",
        `A pin-check ${kind} operation is already active for this workspace root.`,
      );
    }
    const controller = new AbortController();
    const abort = (): void => controller.abort();
    if (externalSignal?.aborted) {
      controller.abort();
    } else {
      externalSignal?.addEventListener("abort", abort, { once: true });
    }
    const operation = {
      kind,
      controller,
      detachExternal: () =>
        externalSignal?.removeEventListener("abort", abort),
    };
    this.active.set(rootKey, operation);
    return operation;
  }

  private endOperation(rootKey: string, operation: ActiveOperation): void {
    operation.detachExternal();
    if (this.active.get(rootKey) === operation) {
      this.active.delete(rootKey);
    }
  }

  private toFailure(
    fallbackRule: string,
    error: unknown,
    signal: AbortSignal,
  ): PinCheckFailure {
    const cancelled = signal.aborted
      || (error instanceof ToolRunError && error.code === "aborted");
    return {
      cancelled,
      finding: {
        severity: "error",
        rule: cancelled
          ? PIN_CHECK_HOST_RULE_IDS[0]
          : error instanceof PinCheckHostError
            ? error.code
            : fallbackRule,
        message: errorMessage(error),
        ports: [],
        evidence: "execution",
      },
    };
  }
}

export class PinCheckHostError extends Error {
  public override readonly name = "PinCheckHostError";

  public constructor(
    public readonly code: string,
    message: string,
    public readonly stdout = "",
    public readonly stderr = "",
  ) {
    super(message);
  }
}

function validTimeout(value: number | undefined, fallback: number): number {
  const timeout = value ?? fallback;
  if (!Number.isFinite(timeout) || timeout <= 0) {
    throw new PinCheckHostError(
      "PINCHECK_INVALID_TIMEOUT",
      "Pin-check timeout must be a positive number of milliseconds.",
    );
  }
  return timeout;
}

function validStageTimeout(value: number | undefined): number {
  const timeout = value ?? DEFAULT_STAGE_TIMEOUT_SECONDS;
  if (!Number.isInteger(timeout) || timeout <= 0) {
    throw new PinCheckHostError(
      "PINCHECK_INVALID_TIMEOUT",
      "Pin-check stage timeout must be a positive integer number of seconds.",
    );
  }
  return timeout;
}

function implementationSucceededBeforeEvidence(
  execution: PinCheckStageExecution,
): boolean {
  return execution.exitCode === 0
    && execution.error === undefined
    && !execution.cancelled;
}

function readText(directory: string, name: string): string {
  return readFileSync(path.join(directory, name), "utf8");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function executionStdout(error: unknown): string {
  if (error instanceof PinCheckHostError) return error.stdout;
  return error instanceof ToolRunError ? error.details.stdout ?? "" : "";
}

function executionStderr(error: unknown): string {
  if (error instanceof PinCheckHostError) return error.stderr;
  return error instanceof ToolRunError ? error.details.stderr ?? "" : "";
}

function throwIfAborted(signal: AbortSignal, message: string): void {
  if (signal.aborted) {
    throw new PinCheckHostError(PIN_CHECK_HOST_RULE_IDS[0], message);
  }
}
