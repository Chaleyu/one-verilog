import type {
  ToolRunOptions,
  ToolRunResult,
} from "../core/ToolRunner";

export const VALIDATION_BACKEND_IDS = [
  "verible-syntax",
  "verible-lint",
  "xvlog",
  "vlog",
  "iverilog",
  "verilator",
  "slang",
  "xvhdl",
  "vcom",
  "ghdl",
] as const;

export type ValidationBackendId = (typeof VALIDATION_BACKEND_IDS)[number];
export type ValidationLanguage = "verilog" | "systemverilog" | "vhdl";
export type ValidationSeverity = "error" | "warning" | "information" | "hint";
export type ValidationDirtyPolicy = "skip" | "validate-saved-file";

export interface ValidationPlanFile {
  readonly path: string;
  readonly language: ValidationLanguage;
}

export interface ValidationLibraryPlan {
  readonly name: string;
  readonly dependencies: readonly string[];
  /** Authoritative compile order; validation does not reorder or discover files. */
  readonly files: readonly string[];
}

export interface ValidationPlanInput {
  readonly root: string;
  /** Authoritative source order from the existing project layer. */
  readonly orderedFiles: readonly ValidationPlanFile[];
  readonly includeDirectories?: readonly string[];
  readonly defines?: readonly string[];
  readonly libraries?: readonly ValidationLibraryPlan[];
  readonly targetPath: string;
}

export interface ValidationProjectPlan {
  readonly schemaVersion: 1;
  readonly root: string;
  readonly orderedFiles: readonly ValidationPlanFile[];
  readonly includeDirectories: readonly string[];
  readonly defines: readonly string[];
  readonly libraries: readonly ValidationLibraryPlan[];
  readonly targetPath: string;
}

export interface SavedValidationSnapshot {
  /** Editor document version at the moment the saved file was captured. */
  readonly documentVersion: number;
  /** SHA-256 of the saved bytes. The manager verifies this before spawning tools. */
  readonly contentHash: string;
  /** The editor buffer state at request time. */
  readonly dirty: boolean;
  /**
   * Optional SHA-256 values for other source or include files that can appear
   * in diagnostics. Supplying these protects cross-file mappings from stale
   * files without asking the validation core to discover a project.
   */
  readonly fileHashes?: readonly ValidationFileHash[];
}

export interface ValidationFileHash {
  readonly path: string;
  readonly contentHash: string;
}

export interface ValidationRequest {
  readonly plan: ValidationProjectPlan;
  /** Monotonic per-root request version. Older runs for the same backend are cancelled. */
  readonly requestVersion: number;
  readonly savedSnapshot: SavedValidationSnapshot;
  /** Defaults to skip so dirty editor text is never mapped onto saved-file diagnostics. */
  readonly dirtyPolicy?: ValidationDirtyPolicy;
}

export interface WindowsBatchLauncher {
  /**
   * A native launcher that accepts argv without a shell. It must be responsible
   * for safely invoking the batch file.
   */
  readonly executable: string;
  readonly argsBeforeScript?: readonly string[];
  readonly argsAfterScript?: readonly string[];
}

export interface ValidationBackendConfiguration {
  /**
   * Backends are enabled and disabled independently. Omitting a backend is
   * equivalent to disabled.
   */
  readonly enabled: boolean;
  /** Explicit executable file or containing directory; invalid paths do not fall back. */
  readonly executable?: string;
  /** Tool-specific arguments, already split into argv entries. */
  readonly args?: readonly string[];
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
  readonly environment?: NodeJS.ProcessEnv;
  /** For Questa vlog/vcom. Defaults to "work". */
  readonly workLibrary?: string;
  /** Required only when the resolved Windows tool is a .bat or .cmd file. */
  readonly windowsBatchLauncher?: WindowsBatchLauncher;
}

export interface ValidationConfiguration {
  readonly backends: Partial<
    Record<ValidationBackendId, ValidationBackendConfiguration>
  >;
  readonly maxConcurrency?: number;
  /** Optional host-specific conversion for tool-reported paths, such as WSL paths. */
  readonly mapDiagnosticPath?: (
    backendId: ValidationBackendId,
    reportedPath: string,
  ) => string;
}

export interface ValidationDiagnostic {
  /** Backend/tool name, suitable as the VS Code Diagnostic.source. */
  readonly source: ValidationBackendId;
  /** Absolute path whenever the emitting tool provides a usable file path. */
  readonly path: string;
  /** One-based source line. */
  readonly line: number;
  /** One-based source column. Tools without columns use 1. */
  readonly column: number;
  /** One-based exclusive end column when the tool reports a range. */
  readonly endColumn?: number;
  readonly severity: ValidationSeverity;
  readonly code: string | null;
  readonly message: string;
}

export interface ValidationExecutableResolution {
  readonly executable?: string;
  readonly batchScript?: string;
  readonly launcher?: {
    /**
     * "cmd-env-argv" keeps user values out of the command string and expands
     * only controlled argv environment placeholders inside cmd.exe.
     * "custom" delegates batch quoting to a separately configured native wrapper.
     */
    readonly kind: "cmd-env-argv" | "custom";
    readonly executable: string;
    readonly argsBeforeScript: readonly string[];
    readonly argsAfterScript: readonly string[];
  };
  readonly searchedExecutables: readonly string[];
  readonly diagnostic?: string;
  readonly failureCode?:
    | "executable-not-found"
    | "invalid-executable";
}

export interface ValidationInvocation {
  readonly executable: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly batchScript?: string;
  /** Tool argv forwarded by a Windows batch launcher. */
  readonly forwardedArgs?: readonly string[];
  /** Launcher-only environment entries; no ambient environment is recorded here. */
  readonly environment?: NodeJS.ProcessEnv;
}

export interface ValidationCommand {
  readonly args: readonly string[];
  readonly requiredDirectories?: readonly string[];
  /** Response file materialized by the manager inside the owned work directory. */
  readonly responseFile?: {
    readonly path: string;
    readonly content: string;
  };
}

export interface ValidationProcessRunner {
  run(options: ToolRunOptions): Promise<ToolRunResult>;
}

export interface ValidationFailure {
  readonly code:
    | "aborted"
    | "exit"
    | "invalid-arguments"
    | "invalid-plan"
    | "output-limit"
    | "parse-output"
    | "snapshot-read"
    | "spawn"
    | "stale-snapshot"
    | "timeout"
    | "tool-missing"
    | "workspace";
  readonly message: string;
  readonly exitCode?: number | null;
}

export type ValidationRunStatus =
  | "completed"
  | "cancelled"
  | "disabled"
  | "failed"
  | "skipped"
  | "unavailable"
  | "unsupported-language";

export interface ValidationRunResult {
  readonly root: string;
  readonly backendId: ValidationBackendId;
  readonly requestVersion: number;
  readonly documentVersion: number;
  readonly startedAt: number;
  readonly completedAt: number;
  readonly durationMs: number;
  readonly status: ValidationRunStatus;
  readonly diagnosticBasis: "saved-file";
  readonly diagnostics: readonly ValidationDiagnostic[];
  /** Complete stdout and stderr captured before parsing, including failed exits. */
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
  readonly invocations: readonly ValidationInvocation[];
  readonly commandOutputs: readonly ValidationCommandOutput[];
  readonly workDirectory?: string;
  readonly workDirectoryRemoved: boolean;
  readonly failure?: ValidationFailure;
  readonly skipReason?: "dirty-document" | "older-request";
}

export interface ValidationCommandOutput {
  readonly invocation: ValidationInvocation;
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
}

export interface ValidationBatchResult {
  readonly root: string;
  readonly requestVersion: number;
  readonly results: readonly ValidationRunResult[];
}

export interface ValidationBackendDescriptor {
  readonly id: ValidationBackendId;
  readonly displayName: string;
  readonly languages: readonly ValidationLanguage[];
  readonly executableNames: readonly string[];
  readonly purpose: "syntax" | "lint" | "compile-only";
  readonly commercial: boolean;
  /** Repository evidence, not a claim that the tool is installed on this host. */
  readonly runtimeVerification: {
    readonly status: "verified" | "unverified";
    readonly evidence: string;
  };
}
