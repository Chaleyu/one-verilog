/**
 * Pure, bounded file-level declaration cache used by incremental project
 * indexing (development plan P10).
 *
 * Entries are keyed by canonical file path plus a caller-supplied file stamp
 * (`mtimeMs` / `size` / `hash`) and the current tool version. The cache never
 * touches the filesystem or VS Code: callers read stamps and parsed
 * declarations themselves. Values must be JSON-serializable data such as a
 * `ParsedDesignFile`; the cache stores them by reference and never mutates
 * them.
 *
 * Eviction is deterministic least-recently-used: `get` hits and `put` calls
 * refresh recency, and when the entry bound is exceeded the least recently
 * used paths are dropped first.
 */

import type { ParsedDesignFile } from "./ProjectTypes";
import { canonicalPath } from "./PathUtils";

export const DEFAULT_DECLARATION_CACHE_MAX_ENTRIES = 4_096;
export const DEFAULT_DECLARATION_CACHE_TOOL_VERSION = "0";

/**
 * Caller-supplied identity of the file contents. Fields are optional but a
 * cached entry only hits when every supplied field matches exactly the stamp
 * that was stored; a field present on one side and absent on the other is a
 * mismatch so stale declarations can never be served.
 */
export interface DeclarationFileStamp {
  /** Filesystem modification time in milliseconds. */
  readonly mtimeMs?: number;
  /** Byte size of the file. */
  readonly size?: number;
  /** Optional content hash; when used it should be a stable digest string. */
  readonly hash?: string;
}

export interface DeclarationCacheOptions {
  /** Maximum number of retained file entries. Defaults to 4096. */
  readonly maxEntries?: number;
  /** Indexer/parser version; changing it invalidates every entry. Defaults to "0". */
  readonly toolVersion?: string;
}

export interface DeclarationCacheEntry<T> {
  /** Canonical path of the cached file. */
  readonly path: string;
  /** Normalized stamp the entry was stored with. */
  readonly stamp: DeclarationFileStamp;
  /** Tool version the entry was stored with. */
  readonly toolVersion: string;
  readonly value: T;
}

export interface DeclarationCacheStats {
  /** Number of retained entries. */
  readonly size: number;
  readonly maxEntries: number;
  /** Lookups that returned a value. */
  readonly hits: number;
  /** Lookups for paths that are not cached. */
  readonly misses: number;
  /** Lookups that found an entry but dropped it because stamp or version differed. */
  readonly stale: number;
  /** Entries dropped because the retainer bound was exceeded. */
  readonly evictions: number;
  /** Values stored, including replacements. */
  readonly puts: number;
  /** Entries removed by `invalidate` or by a tool version change. */
  readonly invalidations: number;
  /** Number of `clear` calls. */
  readonly clears: number;
}

interface CacheRecord<T> {
  readonly stamp: DeclarationFileStamp;
  readonly stampKey: string;
  readonly toolVersion: string;
  readonly value: T;
}

interface NormalizedStamp {
  readonly stamp: DeclarationFileStamp;
  readonly key: string;
}

function optionalNumber(
  value: number | undefined,
  field: string,
): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new RangeError(`Declaration cache stamp ${field} must be a finite non-negative number.`);
  }
  return value;
}

function optionalSize(value: number | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError("Declaration cache stamp size must be a non-negative safe integer.");
  }
  return value;
}

function optionalHash(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new TypeError("Declaration cache stamp hash must be a string.");
  }
  return value;
}

/**
 * Normalize a stamp into an immutable copy plus a comparison key. Comparing
 * keys keeps stamp equality cheap and exact for every field combination.
 */
function normalizeStamp(stamp: DeclarationFileStamp): NormalizedStamp {
  if (typeof stamp !== "object" || stamp === null) {
    throw new TypeError("Declaration cache stamps must be objects.");
  }
  const mtimeMs = optionalNumber(stamp.mtimeMs, "mtimeMs");
  const size = optionalSize(stamp.size);
  const hash = optionalHash(stamp.hash);
  const key = [
    mtimeMs === undefined ? "" : `mtime:${String(mtimeMs)}`,
    size === undefined ? "" : `size:${String(size)}`,
    hash === undefined ? "" : `hash:${hash}`,
  ].join("\u0000");
  return {
    stamp: {
      ...(mtimeMs === undefined ? {} : { mtimeMs }),
      ...(size === undefined ? {} : { size }),
      ...(hash === undefined ? {} : { hash }),
    },
    key,
  };
}

/**
 * Bounded LRU cache of parsed declaration payloads keyed by canonical path,
 * file stamp, and tool version.
 */
export class DeclarationCache<T = ParsedDesignFile> {
  /** Insertion-ordered map: first key is the least recently used entry. */
  private readonly records = new Map<string, CacheRecord<T>>();
  private readonly maxEntries: number;
  private toolVersion: string;
  private hitCount = 0;
  private missCount = 0;
  private staleCount = 0;
  private evictionCount = 0;
  private putCount = 0;
  private invalidationCount = 0;
  private clearCount = 0;

  public constructor(options: DeclarationCacheOptions = {}) {
    const maxEntries = options.maxEntries ?? DEFAULT_DECLARATION_CACHE_MAX_ENTRIES;
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 0) {
      throw new RangeError("Declaration cache maxEntries must be a non-negative safe integer.");
    }
    const toolVersion = options.toolVersion ?? DEFAULT_DECLARATION_CACHE_TOOL_VERSION;
    if (typeof toolVersion !== "string") {
      throw new TypeError("Declaration cache toolVersion must be a string.");
    }
    this.maxEntries = maxEntries;
    this.toolVersion = toolVersion;
  }

  /** Number of retained entries. */
  public get size(): number {
    return this.records.size;
  }

  /** Current tool version; entries always carry this version. */
  public get version(): string {
    return this.toolVersion;
  }

  /** Configured entry bound. */
  public get capacity(): number {
    return this.maxEntries;
  }

  /**
   * Return a cached value when the canonical path, stamp, and tool version all
   * match. A found-but-mismatched entry is dropped and counted as stale.
   */
  public get(path: string, stamp: DeclarationFileStamp): T | undefined {
    const key = canonicalPath(path);
    const record = this.records.get(key);
    if (record === undefined) {
      this.missCount += 1;
      return undefined;
    }
    if (
      record.toolVersion !== this.toolVersion
      || record.stampKey !== normalizeStamp(stamp).key
    ) {
      this.records.delete(key);
      this.staleCount += 1;
      return undefined;
    }
    this.records.delete(key);
    this.records.set(key, record);
    this.hitCount += 1;
    return record.value;
  }

  /**
   * Report whether a matching entry is cached without changing statistics or
   * recency, so callers can probe without perturbing LRU behavior.
   */
  public has(path: string, stamp: DeclarationFileStamp): boolean {
    const record = this.records.get(canonicalPath(path));
    if (record === undefined) return false;
    return record.toolVersion === this.toolVersion
      && record.stampKey === normalizeStamp(stamp).key;
  }

  /** Store or replace an entry. Returns false when the entry cannot be retained. */
  public put(path: string, stamp: DeclarationFileStamp, value: T): boolean {
    const key = canonicalPath(path);
    const normalized = normalizeStamp(stamp);
    this.records.delete(key);
    this.putCount += 1;
    if (this.maxEntries === 0) {
      this.evictionCount += 1;
      return false;
    }
    this.records.set(key, {
      stamp: normalized.stamp,
      stampKey: normalized.key,
      toolVersion: this.toolVersion,
      value,
    });
    while (this.records.size > this.maxEntries) {
      const oldest = this.records.keys().next();
      if (oldest.done === true) break;
      this.records.delete(oldest.value);
      this.evictionCount += 1;
    }
    return this.records.has(key);
  }

  /** Drop one file. Returns true when an entry was present. */
  public invalidate(path: string): boolean {
    const removed = this.records.delete(canonicalPath(path));
    if (removed) this.invalidationCount += 1;
    return removed;
  }

  /** Drop every entry; lifetime statistics are kept for diagnostics. */
  public clear(): void {
    this.records.clear();
    this.clearCount += 1;
  }

  /**
   * Change the tool version. Every cached entry is invalidated because its
   * declaration payload was produced by the previous tool version.
   */
  public setToolVersion(version: string): void {
    if (typeof version !== "string") {
      throw new TypeError("Declaration cache toolVersion must be a string.");
    }
    if (version === this.toolVersion) return;
    this.invalidationCount += this.records.size;
    this.records.clear();
    this.toolVersion = version;
  }

  /** Retained entries from least recently used to most recently used. */
  public entries(): readonly DeclarationCacheEntry<T>[] {
    return Array.from(this.records, ([path, record]) => ({
      path,
      stamp: record.stamp,
      toolVersion: record.toolVersion,
      value: record.value,
    }));
  }

  public stats(): DeclarationCacheStats {
    return {
      size: this.records.size,
      maxEntries: this.maxEntries,
      hits: this.hitCount,
      misses: this.missCount,
      stale: this.staleCount,
      evictions: this.evictionCount,
      puts: this.putCount,
      invalidations: this.invalidationCount,
      clears: this.clearCount,
    };
  }
}
