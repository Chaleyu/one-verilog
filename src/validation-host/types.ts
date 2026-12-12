import type {
  ValidationBackendConfiguration,
  ValidationBackendDescriptor,
  ValidationBackendId,
  ValidationBatchResult,
  ValidationConfiguration,
  ValidationDiagnostic,
  ValidationFileHash,
  ValidationLibraryPlan,
  ValidationPlanFile,
  ValidationRequest,
  ValidationRunResult,
} from "../validation/types";

/** A native project root. Virtual and untitled roots never reach the host. */
export interface ValidationHostRoot {
  /** Stable URI string used for isolation and diagnostics. */
  readonly key: string;
  readonly uri: string;
  readonly fsPath: string;
  readonly name: string;
  readonly scheme: string;
}

export interface ValidationHostDocument {
  readonly uri: string;
  readonly fsPath: string;
  readonly rootKey: string;
  readonly languageId: "verilog" | "systemverilog" | "vhdl";
  readonly version: number;
  readonly isDirty: boolean;
}

/**
 * Read-only projection of the shared compilation context.
 *
 * This deliberately has no method to discover files. The project/compilation
 * owner supplies authoritative order and native metadata.
 */
export interface ValidationCompilationContext {
  readonly generation: number;
  /** Exact compiler order. The host never sorts this collection. */
  readonly orderedFiles: readonly ValidationPlanFile[];
  readonly includeDirectories: readonly string[];
  readonly defines: readonly string[];
  readonly libraries: readonly ValidationLibraryPlan[];
  readonly fileHashes?: readonly ValidationFileHash[];
  readonly complete: boolean;
  readonly reason?: string;
}

export type ValidationProjectInputProvider = (
  root: ValidationHostRoot,
) => Promise<ValidationCompilationContext | undefined>;

export interface ValidationBackendUserConfiguration {
  readonly enabled: boolean;
  /** Empty means PATH/plugin-managed resolution according to core rules. */
  readonly path: string;
  /** Only resolved after trust, root, configuration and target checks have passed. */
  readonly resolveDefault?: () => Promise<string>;
  readonly lastResolvedDefault?: string;
  readonly args: readonly string[];
  /** Host-authored validation problems, such as a non-string `args` setting. */
  readonly problems?: readonly string[];
}

export type ValidationBackendConfigurationReader = (
  root: ValidationHostRoot,
  backendId: ValidationBackendId,
) => ValidationBackendUserConfiguration;

export interface ValidationDiagnosticSink {
  clear(): void;
  replace(diagnostics: readonly ValidationDiagnostic[]): void;
  dispose(): void;
}

export type ValidationDiagnosticSinkFactory = (
  root: ValidationHostRoot,
  backendId: ValidationBackendId,
) => ValidationDiagnosticSink;

export interface ValidationHostEnvironment {
  readonly isTrusted: () => boolean;
  readonly readBackendConfiguration: ValidationBackendConfigurationReader;
  readonly readProjectContext: ValidationProjectInputProvider;
  readonly documentVersion: (uri: string) => number | undefined;
  /** Optional synchronous generation observer used at publish time. */
  readonly currentProjectGeneration?: (
    root: ValidationHostRoot,
  ) => number | undefined;
  readonly createDiagnosticSink?: ValidationDiagnosticSinkFactory;
  readonly log?: (message: string) => void;
}

export interface ValidationHostRunner {
  validate(
    request: ValidationRequest,
    backendIds: readonly ValidationBackendId[],
    configuration?: ValidationConfiguration,
  ): Promise<ValidationBatchResult>;
  cancel(root: string, backendId: ValidationBackendId, requestVersion?: number): boolean;
  cancelRoot(root: string): void;
  dispose(): void;
}

export interface ValidationHostOptions extends ValidationHostEnvironment {
  readonly roots: readonly ValidationHostRoot[];
  readonly runner?: ValidationHostRunner;
  readonly ownsRunner?: boolean;
  readonly platform?: NodeJS.Platform;
  readonly environment?: NodeJS.ProcessEnv;
  readonly maxConcurrency?: number;
  readonly backendTimeoutMs?: number;
  readonly veribleDiagnosticsEnabled?: (
    root: ValidationHostRoot,
  ) => boolean | undefined;
  readonly allowedRootSchemes?: readonly string[];
}

export type ValidationAvailabilityState =
  | "available"
  | "disabled"
  | "lsp-owned"
  | "invalid-configuration"
  | "tool-missing"
  | "trust-blocked"
  | "virtual-blocked"
  | "project-context-unavailable";

export interface ValidationLastRun {
  readonly status: ValidationHostRunState;
  readonly requestVersion: number;
  readonly projectGeneration?: number;
  readonly documentVersion?: number;
  readonly message?: string;
  readonly completedAt: number;
}

export interface ValidationAvailabilityReport {
  readonly rootKey: string;
  readonly rootPath: string;
  readonly backendId: ValidationBackendId;
  readonly displayName: string;
  readonly state: ValidationAvailabilityState;
  readonly enabled: boolean;
  readonly lspOwned: boolean;
  readonly executable?: string;
  readonly batchScript?: string;
  readonly message?: string;
  readonly descriptor: ValidationBackendDescriptor;
  readonly lastRun?: ValidationLastRun;
}

export type ValidationHostRunState =
  | ValidationRunResult["status"]
  | "blocked"
  | "project-context-unavailable"
  | "invalid-configuration"
  | "stale";

export interface ValidationHostRunOutcome {
  readonly rootKey: string;
  readonly rootPath: string;
  readonly backendId: ValidationBackendId;
  readonly state: ValidationHostRunState;
  readonly requestVersion: number;
  readonly projectGeneration?: number;
  readonly documentVersion?: number;
  readonly diagnostics: readonly ValidationDiagnostic[];
  readonly message?: string;
  readonly result?: ValidationRunResult;
  readonly published: boolean;
  readonly completedAt: number;
}

export interface ValidationHostCommandHandlers {
  readonly "OneVerilog.validation.runDocument": (
    document?: ValidationHostDocument,
  ) => Promise<readonly ValidationHostRunOutcome[]>;
  readonly "OneVerilog.validation.runAll": (
    rootKey?: string,
  ) => Promise<readonly ValidationHostRunOutcome[]>;
  readonly "OneVerilog.validation.stop": (
    rootKey?: string,
    backendId?: ValidationBackendId,
  ) => void;
  readonly "OneVerilog.validation.availability": (
    rootKey?: string,
  ) => readonly ValidationAvailabilityReport[];
}

export type ValidationBackendSettingField = "enabled" | "path" | "args";

export function validationBackendSettingKey(
  backendId: ValidationBackendId,
  field: ValidationBackendSettingField,
): string {
  return `validation.${backendId}.${field}`;
}

export function backendConfiguration(
  user: ValidationBackendUserConfiguration,
  timeoutMs: number,
): ValidationBackendConfiguration {
  return {
    enabled: user.enabled,
    ...(user.path.trim() ? { executable: user.path.trim() } : {}),
    args: [...user.args],
    timeoutMs,
  };
}
