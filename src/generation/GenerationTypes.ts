import type { StaticDeclaration } from "../project/ProjectTypes";

export type GenerationDiagnosticSeverity = "error" | "warning" | "info";

export type GenerationDiagnosticCode =
  | "invalid-declaration"
  | "invalid-option"
  | "incomplete-interface"
  | "duplicate-member"
  | "unknown-member"
  | "missing-value"
  | "complex-connection"
  | "unsupported-type"
  | "unsupported-language"
  | "incomplete-compilation-context";

export interface GenerationDiagnostic {
  readonly code: GenerationDiagnosticCode;
  readonly severity: GenerationDiagnosticSeverity;
  readonly message: string;
  readonly member?: string;
}

export type GenerationResult<T> =
  | {
    readonly ok: true;
    readonly content: T;
    readonly diagnostics: readonly GenerationDiagnostic[];
  }
  | {
    readonly ok: false;
    readonly diagnostics: readonly GenerationDiagnostic[];
  };

export interface GenerationFormattingOptions {
  /** One indentation level. It may contain tabs or spaces, but not a newline. */
  readonly indent?: string;
  readonly lineEnding?: "\n" | "\r\n";
}

export interface InstantiationOptions extends GenerationFormattingOptions {
  /** Raw identifier text. It is escaped when it is not safe in the target language. */
  readonly instanceName?: string;
  /** Only explicit overrides are emitted. Unspecified target defaults remain effective. */
  readonly parameterOverrides?: Readonly<Record<string, string>>;
  /**
   * Formal-name to actual-expression mappings. Unspecified ports connect to an
   * identifier with the same name. An empty string leaves a Verilog port open
   * or maps a VHDL port to `open`.
   */
  readonly portConnections?: Readonly<Record<string, string>>;
  /** VHDL only. Defaults to `work`. */
  readonly library?: string;
  /** VHDL only. The architecture is emitted only when explicitly supplied. */
  readonly architecture?: string;
}

export interface HdlTestbenchOptions extends InstantiationOptions {
  readonly testbenchName?: string;
  /** VHDL testbench architecture name. Defaults to `sim`. */
  readonly architectureName?: string;
}

export type SimulationLanguage = "verilog" | "systemverilog" | "vhdl";

export type SimulationToolchain = "auto" | "iverilog" | "ghdl" | "vivado";

export interface SimulationToolPaths {
  readonly iverilog?: string;
  readonly vvp?: string;
  readonly ghdl?: string;
  readonly xvlog?: string;
  readonly xvhdl?: string;
  readonly xelab?: string;
  readonly xsim?: string;
}

export interface SimulationTaskOptions {
  readonly language: SimulationLanguage;
  /** Defaults to the language's existing Icarus/GHDL behavior. */
  readonly toolchain?: SimulationToolchain;
  /** Optional explicit executable paths; missing entries use PATH names. */
  readonly toolPaths?: SimulationToolPaths;
  readonly top: string;
  readonly files: readonly string[];
  /** Native VHDL library assignment for each path in `files`. */
  readonly sourceLibraries?: Readonly<Record<string, readonly string[]>>;
  /** Library containing the elaboration top. Defaults to GHDL's `work` library. */
  readonly topLibrary?: string;
  /** Include directories preserved from the native compiler filelist. */
  readonly includeDirectories?: readonly string[];
  /** Preprocessor definitions preserved from the native compiler filelist. */
  readonly defines?: readonly string[];
  /** When supplied, a single re-runnable process task is generated. */
  readonly command?: string;
  readonly args?: readonly string[];
  readonly taskLabel?: string;
  readonly cwd?: string;
  readonly stopTime?: string;
}

export interface MigrationRule {
  readonly sourceKey: string;
  readonly targetKey: string;
  /**
   * Optional pure transform. If it throws, the entry is rejected and no value
   * is added to `proposedSettings`.
   */
  readonly transform?: (value: unknown) => unknown;
}

export interface MigrationPreviewOptions {
  readonly sourceSettings: Readonly<Record<string, unknown>>;
  /** Every migration is explicit. Keys without a rule remain unsupported. */
  readonly rules: readonly MigrationRule[];
  readonly existingTargetSettings?: Readonly<Record<string, unknown>>;
}

export type MigrationPreviewStatus =
  | "mapped"
  | "unchanged"
  | "conflict"
  | "unsupported"
  | "failed";

export interface MigrationPreviewEntry {
  readonly sourceKey: string;
  readonly targetKey?: string;
  readonly sourceValue?: unknown;
  readonly proposedValue?: unknown;
  readonly status: MigrationPreviewStatus;
  readonly message: string;
}

export interface MigrationPreview {
  /** A proposed settings object for review. This function never writes it. */
  readonly proposedSettings: Readonly<Record<string, unknown>>;
  readonly entries: readonly MigrationPreviewEntry[];
  readonly complete: boolean;
  readonly writesFiles: false;
}

export type GenerationDeclaration = StaticDeclaration;

export function generationError(
  code: GenerationDiagnosticCode,
  message: string,
  member?: string,
): GenerationDiagnostic {
  return { code, severity: "error", message, member };
}

export function generationWarning(
  code: GenerationDiagnosticCode,
  message: string,
  member?: string,
): GenerationDiagnostic {
  return { code, severity: "warning", message, member };
}

export function generationSuccess<T>(
  content: T,
  diagnostics: readonly GenerationDiagnostic[] = [],
): GenerationResult<T> {
  return { ok: true, content, diagnostics };
}

export function generationFailure(
  diagnostics: readonly GenerationDiagnostic[],
): GenerationResult<never> {
  return { ok: false, diagnostics };
}
