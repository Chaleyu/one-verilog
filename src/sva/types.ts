import type {
  JsonValue,
  JwaveSourceSpan,
} from "../waveform/model/types";

export type SvaEventKind =
  | "level"
  | "rise"
  | "fall"
  | "change"
  | "stable"
  | "unknown";

export type SvaExpectedLevel = "low" | "high";

export type SvaClockEdge = "posedge" | "negedge";

export type SvaResetActive = "high" | "low";

export type SvaOperator =
  | "->"
  | "|->"
  | "|=>"
  | "-|>"
  | "-|->"
  | "-|-"
  | "-|"
  | "-"
  | "+"
  | "~>"
  | "<-~>"
  | "~->"
  | "-~>"
  | "-~"
  | "~-"
  | "~"
  | "<~>"
  | "<->"
  | "<-|>"
  | "<-|->";

export type SvaOperatorFamily =
  | "exact"
  | "immediate"
  | "flexible"
  | "stability"
  | "change"
  | "unsupported";

export type SvaDiagnosticSeverity = "error" | "warning" | "info";

export type SvaDiagnosticCode =
  | "invalid-input"
  | "invalid-sampling"
  | "invalid-reset"
  | "invalid-node"
  | "duplicate-node"
  | "invalid-event"
  | "invalid-signal"
  | "undeclared-signal"
  | "unknown-node"
  | "unknown-operator"
  | "unsupported-operator"
  | "invalid-edge"
  | "negative-delay"
  | "non-sampling-node"
  | "non-integer-delay"
  | "same-cycle-nonoverlap"
  | "flexible-bounds-required"
  | "invalid-flexible-bounds"
  | "invalid-guard"
  | "invalid-conjunction-timing"
  | "no-edges"
  | "protocol-template"
  | "metadata-not-executed"
  | "source-projection";

export interface SvaSourceRef {
  readonly pointer?: string;
  readonly span?: JwaveSourceSpan;
  readonly edgeIndex?: number;
  readonly segmentIndex?: number;
}

export interface SvaDiagnostic {
  readonly code: SvaDiagnosticCode;
  readonly severity: SvaDiagnosticSeverity;
  readonly message: string;
  readonly source?: SvaSourceRef;
}

export interface SvaNode {
  readonly id: string;
  readonly signal: string;
  readonly event: SvaEventKind;
  /** Required for level and value-qualified stable node predicates. */
  readonly expectedLevel?: SvaExpectedLevel;
  /** Zero-based character position in the source lane. */
  readonly waveIndex: number;
  /** Integer WaveDrom time after lane period/phase mapping. */
  readonly sampleTime: number;
  readonly source?: SvaSourceRef;
}

export interface SvaGuardInput {
  readonly iff?: readonly string[];
  readonly disableIff?: readonly string[];
}

export interface SvaFlexibleDelay {
  /** Inclusive lower bound in selected clock cycles. */
  readonly minCycles: number;
  /** Inclusive upper bound in selected clock cycles. */
  readonly maxCycles: number;
}

export interface SvaEdge {
  readonly sourceNode: string;
  readonly targetNode: string;
  readonly operator: SvaOperator | string;
  /** Target sample time minus source sample time from the typed model handoff. */
  readonly sampleDelta: number;
  readonly flexibleDelay?: SvaFlexibleDelay;
  readonly guards?: SvaGuardInput;
  readonly source?: SvaSourceRef;
}

export interface SvaInput {
  readonly nodes: readonly SvaNode[];
  readonly edges: readonly SvaEdge[];
  readonly metadata?: SvaWaveMetadata;
  /** Diagnostics produced while adapting the typed waveform model. */
  readonly diagnostics?: readonly SvaDiagnostic[];
}

export interface SvaWaveMetadata {
  readonly clock?: JsonValue;
  readonly reset?: JsonValue;
  readonly condition?: JsonValue;
  readonly conditions?: JsonValue;
  readonly properties?: JsonValue;
  readonly customProperties?: JsonValue;
  readonly extendedConfig?: JsonValue;
}

export interface SvaSampling {
  readonly clockSignal: string;
  readonly clockEdge: SvaClockEdge;
  /**
   * Number of visual time-grid positions in one selected clock period.
   * Must be a positive integer.
   */
  readonly period: number;
  /**
   * Visual position of the first selected sampling edge.
   * May be negative, but must be an integer.
   */
  readonly phase: number;
}

export interface SvaReset {
  readonly signal: string;
  readonly active: SvaResetActive;
}

export type SvaSignalKind = "logic" | "wire";

export interface SvaSignalDeclaration {
  readonly name: string;
  readonly kind?: SvaSignalKind;
  readonly width?: number;
}

export interface SvaModuleOptions {
  readonly name?: string;
  readonly signalDeclarations?: readonly SvaSignalDeclaration[];
  /**
   * Defaults to "error" so an unknown-width bus is never silently scalarized.
   * Clock and reset remain explicitly configured scalar controls.
   */
  readonly undeclaredSignalPolicy?: "error" | "scalar";
}

export interface SvaLatencyTemplate {
  readonly kind: "latency";
  readonly name: string;
  readonly triggerSignal: string;
  readonly triggerEvent: SvaEventKind;
  readonly triggerLevel?: SvaExpectedLevel;
  readonly responseSignal: string;
  readonly responseEvent: SvaEventKind;
  readonly responseLevel?: SvaExpectedLevel;
  readonly minCycles: number;
  readonly maxCycles: number;
  readonly guards?: SvaGuardInput;
  readonly source?: SvaSourceRef;
}

export type SvaProtocolTemplate = SvaLatencyTemplate;

export interface SvaProtocolSuggestion {
  readonly kind:
    | "request-acknowledge"
    | "valid-ready"
    | "start-busy-done"
    | "spi";
  readonly confidence: "heuristic";
  readonly signals: Readonly<Record<string, string>>;
  readonly message: string;
}

export interface SvaGenerationOptions {
  readonly sampling: SvaSampling;
  /** Omit only when no reset is desired. No reset signal name is inferred. */
  readonly reset?: SvaReset | null;
  readonly wrapInModule?: boolean;
  readonly module?: SvaModuleOptions;
  readonly protocolTemplates?: readonly SvaProtocolTemplate[];
}

export interface SvaTiming {
  readonly sourceSampleIndex: number;
  readonly targetSampleIndex: number;
  readonly sourceSampleTime: number;
  readonly targetSampleTime: number;
  readonly visualDelta: number;
  readonly delayCycles: number;
  /** Delay from assertion start to target, including an implication's built-in cycle. */
  readonly totalDelayCycles: number;
  /** Consequent delay emitted after `|=>`; `undefined` for `|->` and expressions. */
  readonly consequentDelayCycles?: number;
  readonly flexibleMinCycles?: number;
  readonly flexibleMaxCycles?: number;
}

export interface SvaSourceMapping {
  readonly generatedName: string;
  readonly edgeIndex: number;
  readonly segmentIndex: number;
  readonly sourceNode: string;
  readonly targetNode: string;
  readonly operator: string;
  readonly relation: SvaOperatorFamily;
  readonly sourceEvent: SvaEventKind;
  readonly targetEvent: SvaEventKind;
  readonly sourceExpectedLevel?: SvaExpectedLevel;
  readonly targetExpectedLevel?: SvaExpectedLevel;
  readonly timing?: SvaTiming;
  readonly pointer?: string;
  readonly span?: JwaveSourceSpan;
}

export interface SvaGeneratedProperty {
  readonly name: string;
  readonly property: string;
  readonly assertion: string;
  readonly sourceMapping: SvaSourceMapping;
}

export interface SvaStatistics {
  readonly inputEdges: number;
  readonly inputSegments: number;
  readonly generatedProperties: number;
  readonly exact: number;
  readonly immediate: number;
  readonly flexible: number;
  readonly stability: number;
  readonly change: number;
  readonly guarded: number;
  readonly withReset: number;
  readonly protocolTemplates: number;
  readonly protocolSuggestions: number;
  readonly errors: number;
  readonly warnings: number;
}

export interface SvaArtifact {
  readonly moduleName: string;
  readonly code: string;
  readonly properties: readonly SvaGeneratedProperty[];
  readonly sourceMappings: readonly SvaSourceMapping[];
  readonly signals: readonly string[];
  readonly statistics: SvaStatistics;
  readonly protocolSuggestions: readonly SvaProtocolSuggestion[];
  readonly attribution: string;
  readonly waveMetadata?: SvaWaveMetadata;
}

export interface SvaGenerationSuccess {
  readonly ok: true;
  readonly artifact: SvaArtifact;
  readonly diagnostics: readonly SvaDiagnostic[];
}

export interface SvaGenerationFailure {
  readonly ok: false;
  readonly artifact: null;
  readonly diagnostics: readonly SvaDiagnostic[];
  readonly statistics: SvaStatistics;
  readonly protocolSuggestions: readonly SvaProtocolSuggestion[];
  readonly waveMetadata?: SvaWaveMetadata;
}

export type SvaGenerationResult =
  | SvaGenerationSuccess
  | SvaGenerationFailure;

export interface SvaProjectionResult {
  readonly input: SvaInput;
  readonly diagnostics: readonly SvaDiagnostic[];
}
