import * as path from "node:path";

import type {
  ToolRunOptions,
  ToolRunResult,
} from "../core/ToolRunner";
import type {
  PinCheckRunAuthorization,
  PinCheckStageName,
} from "./types";
import {
  PINCHECK_REPORT_FORMATS,
  PINCHECK_VIVADO_WAIT_STRATEGY,
} from "./types";

export type PinCheckOperation = "check" | "query" | "prepare" | "run";

export interface PinCheckRunPlanRequest {
  readonly operation: PinCheckOperation;
  readonly hasAdapters: boolean;
  readonly authorization?: PinCheckRunAuthorization;
}

export interface PinCheckRunPlan {
  readonly operation: PinCheckOperation;
  readonly usesVivado: boolean;
  readonly stages: readonly PinCheckStageName[];
  readonly reportFormats: typeof PINCHECK_REPORT_FORMATS;
  readonly executesAdapters: boolean;
  readonly vivadoRunWaitStrategy: typeof PINCHECK_VIVADO_WAIT_STRATEGY;
  readonly rtlVerificationStatus:
    | "not-required"
    | "template-ready-unverified";
}

export interface PinCheckVivadoTclInvocation {
  readonly sourcePath: string;
  readonly tclArguments: readonly string[];
  readonly argv: readonly string[];
  readonly executablePolicy: "native-exe-or-existing-safe-windows-batch-launcher";
}

export interface PinCheckProcessRunner {
  run(options: ToolRunOptions): Promise<ToolRunResult>;
}

export interface PinCheckTclStageOptions {
  readonly operation: Extract<PinCheckOperation, "query" | "run">;
  readonly authorization: PinCheckRunAuthorization;
  readonly invocation: PinCheckVivadoTclInvocation;
  readonly runner: PinCheckProcessRunner;
  readonly launcher: (
    invocation: PinCheckVivadoTclInvocation,
    limits: {
      readonly cwd: string;
      readonly timeoutMs: number;
      readonly maxOutputBytes: number;
      readonly signal?: AbortSignal;
    },
  ) => ToolRunOptions;
  readonly cwd: string;
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
  readonly signal?: AbortSignal;
}

export function createPinCheckRunPlan(
  request: PinCheckRunPlanRequest,
): PinCheckRunPlan {
  if (request.operation === "check") {
    return plan(request.operation, false, ["static"], false);
  }
  if (request.operation === "prepare") {
    return plan(request.operation, false, ["static", "project_generation"], false);
  }
  if (request.operation === "query") {
    requireAuthorization(request.authorization);
    return plan(request.operation, true, ["device_query"], false);
  }
  requireAuthorization(request.authorization);
  return plan(
    request.operation,
    true,
    [
      "static",
      "device_query",
      "project_generation",
      "ip_generation",
      "implementation",
      "drc",
    ],
    request.hasAdapters,
  );
}

export function buildPinCheckVivadoTclInvocation(
  scriptPath: string,
  tclArguments: readonly string[] = [],
): PinCheckVivadoTclInvocation {
  const sourcePath = path.resolve(scriptPath);
  const argv = [
    "-mode",
    "batch",
    "-nojournal",
    "-notrace",
    "-source",
    sourcePath,
    ...(tclArguments.length > 0 ? ["-tclargs", ...tclArguments] : []),
  ];
  return {
    sourcePath,
    tclArguments: [...tclArguments],
    argv,
    executablePolicy: "native-exe-or-existing-safe-windows-batch-launcher",
  };
}

export async function executePinCheckTclStage(
  options: PinCheckTclStageOptions,
): Promise<ToolRunResult> {
  requireAuthorization(options.authorization);
  const launched = options.launcher(options.invocation, {
    cwd: options.cwd,
    timeoutMs: options.timeoutMs,
    maxOutputBytes: options.maxOutputBytes,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  const {
    cwd: launcherCwd,
    timeoutMs: launcherTimeout,
    maxOutputBytes: launcherOutputLimit,
    ...invocation
  } = launched;
  void launcherCwd;
  void launcherTimeout;
  void launcherOutputLimit;
  const signal = options.signal ?? launched.signal;
  return await options.runner.run({
    ...invocation,
    cwd: options.cwd,
    timeoutMs: options.timeoutMs,
    maxOutputBytes: options.maxOutputBytes,
    ...(signal === undefined ? {} : { signal }),
  });
}

function requireAuthorization(
  authorization: PinCheckRunAuthorization | undefined,
): void {
  if (
    authorization?.userInitiated !== true
    || authorization.trustedWorkspace !== true
  ) {
    throw new TypeError(
      "Vivado execution requires an explicit user command in a trusted workspace.",
    );
  }
}

function plan(
  operation: PinCheckOperation,
  usesVivado: boolean,
  stages: readonly PinCheckStageName[],
  executesAdapters: boolean,
): PinCheckRunPlan {
  return {
    operation,
    usesVivado,
    stages,
    reportFormats: PINCHECK_REPORT_FORMATS,
    executesAdapters,
    vivadoRunWaitStrategy: PINCHECK_VIVADO_WAIT_STRATEGY,
    rtlVerificationStatus:
      operation === "run" ? "template-ready-unverified" : "not-required",
  };
}
