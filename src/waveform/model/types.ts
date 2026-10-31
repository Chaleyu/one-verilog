/**
 * Strict, bounded JSON model shared by the WaveDrom renderer and SVA adapters.
 *
 * Everything here represents already parsed JSON. This module deliberately
 * contains no formatter, evaluator, JavaScript-object parser, or filesystem
 * side effects.
 */

export type JsonPrimitive = string | number | boolean | null;
export interface JsonObject {
  readonly [key: string]: JsonValue;
}
export type JsonValue =
  | JsonPrimitive
  | readonly JsonValue[]
  | JsonObject;

/** WaveDrom text, including its JSONML-compatible array form. */
export type WaveText = string | number | readonly JsonValue[];

export const DEFAULT_JWAVE_LIMITS = {
  maxBytes: 2 * 1024 * 1024,
  maxJsonDepth: 64,
  maxJsonNodes: 100_000,
  maxSignalDepth: 16,
  maxSignalEntries: 4_096,
  maxWaveLength: 65_536,
  maxEdges: 4_096,
  maxEdgeLength: 4_096,
  maxDataEntries: 65_536,
  maxRootProperties: 256,
  maxDiagnostics: 200,
  maxPeriod: 1_000_000,
  maxAbsPhase: 1_000_000,
} as const;

export interface JwaveLimits {
  readonly maxBytes: number;
  readonly maxJsonDepth: number;
  readonly maxJsonNodes: number;
  readonly maxSignalDepth: number;
  readonly maxSignalEntries: number;
  readonly maxWaveLength: number;
  readonly maxEdges: number;
  readonly maxEdgeLength: number;
  readonly maxDataEntries: number;
  readonly maxRootProperties: number;
  readonly maxDiagnostics: number;
  readonly maxPeriod: number;
  readonly maxAbsPhase: number;
}

export interface JwaveParseOptions {
  /** A smaller caller limit may reduce a default bound; larger values are ignored. */
  readonly limits?: Partial<JwaveLimits>;
}

export interface JwaveSourceSpan {
  /** UTF-16 offsets into the original source. */
  readonly start: number;
  readonly end: number;
  /** Zero-based line and UTF-16 column. */
  readonly startLine: number;
  readonly startColumn: number;
  readonly endLine: number;
  readonly endColumn: number;
}

export type JwaveDiagnosticSeverity = "error" | "warning" | "info";

export type JwaveDiagnosticCode =
  | "json-syntax"
  | "document-too-large"
  | "depth-limit"
  | "node-limit"
  | "root-missing"
  | "root-type"
  | "multiple-roots"
  | "invalid-type"
  | "signal-limit"
  | "group-depth"
  | "invalid-group"
  | "invalid-wave"
  | "invalid-period"
  | "invalid-phase"
  | "duplicate-node"
  | "invalid-node"
  | "invalid-edge"
  | "edge-limit"
  | "missing-node-reference"
  | "invalid-config"
  | "invalid-head-foot"
  | "invalid-assign"
  | "invalid-reg"
  | "unsupported-sva-root"
  | "unsupported-sva-sampling"
  | "unsupported-sva-lane"
  | "safe-correction";

export interface JwaveDiagnostic {
  readonly code: JwaveDiagnosticCode;
  readonly severity: JwaveDiagnosticSeverity;
  /** RFC 6901 JSON Pointer. The document root is the empty string. */
  readonly pointer: string;
  readonly message: string;
  readonly span?: JwaveSourceSpan;
}

export type WaveDocumentKind = "timing" | "assign" | "reg";

export interface WaveConfig {
  readonly [key: string]: JsonValue | undefined;
  readonly hscale?: number;
  readonly skin?: string;
  readonly hbounds?: readonly JsonValue[];
  readonly marks?: boolean;
  readonly arcFontSize?: number;
  readonly hspace?: number;
  readonly vspace?: number;
  readonly lanes?: number;
  readonly bits?: number;
  readonly fontsize?: number;
  readonly fontfamily?: string;
  readonly fontweight?: string;
  readonly compact?: boolean;
  readonly hflip?: boolean;
  readonly vflip?: boolean;
  readonly sparse?: boolean;
  readonly uneven?: boolean;
  readonly trim?: number;
  readonly offset?: number;
  readonly legend?: JsonValue;
  readonly margin?: JsonValue;
  readonly label?: JsonValue;
  readonly fontWidth?: number;
  readonly treeSpacing?: number;
}

export interface WaveTextBlock {
  readonly [key: string]: JsonValue | undefined;
  readonly text?: WaveText;
  readonly tick?: number | string;
  readonly tock?: number | string;
  readonly every?: number;
}

export interface WaveAnalogPattern {
  readonly kind: "pw";
  readonly path: string | readonly JsonValue[];
  readonly attributes: JsonObject;
  readonly pointer: string;
}

export type WavePattern = string | WaveAnalogPattern;

export interface WaveLane {
  readonly kind: "lane";
  readonly pointer: string;
  readonly name?: WaveText;
  readonly wave?: WavePattern;
  readonly data?: readonly WaveText[];
  readonly node?: string;
  readonly period?: number;
  readonly phase?: number;
  readonly over?: string;
  readonly under?: string;
  readonly extra: JsonObject;
}

export interface WaveGapRow {
  readonly kind: "gap";
  readonly pointer: string;
}

export interface WaveSignalGroup {
  readonly kind: "group";
  readonly pointer: string;
  readonly label: WaveText;
  readonly items: readonly WaveSignalEntry[];
}

export type WaveSignalEntry = WaveLane | WaveGapRow | WaveSignalGroup;

export interface WaveEdgeSegment {
  readonly from: string;
  readonly to: string;
  readonly shape: string;
  readonly pointer: string;
}

export interface WaveEdge {
  readonly raw: string;
  readonly label?: string;
  readonly segments: readonly WaveEdgeSegment[];
  readonly pointer: string;
}

export interface SvaExtensionMetadata {
  readonly clock?: JsonValue;
  readonly reset?: JsonValue;
  readonly condition?: JsonValue;
  readonly conditions?: JsonValue;
  readonly properties?: JsonValue;
  readonly custom_properties?: JsonValue;
  readonly extended_config?: JsonValue;
}

export interface WaveDocumentBase {
  readonly pointer: "";
  readonly schemaUri?: string;
  readonly config?: WaveConfig;
  readonly sva: SvaExtensionMetadata;
  readonly extra: JsonObject;
}

export interface TimingWaveDocument extends WaveDocumentBase {
  readonly kind: "timing";
  readonly rootKey: "signal";
  readonly signal: readonly WaveSignalEntry[];
  readonly edge: readonly WaveEdge[];
  readonly gaps?: string;
  readonly head?: WaveTextBlock;
  readonly foot?: WaveTextBlock;
}

export interface WaveAssignment {
  readonly pointer: string;
  readonly target: string;
  readonly expression: JsonValue;
  readonly row: readonly JsonValue[];
}

export interface AssignWaveDocument extends WaveDocumentBase {
  readonly kind: "assign";
  readonly rootKey: "assign";
  readonly assign: readonly WaveAssignment[];
}

export interface WaveRegisterField {
  readonly bits: number;
  readonly name?: WaveText;
  readonly attr?: WaveText | readonly (WaveText | null)[];
  readonly type?: number;
  readonly rotate?: number;
  readonly rect?: JsonObject;
  readonly extra: JsonObject;
}

export interface RegWaveDocument extends WaveDocumentBase {
  readonly kind: "reg";
  readonly rootKey: "reg";
  readonly reg: readonly WaveRegisterField[];
}

export type WaveDocument =
  | TimingWaveDocument
  | AssignWaveDocument
  | RegWaveDocument;

export interface JwaveParseSuccess {
  readonly ok: true;
  readonly document: WaveDocument;
  readonly diagnostics: readonly JwaveDiagnostic[];
}

export interface JwaveParseFailure {
  readonly ok: false;
  readonly diagnostics: readonly JwaveDiagnostic[];
}

export type JwaveParseResult = JwaveParseSuccess | JwaveParseFailure;

export type JwaveCorrectionKind =
  | "remove-bom"
  | "remove-trailing-comma"
  | "append-closing-delimiter";

export interface JwaveCorrectionEdit {
  readonly kind: JwaveCorrectionKind;
  readonly start: number;
  readonly end: number;
  readonly newText: string;
  readonly message: string;
}

export interface JwaveCorrectionSuggestion {
  readonly originalText: string;
  readonly correctedText: string;
  readonly changed: boolean;
  readonly edits: readonly JwaveCorrectionEdit[];
  readonly diagnostics: readonly JwaveDiagnostic[];
}

export interface JwaveCorrectedParseResult {
  readonly correction: JwaveCorrectionSuggestion;
  readonly result: JwaveParseResult;
}

export interface FlattenedWaveRow {
  readonly kind: "lane" | "gap" | "anchor";
  readonly pointer: string;
  readonly depth: number;
  readonly groups: readonly WaveText[];
  readonly lane?: WaveLane;
  readonly gap?: WaveGapRow;
}

export interface CollectedWaveNode {
  readonly name: string;
  readonly index: number;
  readonly pointer: string;
  readonly lane: WaveLane;
}
