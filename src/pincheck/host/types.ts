import type { ToolRunOptions, ToolRunResult } from "../../core/ToolRunner";
import type {
  DeviceSnapshot,
  PinCheckFinding,
} from "../types";
import type { PinCheckPrepareResult, PinCheckStaticResult } from "../operations";
import type { PinCheckReport, PinCheckReportFormat } from "../types";
import type { PinCheckRunAuthorization } from "../types";

export const PIN_CHECK_COMMAND_IDS = {
  check: "OneVerilog.pinCheck.check",
  query: "OneVerilog.pinCheck.query",
  prepare: "OneVerilog.pinCheck.prepare",
  run: "OneVerilog.pinCheck.run",
  savePrepared: "OneVerilog.pinCheck.savePrepared",
  stop: "OneVerilog.pinCheck.stop",
} as const;

export const PIN_CHECK_HOST_RULE_IDS = [
  "PINCHECK_CANCELLED",
  "PINCHECK_HOST_FAILED",
  "PINCHECK_QUERY_FAILED",
  "PINCHECK_VERSION_MISMATCH",
] as const;

export type PinCheckCommandId =
  (typeof PIN_CHECK_COMMAND_IDS)[keyof typeof PIN_CHECK_COMMAND_IDS];

export type PinCheckHostOperation = "check" | "query" | "prepare" | "run";

export interface PinCheckPreflightOptions {
  readonly rootKey?: string;
  readonly signal?: AbortSignal;
}

export interface VivadoExecutableResolution {
  readonly executable?: string;
  readonly batchScript?: string;
  readonly searchedExecutables: readonly string[];
  readonly diagnostic?: string;
}

export interface PinCheckNativeRequest {
  readonly rootKey: string;
  readonly configPath: string;
  readonly outputParentDirectory: string;
  readonly vivado: VivadoExecutableResolution;
  readonly authorization: PinCheckRunAuthorization;
  readonly signal?: AbortSignal;
}

export interface PinCheckQueryRequest extends PinCheckNativeRequest {
  readonly timeoutMs?: number;
}

export interface PinCheckRunRequest extends PinCheckNativeRequest {
  readonly stageTimeoutSeconds?: number;
  readonly timeoutMs?: number;
}

export interface PinCheckStaticHostResult {
  readonly state: "checked";
  readonly result: PinCheckStaticResult;
}

export interface PinCheckPrepareHostResult {
  readonly state: "prepared" | "failed";
  readonly result: PinCheckPrepareResult;
}

export interface PinCheckSavePreparedRequest {
  readonly prepared: PinCheckPrepareHostResult;
  readonly outputParentDirectory?: string;
  readonly outputName?: string;
  readonly token?: string;
  readonly now?: Date;
}

export interface PinCheckSavePreparedResult {
  readonly state: "saved" | "cancelled" | "stale" | "existing" | "failed";
  readonly outputDirectory?: string;
  readonly reportFiles?: Readonly<Record<PinCheckReportFormat, string>>;
  readonly error?: string;
}

export interface PinCheckReportFiles {
  readonly directory: string;
  readonly files: Readonly<Record<PinCheckReportFormat, string>>;
}

export interface PinCheckQueryHostResult {
  readonly state: "completed" | "failed" | "cancelled";
  readonly outputDirectory: string;
  readonly report: PinCheckReport;
  readonly reports: PinCheckReportFiles;
  readonly actualVivado: string | null;
  readonly snapshot?: DeviceSnapshot;
  readonly devicePath?: string;
  readonly stdout: string;
  readonly stderr: string;
  readonly error?: string;
}

export interface PinCheckRunHostResult {
  readonly state: "completed" | "failed" | "cancelled";
  readonly outputDirectory: string;
  readonly report: PinCheckReport;
  readonly reports: PinCheckReportFiles;
  readonly actualVivado: string | null;
  readonly implementationDirectory?: string;
  readonly devicePath?: string;
  readonly stdout: string;
  readonly stderr: string;
  readonly error?: string;
}

export interface PinCheckStageExecution {
  readonly result?: ToolRunResult;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly cancelled: boolean;
  readonly error?: string;
}

export interface PinCheckFailure {
  readonly finding: PinCheckFinding;
  readonly cancelled: boolean;
}

export interface PinCheckServiceOptions {
  readonly resourcesRoot: string;
  readonly runner?: {
    run: (options: ToolRunOptions) => Promise<ToolRunResult>;
  };
  readonly now?: () => Date;
  readonly createToken?: () => string;
  readonly runtimeParentDirectory?: string;
  readonly platform?: NodeJS.Platform;
}
