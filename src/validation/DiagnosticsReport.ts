/**
 * Pure diagnostics aggregation, baseline and CI report renderers for the
 * validation layer.
 *
 * This module deliberately imports no VS Code, Node.js filesystem or process
 * APIs. It consumes the normalized diagnostics produced by
 * `src/validation/parsers.ts` (or the equivalent `ValidationDiagnostic`
 * records emitted by a host) and returns plain data or strings, so the same
 * functions can be used from a VS Code command, a CLI and a CI job.
 */

import type {
  ValidationDiagnostic,
  ValidationRunStatus,
  ValidationSeverity,
} from "./types";

export const DIAGNOSTICS_TOOL_NAME = "one-verilog" as const;
export const DIAGNOSTICS_BASELINE_FORMAT = "one-verilog-validation-baseline" as const;
export const DIAGNOSTICS_BASELINE_SCHEMA_VERSION = 1 as const;

export const DIAGNOSTICS_SEVERITIES: readonly ValidationSeverity[] = [
  "error",
  "warning",
  "information",
  "hint",
];

export interface DiagnosticsCounts {
  readonly total: number;
  readonly error: number;
  readonly warning: number;
  readonly information: number;
  readonly hint: number;
}

export interface DiagnosticRelatedInformation {
  readonly message: string;
  /** Absolute path when available; `filePath` wins over `path`. */
  readonly path?: string;
  readonly filePath?: string;
  readonly line: number;
  readonly column?: number;
  readonly endLine?: number;
  readonly endColumn?: number;
}

/**
 * Normalized input for the report core.
 *
 * The required fields are the subset shared with `ValidationDiagnostic`, so a
 * `ValidationDiagnostic[]` can be passed directly. `path`/`filePath`,
 * `source`/`backend` and `relatedInformation`/`related` are accepted as
 * aliases so hosts can hand over their own normalized records without an
 * adapter.
 */
export interface DiagnosticInput {
  /** Backend/tool name, for example `"xvlog"` or `"verible-lint"`. */
  readonly source?: string;
  /** Alias of `source`; used only when `source` is missing or empty. */
  readonly backend?: string;
  /** Absolute path when the tool reports one; `filePath` wins over `path`. */
  readonly path?: string;
  readonly filePath?: string;
  /** One-based source line. */
  readonly line: number;
  /** One-based source column; defaults to 1. */
  readonly column?: number;
  /** One-based exclusive end line; defaults to `line`. */
  readonly endLine?: number;
  /** One-based exclusive end column; defaults to `column`. */
  readonly endColumn?: number;
  readonly severity: ValidationSeverity;
  readonly code?: string | null;
  readonly message: string;
  readonly relatedInformation?: readonly DiagnosticRelatedInformation[];
  /** Alias of `relatedInformation`. */
  readonly related?: readonly DiagnosticRelatedInformation[];
}

/** Either an existing validation diagnostic or the extended report input. */
export type DiagnosticsInputDiagnostic = ValidationDiagnostic | DiagnosticInput;

export interface NormalizedRelatedInformation {
  readonly message: string;
  readonly filePath: string;
  readonly line: number;
  readonly column: number;
  readonly endLine: number;
  readonly endColumn: number;
}

/**
 * Canonical diagnostic record used by every renderer.
 *
 * `endColumn` follows `ValidationDiagnostic`: one-based and exclusive. When
 * the tool reports no end position both end fields equal the start position.
 */
export interface NormalizedDiagnostic {
  readonly source: string;
  readonly filePath: string;
  readonly line: number;
  readonly column: number;
  readonly endLine: number;
  readonly endColumn: number;
  readonly severity: ValidationSeverity;
  readonly code: string | null;
  readonly message: string;
  readonly relatedInformation: readonly NormalizedRelatedInformation[];
}

/**
 * Run state for a validation backend. The first seven values match
 * `ValidationRunStatus`; `"not-run"` covers a configured backend that was
 * never executed, which the plan explicitly requires to stay visible.
 */
export type DiagnosticsBackendStatus = ValidationRunStatus | "not-run";

export interface DiagnosticsBackendRun {
  readonly source: string;
  readonly status: DiagnosticsBackendStatus;
  readonly message?: string;
}

export type DiagnosticsSourceStatus = DiagnosticsBackendStatus | "reported";

export interface DiagnosticsSourceSummary {
  readonly source: string;
  /**
   * `"reported"` means diagnostics were observed but the caller supplied no
   * backend run status; it is not a claim that the backend completed.
   */
  readonly status: DiagnosticsSourceStatus;
  readonly counts: DiagnosticsCounts;
  readonly message?: string;
}

export interface DiagnosticsToolIdentity {
  readonly name?: string;
  readonly version?: string;
}

export interface DiagnosticsReportInput {
  readonly diagnostics: readonly DiagnosticsInputDiagnostic[];
  /**
   * Every configured backend, including ones that did not run. Supplying this
   * keeps disabled/unavailable backends visible in the report instead of
   * silently shrinking the result set.
   */
  readonly backends?: readonly DiagnosticsBackendRun[];
  readonly tool?: DiagnosticsToolIdentity;
}

export interface DiagnosticsReport {
  readonly diagnostics: readonly NormalizedDiagnostic[];
  readonly counts: DiagnosticsCounts;
  readonly sources: readonly DiagnosticsSourceSummary[];
  readonly backends: readonly DiagnosticsBackendRun[];
  readonly tool: {
    readonly name: string;
    readonly version?: string;
  };
}

/** A stable, serializable baseline entry. Related information is not stored. */
export interface BaselineEntry {
  readonly source: string;
  readonly filePath: string;
  readonly line: number;
  readonly column: number;
  readonly endLine: number;
  readonly endColumn: number;
  readonly severity: ValidationSeverity;
  readonly code: string | null;
  readonly message: string;
}

export interface DiagnosticsBaseline {
  readonly format: typeof DIAGNOSTICS_BASELINE_FORMAT;
  readonly schemaVersion: typeof DIAGNOSTICS_BASELINE_SCHEMA_VERSION;
  /** ISO 8601 UTC timestamp of the explicit baseline update. */
  readonly generatedAt: string;
  readonly generator: string;
  readonly root: string | null;
  readonly note: string | null;
  readonly counts: DiagnosticsCounts;
  readonly entries: readonly BaselineEntry[];
}

export interface BaselineMetadata {
  /** ISO 8601 timestamp; defaults to the current time. */
  readonly generatedAt?: string;
  /** Defaults to `DIAGNOSTICS_TOOL_NAME`. */
  readonly generator?: string;
  readonly root?: string;
  readonly note?: string;
}

export interface BaselineFilterCounts {
  readonly current: number;
  readonly baseline: number;
  readonly new: number;
  readonly resolved: number;
  readonly unchanged: number;
}

export interface BaselineFilterResult {
  /** Current diagnostics that are not present in the baseline. */
  readonly new: readonly NormalizedDiagnostic[];
  /** Baseline entries that no longer occur in the current run. */
  readonly resolved: readonly BaselineEntry[];
  /** Current diagnostics whose identity and severity match the baseline. */
  readonly unchanged: readonly NormalizedDiagnostic[];
  readonly counts: BaselineFilterCounts;
}

export type BaselineParseResult =
  | { readonly ok: true; readonly baseline: DiagnosticsBaseline }
  | { readonly ok: false; readonly errors: readonly string[] };

type OrderingFields = {
  readonly source: string;
  readonly filePath: string;
  readonly line: number;
  readonly column: number;
  readonly endLine: number;
  readonly endColumn: number;
  readonly severity: ValidationSeverity;
  readonly code: string | null;
  readonly message: string;
};

type MutableCounts = {
  total: number;
  error: number;
  warning: number;
  information: number;
  hint: number;
};

// ---------------------------------------------------------------------------
// Normalization, dedupe and ordering
// ---------------------------------------------------------------------------

/**
 * Normalize, dedupe and sort arbitrary validation diagnostics.
 *
 * Dedupe identity is source + file + span + code + message, as required by
 * the aggregation plan. If two backends report the same identity with
 * different severities the most severe one is kept, so dedupe never hides an
 * error. Related information from duplicates is merged.
 */
export function normalizeDiagnostics(
  diagnostics: readonly DiagnosticsInputDiagnostic[],
): readonly NormalizedDiagnostic[] {
  return dedupeDiagnostics(diagnostics.map(normalizeDiagnostic));
}

/** Merge duplicate normalized diagnostics and return the deterministic order. */
export function dedupeDiagnostics(
  diagnostics: readonly NormalizedDiagnostic[],
): readonly NormalizedDiagnostic[] {
  const merged = new Map<string, NormalizedDiagnostic>();
  for (const diagnostic of diagnostics) {
    const key = diagnosticIdentity(diagnostic);
    const existing = merged.get(key);
    merged.set(key, existing ? mergeDiagnostics(existing, diagnostic) : diagnostic);
  }
  return sortDiagnostics([...merged.values()]);
}

/** Stable sort: file, line, column, severity, source, then span/code/message. */
export function sortDiagnostics(
  diagnostics: readonly NormalizedDiagnostic[],
): readonly NormalizedDiagnostic[] {
  return [...diagnostics].sort(compareDiagnostics);
}

/** Aggregate severity counts for an already normalized collection. */
export function countDiagnostics(
  diagnostics: readonly NormalizedDiagnostic[],
): DiagnosticsCounts {
  const counts = createEmptyCounts();
  for (const diagnostic of diagnostics) {
    counts.total += 1;
    counts[diagnostic.severity] += 1;
  }
  return counts;
}

/** Aggregate severity counts for a baseline entry collection. */
export function countBaselineEntries(
  entries: readonly BaselineEntry[],
): DiagnosticsCounts {
  const counts = createEmptyCounts();
  for (const entry of entries) {
    counts.total += 1;
    counts[entry.severity] += 1;
  }
  return counts;
}

/**
 * Build the aggregated report. Sources with diagnostics are always listed;
 * supplied backend runs are merged into the source summaries so backends
 * without results stay visible.
 */
export function createDiagnosticsReport(
  input: DiagnosticsReportInput,
): DiagnosticsReport {
  const diagnostics = normalizeDiagnostics(input.diagnostics);
  const backends = sortBackends(input.backends ?? []);
  const tool = normalizeTool(input.tool);
  return {
    diagnostics,
    counts: countDiagnostics(diagnostics),
    sources: summarizeSources(diagnostics, backends),
    backends,
    tool,
  };
}

/** Per-source summaries, sorted by source name. */
export function summarizeSources(
  diagnostics: readonly NormalizedDiagnostic[],
  backends: readonly DiagnosticsBackendRun[] = [],
): readonly DiagnosticsSourceSummary[] {
  const bySource = new Map<string, NormalizedDiagnostic[]>();
  for (const diagnostic of diagnostics) {
    const group = bySource.get(diagnostic.source);
    if (group) group.push(diagnostic);
    else bySource.set(diagnostic.source, [diagnostic]);
  }
  const summaries = new Map<string, DiagnosticsSourceSummary>();
  for (const [source, group] of bySource) {
    summaries.set(source, {
      source,
      status: "reported",
      counts: countDiagnostics(group),
    });
  }
  for (const backend of backends) {
    const existing = summaries.get(backend.source);
    summaries.set(backend.source, {
      source: backend.source,
      status: backend.status,
      counts: existing ? existing.counts : createEmptyCounts(),
      ...(backend.message === undefined ? {} : { message: backend.message }),
    });
  }
  return [...summaries.values()].sort((left, right) =>
    compareText(left.source, right.source),
  );
}

function normalizeDiagnostic(input: DiagnosticInput): NormalizedDiagnostic {
  const line = positiveInteger(input.line, 1);
  const column = positiveInteger(input.column, 1);
  const rawEndLine = positiveInteger(input.endLine, line);
  const rawEndColumn = positiveInteger(input.endColumn, column);
  const endLine = Math.max(line, rawEndLine);
  const endColumn = endLine === line ? Math.max(column, rawEndColumn) : rawEndColumn;
  const filePath = normalizeFilePath(readInputPath(input));
  const source = readSource(input);
  return {
    source,
    filePath,
    line,
    column,
    endLine,
    endColumn,
    severity: normalizeSeverity(input.severity),
    code: normalizeCode(input.code),
    message: normalizeMessage(input.message),
    relatedInformation: normalizeRelatedInformation([
      ...(input.relatedInformation ?? []),
      ...(input.related ?? []),
    ]),
  };
}

function readSource(input: DiagnosticInput): string {
  const source = typeof input.source === "string" ? input.source.trim() : "";
  if (source !== "") return source;
  const backend = typeof input.backend === "string" ? input.backend.trim() : "";
  return backend === "" ? "unknown" : backend;
}

function readInputPath(input: DiagnosticInput): string {
  const filePath = typeof input.filePath === "string" ? input.filePath.trim() : "";
  if (filePath !== "") return filePath;
  return typeof input.path === "string" ? input.path.trim() : "";
}

function normalizeRelatedInformation(
  related: readonly DiagnosticRelatedInformation[],
): readonly NormalizedRelatedInformation[] {
  const byKey = new Map<string, NormalizedRelatedInformation>();
  for (const item of related) {
    const line = positiveInteger(item.line, 1);
    const column = positiveInteger(item.column, 1);
    const rawEndLine = positiveInteger(item.endLine, line);
    const rawEndColumn = positiveInteger(item.endColumn, column);
    const endLine = Math.max(line, rawEndLine);
    const normalized: NormalizedRelatedInformation = {
      message: normalizeMessage(item.message),
      filePath: normalizeFilePath(readRelatedPath(item)),
      line,
      column,
      endLine,
      endColumn: endLine === line ? Math.max(column, rawEndColumn) : rawEndColumn,
    };
    byKey.set(relatedIdentity(normalized), normalized);
  }
  return [...byKey.values()].sort(compareRelatedInformation);
}

function readRelatedPath(item: DiagnosticRelatedInformation): string {
  const filePath = typeof item.filePath === "string" ? item.filePath.trim() : "";
  if (filePath !== "") return filePath;
  return typeof item.path === "string" ? item.path.trim() : "";
}

function mergeDiagnostics(
  left: NormalizedDiagnostic,
  right: NormalizedDiagnostic,
): NormalizedDiagnostic {
  return {
    ...left,
    severity: moreSevere(left.severity, right.severity),
    relatedInformation: mergeRelatedInformation(
      left.relatedInformation,
      right.relatedInformation,
    ),
  };
}

function mergeRelatedInformation(
  left: readonly NormalizedRelatedInformation[],
  right: readonly NormalizedRelatedInformation[],
): readonly NormalizedRelatedInformation[] {
  const byKey = new Map<string, NormalizedRelatedInformation>();
  for (const item of [...left, ...right]) {
    byKey.set(relatedIdentity(item), item);
  }
  return [...byKey.values()].sort(compareRelatedInformation);
}

function compareDiagnostics(
  left: NormalizedDiagnostic,
  right: NormalizedDiagnostic,
): number {
  return (
    compareOrdering(left, right)
    || compareText(
      relatedIdentityList(left.relatedInformation),
      relatedIdentityList(right.relatedInformation),
    )
  );
}

function compareOrdering(left: OrderingFields, right: OrderingFields): number {
  return (
    compareText(left.filePath, right.filePath)
    || left.line - right.line
    || left.column - right.column
    || severityRank(left.severity) - severityRank(right.severity)
    || compareText(left.source, right.source)
    || left.endLine - right.endLine
    || left.endColumn - right.endColumn
    || compareText(left.code ?? "", right.code ?? "")
    || compareText(left.message, right.message)
  );
}

function compareRelatedInformation(
  left: NormalizedRelatedInformation,
  right: NormalizedRelatedInformation,
): number {
  return (
    compareText(left.filePath, right.filePath)
    || left.line - right.line
    || left.column - right.column
    || left.endLine - right.endLine
    || left.endColumn - right.endColumn
    || compareText(left.message, right.message)
  );
}

function diagnosticIdentity(diagnostic: NormalizedDiagnostic): string {
  return JSON.stringify([
    diagnostic.source,
    diagnostic.filePath,
    diagnostic.line,
    diagnostic.column,
    diagnostic.endLine,
    diagnostic.endColumn,
    diagnostic.code,
    diagnostic.message,
  ]);
}

function relatedIdentity(item: NormalizedRelatedInformation): string {
  return JSON.stringify([
    item.filePath,
    item.line,
    item.column,
    item.endLine,
    item.endColumn,
    item.message,
  ]);
}

function relatedIdentityList(
  related: readonly NormalizedRelatedInformation[],
): string {
  return JSON.stringify(related.map((item) => relatedIdentity(item)));
}

function sortBackends(
  backends: readonly DiagnosticsBackendRun[],
): readonly DiagnosticsBackendRun[] {
  return [...backends].sort((left, right) =>
    compareText(left.source, right.source),
  );
}

function normalizeTool(tool: DiagnosticsToolIdentity | undefined): {
  readonly name: string;
  readonly version?: string;
} {
  const name = tool?.name?.trim() || DIAGNOSTICS_TOOL_NAME;
  const version = tool?.version?.trim();
  return version === undefined || version === ""
    ? { name }
    : { name, version };
}

function normalizeMessage(value: string): string {
  return value.replace(/\r\n?/gu, "\n");
}

function normalizeCode(code: string | null | undefined): string | null {
  if (typeof code !== "string") return null;
  const trimmed = code.trim();
  return trimmed === "" ? null : trimmed;
}

function normalizeSeverity(severity: ValidationSeverity): ValidationSeverity {
  return DIAGNOSTICS_SEVERITIES.includes(severity) ? severity : "error";
}

function moreSevere(
  left: ValidationSeverity,
  right: ValidationSeverity,
): ValidationSeverity {
  return severityRank(left) <= severityRank(right) ? left : right;
}

function severityRank(severity: ValidationSeverity): number {
  const rank = DIAGNOSTICS_SEVERITIES.indexOf(severity);
  return rank < 0 ? DIAGNOSTICS_SEVERITIES.length : rank;
}

function positiveInteger(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(1, Math.trunc(value));
}

/**
 * Make tool-reported paths comparable.
 *
 * Windows drive and UNC paths get forward slashes and an upper-case drive
 * letter. Other paths are kept verbatim (node:path is intentionally not used
 * so the core stays platform independent). Paths are compared
 * case-sensitively.
 */
function normalizeFilePath(value: string): string {
  if (value === "") return "<unknown>";
  if (/^[A-Za-z]:[\\/]/u.test(value)) {
    return `${value.charAt(0).toUpperCase()}${value.slice(1).replaceAll("\\", "/")}`;
  }
  if (value.startsWith("\\\\")) {
    return `//${value.slice(2).replaceAll("\\", "/")}`;
  }
  return value;
}

function createEmptyCounts(): MutableCounts {
  return { total: 0, error: 0, warning: 0, information: 0, hint: 0 };
}

function compareText(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

// ---------------------------------------------------------------------------
// Markdown
// ---------------------------------------------------------------------------

/**
 * Render a human-readable Markdown report.
 *
 * The report always shows the counts and every source/backend that was
 * supplied. Backends that did not complete are listed explicitly and are
 * never implied to be clean.
 */
export function renderMarkdown(report: DiagnosticsReport): string {
  const lines: string[] = ["# Validation diagnostics", ""];
  lines.push(
    `- Total: ${String(report.counts.total)}`,
    `- Errors: ${String(report.counts.error)}`,
    `- Warnings: ${String(report.counts.warning)}`,
    `- Information: ${String(report.counts.information)}`,
    `- Hints: ${String(report.counts.hint)}`,
    "",
  );

  if (report.sources.length > 0) {
    lines.push(
      "## Sources",
      "",
      "| Source | Status | Total | Errors | Warnings | Information | Hints |",
      "|---|---|---|---|---|---|---|",
      ...report.sources.map((source) =>
        `| ${markdownCell(source.source)} | ${markdownCell(source.status)} | `
        + `${String(source.counts.total)} | ${String(source.counts.error)} | `
        + `${String(source.counts.warning)} | ${String(source.counts.information)} | `
        + `${String(source.counts.hint)} |`),
      "",
    );
  } else {
    lines.push("## Sources", "", "No source reported diagnostics or run status.", "");
  }

  const incomplete = report.backends.filter(
    (backend) => backend.status !== "completed",
  );
  if (incomplete.length > 0) {
    lines.push(
      "Backends without a completed validation run: "
        + incomplete.map((backend) =>
          `${codeSpan(backend.source)} (${markdownCell(backend.status)})`).join(", ")
        + ".",
      "",
      "A backend that did not complete contributes no diagnostics; its absence "
        + "is not evidence of a clean run.",
      "",
    );
  }

  lines.push("## Diagnostics", "");
  if (report.diagnostics.length === 0) {
    lines.push("No diagnostics were reported.", "");
    return lines.join("\n");
  }

  for (const [filePath, group] of groupByFile(report.diagnostics)) {
    lines.push(
      `### ${codeSpan(filePath)}`,
      "",
      "| Line | Column | Severity | Source | Code | Message |",
      "|---|---|---|---|---|---|",
      ...group.map((diagnostic) =>
        `| ${String(diagnostic.line)} | ${String(diagnostic.column)} | `
        + `${markdownCell(diagnostic.severity)} | ${markdownCell(diagnostic.source)} | `
        + `${diagnostic.code === null ? "—" : markdownCell(diagnostic.code)} | `
        + `${markdownCell(diagnostic.message)} |`),
      "",
    );
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// SARIF 2.1.0
// ---------------------------------------------------------------------------

/**
 * Render a SARIF 2.1.0 log for CI/editor ingestion.
 *
 * One test-run object is emitted. Rules are derived from source + code pairs,
 * artifacts from the diagnostic paths, and the original validation severity
 * is also preserved in `properties.severity`.
 */
export function renderSarif(report: DiagnosticsReport): string {
  return `${JSON.stringify(createSarifLog(report), null, 2)}\n`;
}

/** Build the SARIF log as data, without serializing it. */
export function createSarifLog(report: DiagnosticsReport): SarifLog {
  const artifacts = collectArtifacts(report.diagnostics);
  const artifactIndex = new Map<string, number>();
  artifacts.forEach((artifact, index) => artifactIndex.set(artifact, index));

  const rules = collectRules(report.diagnostics);
  const ruleIndex = new Map<string, number>();
  rules.forEach((rule, index) => ruleIndex.set(rule.id, index));

  const results = report.diagnostics.map((diagnostic): SarifResult => {
    const ruleId = sarifRuleId(diagnostic);
    return {
      ruleId,
      ruleIndex: ruleIndex.get(ruleId) ?? 0,
      level: sarifLevel(diagnostic.severity),
      message: { text: diagnostic.message },
      locations: [
        {
          physicalLocation: {
            artifactLocation: {
              uri: toArtifactUri(diagnostic.filePath),
              index: artifactIndex.get(diagnostic.filePath) ?? 0,
            },
            region: sarifRegion(diagnostic),
          },
        },
      ],
      relatedLocations: diagnostic.relatedInformation.map((related, index) => ({
        id: index + 1,
        message: { text: related.message },
        physicalLocation: {
          artifactLocation: {
            uri: toArtifactUri(related.filePath),
            index: artifactIndex.get(related.filePath) ?? 0,
          },
          region: {
            startLine: related.line,
            startColumn: related.column,
            ...(related.endLine === related.line
              ? {}
              : { endLine: related.endLine }),
            ...(related.endColumn > related.column
              ? { endColumn: related.endColumn }
              : {}),
          },
        },
      })),
      properties: {
        source: diagnostic.source,
        severity: diagnostic.severity,
        ...(diagnostic.code === null ? {} : { code: diagnostic.code }),
      },
    };
  });

  return {
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: [
      {
        tool: {
          driver: {
            name: report.tool.name,
            ...(report.tool.version === undefined
              ? {}
              : { version: report.tool.version }),
            rules,
          },
        },
        artifacts: artifacts.map((artifact) => ({
          location: { uri: toArtifactUri(artifact) },
        })),
        results,
        properties: {
          counts: report.counts,
          sources: report.sources.map((source) => ({
            source: source.source,
            status: source.status,
            counts: source.counts,
          })),
        },
      },
    ],
  };
}

export interface SarifLog {
  readonly $schema: string;
  readonly version: "2.1.0";
  readonly runs: readonly SarifRun[];
}

export interface SarifRun {
  readonly tool: {
    readonly driver: {
      readonly name: string;
      readonly version?: string;
      readonly rules: readonly SarifRule[];
    };
  };
  readonly artifacts: readonly SarifArtifact[];
  readonly results: readonly SarifResult[];
  readonly properties?: Readonly<Record<string, unknown>>;
}

export interface SarifRule {
  readonly id: string;
  readonly name: string;
  readonly shortDescription: { readonly text: string };
  readonly defaultConfiguration: { readonly level: SarifLevel };
  readonly properties?: Readonly<Record<string, unknown>>;
}

export interface SarifArtifact {
  readonly location: { readonly uri: string };
}

export interface SarifResult {
  readonly ruleId: string;
  readonly ruleIndex: number;
  readonly level: SarifLevel;
  readonly message: { readonly text: string };
  readonly locations: readonly SarifPhysicalLocation[];
  readonly relatedLocations: readonly SarifRelatedLocation[];
  readonly properties?: Readonly<Record<string, unknown>>;
}

export interface SarifPhysicalLocation {
  readonly physicalLocation: {
    readonly artifactLocation: {
      readonly uri: string;
      readonly index: number;
    };
    readonly region: SarifRegion;
  };
}

export interface SarifRelatedLocation {
  readonly id: number;
  readonly message: { readonly text: string };
  readonly physicalLocation: {
    readonly artifactLocation: {
      readonly uri: string;
      readonly index: number;
    };
    readonly region: SarifRegion;
  };
}

export interface SarifRegion {
  readonly startLine: number;
  readonly startColumn: number;
  readonly endLine?: number;
  readonly endColumn?: number;
}

export type SarifLevel = "error" | "warning" | "note" | "none";

function collectArtifacts(
  diagnostics: readonly NormalizedDiagnostic[],
): readonly string[] {
  const paths = new Set<string>();
  for (const diagnostic of diagnostics) {
    paths.add(diagnostic.filePath);
    for (const related of diagnostic.relatedInformation) paths.add(related.filePath);
  }
  return [...paths].sort(compareText);
}

function collectRules(
  diagnostics: readonly NormalizedDiagnostic[],
): readonly SarifRule[] {
  const byId = new Map<string, { rule: SarifRule; severity: ValidationSeverity }>();
  for (const diagnostic of diagnostics) {
    const id = sarifRuleId(diagnostic);
    const existing = byId.get(id);
    if (existing === undefined) {
      byId.set(id, {
        rule: {
          id,
          name: id,
          shortDescription: { text: ruleDescription(diagnostic) },
          defaultConfiguration: {
            level: sarifLevel(diagnostic.severity),
          },
          properties: {
            source: diagnostic.source,
            ...(diagnostic.code === null ? {} : { code: diagnostic.code }),
          },
        },
        severity: diagnostic.severity,
      });
    } else if (severityRank(diagnostic.severity) < severityRank(existing.severity)) {
      existing.severity = diagnostic.severity;
      byId.set(id, {
        rule: {
          ...existing.rule,
          defaultConfiguration: { level: sarifLevel(diagnostic.severity) },
        },
        severity: diagnostic.severity,
      });
    }
  }
  return [...byId.values()]
    .map((entry) => entry.rule)
    .sort((left, right) => compareText(left.id, right.id));
}

function sarifRegion(diagnostic: NormalizedDiagnostic): SarifRegion {
  return {
    startLine: diagnostic.line,
    startColumn: diagnostic.column,
    ...(diagnostic.endLine === diagnostic.line
      ? {}
      : { endLine: diagnostic.endLine }),
    ...(diagnostic.endColumn > diagnostic.column
      ? { endColumn: diagnostic.endColumn }
      : {}),
  };
}

function sarifRuleId(diagnostic: NormalizedDiagnostic): string {
  return diagnostic.code === null
    ? diagnostic.source
    : `${diagnostic.source}/${diagnostic.code}`;
}

function ruleDescription(diagnostic: NormalizedDiagnostic): string {
  return diagnostic.code === null
    ? `Diagnostics reported by ${diagnostic.source}`
    : `${diagnostic.source} rule ${diagnostic.code}`;
}

function sarifLevel(severity: ValidationSeverity): SarifLevel {
  switch (severity) {
    case "error":
      return "error";
    case "warning":
      return "warning";
    case "information":
    case "hint":
      return "note";
  }
}

/**
 * Convert a normalized path to a URI suitable for SARIF.
 *
 * Absolute POSIX/Windows/UNC paths become `file:` URIs with percent-encoded
 * segments. Relative paths stay relative so the consumer resolves them next
 * to the SARIF file (standard SARIF `uriBaseId` behavior).
 */
function toArtifactUri(filePath: string): string {
  const normalized = filePath.replaceAll("\\", "/");
  if (/^[A-Za-z]:\//u.test(normalized)) {
    const drive = normalized.charAt(0).toUpperCase();
    return `file:///${drive}:${encodePathSegments(normalized.slice(2))}`;
  }
  if (normalized.startsWith("//")) {
    const remainder = normalized.slice(2);
    const slash = remainder.indexOf("/");
    if (slash < 0) return `file://${encodePathSegments(remainder)}`;
    return `file://${encodePathSegments(remainder.slice(0, slash))}`
      + encodePathSegments(remainder.slice(slash));
  }
  if (normalized.startsWith("/")) {
    return `file://${encodePathSegments(normalized)}`;
  }
  return encodePathSegments(normalized);
}

function encodePathSegments(value: string): string {
  return value.split("/").map((segment) => encodeURIComponent(segment)).join("/");
}

// ---------------------------------------------------------------------------
// JUnit
// ---------------------------------------------------------------------------

/**
 * Render a JUnit XML report.
 *
 * There is one `<testcase>` per file. Every `error` diagnostic becomes a
 * `<failure>` element on that file; non-error diagnostics are emitted through
 * `<system-out>` so they remain visible without failing the build. `failures`
 * therefore counts failing files, not individual errors.
 */
export function renderJUnit(report: DiagnosticsReport): string {
  const groups = groupByFile(report.diagnostics);
  const failing = [...groups.values()].filter((group) =>
    group.some((diagnostic) => diagnostic.severity === "error")
  ).length;
  const classname = `${report.tool.name}.validation`;
  const cases = [...groups.entries()].map(([filePath, group]) => {
    const errors = group.filter((diagnostic) => diagnostic.severity === "error");
    const others = group.filter((diagnostic) => diagnostic.severity !== "error");
    const testcase = `    <testcase name="${xmlEscape(filePath)}" classname="${xmlEscape(classname)}">`;
    return [
      testcase,
      ...errors.map((diagnostic) =>
        `      <failure type="${xmlEscape(sarifRuleId(diagnostic))}" `
        + `message="${xmlEscape(junitMessage(diagnostic))}">`
        + `${xmlEscape(junitDetail(diagnostic))}</failure>`),
      ...(others.length === 0
        ? []
        : [`      <system-out>`
          + `${xmlEscape(others.map(junitDetail).join("\n"))}`
          + "</system-out>"]),
      "    </testcase>",
    ].join("\n");
  });
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<testsuite name="${xmlEscape(`${report.tool.name} validation`)}" `
      + `tests="${String(groups.size)}" failures="${String(failing)}" `
      + 'errors="0" skipped="0">',
    ...cases,
    "</testsuite>",
    "",
  ].join("\n");
}

function junitMessage(diagnostic: NormalizedDiagnostic): string {
  return diagnostic.message.split("\n")[0] ?? "";
}

function junitDetail(diagnostic: NormalizedDiagnostic): string {
  const code = diagnostic.code === null ? "" : `[${diagnostic.code}] `;
  return `${diagnostic.filePath}:${String(diagnostic.line)}:`
    + `${String(diagnostic.column)}: ${diagnostic.severity} `
    + `${diagnostic.source} ${code}${diagnostic.message}`;
}

// ---------------------------------------------------------------------------
// Baseline
// ---------------------------------------------------------------------------

/** Create a baseline from the current diagnostics and explicit metadata. */
export function createBaseline(
  diagnostics: readonly DiagnosticsInputDiagnostic[],
  metadata: BaselineMetadata = {},
): DiagnosticsBaseline {
  const normalized = normalizeDiagnostics(diagnostics);
  return {
    format: DIAGNOSTICS_BASELINE_FORMAT,
    schemaVersion: DIAGNOSTICS_BASELINE_SCHEMA_VERSION,
    generatedAt: baselineTimestamp(metadata.generatedAt),
    generator: metadata.generator?.trim() || DIAGNOSTICS_TOOL_NAME,
    root: metadata.root?.trim() || null,
    note: metadata.note?.trim() || null,
    counts: countDiagnostics(normalized),
    entries: normalized.map(toBaselineEntry),
  };
}

/** Deterministic JSON serialization (two-space indent, trailing newline). */
export function serializeBaseline(baseline: DiagnosticsBaseline): string {
  return `${JSON.stringify(baseline, null, 2)}\n`;
}

/** Validate a parsed baseline value. Returns an empty array when valid. */
export function validateBaseline(value: unknown): readonly string[] {
  return inspectBaseline(value).errors;
}

/** Parse and validate a serialized baseline. */
export function parseBaseline(text: string): BaselineParseResult {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return {
      ok: false,
      errors: [`baseline is not valid JSON: ${errorMessage(error)}`],
    };
  }
  const inspection = inspectBaseline(value);
  if (inspection.errors.length > 0 || inspection.baseline === undefined) {
    return {
      ok: false,
      errors: inspection.errors.length > 0
        ? inspection.errors
        : ["baseline is incomplete"],
    };
  }
  return { ok: true, baseline: inspection.baseline };
}

/**
 * Compare a current run with a saved baseline.
 *
 * Matching uses source + file + span + code + message **and severity**, so a
 * severity change is reported as one new and one resolved entry instead of
 * hiding the change. All three collections are deterministically ordered.
 */
export function filterAgainstBaseline(
  current: readonly DiagnosticsInputDiagnostic[],
  baseline: DiagnosticsBaseline,
): BaselineFilterResult {
  if (
    baseline.format !== DIAGNOSTICS_BASELINE_FORMAT
    || baseline.schemaVersion !== DIAGNOSTICS_BASELINE_SCHEMA_VERSION
  ) {
    throw new TypeError(
      "Unsupported diagnostics baseline; validate it with parseBaseline first",
    );
  }
  const normalized = normalizeDiagnostics(current);
  const baselineKeys = new Map<string, BaselineEntry>();
  for (const entry of baseline.entries) {
    baselineKeys.set(baselineMatchKey(entry), entry);
  }
  const matched = new Set<string>();
  const added: NormalizedDiagnostic[] = [];
  const unchanged: NormalizedDiagnostic[] = [];
  for (const diagnostic of normalized) {
    const key = baselineMatchKey(diagnostic);
    if (baselineKeys.has(key)) {
      matched.add(key);
      unchanged.push(diagnostic);
    } else {
      added.push(diagnostic);
    }
  }
  const resolved = baseline.entries
    .filter((entry) => !matched.has(baselineMatchKey(entry)))
    .sort((left, right) => compareOrdering(left, right));
  return {
    new: added,
    resolved,
    unchanged,
    counts: {
      current: normalized.length,
      baseline: baseline.entries.length,
      new: added.length,
      resolved: resolved.length,
      unchanged: unchanged.length,
    },
  };
}

function baselineTimestamp(value: string | undefined): string {
  if (value === undefined) return new Date().toISOString();
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new RangeError(
      `Baseline generatedAt is not a valid timestamp: ${String(value)}`,
    );
  }
  return parsed.toISOString();
}

function toBaselineEntry(diagnostic: NormalizedDiagnostic): BaselineEntry {
  return {
    source: diagnostic.source,
    filePath: diagnostic.filePath,
    line: diagnostic.line,
    column: diagnostic.column,
    endLine: diagnostic.endLine,
    endColumn: diagnostic.endColumn,
    severity: diagnostic.severity,
    code: diagnostic.code,
    message: diagnostic.message,
  };
}

function baselineMatchKey(entry: OrderingFields): string {
  return JSON.stringify([
    entry.source,
    entry.filePath,
    entry.line,
    entry.column,
    entry.endLine,
    entry.endColumn,
    entry.severity,
    entry.code,
    entry.message,
  ]);
}

interface BaselineInspection {
  readonly errors: readonly string[];
  readonly baseline?: DiagnosticsBaseline;
}

function inspectBaseline(value: unknown): BaselineInspection {
  if (!isRecord(value)) {
    return { errors: ["baseline must be a JSON object"] };
  }
  const errors: string[] = [];
  if (value.format !== DIAGNOSTICS_BASELINE_FORMAT) {
    errors.push(`format must be "${DIAGNOSTICS_BASELINE_FORMAT}"`);
  }
  if (value.schemaVersion !== DIAGNOSTICS_BASELINE_SCHEMA_VERSION) {
    errors.push(
      `schemaVersion must be ${String(DIAGNOSTICS_BASELINE_SCHEMA_VERSION)}`,
    );
  }
  const generatedAt = typeof value.generatedAt === "string"
    && isIsoTimestamp(value.generatedAt)
    ? value.generatedAt
    : undefined;
  if (generatedAt === undefined) {
    errors.push("generatedAt must be an ISO 8601 UTC timestamp");
  }
  const generator = typeof value.generator === "string"
    && value.generator.trim() !== ""
    ? value.generator
    : undefined;
  if (generator === undefined) {
    errors.push("generator must be a non-empty string");
  }
  const root = value.root === null
    ? null
    : typeof value.root === "string"
    ? value.root
    : undefined;
  if (root === undefined) errors.push("root must be a string or null");
  const note = value.note === null
    ? null
    : typeof value.note === "string"
    ? value.note
    : undefined;
  if (note === undefined) errors.push("note must be a string or null");
  const counts = inspectCounts(value.counts, errors);

  const entries: BaselineEntry[] = [];
  let entriesValid = true;
  if (!Array.isArray(value.entries)) {
    errors.push("entries must be an array");
    entriesValid = false;
  } else {
    const seen = new Map<string, number>();
    value.entries.forEach((entry, index) => {
      const inspected = inspectBaselineEntry(entry, index, errors);
      if (inspected === undefined) {
        entriesValid = false;
        return;
      }
      const key = baselineMatchKey(inspected);
      const previous = seen.get(key);
      if (previous !== undefined) {
        errors.push(`entries[${String(index)}] duplicates entries[${String(previous)}]`);
        entriesValid = false;
        return;
      }
      seen.set(key, index);
      entries.push(inspected);
    });
  }
  if (entriesValid && counts !== undefined) {
    const actual = countBaselineEntries(entries);
    if (!countsEqual(counts, actual)) {
      errors.push("counts do not match entries");
    }
  }
  if (errors.length > 0) return { errors };
  if (
    generatedAt === undefined
    || generator === undefined
    || root === undefined
    || note === undefined
    || counts === undefined
    || !entriesValid
  ) {
    return { errors: ["baseline is incomplete"] };
  }
  return {
    errors,
    baseline: {
      format: DIAGNOSTICS_BASELINE_FORMAT,
      schemaVersion: DIAGNOSTICS_BASELINE_SCHEMA_VERSION,
      generatedAt,
      generator,
      root,
      note,
      counts,
      entries,
    },
  };
}

function inspectCounts(
  value: unknown,
  errors: string[],
): DiagnosticsCounts | undefined {
  if (!isRecord(value)) {
    errors.push("counts must be an object");
    return undefined;
  }
  const fields = ["total", "error", "warning", "information", "hint"] as const;
  const counts: Partial<Record<(typeof fields)[number], number>> = {};
  let valid = true;
  for (const field of fields) {
    const raw = value[field];
    if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 0) {
      errors.push(`counts.${field} must be a non-negative integer`);
      valid = false;
    } else {
      counts[field] = raw;
    }
  }
  if (!valid) return undefined;
  const typed = counts as DiagnosticsCounts;
  if (
    typed.total
    !== typed.error + typed.warning + typed.information + typed.hint
  ) {
    errors.push("counts.total must equal the severity counts");
    return undefined;
  }
  return typed;
}

function inspectBaselineEntry(
  entry: unknown,
  index: number,
  errors: string[],
): BaselineEntry | undefined {
  const prefix = `entries[${String(index)}]`;
  if (!isRecord(entry)) {
    errors.push(`${prefix} must be an object`);
    return undefined;
  }
  const errorCount = errors.length;
  const source = readRequiredString(entry, "source", prefix, errors);
  const filePath = readRequiredString(entry, "filePath", prefix, errors);
  const message = typeof entry.message === "string" ? entry.message : undefined;
  if (message === undefined) {
    errors.push(`${prefix}.message must be a string`);
  }
  const line = readPositiveInteger(entry, "line", prefix, errors);
  const column = readPositiveInteger(entry, "column", prefix, errors);
  const endLine = readPositiveInteger(entry, "endLine", prefix, errors);
  const endColumn = readPositiveInteger(entry, "endColumn", prefix, errors);
  const code = readCode(entry, prefix, errors);
  const severity = typeof entry.severity === "string"
    ? DIAGNOSTICS_SEVERITIES.find((candidate) => candidate === entry.severity)
    : undefined;
  if (severity === undefined) {
    errors.push(
      `${prefix}.severity must be one of ${DIAGNOSTICS_SEVERITIES.join(", ")}`,
    );
  }
  if (errors.length !== errorCount) return undefined;
  if (
    source === undefined
    || filePath === undefined
    || message === undefined
    || line === undefined
    || column === undefined
    || endLine === undefined
    || endColumn === undefined
    || code === undefined
    || severity === undefined
  ) {
    return undefined;
  }
  if (endLine < line || (endLine === line && endColumn < column)) {
    errors.push(`${prefix} has a span that ends before it starts`);
    return undefined;
  }
  return {
    source,
    filePath,
    line,
    column,
    endLine,
    endColumn,
    severity,
    code,
    message,
  };
}

function readRequiredString(
  record: Record<string, unknown>,
  key: string,
  prefix: string,
  errors: string[],
): string | undefined {
  const value = record[key];
  if (typeof value !== "string" || value.trim() === "") {
    errors.push(`${prefix}.${key} must be a non-empty string`);
    return undefined;
  }
  return value;
}

function readPositiveInteger(
  record: Record<string, unknown>,
  key: string,
  prefix: string,
  errors: string[],
): number | undefined {
  const value = record[key];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    errors.push(`${prefix}.${key} must be a positive integer`);
    return undefined;
  }
  return value;
}

function readCode(
  record: Record<string, unknown>,
  prefix: string,
  errors: string[],
): string | null | undefined {
  const value = record.code;
  if (value === null) return null;
  if (typeof value === "string" && value.trim() !== "") return value;
  errors.push(`${prefix}.code must be a non-empty string or null`);
  return undefined;
}

function countsEqual(left: DiagnosticsCounts, right: DiagnosticsCounts): boolean {
  return left.total === right.total
    && left.error === right.error
    && left.warning === right.warning
    && left.information === right.information
    && left.hint === right.hint;
}

function isIsoTimestamp(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u.test(value)
    && !Number.isNaN(Date.parse(value));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// ---------------------------------------------------------------------------
// Shared renderer helpers
// ---------------------------------------------------------------------------

function groupByFile(
  diagnostics: readonly NormalizedDiagnostic[],
): Map<string, NormalizedDiagnostic[]> {
  const groups = new Map<string, NormalizedDiagnostic[]>();
  for (const diagnostic of diagnostics) {
    const group = groups.get(diagnostic.filePath);
    if (group) group.push(diagnostic);
    else groups.set(diagnostic.filePath, [diagnostic]);
  }
  return groups;
}

/** Escape a value for a Markdown table cell (text, not code). */
function markdownCell(value: string): string {
  return value
    .replaceAll("\\", "\\\\")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("|", "\\|")
    .replace(/\r\n?|\n/gu, " ");
}

/**
 * Wrap a value in a Markdown code span, choosing a fence longer than the
 * longest backtick run in the value so tool-reported paths cannot break the
 * document.
 */
function codeSpan(value: string): string {
  const normalized = value.replace(/\r\n?|\n/gu, " ");
  let longestRun = 0;
  for (const match of normalized.matchAll(/`+/gu)) {
    longestRun = Math.max(longestRun, match[0].length);
  }
  const fence = "`".repeat(longestRun + 1);
  const needsPadding = normalized.startsWith("`")
    || normalized.endsWith("`")
    || normalized.startsWith(" ")
    || normalized.endsWith(" ");
  const padding = needsPadding ? " " : "";
  return `${fence}${padding}${normalized}${padding}${fence}`;
}

function xmlEscape(value: string): string {
  return sanitizeXml(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("\"", "&quot;")
    .replaceAll("'", "&apos;");
}

function sanitizeXml(value: string): string {
  // XML 1.0 forbids most C0 controls; replace them so tool output cannot
  // produce an unparsable JUnit file.
  return value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/gu, "\uFFFD");
}
