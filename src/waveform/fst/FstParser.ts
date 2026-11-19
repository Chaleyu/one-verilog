/**
 * Pure, bounded FST (Fast Signal Trace) waveform reader.
 *
 * The module performs no VS Code, filesystem, process or clock access. It turns
 * a `Uint8Array`/`Buffer` produced by a simulator into an immutable
 * `FstDocument` that exposes signals, the time table, per-signal value changes,
 * `valueAt` lookups and `truncated`/diagnostic state.
 *
 * Format coverage (current FST block format, header block length 329):
 *
 * - Header block, including writer version/date, start/end time, timescale
 *   exponent, file type, handle/scope/var counts and float endianness.
 * - Whole-file GZip wrapper (block type 254).
 * - Geometry block (zlib-compressed or stored), used for real/vector/string
 *   widths. Reconstructed from the hierarchy when the block is missing.
 * - Hierarchy blocks: zlib+GZip header (type 4), raw LZ4 block (type 6) and
 *   double-LZ4 (type 7); scopes, up-scopes, variables, aliases and the
 *   attribute stream (comments/path names/VHDL info/enums/arrays are parsed
 *   structurally; unsupported attribute semantics are reported, not guessed).
 * - Value-change data blocks: standard (type 1), dynamic alias (type 5) and
 *   dynamic alias 2 (type 8), with zlib, LZ4 or FastLZ packed signal records.
 * - Time tables (zlib or stored) and the initial-value frame of the first
 *   section, scalar / 2-state and 4-state vector / real / variable-length
 *   string values, hierarchy aliases and duplicate-time merging rules.
 *
 * Explicitly unsupported (reported as structured diagnostics, never silently
 * treated as success):
 *
 * - unknown/newer block types;
 * - unknown hierarchy entry types (their byte layout cannot be guessed);
 * - zlib preset dictionaries and non-zero gzip flags;
 * - headers whose fixed block length is not the standard 329 bytes.
 *
 * CRC/Adler checksums are not verified: FST declares every uncompressed length
 * and the decoder enforces it, which is the stronger bound for a reader.
 *
 * Attribution: the FST block format was implemented from GTKWave's public
 * "block format" documentation and from the BSD-3-Clause `fst-reader` 0.17.1
 * crate (Copyright 2023 The Regents of the University of California,
 * Copyright 2024 Cornell University, https://github.com/ekiwi/fst-reader),
 * which was used as the algorithm/semantics reference. All code in this file
 * and its sibling modules is an original TypeScript implementation; no GPL
 * GTKWave code was copied. The parser/serializer safety model (bounded reads,
 * explicit limits, structured diagnostics) follows this repository's existing
 * VCD parser.
 */

import { FstFastLzError, decompressFastLzBlock } from "./FstFastLz";
import { FstInflateError, inflateRaw, inflateZlib } from "./FstInflate";
import { FstLz4Error, decompressLz4Block } from "./FstLz4";

export type FstDiagnosticSeverity = "error" | "warning" | "info";

export type FstDiagnosticCode =
  | "empty-input"
  | "invalid-magic"
  | "unsupported-header"
  | "unsupported-file-type"
  | "not-finished-compressing"
  | "missing-header"
  | "missing-geometry"
  | "geometry-reconstructed"
  | "missing-hierarchy"
  | "unsupported-hierarchy"
  | "unsupported-hierarchy-attribute"
  | "unknown-block-type"
  | "malformed-block"
  | "truncated"
  | "invalid-variant"
  | "unsupported-compression"
  | "inflate-failure"
  | "lz4-failure"
  | "fastlz-failure"
  | "invalid-value"
  | "signal-limit"
  | "change-limit"
  | "time-limit"
  | "data-limit"
  | "section-limit"
  | "diagnostic-limit";

export interface FstDiagnostic {
  readonly code: FstDiagnosticCode;
  readonly severity: FstDiagnosticSeverity;
  readonly message: string;
  /** Byte offset inside the parsed buffer; `-1` when the offset is unknown. */
  readonly offset: number;
  /** Which buffer `offset` refers to. */
  readonly context: "file" | "gzip-wrapper";
}

export const DEFAULT_FST_LIMITS = {
  maxSignals: 65_536,
  maxChanges: 2_000_000,
  maxTimeSteps: 2_000_000,
  maxSections: 4_096,
  maxDiagnostics: 200,
  maxDecompressedBytes: 512 * 1024 * 1024,
} as const;

export interface FstLimits {
  readonly maxSignals: number;
  readonly maxChanges: number;
  readonly maxTimeSteps: number;
  readonly maxSections: number;
  readonly maxDiagnostics: number;
  readonly maxDecompressedBytes: number;
}

/**
 * Host-provided decompressor. The parser ships with a pure TypeScript
 * implementation of zlib, LZ4 and FastLZ, so this hook is optional. It exists
 * so a host can substitute the platform zlib (for example Node's `node:zlib`)
 * without making the pure core depend on it. All methods must enforce
 * `maxOutputBytes` and must return exactly `expectedLength` bytes.
 */
export interface FstDecompressor {
  inflateZlib?(data: Uint8Array, expectedLength: number, maxOutputBytes: number): Uint8Array;
  inflateRaw?(data: Uint8Array, expectedLength: number, maxOutputBytes: number): Uint8Array;
  lz4Block?(data: Uint8Array, expectedLength: number, maxOutputBytes: number): Uint8Array;
  fastLzBlock?(data: Uint8Array, expectedLength: number, maxOutputBytes: number): Uint8Array;
}

export interface FstParseOptions {
  /** A smaller caller limit may reduce a default bound; larger values are ignored. */
  readonly limits?: Partial<FstLimits>;
  readonly decompressor?: FstDecompressor;
}

export type FstFileType = "verilog" | "vhdl" | "verilog-vhdl" | "unknown";

export interface FstHeader {
  /** Time of the first sample, in timescale units. */
  readonly startTime: number;
  /** Time of the last sample, in timescale units. */
  readonly endTime: number;
  /** Writer version string, for example `"Icarus Verilog"`. */
  readonly version: string;
  /** Writer timestamp string, for example `"Thu Jul 22 22:29:56 2021"`. */
  readonly date: string;
  /** Timescale is `10 ^ timescaleExponent` seconds. */
  readonly timescaleExponent: number;
  /** Canonical timescale text such as `"1ps"`, or `"10^-7 s"`. */
  readonly timescaleText: string;
  readonly fileType: FstFileType;
  readonly memoryUsedByWriter: number;
  readonly scopeCount: number;
  readonly varCount: number;
  /** Highest FST signal handle; the number of unique value-change lanes. */
  readonly maxHandle: number;
  readonly vcSectionCount: number;
  readonly timeZero: number;
  readonly doubleEndian: "little" | "big";
  /** True when the whole file was wrapped in the FST gzip wrapper block. */
  readonly gzipWrapped: boolean;
}

export type FstSignalKind = "scalar" | "vector" | "real" | "string";

export interface FstSignal {
  /** Declaration order index across the whole hierarchy. */
  readonly index: number;
  /** One-based FST signal handle. Aliases share their target's handle. */
  readonly handle: number;
  /** Full hierarchical name, scopes joined with `.`. */
  readonly name: string;
  /** Hierarchical segments: scope names followed by the declared reference. */
  readonly path: readonly string[];
  readonly reference: string;
  readonly scope: readonly string[];
  readonly width: number;
  /** Declared variable type token, for example `"wire"`, `"reg"` or `"real"`. */
  readonly type: string;
  readonly kind: FstSignalKind;
  /** Bit or part select attached to the FST variable name, for example `[7:0]`. */
  readonly range?: string;
  /** True when this declaration aliases an earlier handle. */
  readonly isAlias: boolean;
}

export type FstValueKind = "scalar" | "vector" | "real" | "string";

export interface FstValue {
  readonly kind: FstValueKind;
  /**
   * Normalized text: `"0" | "1" | "x" | "z"` for scalars, lower-case binary
   * digits for vectors, the decimal text for reals and the lossless Latin-1
   * text for strings (FST stores raw bytes).
   */
  readonly text: string;
  /** Numeric value when fully known: scalar 0/1 and vectors of up to 32 bits. */
  readonly numeric?: number;
}

export interface FstChange {
  readonly time: number;
  /** Index into `signals()`. Aliases report their own declaration index. */
  readonly signalIndex: number;
  readonly value: FstValue;
}

export interface FstParseSuccess {
  readonly ok: true;
  readonly document: FstDocument;
  readonly diagnostics: readonly FstDiagnostic[];
}

export interface FstParseFailure {
  readonly ok: false;
  readonly diagnostics: readonly FstDiagnostic[];
  /** Present when the header and hierarchy were recovered before the failure. */
  readonly document?: FstDocument;
}

export type FstParseResult = FstParseSuccess | FstParseFailure;

/** Value change stored by handle, before it is bound to a declaration index. */
interface FstCoreChange {
  readonly time: number;
  readonly value: FstValue;
}

interface FstDocumentInit {
  readonly header: FstHeader;
  readonly truncated: boolean;
  readonly signals: readonly FstSignal[];
  readonly times: readonly number[];
  readonly changesByHandle: ReadonlyMap<number, readonly FstCoreChange[]>;
}

const EMPTY_CHANGES: readonly FstChange[] = [];

const TIMESCALE_UNITS: Readonly<Record<number, string>> = {
  [-3]: "ms",
  [-6]: "us",
  [-9]: "ns",
  [-12]: "ps",
  [-15]: "fs",
};

/** Canonical text for a `10^exponent` seconds timescale. */
export function formatFstTimescale(exponent: number): string {
  if (!Number.isInteger(exponent) || exponent < -128 || exponent > 127) return "unknown";
  if (exponent === 0) return "1s";
  if (exponent > 0) return `10^${String(exponent)} s`;
  const unit = TIMESCALE_UNITS[exponent];
  if (unit !== undefined) return `1${unit}`;
  return `10^${String(exponent)} s`;
}

export function resolveFstLimits(options: FstParseOptions = {}): FstLimits {
  const requested = options.limits ?? {};
  const resolved: FstLimits = { ...DEFAULT_FST_LIMITS };
  for (const key of Object.keys(DEFAULT_FST_LIMITS) as (keyof FstLimits)[]) {
    const value = requested[key];
    if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) {
      Object.defineProperty(resolved, key, {
        value: Math.min(DEFAULT_FST_LIMITS[key], value),
        enumerable: true,
      });
    }
  }
  return resolved;
}

function findChangeIndex(changes: readonly FstChange[], time: number): number {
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

/**
 * Immutable, queryable FST document.
 *
 * Instances are created by `parseFst`; the public constructor exists only so
 * the parse result can be assembled without exposing mutable parser state.
 */
export class FstDocument {
  public readonly header: FstHeader;
  public readonly truncated: boolean;
  private readonly signalList: readonly FstSignal[];
  private readonly timeList: readonly number[];
  private readonly changesByHandle: ReadonlyMap<number, readonly FstCoreChange[]>;
  private readonly changesCache: (readonly FstChange[] | undefined)[];
  private readonly signalByName: ReadonlyMap<string, FstSignal>;

  /** @internal Prefer `parseFst` over constructing documents directly. */
  public constructor(init: FstDocumentInit) {
    this.header = init.header;
    this.truncated = init.truncated;
    this.signalList = init.signals.slice();
    this.timeList = init.times;
    this.changesByHandle = init.changesByHandle;
    this.changesCache = new Array<readonly FstChange[] | undefined>(
      this.signalList.length,
    ).fill(undefined);
    const byName = new Map<string, FstSignal>();
    for (const signal of this.signalList) {
      if (!byName.has(signal.name)) byName.set(signal.name, signal);
    }
    this.signalByName = byName;
  }

  /** All declared signals in hierarchy declaration order (aliases included). */
  public signals(): readonly FstSignal[] {
    return this.signalList;
  }

  /** Ascending, de-duplicated sample times recorded by the file. */
  public times(): readonly number[] {
    return this.timeList;
  }

  /** Resolve a signal by its full hierarchical name. */
  public findSignal(name: string): FstSignal | undefined {
    return this.signalByName.get(name);
  }

  /** Value changes for a signal (or an alias), sorted by time. */
  public changes(signal: FstSignal | string): readonly FstChange[] {
    const resolved = this.resolveSignal(signal);
    if (resolved === undefined) return EMPTY_CHANGES;
    const cached = this.changesCache[resolved.index];
    if (cached !== undefined) return cached;
    const core = this.changesByHandle.get(resolved.handle) ?? [];
    const list: FstChange[] = core.map((change) => ({
      time: change.time,
      signalIndex: resolved.index,
      value: change.value,
    }));
    this.changesCache[resolved.index] = list;
    return list;
  }

  /** Value held by `signal` at `time`, or undefined when it has not changed yet. */
  public valueAt(signal: FstSignal | string, time: number): FstValue | undefined {
    return this.lastChangeAtOrBefore(signal, time)?.value;
  }

  /** Last value change at or before `time`, or undefined when none exists. */
  public lastChangeAtOrBefore(
    signal: FstSignal | string,
    time: number,
  ): FstChange | undefined {
    if (!Number.isFinite(time)) return undefined;
    const changes = this.changes(signal);
    const index = findChangeIndex(changes, time);
    return index < 0 ? undefined : changes[index];
  }

  private resolveSignal(signal: FstSignal | string): FstSignal | undefined {
    if (typeof signal === "string") return this.findSignal(signal);
    if (signal.index >= 0 && signal.index < this.signalList.length) {
      const canonical = this.signalList[signal.index];
      if (canonical.handle === signal.handle && canonical.name === signal.name) return canonical;
    }
    return this.signalByName.get(signal.name);
  }
}

interface FstReadErrorDetails {
  readonly code: "truncated" | "malformed-block" | "invalid-variant";
  readonly message: string;
  readonly offset: number;
}

class FstReadError extends Error {
  public readonly code: FstReadErrorDetails["code"];
  public readonly offset: number;

  public constructor(code: FstReadErrorDetails["code"], message: string, offset: number) {
    super(message);
    this.name = "FstReadError";
    this.code = code;
    this.offset = offset;
  }
}

function asFstReadError(error: unknown, fallbackOffset: number): FstReadError {
  if (error instanceof FstReadError) return error;
  if (error instanceof FstInflateError) {
    return new FstReadError(
      error.code === "inflate-truncated" ? "truncated" : "malformed-block",
      `inflate failed: ${error.message}`,
      fallbackOffset + error.offset,
    );
  }
  if (error instanceof FstLz4Error) {
    return new FstReadError(
      error.code === "lz4-truncated" ? "truncated" : "malformed-block",
      `LZ4 decompression failed: ${error.message}`,
      fallbackOffset + error.offset,
    );
  }
  if (error instanceof FstFastLzError) {
    return new FstReadError(
      error.code === "fastlz-truncated" ? "truncated" : "malformed-block",
      `FastLZ decompression failed: ${error.message}`,
      fallbackOffset + error.offset,
    );
  }
  if (error instanceof Error) {
    return new FstReadError("malformed-block", error.message, fallbackOffset);
  }
  return new FstReadError("malformed-block", "unknown read failure", fallbackOffset);
}

/** Bounds-checked big-endian reader over a byte slice. */
class ByteReader {
  private readonly data: Uint8Array;
  private readonly baseOffset: number;
  private position = 0;

  public constructor(data: Uint8Array, baseOffset = 0) {
    this.data = data;
    this.baseOffset = baseOffset;
  }

  public get offset(): number {
    return this.baseOffset + this.position;
  }

  public get remaining(): number {
    return this.data.length - this.position;
  }

  private ensure(count: number): void {
    if (count < 0 || this.position + count > this.data.length) {
      throw new FstReadError(
        "truncated",
        `Unexpected end of data (needed ${String(count)} more byte(s)).`,
        this.offset,
      );
    }
  }

  public u8(): number {
    this.ensure(1);
    const value = this.data[this.position];
    this.position += 1;
    return value;
  }

  public bytes(count: number): Uint8Array {
    this.ensure(count);
    const value = this.data.subarray(this.position, this.position + count);
    this.position += count;
    return value;
  }

  public u64(): number {
    this.ensure(8);
    const view = new DataView(
      this.data.buffer,
      this.data.byteOffset + this.position,
      8,
    );
    const high = view.getUint32(0, false);
    const low = view.getUint32(4, false);
    const value = high * 0x100000000 + low;
    this.position += 8;
    if (!Number.isSafeInteger(value)) {
      throw new FstReadError(
        "malformed-block",
        "A 64-bit FST field exceeds the JavaScript safe integer range.",
        this.offset - 8,
      );
    }
    return value;
  }

  public i8(): number {
    const value = this.u8();
    return value >= 0x80 ? value - 0x100 : value;
  }

  public variantU32(): number {
    return this.variantU64(5, 32);
  }

  public variantU64(maxBytes = 10, bits = 64): number {
    let result = 0;
    let factor = 1;
    for (let index = 0; index < maxBytes; index += 1) {
      const byte = this.u8();
      result += (byte & 0x7f) * factor;
      if ((byte & 0x80) === 0) {
        if (!Number.isSafeInteger(result) || result >= 2 ** bits) {
          throw new FstReadError("invalid-variant", "LEB128 value is out of range.", this.offset);
        }
        return result;
      }
      factor *= 0x80;
    }
    throw new FstReadError(
      "invalid-variant",
      `LEB128 integer is longer than ${String(maxBytes)} bytes.`,
      this.offset,
    );
  }

  /** Signed LEB128 (used by the dynamic-alias-2 offset chain). */
  public variantI64(): number {
    let result = 0;
    let factor = 1;
    for (let index = 0; index < 10; index += 1) {
      const byte = this.u8();
      result += (byte & 0x7f) * factor;
      factor *= 0x80;
      if ((byte & 0x80) === 0) {
        if ((byte & 0x40) !== 0 && factor <= 2 ** 63) result -= factor;
        if (!Number.isSafeInteger(result)) {
          throw new FstReadError("invalid-variant", "Signed LEB128 value is out of range.", this.offset);
        }
        return result;
      }
    }
    throw new FstReadError("invalid-variant", "Signed LEB128 integer is too long.", this.offset);
  }

  public cString(maxLength: number): string {
    const start = this.position;
    const limit = Math.min(this.data.length, start + maxLength);
    let end = start;
    while (end < limit && this.data[end] !== 0) end += 1;
    if (end >= limit) {
      throw new FstReadError(
        "malformed-block",
        `Null-terminated string exceeds the ${String(maxLength)} byte limit.`,
        this.offset,
      );
    }
    const value = latin1(this.data.subarray(start, end));
    this.position = end + 1;
    return value;
  }

  public f64(endian: "little" | "big"): number {
    const raw = this.bytes(8);
    const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    return endian === "little" ? view.getFloat64(0, true) : view.getFloat64(0, false);
  }
}

/** Lossless one-byte-per-character decoding (FST stores raw bytes). */
function latin1(bytes: Uint8Array): string {
  let text = "";
  const chunk = 4096;
  for (let start = 0; start < bytes.length; start += chunk) {
    text += String.fromCharCode(...bytes.subarray(start, Math.min(start + chunk, bytes.length)));
  }
  return text;
}

const VAR_TYPE_NAMES: readonly string[] = [
  "event",
  "integer",
  "parameter",
  "real",
  "real_parameter",
  "reg",
  "supply0",
  "supply1",
  "time",
  "tri",
  "triand",
  "trior",
  "trireg",
  "tri0",
  "tri1",
  "wand",
  "wire",
  "wor",
  "port",
  "sparsearray",
  "realtime",
  "generic_string",
  "bit",
  "logic",
  "int",
  "shortint",
  "longint",
  "byte",
  "enum",
  "shortreal",
];

const REAL_VAR_TYPES: ReadonlySet<number> = new Set([3, 4, 20, 29]);
const STRING_VAR_TYPE = 21;

const BLOCK_HEADER = 0;
const BLOCK_VC_DATA = 1;
const BLOCK_BLACKOUT = 2;
const BLOCK_GEOMETRY = 3;
const BLOCK_HIERARCHY_ZLIB = 4;
const BLOCK_VC_DATA_DYNAMIC_ALIAS = 5;
const BLOCK_HIERARCHY_LZ4 = 6;
const BLOCK_HIERARCHY_LZ4_DUO = 7;
const BLOCK_VC_DATA_DYNAMIC_ALIAS2 = 8;
const BLOCK_GZIP_WRAPPER = 254;
const BLOCK_SKIP = 255;

const HIERARCHY_SCOPE = 254;
const HIERARCHY_UP_SCOPE = 255;
const HIERARCHY_ATTRIBUTE_BEGIN = 252;
const HIERARCHY_ATTRIBUTE_END = 253;
const HIERARCHY_MAX_VAR_TYPE = 29;
const HIERARCHY_NAME_MAX_SIZE = 65_536;
const HIERARCHY_ATTRIBUTE_MAX_SIZE = 65_536 + 4_096;

const HEADER_LENGTH = 329;
const DOUBLE_ENDIAN_TEST = Math.E;

const ATTRIBUTE_MISC = 0;
const ATTRIBUTE_ARRAY = 1;
const ATTRIBUTE_ENUM = 2;
const ATTRIBUTE_PACK = 3;

const MISC_COMMENT = 0;
const MISC_ENV_VAR = 1;
const MISC_SOURCE_STEM = 4;
const MISC_SOURCE_INSTANTIATION_STEM = 5;
const MISC_VALUE_LIST = 6;
const MISC_UNKNOWN = 8;

const RCV_STR = "xzhuwl-?";
const SCALAR_MAP: Readonly<Record<string, string>> = {
  x: "x",
  z: "z",
  h: "1",
  l: "0",
  u: "x",
  w: "x",
  "-": "x",
  "?": "x",
};

type GeometryKind = "bits" | "real" | "string";

interface GeometryEntry {
  readonly kind: GeometryKind;
  /** Number of bits for `"bits"`; 64 for `"real"`; 0 for `"string"`. */
  readonly bits: number;
}

interface HierarchyBlock {
  /** Offset of the 8-byte section length field inside the file buffer. */
  readonly offset: number;
  readonly compression: "zlib" | "lz4" | "lz4-duo";
}

interface DataSection {
  /** Offset of the 8-byte section length field inside the file buffer. */
  readonly offset: number;
  readonly sectionLength: number;
  readonly startTime: number;
  readonly endTime: number;
  readonly kind: 1 | 5 | 8;
}

interface ParsedVar {
  readonly typeCode: number;
  readonly length: number;
  readonly handle: number;
  readonly isAlias: boolean;
  /** Declared FST variable name (may include an attached range). */
  readonly name: string;
  readonly scope: readonly string[];
}

interface OffsetLocation {
  readonly type: "none" | "alias" | "offset";
  readonly target: number;
  readonly offset: number;
  readonly length: number;
}

interface PackedSignalState {
  readonly data: Uint8Array;
  head: number;
  remaining: number;
}

interface ParsedTimeTable {
  readonly times: readonly number[];
  readonly timeSectionLength: number;
}

interface ValueDecodeResult {
  readonly value: FstValue;
  readonly totalBytes: number;
}

const DEFAULT_DECOMPRESSOR: Required<FstDecompressor> = {
  inflateZlib(data, expectedLength, maxOutputBytes) {
    return inflateZlib(data, expectedLength, maxOutputBytes).bytes;
  },
  inflateRaw(data, expectedLength, maxOutputBytes) {
    return inflateRaw(data, expectedLength, maxOutputBytes).bytes;
  },
  lz4Block(data, expectedLength, maxOutputBytes) {
    return decompressLz4Block(data, expectedLength, maxOutputBytes);
  },
  fastLzBlock(data, expectedLength, maxOutputBytes) {
    return decompressFastLzBlock(data, expectedLength, maxOutputBytes);
  },
};

class FstParser {
  private readonly source: Uint8Array;
  private readonly limits: FstLimits;
  private readonly decompressor: Required<FstDecompressor>;
  private readonly diagnostics: FstDiagnostic[] = [];
  private readonly context: "file" | "gzip-wrapper";
  private data: Uint8Array;
  private gzipWrapped = false;
  private header: FstHeader | undefined;
  private geometry: GeometryEntry[] | undefined;
  private hierarchyBlock: HierarchyBlock | undefined;
  private readonly sections: DataSection[] = [];
  private readonly commentTexts: string[] = [];
  private truncated = false;
  private diagnosticLimitReported = false;
  private signalLimitReported = false;
  private changeLimitReported = false;
  private timeLimitReported = false;
  private dataLimitReported = false;
  private sectionLimitReported = false;

  public constructor(source: Uint8Array, options: FstParseOptions) {
    this.source = source;
    this.data = source;
    this.limits = resolveFstLimits(options);
    const injected = options.decompressor ?? {};
    this.decompressor = {
      inflateZlib: injected.inflateZlib ?? DEFAULT_DECOMPRESSOR.inflateZlib,
      inflateRaw: injected.inflateRaw ?? DEFAULT_DECOMPRESSOR.inflateRaw,
      lz4Block: injected.lz4Block ?? DEFAULT_DECOMPRESSOR.lz4Block,
      fastLzBlock: injected.fastLzBlock ?? DEFAULT_DECOMPRESSOR.fastLzBlock,
    };
    this.context = "file";
  }

  public parse(): FstParseResult {
    if (this.source.length === 0) {
      this.diagnose("empty-input", "error", "The FST buffer is empty.", 0);
      return this.finish(undefined);
    }
    if (this.source[0] !== BLOCK_HEADER && this.source[0] !== BLOCK_GZIP_WRAPPER) {
      this.diagnose(
        "invalid-magic",
        "error",
        `The buffer does not start with an FST header or gzip-wrapper block (first byte 0x${this.source[0].toString(16)}).`,
        0,
      );
      return this.finish(undefined);
    }
    if (this.source[0] === BLOCK_GZIP_WRAPPER) {
      if (!this.unwrapGzipWrapper()) return this.finish(undefined);
    }
    this.scanBlocks();
    if (this.header === undefined) {
      if (!this.diagnostics.some((diagnostic) => diagnostic.severity === "error")) {
        this.diagnose("missing-header", "error", "The FST file contains no header block.", 0);
      }
      return this.finish(undefined);
    }
    const vars = this.parseHierarchy();
    if (vars === undefined) {
      if (!this.hasError("missing-hierarchy")) {
        this.diagnose(
          "missing-hierarchy",
          "error",
          "The FST file contains no readable hierarchy block; signals cannot be named.",
          this.data.length,
        );
      }
      return this.finish(undefined);
    }
    const signals = this.buildSignals(vars);
    const document = this.buildDocument(signals);
    return this.finish(document);
  }

  private finish(document: FstDocument | undefined): FstParseResult {
    if (document === undefined) {
      if (!this.diagnostics.some((diagnostic) => diagnostic.severity === "error")) {
        this.diagnose("malformed-block", "error", "The FST document could not be assembled.", 0);
      }
      return { ok: false, diagnostics: this.diagnostics };
    }
    const hasError = this.diagnostics.some((diagnostic) => diagnostic.severity === "error");
    if (hasError) return { ok: false, diagnostics: this.diagnostics, document };
    return { ok: true, document, diagnostics: this.diagnostics };
  }

  private hasError(code: FstDiagnosticCode): boolean {
    return this.diagnostics.some(
      (diagnostic) => diagnostic.code === code && diagnostic.severity === "error",
    );
  }

  private diagnose(
    code: FstDiagnosticCode,
    severity: FstDiagnosticSeverity,
    message: string,
    offset: number,
  ): void {
    if (this.diagnostics.length >= this.limits.maxDiagnostics) {
      if (!this.diagnosticLimitReported) {
        this.diagnosticLimitReported = true;
        this.diagnostics.push({
          code: "diagnostic-limit",
          severity: "warning",
          message: `Diagnostics were capped at ${String(this.limits.maxDiagnostics)} entries.`,
          offset: Math.max(0, offset),
          context: this.context,
        });
      }
      return;
    }
    this.diagnostics.push({
      code,
      severity,
      message,
      offset: Math.max(0, offset),
      context: this.context,
    });
  }

  private reportReadError(error: unknown, fallbackOffset: number): void {
    if (error instanceof FstInflateError) {
      this.diagnose(
        "inflate-failure",
        "error",
        `Compressed data could not be inflated: ${error.message}`,
        fallbackOffset + error.offset,
      );
      return;
    }
    if (error instanceof FstLz4Error) {
      this.diagnose(
        "lz4-failure",
        "error",
        `LZ4 data could not be decompressed: ${error.message}`,
        fallbackOffset + error.offset,
      );
      return;
    }
    if (error instanceof FstFastLzError) {
      this.diagnose(
        "fastlz-failure",
        "error",
        `FastLZ data could not be decompressed: ${error.message}`,
        fallbackOffset + error.offset,
      );
      return;
    }
    const detail = asFstReadError(error, fallbackOffset);
    const code: FstDiagnosticCode =
      detail.code === "truncated"
        ? "truncated"
        : detail.code === "invalid-variant"
          ? "invalid-variant"
          : "malformed-block";
    this.diagnose(code, "error", detail.message, detail.offset);
  }

  private flagTruncated(
    code: FstDiagnosticCode,
    message: string,
    offset: number,
    reported: "signal" | "change" | "time" | "data" | "section",
  ): void {
    this.truncated = true;
    if (reported === "signal" && this.signalLimitReported) return;
    if (reported === "change" && this.changeLimitReported) return;
    if (reported === "time" && this.timeLimitReported) return;
    if (reported === "data" && this.dataLimitReported) return;
    if (reported === "section" && this.sectionLimitReported) return;
    if (reported === "signal") this.signalLimitReported = true;
    if (reported === "change") this.changeLimitReported = true;
    if (reported === "time") this.timeLimitReported = true;
    if (reported === "data") this.dataLimitReported = true;
    if (reported === "section") this.sectionLimitReported = true;
    this.diagnose(code, "warning", message, offset);
  }

  private readU64At(offset: number): number {
    const reader = new ByteReader(this.data.subarray(offset, offset + 8), offset);
    return reader.u64();
  }

  private unwrapGzipWrapper(): boolean {
    const reader = new ByteReader(this.data.subarray(0, Math.min(this.data.length, 17)), 0);
    reader.u8(); // block type
    let sectionLength: number;
    let uncompressedLength: number;
    try {
      sectionLength = reader.u64();
      uncompressedLength = reader.u64();
    } catch (error) {
      this.reportReadError(error, 1);
      return false;
    }
    if (sectionLength === 0) {
      this.diagnose(
        "not-finished-compressing",
        "error",
        "The FST file is still being written: its gzip wrapper is not finished.",
        1,
      );
      return false;
    }
    if (uncompressedLength > this.limits.maxDecompressedBytes) {
      this.flagTruncated(
        "data-limit",
        `The gzip wrapper declares ${String(uncompressedLength)} uncompressed bytes, above the configured cap.`,
        9,
        "data",
      );
      return false;
    }
    const payload = this.data.subarray(17);
    if (payload.length < 10) {
      this.diagnose("truncated", "error", "The gzip wrapper header is truncated.", 17);
      return false;
    }
    if (payload[0] !== 0x1f || payload[1] !== 0x8b) {
      this.diagnose(
        "unsupported-compression",
        "error",
        "The gzip wrapper does not start with the gzip magic bytes 0x1f 0x8b.",
        17,
      );
      return false;
    }
    if (payload[2] !== 8) {
      this.diagnose(
        "unsupported-compression",
        "error",
        `The gzip wrapper uses unsupported compression method ${String(payload[2])}.`,
        19,
      );
      return false;
    }
    if (payload[3] !== 0) {
      this.diagnose(
        "unsupported-compression",
        "error",
        `The gzip wrapper uses unsupported header flags 0x${payload[3].toString(16)}.`,
        20,
      );
      return false;
    }
    try {
      const inflated = this.decompressor.inflateRaw(
        payload.subarray(10),
        uncompressedLength,
        this.limits.maxDecompressedBytes,
      );
      if (inflated.length !== uncompressedLength) {
        throw new Error(
          `gzip wrapper inflated ${String(inflated.length)} bytes instead of ${String(uncompressedLength)}.`,
        );
      }
      this.data = inflated;
      this.gzipWrapped = true;
      return true;
    } catch (error) {
      const detail = asFstReadError(error, 27);
      this.diagnose("inflate-failure", "error", `gzip wrapper inflate failed: ${detail.message}`, 27);
      return false;
    }
  }

  private scanBlocks(): void {
    let position = 0;
    let previousTime = -1;
    while (position < this.data.length) {
      if (position + 9 > this.data.length) {
        this.diagnose(
          "truncated",
          "error",
          "The last FST block header is truncated.",
          position,
        );
        return;
      }
      const blockType = this.data[position];
      let sectionLength: number;
      try {
        sectionLength = this.readU64At(position + 1);
      } catch (error) {
        this.reportReadError(error, position);
        return;
      }
      const end = position + 1 + sectionLength;
      if (!Number.isSafeInteger(end) || end > this.data.length) {
        this.diagnose(
          "truncated",
          "error",
          `The block at offset ${String(position)} declares ${String(sectionLength)} bytes but the file ends at ${String(this.data.length)}.`,
          position,
        );
        return;
      }
      if (sectionLength === 0 && blockType === BLOCK_SKIP) return;

      switch (blockType) {
        case BLOCK_HEADER: {
          if (sectionLength !== HEADER_LENGTH) {
            this.diagnose(
              "unsupported-header",
              "error",
              `Unsupported FST header block length ${String(sectionLength)} (expected ${String(HEADER_LENGTH)}).`,
              position,
            );
            return;
          }
          try {
            this.header = this.readHeader(position);
          } catch (error) {
            this.reportReadError(error, position);
            return;
          }
          break;
        }
        case BLOCK_VC_DATA:
        case BLOCK_VC_DATA_DYNAMIC_ALIAS:
        case BLOCK_VC_DATA_DYNAMIC_ALIAS2: {
          if (this.sections.length >= this.limits.maxSections) {
            this.flagTruncated(
              "section-limit",
              `Value-change sections were capped at ${String(this.limits.maxSections)}.`,
              position,
              "section",
            );
            return;
          }
          try {
            const reader = new ByteReader(this.data.subarray(position + 1, end), position + 1);
            reader.u64(); // section length
            const startTime = reader.u64();
            const endTime = reader.u64();
            reader.u64(); // memory required for traversal
            if (startTime > endTime) {
              this.diagnose(
                "malformed-block",
                "warning",
                `Value-change section at offset ${String(position)} has start time ${String(startTime)} after end time ${String(endTime)}.`,
                position,
              );
            }
            if (previousTime >= 0 && startTime < previousTime) {
              this.diagnose(
                "malformed-block",
                "warning",
                "Value-change sections are not in ascending time order; value decoding may be incomplete.",
                position,
              );
            }
            previousTime = endTime;
            this.sections.push({
              offset: position + 1,
              sectionLength,
              startTime,
              endTime,
              kind: blockType as 1 | 5 | 8,
            });
          } catch (error) {
            this.reportReadError(error, position);
            return;
          }
          break;
        }
        case BLOCK_GEOMETRY: {
          try {
            this.geometry = this.readGeometry(position, sectionLength);
          } catch (error) {
            this.reportReadError(error, position);
          }
          break;
        }
        case BLOCK_HIERARCHY_ZLIB:
        case BLOCK_HIERARCHY_LZ4:
        case BLOCK_HIERARCHY_LZ4_DUO: {
          if (this.hierarchyBlock !== undefined) {
            this.diagnose(
              "malformed-block",
              "warning",
              "A second hierarchy block was ignored.",
              position,
            );
            break;
          }
          this.hierarchyBlock = {
            offset: position + 1,
            compression:
              blockType === BLOCK_HIERARCHY_ZLIB
                ? "zlib"
                : blockType === BLOCK_HIERARCHY_LZ4
                  ? "lz4"
                  : "lz4-duo",
          };
          break;
        }
        case BLOCK_BLACKOUT: {
          try {
            this.skipBlackout(position, end);
          } catch (error) {
            this.reportReadError(error, position);
          }
          break;
        }
        case BLOCK_GZIP_WRAPPER: {
          this.diagnose(
            "malformed-block",
            "error",
            "A gzip wrapper block may only appear at the start of an FST file.",
            position,
          );
          return;
        }
        case BLOCK_SKIP: {
          break;
        }
        default: {
          this.diagnose(
            "unknown-block-type",
            "error",
            `Unknown FST block type ${String(blockType)} at offset ${String(position)}.`,
            position,
          );
          return;
        }
      }
      position = end;
    }
  }

  private skipBlackout(position: number, end: number): void {
    const reader = new ByteReader(this.data.subarray(position + 1, end), position + 1);
    reader.u64();
    const count = reader.variantU32();
    for (let index = 0; index < count; index += 1) {
      reader.u8();
      reader.variantU64();
    }
    if (reader.remaining !== 0) {
      this.diagnose(
        "malformed-block",
        "warning",
        `The blackout block at offset ${String(position)} has ${String(reader.remaining)} trailing byte(s).`,
        position,
      );
    }
  }

  private readHeader(position: number): FstHeader {
    const reader = new ByteReader(this.data.subarray(position + 1, position + 1 + HEADER_LENGTH), position + 1);
    reader.u64(); // section length
    const startTime = reader.u64();
    const endTime = reader.u64();
    const endian = this.detectDoubleEndian(reader);
    const memoryUsedByWriter = reader.u64();
    const scopeCount = reader.u64();
    const varCount = reader.u64();
    const maxHandle = reader.u64();
    const vcSectionCount = reader.u64();
    const timescaleExponent = reader.i8();
    const version = fixedCString(reader.bytes(128));
    const date = fixedCString(reader.bytes(119));
    const fileTypeByte = reader.u8();
    const timeZero = reader.u64();
    let fileType: FstFileType;
    if (fileTypeByte === 0) fileType = "verilog";
    else if (fileTypeByte === 1) fileType = "vhdl";
    else if (fileTypeByte === 2) fileType = "verilog-vhdl";
    else {
      fileType = "unknown";
      this.diagnose(
        "unsupported-file-type",
        "warning",
        `Unknown FST file type code ${String(fileTypeByte)}; signals are still decoded.`,
        position,
      );
    }
    if (startTime > endTime) {
      this.diagnose(
        "malformed-block",
        "warning",
        `The header declares start time ${String(startTime)} after end time ${String(endTime)}.`,
        position,
      );
    }
    return {
      startTime,
      endTime,
      version,
      date,
      timescaleExponent,
      timescaleText: formatFstTimescale(timescaleExponent),
      fileType,
      memoryUsedByWriter,
      scopeCount,
      varCount,
      maxHandle,
      vcSectionCount,
      timeZero,
      doubleEndian: endian,
      gzipWrapped: this.gzipWrapped,
    };
  }

  private detectDoubleEndian(reader: ByteReader): "little" | "big" {
    const raw = reader.bytes(8);
    const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    if (view.getFloat64(0, true) === DOUBLE_ENDIAN_TEST) return "little";
    if (view.getFloat64(0, false) === DOUBLE_ENDIAN_TEST) return "big";
    throw new FstReadError(
      "malformed-block",
      "The header float endianness marker is not Euler's number; this is not a standard FST header.",
      reader.offset - 8,
    );
  }

  private readGeometry(position: number, sectionLength: number): GeometryEntry[] {
    if (sectionLength < 24) {
      throw new FstReadError(
        "malformed-block",
        `Geometry block at offset ${String(position)} is only ${String(sectionLength)} bytes long.`,
        position,
      );
    }
    const body = this.data.subarray(position + 1, position + 1 + sectionLength);
    const reader = new ByteReader(body, position + 1);
    reader.u64(); // section length
    const uncompressedLength = reader.u64();
    const maxHandle = reader.u64();
    const compressedLength = sectionLength - 24;
    if (maxHandle > this.limits.maxSignals) {
      this.flagTruncated(
        "signal-limit",
        `Geometry declares ${String(maxHandle)} handles, above the ${String(this.limits.maxSignals)} signal cap.`,
        position,
        "signal",
      );
    }
    if (uncompressedLength > this.limits.maxDecompressedBytes) {
      throw new FstReadError(
        "malformed-block",
        `Geometry declares ${String(uncompressedLength)} uncompressed bytes, above the configured cap.`,
        position,
      );
    }
    const payload = body.subarray(24);
    const bytes =
      uncompressedLength === compressedLength
        ? payload
        : this.decompressor.inflateZlib(payload, uncompressedLength, this.limits.maxDecompressedBytes);
    if (bytes.length !== uncompressedLength) {
      throw new FstReadError(
        "malformed-block",
        `Geometry decompressed to ${String(bytes.length)} bytes but the block declares ${String(uncompressedLength)}.`,
        position,
      );
    }
    const limit = Math.min(maxHandle, this.limits.maxSignals);
    const entries: GeometryEntry[] = [];
    const values = new ByteReader(bytes, position + 25);
    for (let index = 0; index < limit; index += 1) {
      const raw = values.variantU32();
      if (raw === 0) entries.push({ kind: "real", bits: 64 });
      else if (raw === 0xffffffff) entries.push({ kind: "string", bits: 0 });
      else entries.push({ kind: "bits", bits: raw });
    }
    return entries;
  }

  private parseHierarchy(): ParsedVar[] | undefined {
    const block = this.hierarchyBlock;
    if (block === undefined) return undefined;
    let bytes: Uint8Array;
    try {
      bytes = this.decompressHierarchy(block);
    } catch (error) {
      const detail = asFstReadError(error, block.offset);
      const code: FstDiagnosticCode =
        error instanceof FstLz4Error
          ? "lz4-failure"
          : error instanceof FstInflateError
            ? "inflate-failure"
            : "malformed-block";
      this.diagnose(code, "error", `Hierarchy decompression failed: ${detail.message}`, detail.offset);
      return undefined;
    }
    const reader = new ByteReader(bytes, block.offset);
    const scopeStack: string[] = [];
    const vars: ParsedVar[] = [];
    let handleCount = 0;
    while (reader.remaining > 0) {
      const entryOffset = reader.offset;
      let entryType: number;
      try {
        entryType = reader.u8();
      } catch (error) {
        this.reportReadError(error, entryOffset);
        return vars.length > 0 ? vars : undefined;
      }
      if (entryType === HIERARCHY_SCOPE) {
        try {
          reader.u8(); // scope type
          const name = reader.cString(HIERARCHY_NAME_MAX_SIZE);
          reader.cString(HIERARCHY_NAME_MAX_SIZE); // component name
          scopeStack.push(name);
        } catch (error) {
          this.reportReadError(error, entryOffset);
          return vars.length > 0 ? vars : undefined;
        }
      } else if (entryType === HIERARCHY_UP_SCOPE) {
        if (scopeStack.length === 0) {
          this.diagnose(
            "malformed-block",
            "error",
            "Hierarchy up-scope without a matching scope.",
            entryOffset,
          );
          return vars.length > 0 ? vars : undefined;
        }
        scopeStack.pop();
      } else if (entryType <= HIERARCHY_MAX_VAR_TYPE) {
        try {
          reader.u8(); // direction
          const name = reader.cString(HIERARCHY_NAME_MAX_SIZE);
          const rawLength = reader.variantU32();
          const alias = reader.variantU32();
          let length = rawLength;
          if (entryType === 18) {
            length = rawLength >= 3 ? Math.floor((rawLength - 2) / 3) : 0;
          }
          let handle: number;
          let isAlias: boolean;
          if (alias === 0) {
            handleCount += 1;
            handle = handleCount;
            isAlias = false;
          } else {
            if (alias > handleCount) {
              this.diagnose(
                "malformed-block",
                "error",
                `Hierarchy alias references handle ${String(alias)} before it is declared (only ${String(handleCount)} handle(s) exist).`,
                entryOffset,
              );
              return vars.length > 0 ? vars : undefined;
            }
            handle = alias;
            isAlias = true;
          }
          vars.push({
            typeCode: entryType,
            length,
            handle,
            isAlias,
            name,
            scope: scopeStack.slice(),
          });
        } catch (error) {
          this.reportReadError(error, entryOffset);
          return vars.length > 0 ? vars : undefined;
        }
      } else if (entryType === HIERARCHY_ATTRIBUTE_BEGIN) {
        try {
          this.readHierarchyAttribute(reader);
        } catch (error) {
          const detail = asFstReadError(error, entryOffset);
          this.diagnose("unsupported-hierarchy", "error", detail.message, detail.offset);
          return vars.length > 0 ? vars : undefined;
        }
      } else if (entryType === HIERARCHY_ATTRIBUTE_END) {
        // End of an attribute block: no payload.
      } else {
        this.diagnose(
          "unsupported-hierarchy",
          "error",
          `Unknown hierarchy entry type ${String(entryType)}; its byte layout cannot be guessed.`,
          entryOffset,
        );
        return vars.length > 0 ? vars : undefined;
      }
    }
    return vars;
  }

  private readHierarchyAttribute(reader: ByteReader): void {
    const attributeType = reader.u8();
    if (attributeType === ATTRIBUTE_MISC) {
      const miscType = reader.u8();
      let name = "";
      if (miscType === MISC_SOURCE_STEM || miscType === MISC_SOURCE_INSTANTIATION_STEM) {
        reader.variantU64();
        const terminator = reader.u8();
        if (terminator !== 0) {
          throw new FstReadError(
            "malformed-block",
            "Source-stem attribute path id is not null terminated.",
            reader.offset - 1,
          );
        }
      } else {
        name = reader.cString(HIERARCHY_ATTRIBUTE_MAX_SIZE);
      }
      reader.variantU64(); // attribute argument
      if (miscType === MISC_COMMENT) {
        this.commentTexts.push(name);
      } else if (miscType === MISC_ENV_VAR || miscType === MISC_VALUE_LIST || miscType === MISC_UNKNOWN) {
        this.diagnose(
          "unsupported-hierarchy-attribute",
          "info",
          `Hierarchy attribute (misc type ${String(miscType)}) was skipped; it does not affect signal naming.`,
          reader.offset,
        );
      }
      return;
    }
    if (attributeType === ATTRIBUTE_ARRAY) {
      reader.u8(); // array type
      reader.cString(HIERARCHY_NAME_MAX_SIZE);
      reader.variantU64();
      return;
    }
    if (attributeType === ATTRIBUTE_ENUM) {
      reader.u8(); // enum type
      reader.cString(HIERARCHY_NAME_MAX_SIZE);
      reader.variantU64();
      return;
    }
    if (attributeType === ATTRIBUTE_PACK) {
      reader.u8(); // pack type
      reader.cString(HIERARCHY_NAME_MAX_SIZE);
      reader.variantU64();
      return;
    }
    throw new FstReadError(
      "malformed-block",
      `Unknown hierarchy attribute type ${String(attributeType)}.`,
      reader.offset - 1,
    );
  }

  private decompressHierarchy(block: HierarchyBlock): Uint8Array {
    if (block.offset + 8 > this.data.length) {
      throw new FstReadError("truncated", "Hierarchy block length field is truncated.", block.offset);
    }
    const sectionLength = this.readU64At(block.offset);
    const end = block.offset + sectionLength;
    if (!Number.isSafeInteger(end) || end > this.data.length) {
      throw new FstReadError(
        "truncated",
        "Hierarchy block extends past the end of the file.",
        block.offset,
      );
    }
    const body = this.data.subarray(block.offset, end);
    const reader = new ByteReader(body, block.offset);
    reader.u64(); // section length
    const uncompressedLength = reader.u64();
    if (uncompressedLength > this.limits.maxDecompressedBytes) {
      throw new FstReadError(
        "malformed-block",
        `Hierarchy declares ${String(uncompressedLength)} uncompressed bytes, above the configured cap.`,
        block.offset,
      );
    }
    if (block.compression === "zlib") {
      const payload = body.subarray(16);
      if (payload.length < 10) {
        throw new FstReadError("truncated", "Hierarchy gzip header is truncated.", block.offset + 16);
      }
      if (payload[0] !== 0x1f || payload[1] !== 0x8b || payload[2] !== 8) {
        throw new FstReadError(
          "malformed-block",
          "Hierarchy block is not gzip+zlib compressed as declared.",
          block.offset + 16,
        );
      }
      if (payload[3] !== 0) {
        throw new FstReadError(
          "malformed-block",
          `Hierarchy gzip header flags 0x${payload[3].toString(16)} are not supported.`,
          block.offset + 19,
        );
      }
      const inflated = this.decompressor.inflateRaw(
        payload.subarray(10),
        uncompressedLength,
        this.limits.maxDecompressedBytes,
      );
      if (inflated.length !== uncompressedLength) {
        throw new FstReadError(
          "malformed-block",
          `Hierarchy inflated to ${String(inflated.length)} bytes instead of ${String(uncompressedLength)}.`,
          block.offset,
        );
      }
      return inflated;
    }
    if (block.compression === "lz4") {
      if (sectionLength < 16) {
        throw new FstReadError("malformed-block", "LZ4 hierarchy block is too short.", block.offset);
      }
      const compressed = body.subarray(16);
      return this.decompressor.lz4Block(compressed, uncompressedLength, this.limits.maxDecompressedBytes);
    }
    // LZ4 duo: a signed/unsigned variant stores the level-1 length, followed by
    // a level-2 LZ4 block that decompresses to a level-1 LZ4 block.
    const lengthReader = new ByteReader(body.subarray(16), block.offset + 16);
    const level1Length = lengthReader.variantU64();
    const skip = lengthReader.offset - (block.offset + 16);
    const level1 = this.decompressor.lz4Block(
      body.subarray(16 + skip),
      level1Length,
      this.limits.maxDecompressedBytes,
    );
    return this.decompressor.lz4Block(level1, uncompressedLength, this.limits.maxDecompressedBytes);
  }

  private buildSignals(vars: readonly ParsedVar[]): FstSignal[] {
    const geometry = this.ensureGeometry(vars);
    const signals: FstSignal[] = [];
    for (const variable of vars) {
      if (signals.length >= this.limits.maxSignals) {
        this.flagTruncated(
          "signal-limit",
          `Signals were capped at ${String(this.limits.maxSignals)}.`,
          0,
          "signal",
        );
        break;
      }
      const geometryEntry = geometry?.[variable.handle - 1];
      let kind: FstSignalKind;
      let width: number;
      if (geometryEntry?.kind === "real") {
        kind = "real";
        width = 64;
      } else if (geometryEntry?.kind === "string") {
        kind = "string";
        width = 0;
      } else if (geometryEntry !== undefined) {
        kind = geometryEntry.bits === 1 ? "scalar" : "vector";
        width = geometryEntry.bits;
      } else if (REAL_VAR_TYPES.has(variable.typeCode)) {
        kind = "real";
        width = variable.length > 0 ? variable.length : 64;
      } else if (variable.typeCode === STRING_VAR_TYPE || variable.length === 0) {
        kind = "string";
        width = 0;
      } else {
        kind = variable.length === 1 ? "scalar" : "vector";
        width = variable.length;
      }
      const declared = splitDeclaredRange(variable.name);
      const path = [...variable.scope, declared.reference];
      signals.push({
        index: signals.length,
        handle: variable.handle,
        name: path.join("."),
        path,
        reference: declared.reference,
        scope: variable.scope,
        width,
        type: VAR_TYPE_NAMES[variable.typeCode] ?? `unknown_${String(variable.typeCode)}`,
        kind,
        ...(declared.range === undefined ? {} : { range: declared.range }),
        isAlias: variable.isAlias,
      });
    }
    return signals;
  }

  private ensureGeometry(vars: readonly ParsedVar[]): GeometryEntry[] | undefined {
    if (this.geometry !== undefined) {
      const nonAliasCount = vars.reduce((count, item) => (item.isAlias ? count : count + 1), 0);
      if (this.geometry.length < nonAliasCount) {
        this.diagnose(
          "malformed-block",
          "warning",
          `Geometry has ${String(this.geometry.length)} handle(s) but the hierarchy declares ${String(nonAliasCount)}; widths for the missing handles fall back to the hierarchy.`,
          0,
        );
      }
      return this.geometry;
    }
    if (vars.length === 0) {
      this.diagnose("missing-geometry", "error", "The FST file contains no geometry block.", 0);
      return undefined;
    }
    const reconstructed: GeometryEntry[] = [];
    let expectedHandle = 1;
    for (const variable of vars) {
      if (variable.isAlias) continue;
      if (variable.handle !== expectedHandle) {
        this.diagnose(
          "malformed-block",
          "error",
          "The hierarchy handle ordering is inconsistent; geometry cannot be reconstructed.",
          0,
        );
        return undefined;
      }
      expectedHandle += 1;
      if (REAL_VAR_TYPES.has(variable.typeCode)) reconstructed.push({ kind: "real", bits: 64 });
      else if (variable.typeCode === STRING_VAR_TYPE || variable.length === 0) {
        reconstructed.push({ kind: "string", bits: 0 });
      } else reconstructed.push({ kind: "bits", bits: variable.length });
    }
    this.geometry = reconstructed;
    this.diagnose(
      "geometry-reconstructed",
      "warning",
      "The geometry block is missing; signal widths were reconstructed from the hierarchy block.",
      0,
    );
    return reconstructed;
  }

  private buildDocument(signals: readonly FstSignal[]): FstDocument | undefined {
    const header = this.header;
    if (header === undefined) return undefined;
    const mergedTimes: number[] = [];
    const emittedTimes = new Set<number>();
    const changesByHandle = new Map<number, FstCoreChange[]>();
    let changeCount = 0;
    let decodedTimeSteps = 0;
    let budgetExceeded = false;
    const addChange = (handle: number, time: number, value: FstValue): boolean => {
      if (changeCount >= this.limits.maxChanges) {
        this.flagTruncated(
          "change-limit",
          `Value changes were capped at ${String(this.limits.maxChanges)}.`,
          0,
          "change",
        );
        return false;
      }
      let list = changesByHandle.get(handle);
      if (list === undefined) {
        list = [];
        changesByHandle.set(handle, list);
      }
      list.push({ time, value });
      emittedTimes.add(time);
      changeCount += 1;
      return true;
    };

    for (let sectionIndex = 0; sectionIndex < this.sections.length; sectionIndex += 1) {
      const section = this.sections[sectionIndex];
      let timeTable: ParsedTimeTable;
      try {
        timeTable = this.readTimeTable(section);
      } catch (error) {
        this.reportReadError(error, section.offset);
        continue;
      }
      if (!budgetExceeded) {
        const added = this.mergeTimes(mergedTimes, section, timeTable.times);
        if (!added) budgetExceeded = true;
      }
      try {
        const decoded = this.decodeSection(section, timeTable, sectionIndex === 0, {
          addChange,
          remainingTimeBudget: Math.max(0, this.limits.maxTimeSteps - decodedTimeSteps),
        });
        decodedTimeSteps += decoded.decodedTimeSteps;
        if (decoded.stopped) break;
      } catch (error) {
        this.reportReadError(error, section.offset);
      }
    }

    const times = new Set<number>(mergedTimes);
    for (const time of emittedTimes) times.add(time);
    let timeList = [...times].sort((left, right) => left - right);
    if (timeList.length > this.limits.maxTimeSteps) {
      this.flagTruncated(
        "time-limit",
        `Sample times were capped at ${String(this.limits.maxTimeSteps)}.`,
        0,
        "time",
      );
      timeList = timeList.slice(0, this.limits.maxTimeSteps);
    }
    return new FstDocument({
      header,
      truncated: this.truncated,
      signals,
      times: timeList,
      changesByHandle,
    });
  }

  /** Apply the reference reader's duplicate/overlap rules for section time tables. */
  private mergeTimes(merged: number[], section: DataSection, chain: readonly number[]): boolean {
    if (chain.length === 0) return true;
    if (merged.length === 0 && chain[0] > section.startTime) {
      if (!this.pushMergedTime(merged, section.startTime)) return false;
    }
    const adjusted = [...chain];
    if (adjusted.length >= 2 && adjusted[adjusted.length - 1] === adjusted[adjusted.length - 2]) {
      adjusted.pop();
    }
    if (merged.length > 0 && merged[merged.length - 1] === adjusted[0]) merged.pop();
    for (const time of adjusted) {
      if (!this.pushMergedTime(merged, time)) return false;
    }
    return true;
  }

  private pushMergedTime(merged: number[], time: number): boolean {
    if (merged.length >= this.limits.maxTimeSteps) {
      this.flagTruncated(
        "time-limit",
        `Sample times were capped at ${String(this.limits.maxTimeSteps)}.`,
        0,
        "time",
      );
      return false;
    }
    merged.push(time);
    return true;
  }

  private readTimeTable(section: DataSection): ParsedTimeTable {
    const end = section.offset + section.sectionLength;
    if (section.sectionLength < 32) {
      throw new FstReadError(
        "malformed-block",
        `Value-change section at offset ${String(section.offset)} is too short.`,
        section.offset,
      );
    }
    const metadata = end - 24;
    const uncompressedLength = this.readU64At(metadata);
    const compressedLength = this.readU64At(metadata + 8);
    const numberOfItems = this.readU64At(metadata + 16);
    if (uncompressedLength > this.limits.maxDecompressedBytes) {
      throw new FstReadError(
        "malformed-block",
        `Time table declares ${String(uncompressedLength)} uncompressed bytes, above the configured cap.`,
        metadata,
      );
    }
    if (compressedLength > section.sectionLength - 24) {
      throw new FstReadError(
        "malformed-block",
        "Time table compressed length exceeds its value-change section.",
        metadata,
      );
    }
    if (numberOfItems > this.limits.maxTimeSteps) {
      this.flagTruncated(
        "time-limit",
        `A time table declares ${String(numberOfItems)} entries, above the ${String(this.limits.maxTimeSteps)} time cap; it was truncated.`,
        metadata,
        "time",
      );
    }
    const payloadStart = metadata - compressedLength;
    const payload = this.data.subarray(payloadStart, metadata);
    const bytes =
      compressedLength === uncompressedLength
        ? payload
        : this.decompressor.inflateZlib(payload, uncompressedLength, this.limits.maxDecompressedBytes);
    const limit = Math.min(numberOfItems, this.limits.maxTimeSteps);
    const reader = new ByteReader(bytes, payloadStart);
    const times: number[] = [];
    let running = 0;
    for (let index = 0; index < limit; index += 1) {
      const delta = reader.variantU64();
      running += delta;
      if (!Number.isSafeInteger(running)) {
        throw new FstReadError("invalid-variant", "Time table overflowed the safe integer range.", reader.offset);
      }
      times.push(running);
    }
    return { times, timeSectionLength: compressedLength + 24 };
  }

  private decodeSection(
    section: DataSection,
    timeTable: ParsedTimeTable,
    isFirstSection: boolean,
    hooks: {
      addChange(handle: number, time: number, value: FstValue): boolean;
      remainingTimeBudget: number;
    },
  ): { decodedTimeSteps: number; stopped: boolean } {
    const geometry = this.geometry ?? [];
    const frame = this.readFrameHeader(section);
    if (
      isFirstSection &&
      (timeTable.times.length === 0 || timeTable.times[0] > section.startTime)
    ) {
      try {
        this.decodeFrame(section, frame, geometry, hooks.addChange);
      } catch (error) {
        this.reportReadError(error, section.offset);
      }
    }
    if (timeTable.times.length === 0) return { decodedTimeSteps: 0, stopped: false };

    const decodeTimeCount = Math.min(timeTable.times.length, hooks.remainingTimeBudget);
    if (decodeTimeCount < timeTable.times.length) {
      this.flagTruncated(
        "time-limit",
        `Sample times were capped at ${String(this.limits.maxTimeSteps)}.`,
        section.offset,
        "time",
      );
    }
    const vcStart = frame.valueChangeStart;
    const maxHandleReader = new ByteReader(this.data.subarray(vcStart), vcStart);
    const maxHandle = maxHandleReader.variantU64();
    if (maxHandle > geometry.length) {
      this.diagnose(
        "malformed-block",
        "warning",
        `Value-change data declares ${String(maxHandle)} handles but geometry has ${String(geometry.length)}.`,
        vcStart,
      );
    }
    const handleCount = Math.min(maxHandle, geometry.length);
    const sectionEnd = section.offset + section.sectionLength;
    if (maxHandleReader.offset >= sectionEnd) {
      throw new FstReadError("truncated", "Value-change pack type byte is missing.", vcStart);
    }
    const packType = this.data[maxHandleReader.offset];
    const dataStart = maxHandleReader.offset + 1;
    const chainLengthOffset = sectionEnd - timeTable.timeSectionLength - 8;
    if (chainLengthOffset < dataStart || chainLengthOffset + 8 > sectionEnd) {
      throw new FstReadError(
        "malformed-block",
        "Value-change signal-offset chain location is outside the section.",
        vcStart,
      );
    }
    const chainCompressedLength = this.readU64At(chainLengthOffset);
    const chainStart = chainLengthOffset - chainCompressedLength;
    if (chainStart < dataStart || chainStart > chainLengthOffset) {
      throw new FstReadError(
        "malformed-block",
        "Value-change signal-offset chain is outside the section.",
        chainLengthOffset,
      );
    }
    const lastTableEntry = chainStart - maxHandleReader.offset;
    const chainBytes = this.data.subarray(chainStart, chainLengthOffset);
    const locations = this.parseOffsetChain(
      chainBytes,
      handleCount,
      lastTableEntry,
      section.kind,
      chainStart,
    );

    const states: (PackedSignalState | undefined)[] = new Array(handleCount).fill(undefined);
    const scatter = new Uint32Array(handleCount);
    const firstTimeHead = new Uint32Array(Math.max(1, decodeTimeCount));
    const cache = new Map<string, Uint8Array>();
    for (let handleIndex = 0; handleIndex < handleCount; handleIndex += 1) {
      const location = locations[handleIndex];
      if (location === undefined || location.type === "none") continue;
      let resolved = location;
      if (location.type === "alias") {
        const target = locations[location.target];
        if (target === undefined || target.type !== "offset") {
          this.diagnose(
            "malformed-block",
            "warning",
            `Signal offset alias for handle ${String(handleIndex + 1)} does not reference stored data.`,
            chainStart,
          );
          continue;
        }
        resolved = target;
      }
      if (resolved.type !== "offset") continue;
      if (resolved.offset < 1) {
        this.diagnose(
          "malformed-block",
          "warning",
          `Signal offset for handle ${String(handleIndex + 1)} points before the packed data.`,
          chainStart,
        );
        continue;
      }
      const absolute = maxHandleReader.offset + resolved.offset;
      if (absolute + resolved.length > chainStart) {
        this.diagnose(
          "malformed-block",
          "warning",
          `Packed signal record for handle ${String(handleIndex + 1)} extends past the value-change data.`,
          absolute,
        );
        continue;
      }
      const cacheKey = `${String(resolved.offset)}:${String(resolved.length)}`;
      let packed = cache.get(cacheKey);
      if (packed === undefined) {
        try {
          packed = this.readPackedSignal(
            absolute,
            resolved.length,
            packType,
            maxHandleReader.offset,
          );
        } catch (error) {
          this.reportReadError(error, absolute);
          continue;
        }
        cache.set(cacheKey, packed);
      }
      const entry = geometry[handleIndex];
      const scalar = entry?.kind === "bits" && entry.bits === 1;
      let firstDelta: number;
      try {
        firstDelta = readTimeDelta(packed, 0, scalar);
      } catch (error) {
        this.reportReadError(error, absolute);
        continue;
      }
      if (firstDelta >= decodeTimeCount) {
        this.diagnose(
          "malformed-block",
          "warning",
          `Handle ${String(handleIndex + 1)} points at time step ${String(firstDelta)} beyond the ${String(decodeTimeCount)} decoded step(s).`,
          absolute,
        );
        continue;
      }
      states[handleIndex] = { data: packed, head: 0, remaining: packed.length };
      scatter[handleIndex] = firstTimeHead[firstDelta];
      firstTimeHead[firstDelta] = handleIndex + 1;
    }

    let stopped = false;
    outer: for (let timeIndex = 0; timeIndex < decodeTimeCount; timeIndex += 1) {
      const time = timeTable.times[timeIndex];
      // Re-read the head every iteration: a zero time delta links the handle
      // back onto the current step, which must be visible immediately.
      while (firstTimeHead[timeIndex] !== 0) {
        const handleIndex = firstTimeHead[timeIndex] - 1;
        const state = states[handleIndex];
        if (state === undefined) break;
        const entry = geometry[handleIndex];
        if (entry === undefined) break;
        let decoded: ValueDecodeResult;
        try {
          decoded = readChangeValue(state.data, state.head, entry, this.header?.doubleEndian ?? "little");
        } catch (error) {
          this.reportReadError(error, state.data.length);
          break;
        }
        if (!hooks.addChange(handleIndex + 1, time, decoded.value)) {
          stopped = true;
          break outer;
        }
        state.head += decoded.totalBytes;
        state.remaining -= decoded.totalBytes;
        const next = scatter[handleIndex];
        scatter[handleIndex] = 0;
        firstTimeHead[timeIndex] = next;
        if (state.remaining > 0) {
          if (state.head > state.data.length) {
            this.diagnose(
              "malformed-block",
              "error",
              `Value-change record for handle ${String(handleIndex + 1)} runs past its packed data.`,
              0,
            );
            break;
          }
          let nextDelta: number;
          try {
            nextDelta = readTimeDelta(state.data, state.head, entry.kind === "bits" && entry.bits === 1);
          } catch (error) {
            this.reportReadError(error, state.data.length);
            break;
          }
          const targetTime = timeIndex + nextDelta;
          if (targetTime >= decodeTimeCount) {
            this.diagnose(
              "malformed-block",
              "warning",
              `Handle ${String(handleIndex + 1)} points at time step ${String(targetTime)} beyond the ${String(decodeTimeCount)} decoded step(s).`,
              0,
            );
            break;
          }
          scatter[handleIndex] = firstTimeHead[targetTime];
          firstTimeHead[targetTime] = handleIndex + 1;
        }
      }
    }
    return { decodedTimeSteps: decodeTimeCount, stopped };
  }

  private readFrameHeader(section: DataSection): {
    readonly error: FstReadError | undefined;
    readonly uncompressedLength: number;
    readonly compressedLength: number;
    readonly payloadStart: number;
    readonly handleCount: number;
    readonly valueChangeStart: number;
  } {
    const sectionEnd = section.offset + section.sectionLength;
    try {
      const frameStart = section.offset + 32;
      const reader = new ByteReader(
        this.data.subarray(frameStart, sectionEnd),
        frameStart,
      );
      const uncompressedLength = reader.variantU64();
      const compressedLength = reader.variantU64();
      const handleCount = reader.variantU64();
      const payloadStart = reader.offset;
      const payloadEnd = payloadStart + compressedLength;
      if (payloadEnd > sectionEnd) {
        return {
          error: new FstReadError(
            "malformed-block",
            "Initial-value frame extends past its value-change section.",
            payloadStart,
          ),
          uncompressedLength,
          compressedLength,
          payloadStart,
          handleCount,
          valueChangeStart: sectionEnd,
        };
      }
      return {
        error: undefined,
        uncompressedLength,
        compressedLength,
        payloadStart,
        handleCount,
        valueChangeStart: payloadEnd,
      };
    } catch (error) {
      const detail = asFstReadError(error, section.offset + 32);
      return {
        error: new FstReadError(detail.code, detail.message, detail.offset),
        uncompressedLength: 0,
        compressedLength: 0,
        payloadStart: sectionEnd,
        handleCount: 0,
        valueChangeStart: sectionEnd,
      };
    }
  }

  private decodeFrame(
    section: DataSection,
    frame: ReturnType<FstParser["readFrameHeader"]>,
    geometry: readonly GeometryEntry[],
    addChange: (handle: number, time: number, value: FstValue) => boolean,
  ): void {
    if (frame.error !== undefined) throw frame.error;
    if (frame.uncompressedLength > this.limits.maxDecompressedBytes) {
      this.flagTruncated(
        "data-limit",
        `Initial-value frame declares ${String(frame.uncompressedLength)} uncompressed bytes, above the configured cap.`,
        frame.payloadStart,
        "data",
      );
      return;
    }
    const payload = this.data.subarray(frame.payloadStart, frame.valueChangeStart);
    const bytes =
      frame.uncompressedLength === frame.compressedLength
        ? payload
        : this.decompressor.inflateZlib(
            payload,
            frame.uncompressedLength,
            this.limits.maxDecompressedBytes,
          );
    if (bytes.length !== frame.uncompressedLength) {
      throw new FstReadError(
        "malformed-block",
        `Initial-value frame decompressed to ${String(bytes.length)} bytes instead of ${String(frame.uncompressedLength)}.`,
        frame.payloadStart,
      );
    }
    const values = new ByteReader(bytes, frame.payloadStart);
    const limit = Math.min(frame.handleCount, geometry.length);
    for (let handleIndex = 0; handleIndex < limit; handleIndex += 1) {
      const entry = geometry[handleIndex];
      if (entry.kind === "string") continue;
      let value: FstValue;
      if (entry.kind === "real") {
        const numeric = values.f64(this.header?.doubleEndian ?? "little");
        value = {
          kind: "real",
          text: String(numeric),
          ...(Number.isFinite(numeric) ? { numeric } : {}),
        };
      } else {
        const raw = values.bytes(entry.bits);
        value = bitsToValue(raw, entry.bits, true);
      }
      if (!addChange(handleIndex + 1, section.startTime, value)) return;
    }
  }

  private readPackedSignal(
    absoluteOffset: number,
    length: number,
    packType: number,
    vcBase: number,
  ): Uint8Array {
    if (absoluteOffset < vcBase || absoluteOffset + length > this.data.length) {
      throw new FstReadError(
        "malformed-block",
        "Packed signal record is outside the value-change data.",
        absoluteOffset,
      );
    }
    const reader = new ByteReader(this.data.subarray(absoluteOffset, absoluteOffset + length), absoluteOffset);
    const uncompressedLength = reader.variantU32();
    const prefixLength = reader.offset - absoluteOffset;
    if (uncompressedLength === 0) {
      const storedLength = length - prefixLength;
      if (storedLength < 0) {
        throw new FstReadError("malformed-block", "Packed signal record is shorter than its prefix.", absoluteOffset);
      }
      return this.data.subarray(reader.offset, reader.offset + storedLength);
    }
    if (uncompressedLength > this.limits.maxDecompressedBytes) {
      throw new FstReadError(
        "malformed-block",
        `Packed signal declares ${String(uncompressedLength)} uncompressed bytes, above the configured cap.`,
        absoluteOffset,
      );
    }
    const payload = this.data.subarray(reader.offset, absoluteOffset + length);
    if (packType === 0x34) {
      return this.decompressor.lz4Block(payload, uncompressedLength, this.limits.maxDecompressedBytes);
    }
    if (packType === 0x46) {
      return this.decompressor.fastLzBlock(payload, uncompressedLength, this.limits.maxDecompressedBytes);
    }
    return this.decompressor.inflateZlib(payload, uncompressedLength, this.limits.maxDecompressedBytes);
  }

  private parseOffsetChain(
    chainBytes: Uint8Array,
    handleCount: number,
    lastTableEntry: number,
    kind: 1 | 5 | 8,
    chainOffset: number,
  ): OffsetLocation[] {
    const locations: OffsetLocation[] = new Array<OffsetLocation>(handleCount).fill({
      type: "none",
      target: 0,
      offset: 0,
      length: 0,
    });
    const reader = new ByteReader(chainBytes, chainOffset);
    let currentOffset: number | undefined;
    let previousOffsetIndex = 0;
    let previousAlias = 0;
    let index = 0;
    while (reader.remaining > 0) {
      if (index >= handleCount) {
        this.diagnose(
          "malformed-block",
          "warning",
          "Value-change offset chain has more entries than the declared handle count.",
          chainOffset,
        );
        break;
      }
      if (kind === 8) {
        const first = chainBytes[reader.offset - chainOffset];
        if ((first & 1) === 1) {
          const shifted = Math.floor(reader.variantI64() / 2);
          if (shifted > 0) {
            const nextOffset = (currentOffset ?? 0) + shifted;
            if (!Number.isSafeInteger(nextOffset) || nextOffset <= 0) {
              throw new FstReadError("malformed-block", "Invalid dynamic-alias offset.", reader.offset);
            }
            if (currentOffset !== undefined) {
              locations[previousOffsetIndex] = {
                type: "offset",
                target: 0,
                offset: currentOffset,
                length: nextOffset - currentOffset,
              };
            }
            currentOffset = nextOffset;
            previousOffsetIndex = index;
            locations[index] = { type: "none", target: 0, offset: 0, length: 0 };
            index += 1;
          } else if (shifted < 0) {
            previousAlias = -shifted - 1;
            if (previousAlias < 0 || previousAlias >= handleCount) {
              throw new FstReadError("malformed-block", "Dynamic-alias target is out of range.", reader.offset);
            }
            locations[index] = { type: "alias", target: previousAlias, offset: 0, length: 0 };
            index += 1;
          } else {
            if (previousAlias >= handleCount) {
              throw new FstReadError("malformed-block", "Dynamic-alias target is out of range.", reader.offset);
            }
            locations[index] = { type: "alias", target: previousAlias, offset: 0, length: 0 };
            index += 1;
          }
        } else {
          const raw = reader.variantU32();
          const zeros = raw >>> 1;
          if (index + zeros > handleCount) {
            throw new FstReadError("malformed-block", "Dynamic-alias zero run overflows the handle count.", reader.offset);
          }
          index += zeros;
        }
      } else {
        const raw = reader.variantU32();
        if (raw === 0) {
          const rawAlias = reader.variantU32();
          const target = rawAlias - 1;
          if (target < 0 || target >= handleCount) {
            throw new FstReadError("malformed-block", "Signal offset alias is out of range.", reader.offset);
          }
          locations[index] = { type: "alias", target, offset: 0, length: 0 };
          index += 1;
        } else if ((raw & 1) === 1) {
          const nextOffset = (currentOffset ?? 0) + (raw >>> 1);
          if (!Number.isSafeInteger(nextOffset) || nextOffset <= 0) {
            throw new FstReadError("malformed-block", "Invalid signal offset.", reader.offset);
          }
          if (currentOffset !== undefined) {
            locations[previousOffsetIndex] = {
              type: "offset",
              target: 0,
              offset: currentOffset,
              length: nextOffset - currentOffset,
            };
          }
          currentOffset = nextOffset;
          previousOffsetIndex = index;
          locations[index] = { type: "none", target: 0, offset: 0, length: 0 };
          index += 1;
        } else {
          const zeros = raw >>> 1;
          if (index + zeros > handleCount) {
            throw new FstReadError("malformed-block", "Signal offset zero run overflows the handle count.", reader.offset);
          }
          index += zeros;
        }
      }
    }
    if (currentOffset !== undefined) {
      if (lastTableEntry < currentOffset) {
        throw new FstReadError("malformed-block", "Signal offset chain ends before its last data record.", reader.offset);
      }
      locations[previousOffsetIndex] = {
        type: "offset",
        target: 0,
        offset: currentOffset,
        length: lastTableEntry - currentOffset,
      };
    }
    if (index !== handleCount) {
      this.diagnose(
        "malformed-block",
        "warning",
        `Value-change offset chain describes ${String(index)} handle(s) but ${String(handleCount)} were declared.`,
        chainOffset,
      );
    }
    return locations;
  }
}

const ATTACHED_RANGE = /^(.*?)\s*(\[\d+(?::\d+)?\])$/u;

/**
 * FST writers store the range as part of the declared variable name (for
 * example `"mem_wdata [31:0]"`). Split it so the document's `name` matches the
 * VCD model (`"top.mem_wdata"`) and expose the range separately.
 */
function splitDeclaredRange(name: string): { reference: string; range?: string } {
  const match = ATTACHED_RANGE.exec(name);
  if (match === null) return { reference: name };
  return { reference: match[1].trimEnd(), range: match[2] };
}

function fixedCString(bytes: Uint8Array): string {
  const zero = bytes.indexOf(0);
  const end = zero === -1 ? bytes.length : zero;
  return latin1(bytes.subarray(0, end)).trimEnd();
}

function bitCharacterFromRaw(raw: number): string {
  return raw === 0x30 || raw === 0x31 || raw === 0x78 || raw === 0x7a ? String.fromCharCode(raw) : "x";
}

function bitsToValue(bytes: Uint8Array, bits: number, rawCharacters: boolean): FstValue {
  const text: string[] = [];
  if (rawCharacters) {
    for (let index = 0; index < bits; index += 1) {
      text.push(bitCharacterFromRaw(bytes[index] ?? 0x78));
    }
  } else {
    for (let index = 0; index < bits; index += 1) {
      const byte = bytes[index >> 3] ?? 0;
      text.push(((byte >> (7 - (index & 7))) & 1) === 1 ? "1" : "0");
    }
  }
  const value = text.join("");
  const numeric =
    bits > 0 && bits <= 32 && /^[01]+$/u.test(value) ? Number.parseInt(value, 2) : undefined;
  return numeric === undefined ? { kind: "vector", text: value } : { kind: "vector", text: value, numeric };
}

function oneBitCharacter(vli: number): string {
  if ((vli & 1) === 0) return ((vli >> 1) & 1) === 1 ? "1" : "0";
  const raw = RCV_STR[((vli >> 1) & 7)] ?? "x";
  return SCALAR_MAP[raw] ?? "x";
}

function readVariantAt(data: Uint8Array, position: number): { value: number; next: number } {
  let result = 0;
  let factor = 1;
  for (let index = 0; index < 5; index += 1) {
    if (position >= data.length) {
      throw new FstReadError("malformed-block", "Packed value record is truncated.", position);
    }
    const byte = data[position];
    position += 1;
    result += (byte & 0x7f) * factor;
    if ((byte & 0x80) === 0) {
      if (!Number.isSafeInteger(result) || result >= 2 ** 32) {
        throw new FstReadError("invalid-variant", "Packed value LEB128 is out of range.", position);
      }
      return { value: result, next: position };
    }
    factor *= 0x80;
  }
  throw new FstReadError("invalid-variant", "Packed value LEB128 is too long.", position);
}

function readTimeDelta(data: Uint8Array, position: number, scalar: boolean): number {
  const { value } = readVariantAt(data, position);
  if (scalar) {
    const shift = 2 << (value & 1);
    return value >>> shift;
  }
  return value >>> 1;
}

function readChangeValue(
  data: Uint8Array,
  position: number,
  entry: GeometryEntry,
  endian: "little" | "big",
): ValueDecodeResult {
  const first = readVariantAt(data, position);
  const prefixLength = first.next - position;
  if (entry.kind === "real") {
    if ((first.value & 1) === 0) {
      throw new FstReadError(
        "malformed-block",
        "Real value is not encoded with the 4-state value marker.",
        position,
      );
    }
    const end = first.next + 8;
    if (end > data.length) {
      throw new FstReadError("malformed-block", "Real value is truncated.", position);
    }
    const raw = data.subarray(first.next, end);
    const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    const numeric = endian === "little" ? view.getFloat64(0, true) : view.getFloat64(0, false);
    return {
      value: { kind: "real", text: String(numeric), ...(Number.isFinite(numeric) ? { numeric } : {}) },
      totalBytes: prefixLength + 8,
    };
  }
  if (entry.kind === "string") {
    const length = readVariantAt(data, first.next);
    const end = length.next + length.value;
    if (end > data.length) {
      throw new FstReadError("malformed-block", "Variable-length string value is truncated.", position);
    }
    return {
      value: { kind: "string", text: latin1(data.subarray(length.next, end)) },
      totalBytes: length.next - position + length.value,
    };
  }
  if (entry.bits === 1) {
    const character = oneBitCharacter(first.value);
    const numeric = character === "0" ? 0 : character === "1" ? 1 : undefined;
    return {
      value: numeric === undefined ? { kind: "scalar", text: character } : { kind: "scalar", text: character, numeric },
      totalBytes: prefixLength,
    };
  }
  if (entry.bits === 0) {
    const length = readVariantAt(data, first.next);
    const end = length.next + length.value;
    if (end > data.length) {
      throw new FstReadError("malformed-block", "Variable-length value is truncated.", position);
    }
    return {
      value: { kind: "string", text: latin1(data.subarray(length.next, end)) },
      totalBytes: length.next - position + length.value,
    };
  }
  if ((first.value & 1) === 0) {
    const byteLength = Math.ceil(entry.bits / 8);
    const end = first.next + byteLength;
    if (end > data.length) {
      throw new FstReadError("malformed-block", "2-state vector value is truncated.", position);
    }
    return {
      value: bitsToValue(data.subarray(first.next, end), entry.bits, false),
      totalBytes: prefixLength + byteLength,
    };
  }
  const end = first.next + entry.bits;
  if (end > data.length) {
    throw new FstReadError("malformed-block", "4-state vector value is truncated.", position);
  }
  const characters = data.subarray(first.next, end);
  const text: string[] = [];
  for (let index = 0; index < entry.bits; index += 1) {
    text.push(bitCharacterFromRaw(characters[index]).toLowerCase());
  }
  const joined = text.join("");
  const numeric =
    entry.bits <= 32 && /^[01]+$/u.test(joined) ? Number.parseInt(joined, 2) : undefined;
  return {
    value: numeric === undefined ? { kind: "vector", text: joined } : { kind: "vector", text: joined, numeric },
    totalBytes: prefixLength + entry.bits,
  };
}

/**
 * Parse an FST byte buffer into a queryable document.
 *
 * The function never throws for malformed input: problems are reported as
 * structured diagnostics and the result's `ok` is false. When the header and
 * hierarchy are recoverable, `document` is still returned so a caller can show
 * the partially decoded waveform. The returned document is immutable.
 */
export function parseFst(data: Uint8Array, options: FstParseOptions = {}): FstParseResult {
  return new FstParser(data, options).parse();
}
