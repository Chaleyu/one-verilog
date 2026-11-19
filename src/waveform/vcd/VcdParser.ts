/**
 * Pure, bounded VCD (Value Change Dump) parser.
 *
 * This module performs no VS Code, filesystem, process, or clock access. It
 * turns a VCD text buffer into an immutable `VcdDocument` whose ordering is
 * deterministic:
 *
 * - `signals()` follows `$var` declaration order.
 * - `changes()` is sorted by time; changes emitted at the same timestamp keep
 *   their original emission order (stable sort).
 * - `times()` is ascending and de-duplicated.
 *
 * Malformed and truncated input is rejected with structured diagnostics.
 * Failures inside the header return no document at all; failures after
 * `$enddefinitions` return the partial document so a caller can still show the
 * signals that were recovered. `ok` is false whenever an error-severity
 * diagnostic was produced, even if a partial document is present.
 */

export type VcdDiagnosticSeverity = "error" | "warning" | "info";

export type VcdDiagnosticCode =
  | "invalid-source"
  | "empty-document"
  | "missing-enddefinitions"
  | "unterminated-command"
  | "unknown-command"
  | "unexpected-token"
  | "malformed-var"
  | "malformed-scope"
  | "scope-underflow"
  | "invalid-timescale"
  | "invalid-time"
  | "time-order"
  | "unknown-identifier"
  | "invalid-value"
  | "unsupported-value"
  | "truncated-change"
  | "signal-limit"
  | "change-limit"
  | "time-limit"
  | "diagnostic-limit";

export interface VcdDiagnostic {
  readonly code: VcdDiagnosticCode;
  readonly severity: VcdDiagnosticSeverity;
  readonly message: string;
  /** UTF-16 offset into the original source text. */
  readonly offset: number;
  /** One-based line number. */
  readonly line: number;
  /** One-based UTF-16 column within `line`. */
  readonly column: number;
}

export const DEFAULT_VCD_LIMITS = {
  maxSignals: 16_384,
  maxChanges: 1_000_000,
  maxTimeSteps: 1_000_000,
  maxDiagnostics: 200,
} as const;

export interface VcdLimits {
  readonly maxSignals: number;
  readonly maxChanges: number;
  readonly maxTimeSteps: number;
  readonly maxDiagnostics: number;
}

export interface VcdParseOptions {
  /** A smaller caller limit may reduce a default bound; larger values are ignored. */
  readonly limits?: Partial<VcdLimits>;
}

export type VcdTimeUnit = "s" | "ms" | "us" | "ns" | "ps" | "fs";

export interface VcdTimescale {
  /** Legal VCD magnitudes are 1, 10, and 100. */
  readonly magnitude: number;
  readonly unit: VcdTimeUnit;
  /** Canonical text such as `"1ns"`. */
  readonly text: string;
}

export interface VcdHeader {
  readonly date?: string;
  readonly version?: string;
  readonly timescale?: VcdTimescale;
  readonly comments: readonly string[];
}

export interface VcdSignal {
  /** Declaration order index, also usable as an identity within the document. */
  readonly index: number;
  readonly id: string;
  /** Hierarchical name built from the enclosing scopes and the reference. */
  readonly name: string;
  /** Hierarchical segments: scope names first, then the declared reference. */
  readonly path: readonly string[];
  readonly reference: string;
  readonly scope: readonly string[];
  readonly width: number;
  /** Declared `$var` type token, for example `wire` or `real`. */
  readonly type: string;
  /** Bit or part select, for example `[7:0]`, when declared. */
  readonly range?: string;
}

export type VcdValueKind = "scalar" | "vector" | "real";

export interface VcdValue {
  readonly kind: VcdValueKind;
  /**
   * Normalized literal: `"0" | "1" | "x" | "z"` for scalars, lower-case binary
   * digits for vectors, and the decimal text for reals.
   */
  readonly text: string;
  /**
   * Numeric value when it is fully known: scalar 0/1, vectors of at most 32
   * bits without x/z, and finite real literals. Otherwise undefined.
   */
  readonly numeric?: number;
}

export interface VcdChange {
  readonly time: number;
  /** Index into `signals()`, declaration order. */
  readonly signalIndex: number;
  readonly value: VcdValue;
}

export interface VcdParseSuccess {
  readonly ok: true;
  readonly document: VcdDocument;
  readonly diagnostics: readonly VcdDiagnostic[];
}

export interface VcdParseFailure {
  readonly ok: false;
  readonly diagnostics: readonly VcdDiagnostic[];
  /**
   * Present when `$enddefinitions` was reached. Contains every signal and value
   * change recovered before the failure.
   */
  readonly document?: VcdDocument;
}

export type VcdParseResult = VcdParseSuccess | VcdParseFailure;

/** Value change as stored internally, before it is bound to a signal index. */
interface VcdCoreChange {
  readonly time: number;
  readonly value: VcdValue;
}

interface VcdDocumentInit {
  readonly header: VcdHeader;
  readonly truncated: boolean;
  readonly signals: readonly VcdSignal[];
  readonly changesById: ReadonlyMap<string, readonly VcdCoreChange[]>;
  readonly times: readonly number[];
}

const EMPTY_CHANGES: readonly VcdChange[] = [];

const TIME_UNITS: readonly VcdTimeUnit[] = ["s", "ms", "us", "ns", "ps", "fs"];

const VECTOR_VALUE = /^[01xz]+$/u;
const REAL_VALUE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/u;
const DECLARED_RANGE = /^\[\d+(?::\d+)?\]$/u;
const ATTACHED_RANGE = /^(.*?)(\[\d+(?::\d+)?\])$/u;
const TIMESTAMP = /^#(\d+)$/u;

function isWhitespaceCode(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 12 || code === 13;
}

function quoteToken(token: string): string {
  const clipped = token.length > 40 ? `${token.slice(0, 40)}...` : token;
  return JSON.stringify(clipped);
}

function normalizeBlock(text: string): string {
  return text.trim().replace(/\s+/gu, " ");
}

function buildLineStarts(source: string): readonly number[] {
  const starts: number[] = [0];
  for (let index = 0; index < source.length; index += 1) {
    if (source.charCodeAt(index) === 10) starts.push(index + 1);
  }
  return starts;
}

export function resolveVcdLimits(
  options: VcdParseOptions = {},
): VcdLimits {
  const requested = options.limits ?? {};
  const resolved: VcdLimits = { ...DEFAULT_VCD_LIMITS };
  for (const key of Object.keys(DEFAULT_VCD_LIMITS) as (keyof VcdLimits)[]) {
    const value = requested[key];
    if (
      typeof value === "number"
      && Number.isSafeInteger(value)
      && value > 0
    ) {
      Object.defineProperty(resolved, key, {
        value: Math.min(DEFAULT_VCD_LIMITS[key], value),
        enumerable: true,
      });
    }
  }
  return resolved;
}

function scalarValue(character: string): VcdValue {
  const text = character.toLowerCase();
  const numeric = text === "0" ? 0 : text === "1" ? 1 : undefined;
  return numeric === undefined ? { kind: "scalar", text } : { kind: "scalar", text, numeric };
}

function vectorValue(digits: string): VcdValue {
  const numeric = digits.length <= 32 && /^[01]+$/u.test(digits)
    ? Number.parseInt(digits, 2)
    : undefined;
  return numeric === undefined ? { kind: "vector", text: digits } : { kind: "vector", text: digits, numeric };
}

/**
 * Immutable, queryable VCD document.
 *
 * Instances are created by `parseVcd`; the public constructor exists only so
 * the parse result can be assembled without exposing mutable parser state.
 */
export class VcdDocument {
  public readonly header: VcdHeader;
  public readonly truncated: boolean;
  private readonly signalList: readonly VcdSignal[];
  private readonly timeList: readonly number[];
  private readonly changesById: ReadonlyMap<string, readonly VcdCoreChange[]>;
  private readonly changesCache: (readonly VcdChange[] | undefined)[];
  private readonly signalById: ReadonlyMap<string, VcdSignal>;
  private readonly signalByName: ReadonlyMap<string, VcdSignal>;

  /** @internal Prefer `parseVcd` over constructing documents directly. */
  public constructor(init: VcdDocumentInit) {
    this.header = init.header;
    this.truncated = init.truncated;
    this.signalList = init.signals.slice();
    this.timeList = init.times;
    this.changesById = init.changesById;
    this.changesCache = new Array<readonly VcdChange[] | undefined>(
      this.signalList.length,
    ).fill(undefined);
    const byId = new Map<string, VcdSignal>();
    const byName = new Map<string, VcdSignal>();
    for (const signal of this.signalList) {
      if (!byId.has(signal.id)) byId.set(signal.id, signal);
      if (!byName.has(signal.name)) byName.set(signal.name, signal);
    }
    this.signalById = byId;
    this.signalByName = byName;
  }

  /** All declared signals in `$var` declaration order. */
  public signals(): readonly VcdSignal[] {
    return this.signalList;
  }

  /** Ascending, de-duplicated timestamps that carry value changes. */
  public times(): readonly number[] {
    return this.timeList;
  }

  /** Resolve a signal by declared identifier or full hierarchical name. */
  public findSignal(identifier: string): VcdSignal | undefined {
    return this.signalById.get(identifier) ?? this.signalByName.get(identifier);
  }

  /** Value changes for a signal, sorted by time (stable for equal times). */
  public changes(signal: VcdSignal | string): readonly VcdChange[] {
    const resolved = this.resolveSignal(signal);
    if (resolved === undefined) return EMPTY_CHANGES;
    const cached = this.changesCache[resolved.index];
    if (cached !== undefined) return cached;
    const core = this.changesById.get(resolved.id) ?? [];
    const list: VcdChange[] = core.map((change) => ({
      time: change.time,
      signalIndex: resolved.index,
      value: change.value,
    }));
    this.changesCache[resolved.index] = list;
    return list;
  }

  /** Value held by `signal` at `time`, or undefined when it has not changed yet. */
  public valueAt(signal: VcdSignal | string, time: number): VcdValue | undefined {
    const change = this.lastChangeAtOrBefore(signal, time);
    return change?.value;
  }

  /** Last value change at or before `time`, or undefined when none exists. */
  public lastChangeAtOrBefore(
    signal: VcdSignal | string,
    time: number,
  ): VcdChange | undefined {
    if (!Number.isFinite(time)) return undefined;
    const changes = this.changes(signal);
    const index = findChangeIndex(changes, time);
    return index < 0 ? undefined : changes[index];
  }

  private resolveSignal(signal: VcdSignal | string): VcdSignal | undefined {
    if (typeof signal === "string") return this.findSignal(signal);
    const canonical = signal.index >= 0 && signal.index < this.signalList.length
      ? this.signalList[signal.index]
      : undefined;
    if (
      canonical !== undefined
      && canonical.id === signal.id
      && canonical.name === signal.name
    ) {
      return canonical;
    }
    return this.signalById.get(signal.id);
  }
}

function findChangeIndex(
  changes: readonly VcdChange[],
  time: number,
): number {
  let low = 0;
  let high = changes.length - 1;
  let found = -1;
  while (low <= high) {
    const middle = low + Math.floor((high - low) / 2);
    if (changes[middle].time <= time) {
      found = middle;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return found;
}

interface VcdParserLocation {
  readonly line: number;
  readonly column: number;
}

class VcdParser {
  private readonly source: string;
  private readonly limits: VcdLimits;
  private readonly diagnostics: VcdDiagnostic[] = [];
  private readonly lineStarts: readonly number[];
  private position = 0;
  private fatal = false;
  private headerDone = false;
  private diagnosticLimitReported = false;
  private signalLimitReported = false;
  private changeLimitReported = false;
  private timeLimitReported = false;
  private decreasingTimeReported = false;
  private date: string | undefined;
  private version: string | undefined;
  private timescale: VcdTimescale | undefined;
  private readonly comments: string[] = [];
  private readonly scopeStack: string[] = [];
  private readonly signals: VcdSignal[] = [];
  private readonly signalsById = new Map<string, VcdSignal[]>();
  private readonly ignoredSignalIds = new Set<string>();
  private readonly unknownIds = new Set<string>();
  private readonly changesById = new Map<string, VcdCoreChange[]>();
  private readonly timeList: number[] = [];
  private lastRecordedTime: number | undefined;
  private previousTime = 0;
  private currentTime = 0;
  private sawTimestamp = false;
  private changeCount = 0;
  private truncated = false;

  public constructor(source: string, limits: VcdLimits) {
    this.source = source;
    this.limits = limits;
    this.lineStarts = buildLineStarts(source);
    if (source.charCodeAt(0) === 0xfeff) this.position = 1;
  }

  public parse(): VcdParseResult {
    this.parseHeader();
    if (!this.fatal && this.headerDone) this.parseData();
    if (!this.fatal && !this.headerDone) {
      this.fail(
        "missing-enddefinitions",
        "The VCD header ended before the $enddefinitions command.",
        this.source.length,
      );
    }
    if (!this.headerDone) {
      return { ok: false, diagnostics: this.diagnostics };
    }
    if (this.signals.length === 0) {
      this.diagnose(
        "empty-document",
        "info",
        "The VCD header declares no signals.",
        this.source.length,
      );
    }
    const document = this.buildDocument();
    const hasError = this.diagnostics.some(
      (diagnostic) => diagnostic.severity === "error",
    );
    if (this.fatal || hasError) {
      return { ok: false, diagnostics: this.diagnostics, document };
    }
    return { ok: true, document, diagnostics: this.diagnostics };
  }

  private parseHeader(): void {
    while (!this.fatal && !this.headerDone) {
      this.skipWhitespace();
      if (this.position >= this.source.length) return;
      const tokenStart = this.position;
      if (this.source[this.position] !== "$") {
        const token = this.readToken();
        this.diagnose(
          "unexpected-token",
          "error",
          `Unexpected token ${quoteToken(token)} before $enddefinitions.`,
          tokenStart,
        );
        continue;
      }
      const command = this.readToken();
      switch (command) {
        case "$date": {
          const text = this.readTextBlock(command);
          if (text !== undefined) this.date = text;
          break;
        }
        case "$version": {
          const text = this.readTextBlock(command);
          if (text !== undefined) this.version = text;
          break;
        }
        case "$comment": {
          const text = this.readTextBlock(command);
          if (text !== undefined && text.length > 0) this.comments.push(text);
          break;
        }
        case "$timescale": {
          const text = this.readTextBlock(command);
          if (text !== undefined) this.parseTimescale(text, tokenStart);
          break;
        }
        case "$scope":
          this.parseScope(tokenStart);
          break;
        case "$upscope":
          this.parseUpscope(tokenStart);
          break;
        case "$var":
          this.parseVar(tokenStart);
          break;
        case "$enddefinitions":
          this.finishHeader();
          break;
        case "$end":
          this.diagnose(
            "unexpected-token",
            "warning",
            "Stray $end in the VCD header was ignored.",
            tokenStart,
          );
          break;
        default:
          this.diagnose(
            "unknown-command",
            "warning",
            `Unknown VCD command ${quoteToken(command)} in the header; its body was skipped.`,
            tokenStart,
          );
          this.readTextBlock(command);
          break;
      }
    }
  }

  private finishHeader(): void {
    this.skipWhitespace();
    if (this.position < this.source.length) {
      const save = this.position;
      const next = this.readToken();
      if (next !== "$end") this.position = save;
    }
    this.headerDone = true;
  }

  private parseTimescale(text: string, offset: number): void {
    const match = /^(\d+)\s*([A-Za-z]+)$/u.exec(text);
    if (match === null) {
      this.diagnose(
        "invalid-timescale",
        "error",
        `Invalid $timescale ${quoteToken(text)}; expected a magnitude of 1, 10, or 100 followed by a time unit.`,
        offset,
      );
      return;
    }
    const magnitude = Number(match[1]);
    const unit = match[2].toLowerCase();
    const isMagnitude = magnitude === 1 || magnitude === 10 || magnitude === 100;
    const isUnit = (TIME_UNITS as readonly string[]).includes(unit);
    if (!isMagnitude || !isUnit) {
      this.diagnose(
        "invalid-timescale",
        "error",
        `Invalid $timescale ${quoteToken(text)}; expected a magnitude of 1, 10, or 100 followed by one of s, ms, us, ns, ps, fs.`,
        offset,
      );
      return;
    }
    this.timescale = {
      magnitude,
      unit: unit as VcdTimeUnit,
      text: `${String(magnitude)}${unit}`,
    };
  }

  private parseScope(offset: number): void {
    const tokens = this.readTokensUntilEnd("$scope", offset);
    if (tokens === undefined) return;
    if (tokens.length !== 2) {
      this.diagnose(
        "malformed-scope",
        "error",
        `$scope requires a scope type and a name; received ${String(tokens.length)} token(s).`,
        offset,
      );
      return;
    }
    this.scopeStack.push(tokens[1]);
  }

  private parseUpscope(offset: number): void {
    const tokens = this.readTokensUntilEnd("$upscope", offset);
    if (tokens === undefined) return;
    if (tokens.length !== 0) {
      this.diagnose(
        "malformed-scope",
        "error",
        "$upscope does not take arguments.",
        offset,
      );
    }
    if (this.scopeStack.length === 0) {
      this.diagnose(
        "scope-underflow",
        "error",
        "$upscope appears without a matching $scope.",
        offset,
      );
      return;
    }
    this.scopeStack.pop();
  }

  private parseVar(offset: number): void {
    const tokens = this.readTokensUntilEnd("$var", offset);
    if (tokens === undefined) return;
    if (tokens.length < 4 || tokens.length > 5) {
      this.diagnose(
        "malformed-var",
        "error",
        `$var requires a type, width, identifier, and reference plus an optional range; received ${String(tokens.length)} token(s).`,
        offset,
      );
      return;
    }
    const type = tokens[0];
    const width = Number(tokens[1]);
    const id = tokens[2];
    let reference = tokens[3];
    let range = tokens.length === 5 ? tokens[4] : undefined;
    if (!Number.isSafeInteger(width) || width < 1) {
      this.diagnose(
        "malformed-var",
        "error",
        `$var width ${quoteToken(tokens[1])} must be a positive integer.`,
        offset,
      );
      return;
    }
    if (range === undefined) {
      const attached = ATTACHED_RANGE.exec(reference);
      if (attached !== null) {
        reference = attached[1];
        range = attached[2];
      }
    }
    if (reference.length === 0) {
      this.diagnose(
        "malformed-var",
        "error",
        "$var reference must not be empty.",
        offset,
      );
      return;
    }
    if (range !== undefined && !DECLARED_RANGE.test(range)) {
      this.diagnose(
        "malformed-var",
        "error",
        `$var range ${quoteToken(range)} must be a bit or part select such as [7:0].`,
        offset,
      );
      return;
    }
    if (this.signals.length >= this.limits.maxSignals) {
      this.noteSignalLimit(offset);
      this.ignoredSignalIds.add(id);
      return;
    }
    const scope = this.scopeStack.slice();
    const signal: VcdSignal = {
      index: this.signals.length,
      id,
      name: [...scope, reference].join("."),
      path: [...scope, reference],
      reference,
      scope,
      width,
      type,
      ...(range === undefined ? {} : { range }),
    };
    this.signals.push(signal);
    const declarations = this.signalsById.get(id);
    if (declarations === undefined) {
      this.signalsById.set(id, [signal]);
    } else {
      declarations.push(signal);
    }
  }

  private parseData(): void {
    while (!this.fatal) {
      this.skipWhitespace();
      if (this.position >= this.source.length) return;
      const start = this.position;
      const character = this.source[this.position];
      if (character === "#") {
        this.readTimestamp();
        continue;
      }
      if (character === "$") {
        this.readDataCommand();
        continue;
      }
      const lower = character.toLowerCase();
      if (lower === "b" || lower === "r" || lower === "s") {
        this.readLiteralChange(lower, start);
        continue;
      }
      if (character === "0" || character === "1" || lower === "x" || lower === "z") {
        this.readScalarChange();
        continue;
      }
      const token = this.readToken();
      this.diagnose(
        "unexpected-token",
        "error",
        `Unexpected token ${quoteToken(token)} in the value change section.`,
        start,
      );
    }
  }

  private readDataCommand(): void {
    const start = this.position;
    const command = this.readToken();
    switch (command) {
      case "$comment":
        this.readTextBlock(command);
        return;
      case "$end":
        return;
      case "$dumpvars":
      case "$dumpall":
      case "$dumpon":
      case "$dumpoff":
        // Their bodies are ordinary value changes, parsed by the outer loop;
        // the closing $end is consumed as a stray command token.
        return;
      case "$date":
      case "$version":
      case "$timescale":
      case "$scope":
      case "$upscope":
      case "$var":
      case "$enddefinitions":
        this.diagnose(
          "unexpected-token",
          "error",
          `Command ${quoteToken(command)} is not valid after $enddefinitions.`,
          start,
        );
        this.readTextBlock(command);
        return;
      default:
        this.diagnose(
          "unknown-command",
          "warning",
          `Unknown VCD command ${quoteToken(command)}; its body was skipped.`,
          start,
        );
        this.readTextBlock(command);
        return;
    }
  }

  private readTimestamp(): void {
    const start = this.position;
    const token = this.readToken();
    const match = TIMESTAMP.exec(token);
    if (match === null) {
      this.diagnose(
        "invalid-time",
        "error",
        `Invalid timestamp ${quoteToken(token)}; expected # followed by a non-negative integer.`,
        start,
      );
      return;
    }
    const time = Number(match[1]);
    if (!Number.isSafeInteger(time)) {
      this.diagnose(
        "invalid-time",
        "error",
        `Timestamp ${quoteToken(token)} is not a safe integer.`,
        start,
      );
      return;
    }
    if (time < this.previousTime && !this.decreasingTimeReported) {
      this.decreasingTimeReported = true;
      this.diagnose(
        "time-order",
        "error",
        `Timestamp #${String(time)} is smaller than the previous timestamp #${String(this.previousTime)}.`,
        start,
      );
    }
    this.previousTime = Math.max(this.previousTime, time);
    this.currentTime = time;
    this.sawTimestamp = true;
    if (this.timeList.length >= this.limits.maxTimeSteps) {
      this.noteTimeLimit(start);
      return;
    }
    if (time !== this.lastRecordedTime) {
      this.timeList.push(time);
      this.lastRecordedTime = time;
    }
  }

  private readScalarChange(): void {
    const start = this.position;
    const character = this.source[this.position];
    this.position += 1;
    if (this.position >= this.source.length) {
      this.fail(
        "truncated-change",
        `Scalar value ${quoteToken(character)} is missing its identifier before end of input.`,
        start,
      );
      return;
    }
    if (isWhitespaceCode(this.source.charCodeAt(this.position))) {
      this.diagnose(
        "invalid-value",
        "error",
        `Scalar value ${quoteToken(character)} must be immediately followed by its identifier.`,
        start,
      );
      return;
    }
    const id = this.readToken();
    this.recordChange(id, scalarValue(character), start);
  }

  private readLiteralChange(
    prefix: "b" | "r" | "s",
    start: number,
  ): void {
    this.position += 1;
    const literal = this.readToken();
    this.skipWhitespace();
    if (this.position >= this.source.length) {
      this.fail(
        "truncated-change",
        `Value change ${quoteToken(`${prefix}${literal}`)} is missing its identifier before end of input.`,
        start,
      );
      return;
    }
    const id = this.readToken();
    if (literal.length === 0) {
      this.diagnose(
        "invalid-value",
        "error",
        `Value change for identifier ${quoteToken(id)} is missing its literal.`,
        start,
      );
      return;
    }
    if (prefix === "b") {
      const digits = literal.replaceAll("_", "").toLowerCase();
      if (!VECTOR_VALUE.test(digits)) {
        this.diagnose(
          "invalid-value",
          "error",
          `Binary value ${quoteToken(literal)} may only contain 0, 1, x, z, and underscores.`,
          start,
        );
        return;
      }
      this.recordChange(id, vectorValue(digits), start);
      return;
    }
    if (prefix === "r") {
      if (!REAL_VALUE.test(literal)) {
        this.diagnose(
          "invalid-value",
          "error",
          `Real value ${quoteToken(literal)} is not a valid decimal number.`,
          start,
        );
        return;
      }
      const numeric = Number(literal);
      if (!Number.isFinite(numeric)) {
        this.diagnose(
          "invalid-value",
          "error",
          `Real value ${quoteToken(literal)} is not finite.`,
          start,
        );
        return;
      }
      this.recordChange(id, { kind: "real", text: literal, numeric }, start);
      return;
    }
    this.diagnose(
      "unsupported-value",
      "warning",
      `String value changes (${quoteToken(`s${literal}`)}) are not supported; the change was skipped.`,
      start,
    );
  }

  private recordChange(id: string, value: VcdValue, offset: number): void {
    if (this.ignoredSignalIds.has(id)) return;
    if (!this.signalsById.has(id)) {
      if (!this.unknownIds.has(id)) {
        this.unknownIds.add(id);
        this.diagnose(
          "unknown-identifier",
          "warning",
          `Value change references undeclared identifier ${quoteToken(id)}; it was skipped.`,
          offset,
        );
      }
      return;
    }
    if (this.changeCount >= this.limits.maxChanges) {
      this.noteChangeLimit(offset);
      return;
    }
    this.recordImplicitTime(offset);
    let changes = this.changesById.get(id);
    if (changes === undefined) {
      changes = [];
      this.changesById.set(id, changes);
    }
    changes.push({ time: this.currentTime, value });
    this.changeCount += 1;
  }

  /**
   * VCD allows value changes (typically `$dumpvars` contents) before the first
   * explicit `#` timestamp; those changes happen at time 0, so the time table
   * must include 0 as well.
   */
  private recordImplicitTime(offset: number): void {
    if (this.sawTimestamp) return;
    if (this.timeList.length >= this.limits.maxTimeSteps) {
      this.noteTimeLimit(offset);
      return;
    }
    if (this.lastRecordedTime !== 0) {
      this.timeList.push(0);
      this.lastRecordedTime = 0;
    }
  }

  private noteSignalLimit(offset: number): void {
    this.truncated = true;
    if (this.signalLimitReported) return;
    this.signalLimitReported = true;
    this.diagnose(
      "signal-limit",
      "warning",
      `Signal count exceeds the limit of ${String(this.limits.maxSignals)}; additional signals were skipped.`,
      offset,
    );
  }

  private noteChangeLimit(offset: number): void {
    this.truncated = true;
    if (this.changeLimitReported) return;
    this.changeLimitReported = true;
    this.diagnose(
      "change-limit",
      "warning",
      `Value change count exceeds the limit of ${String(this.limits.maxChanges)}; additional changes were skipped.`,
      offset,
    );
  }

  private noteTimeLimit(offset: number): void {
    this.truncated = true;
    if (this.timeLimitReported) return;
    this.timeLimitReported = true;
    this.diagnose(
      "time-limit",
      "warning",
      `Timestamp count exceeds the limit of ${String(this.limits.maxTimeSteps)}; additional timestamps were skipped.`,
      offset,
    );
  }

  private readTokensUntilEnd(
    command: string,
    commandOffset: number,
  ): readonly string[] | undefined {
    const tokens: string[] = [];
    for (;;) {
      this.skipWhitespace();
      if (this.position >= this.source.length) {
        this.fail(
          "unterminated-command",
          `Command ${quoteToken(command)} is not terminated by $end before end of input.`,
          commandOffset,
        );
        return undefined;
      }
      const token = this.readToken();
      if (token === "$end") return tokens;
      tokens.push(token);
    }
  }

  private readTextBlock(command: string): string | undefined {
    const contentStart = this.position;
    for (;;) {
      this.skipWhitespace();
      if (this.position >= this.source.length) {
        this.fail(
          "unterminated-command",
          `Command ${quoteToken(command)} is not terminated by $end before end of input.`,
          this.position,
        );
        return undefined;
      }
      const tokenStart = this.position;
      const token = this.readToken();
      if (token === "$end") {
        return normalizeBlock(this.source.slice(contentStart, tokenStart));
      }
    }
  }

  private skipWhitespace(): void {
    while (
      this.position < this.source.length
      && isWhitespaceCode(this.source.charCodeAt(this.position))
    ) {
      this.position += 1;
    }
  }

  private readToken(): string {
    const start = this.position;
    while (
      this.position < this.source.length
      && !isWhitespaceCode(this.source.charCodeAt(this.position))
    ) {
      this.position += 1;
    }
    return this.source.slice(start, this.position);
  }

  private fail(
    code: VcdDiagnosticCode,
    message: string,
    offset: number,
  ): void {
    this.fatal = true;
    this.diagnose(code, "error", message, offset);
  }

  private diagnose(
    code: VcdDiagnosticCode,
    severity: VcdDiagnosticSeverity,
    message: string,
    offset: number,
  ): void {
    if (this.diagnostics.length >= this.limits.maxDiagnostics) {
      if (!this.diagnosticLimitReported) {
        this.diagnosticLimitReported = true;
        const location = this.positionAt(this.position);
        this.diagnostics.push({
          code: "diagnostic-limit",
          severity: "warning",
          message: `Diagnostic count exceeds the limit of ${String(this.limits.maxDiagnostics)}; additional diagnostics were suppressed.`,
          offset: this.position,
          line: location.line,
          column: location.column,
        });
      }
      return;
    }
    const location = this.positionAt(offset);
    this.diagnostics.push({
      code,
      severity,
      message,
      offset,
      line: location.line,
      column: location.column,
    });
  }

  private positionAt(offset: number): VcdParserLocation {
    const clamped = Math.max(0, Math.min(offset, this.source.length));
    let low = 0;
    let high = this.lineStarts.length - 1;
    while (low <= high) {
      const middle = low + Math.floor((high - low) / 2);
      if (this.lineStarts[middle] <= clamped) {
        if (
          middle === this.lineStarts.length - 1
          || this.lineStarts[middle + 1] > clamped
        ) {
          return {
            line: middle + 1,
            column: clamped - this.lineStarts[middle] + 1,
          };
        }
        low = middle + 1;
      } else {
        high = middle - 1;
      }
    }
    return { line: 1, column: clamped + 1 };
  }

  private buildDocument(): VcdDocument {
    const changes = new Map<string, readonly VcdCoreChange[]>();
    for (const [id, list] of this.changesById) {
      list.sort((left, right) => left.time - right.time);
      changes.set(id, list);
    }
    const times = Array.from(new Set(this.timeList)).sort(
      (left, right) => left - right,
    );
    const header: VcdHeader = {
      ...(this.date === undefined ? {} : { date: this.date }),
      ...(this.version === undefined ? {} : { version: this.version }),
      ...(this.timescale === undefined ? {} : { timescale: this.timescale }),
      comments: this.comments.slice(),
    };
    return new VcdDocument({
      header,
      truncated: this.truncated,
      signals: this.signals,
      changesById: changes,
      times,
    });
  }
}

export function parseVcd(
  source: string,
  options: VcdParseOptions = {},
): VcdParseResult {
  if (typeof source !== "string") {
    return {
      ok: false,
      diagnostics: [{
        code: "invalid-source",
        severity: "error",
        message: "VCD source must be a string containing VCD text.",
        offset: 0,
        line: 1,
        column: 1,
      }],
    };
  }
  const limits = resolveVcdLimits(options);
  return new VcdParser(source, limits).parse();
}
