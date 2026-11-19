import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";

import {
  DEFAULT_DECLARATION_CACHE_MAX_ENTRIES,
  DeclarationCache,
} from "../../dist/project/DeclarationCache.js";
import { canonicalPath } from "../../dist/project/PathUtils.js";

function fixturePath(name) {
  return path.resolve("cache-fixtures", name);
}

function parsedFile(name) {
  return {
    filePath: fixturePath(name),
    language: "verilog",
    declarations: [{ id: `module|${name}`, name }],
    diagnostics: [],
  };
}

test("defaults to a bounded cache with the default tool version", () => {
  const cache = new DeclarationCache();
  assert.equal(cache.capacity, DEFAULT_DECLARATION_CACHE_MAX_ENTRIES);
  assert.equal(cache.size, 0);
  assert.equal(cache.version, "0");
  assert.deepEqual(cache.entries(), []);
});

test("stores and returns JSON-serializable entries by canonical path", () => {
  const cache = new DeclarationCache({ maxEntries: 8, toolVersion: "verible-4298" });
  const filePath = fixturePath("top.v");
  const value = parsedFile("top.v");
  const stamp = { mtimeMs: 1_000, size: 128 };

  cache.put(filePath, stamp, value);

  assert.equal(cache.size, 1);
  assert.equal(cache.has(filePath, stamp), true);
  assert.equal(cache.get(filePath, stamp), value);
  assert.equal(cache.get(filePath, { mtimeMs: 1_000, size: 128 }), value);
  assert.deepEqual(cache.stats(), {
    size: 1,
    maxEntries: 8,
    hits: 2,
    misses: 0,
    stale: 0,
    evictions: 0,
    puts: 1,
    invalidations: 0,
    clears: 0,
  });

  const entry = cache.entries()[0];
  assert.equal(entry.path, canonicalPath(filePath));
  assert.equal(entry.toolVersion, "verible-4298");
  assert.deepEqual(entry.stamp, { mtimeMs: 1_000, size: 128 });
  assert.equal(entry.value, value);

  // Canonicalization makes equivalent path spellings share one entry.
  const alias = path.join(
    path.dirname(filePath),
    ".",
    "..",
    path.basename(path.dirname(filePath)),
    path.basename(filePath),
  );
  assert.equal(cache.get(alias, stamp), value);
  assert.equal(cache.size, 1);
});

test("treats stamp mismatches as stale and drops the entry", () => {
  const cache = new DeclarationCache({ maxEntries: 4, toolVersion: "v1" });
  const filePath = fixturePath("stale.v");
  const value = parsedFile("stale.v");
  const stamp = { mtimeMs: 10, size: 50, hash: "abc" };

  cache.put(filePath, stamp, value);
  assert.equal(cache.get(filePath, { mtimeMs: 11, size: 50, hash: "abc" }), undefined);
  assert.equal(cache.size, 0);
  assert.equal(cache.stats().stale, 1);
  assert.equal(cache.stats().misses, 0);

  assert.equal(cache.get(filePath, stamp), undefined);
  assert.equal(cache.stats().misses, 1);

  // A stamp field that is absent on either side is never treated as matching.
  cache.put(filePath, { hash: "abc" }, value);
  assert.equal(cache.get(filePath, { hash: "abc" }), value);
  assert.equal(cache.get(filePath, {}), undefined);
  assert.equal(cache.stats().stale, 2);

  cache.put(filePath, { size: 3 }, value);
  assert.equal(cache.get(filePath, { size: 4 }), undefined);
  assert.equal(cache.get(filePath, { size: 4, mtimeMs: 1 }), undefined);
});

test("invalidates every entry when the tool version changes", () => {
  const cache = new DeclarationCache({ maxEntries: 4, toolVersion: "1" });
  const filePath = fixturePath("version.v");
  const stamp = { mtimeMs: 20, size: 60 };
  const value = parsedFile("version.v");

  cache.put(filePath, stamp, value);
  assert.equal(cache.get(filePath, stamp), value);

  cache.setToolVersion("2");
  assert.equal(cache.version, "2");
  assert.equal(cache.size, 0);
  assert.equal(cache.stats().invalidations, 1);
  assert.equal(cache.get(filePath, stamp), undefined);
  assert.equal(cache.stats().misses, 1);

  const next = parsedFile("version.v");
  cache.put(filePath, stamp, next);
  assert.equal(cache.get(filePath, stamp), next);

  cache.setToolVersion("2");
  assert.equal(cache.size, 1);
  assert.equal(cache.stats().invalidations, 1);
});

test("evicts the least recently used entry when the bound is exceeded", () => {
  const cache = new DeclarationCache({ maxEntries: 2, toolVersion: "v1" });
  const first = fixturePath("a.v");
  const second = fixturePath("b.v");
  const third = fixturePath("c.v");
  const stamp = { size: 1 };

  cache.put(first, stamp, parsedFile("a.v"));
  cache.put(second, stamp, parsedFile("b.v"));
  assert.equal(cache.get(first, stamp).filePath, fixturePath("a.v"));

  cache.put(third, stamp, parsedFile("c.v"));

  assert.equal(cache.size, 2);
  assert.equal(cache.has(first, stamp), true);
  assert.equal(cache.has(third, stamp), true);
  assert.equal(cache.has(second, stamp), false);
  assert.equal(cache.stats().evictions, 1);
  assert.deepEqual(
    cache.entries().map((entry) => entry.path),
    [canonicalPath(first), canonicalPath(third)],
  );

  assert.equal(cache.get(second, stamp), undefined);
  assert.equal(cache.stats().misses, 1);
});

test("evicts deterministically when no entry was accessed", () => {
  const cache = new DeclarationCache({ maxEntries: 2, toolVersion: "v1" });
  const first = fixturePath("first.v");
  const second = fixturePath("second.v");
  const third = fixturePath("third.v");
  const stamp = { mtimeMs: 1 };

  cache.put(first, stamp, parsedFile("first.v"));
  cache.put(second, stamp, parsedFile("second.v"));
  cache.put(third, stamp, parsedFile("third.v"));

  assert.equal(cache.has(first, stamp), false);
  assert.equal(cache.has(second, stamp), true);
  assert.equal(cache.has(third, stamp), true);
  assert.deepEqual(
    cache.entries().map((entry) => entry.path),
    [canonicalPath(second), canonicalPath(third)],
  );
});

test("replacing an entry refreshes its recency", () => {
  const cache = new DeclarationCache({ maxEntries: 2, toolVersion: "v1" });
  const first = fixturePath("first.v");
  const second = fixturePath("second.v");
  const third = fixturePath("third.v");

  cache.put(first, { size: 1 }, parsedFile("first.v"));
  cache.put(second, { size: 1 }, parsedFile("second.v"));
  cache.put(first, { size: 2 }, parsedFile("first.v"));
  cache.put(third, { size: 1 }, parsedFile("third.v"));

  assert.equal(cache.has(first, { size: 2 }), true);
  assert.equal(cache.has(first, { size: 1 }), false);
  assert.equal(cache.has(second, { size: 1 }), false);
  assert.equal(cache.has(third, { size: 1 }), true);
  assert.equal(cache.size, 2);
});

test("has() does not perturb statistics or recency", () => {
  const cache = new DeclarationCache({ maxEntries: 2, toolVersion: "v1" });
  const first = fixturePath("a.v");
  const second = fixturePath("b.v");
  const third = fixturePath("c.v");
  const stamp = { size: 1 };

  cache.put(first, stamp, parsedFile("a.v"));
  cache.put(second, stamp, parsedFile("b.v"));
  assert.equal(cache.has(first, stamp), true);
  assert.equal(cache.get(first, stamp).filePath, fixturePath("a.v"));

  // The get moved `first` to most-recently-used; `second` is next to evict.
  cache.put(third, stamp, parsedFile("c.v"));
  assert.equal(cache.has(first, stamp), true);
  assert.equal(cache.has(second, stamp), false);
  assert.equal(cache.stats().hits, 1);
});

test("invalidate and clear remove entries and count removals", () => {
  const cache = new DeclarationCache({ maxEntries: 4, toolVersion: "v1" });
  const filePath = fixturePath("clear.v");
  const stamp = { size: 10 };

  cache.put(filePath, stamp, parsedFile("clear.v"));
  assert.equal(cache.invalidate(filePath), true);
  assert.equal(cache.invalidate(filePath), false);
  assert.equal(cache.size, 0);
  assert.equal(cache.stats().invalidations, 1);
  assert.equal(cache.get(filePath, stamp), undefined);

  cache.put(filePath, stamp, parsedFile("clear.v"));
  cache.clear();
  assert.equal(cache.size, 0);
  assert.deepEqual(cache.entries(), []);
  assert.equal(cache.stats().clears, 1);

  cache.put(filePath, stamp, parsedFile("clear.v"));
  assert.equal(cache.get(filePath, stamp).filePath, fixturePath("clear.v"));
});

test("supports a zero-entry bound and reports refused stores", () => {
  const cache = new DeclarationCache({ maxEntries: 0, toolVersion: "v1" });
  const filePath = fixturePath("zero.v");
  const stamp = { size: 1 };

  assert.equal(cache.put(filePath, stamp, parsedFile("zero.v")), false);
  assert.equal(cache.size, 0);
  assert.equal(cache.get(filePath, stamp), undefined);
  assert.equal(cache.stats().evictions, 1);
  assert.equal(cache.stats().puts, 1);
});

test("normalizes stamps without mutating caller objects and rejects bad stamps", () => {
  const cache = new DeclarationCache({ maxEntries: 2, toolVersion: "v1" });
  const filePath = fixturePath("stamp.v");
  const value = parsedFile("stamp.v");
  const stamp = { mtimeMs: 5 };

  cache.put(filePath, stamp, value);
  assert.deepEqual(stamp, { mtimeMs: 5 });
  assert.deepEqual(cache.entries()[0].stamp, { mtimeMs: 5 });
  assert.equal(cache.get(filePath, { mtimeMs: 5 }), value);

  assert.throws(() => cache.put(filePath, { mtimeMs: Number.NaN }, value), RangeError);
  assert.throws(() => cache.put(filePath, { mtimeMs: -1 }, value), RangeError);
  assert.throws(() => cache.put(filePath, { size: -1 }, value), RangeError);
  assert.throws(() => cache.put(filePath, { size: 1.5 }, value), RangeError);
  assert.throws(() => cache.put(filePath, { hash: 7 }, value), TypeError);
  assert.throws(() => new DeclarationCache({ maxEntries: -1 }), RangeError);
  assert.throws(() => new DeclarationCache({ maxEntries: 1.5 }), RangeError);
  assert.throws(() => cache.setToolVersion(null), TypeError);

  // Failed stamps leave the retained entry untouched.
  assert.equal(cache.size, 1);
  assert.equal(cache.get(filePath, { mtimeMs: 5 }), value);
});
