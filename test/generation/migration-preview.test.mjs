import assert from "node:assert/strict";
import { test } from "node:test";

import { createMigrationPreview } from "../../dist/generation/index.js";

test("maps only explicit rules and previews without writing", () => {
  const source = {
    "old.verible.path": "/tools/verible",
    "old.format.width": 100,
    "old.unknown": true,
  };
  const preview = createMigrationPreview({
    sourceSettings: source,
    rules: [
      {
        sourceKey: "old.verible.path",
        targetKey: "hdlToolkit.verible.path",
      },
      {
        sourceKey: "old.format.width",
        targetKey: "hdlToolkit.verible.formatArgs",
        transform: (value) => [`--column_limit=${String(value)}`],
      },
    ],
  });

  assert.equal(preview.ok, true, JSON.stringify(preview.diagnostics));
  assert.equal(preview.content.writesFiles, false);
  assert.equal(preview.content.complete, false);
  assert.deepEqual(preview.content.proposedSettings, {
    "hdlToolkit.verible.path": "/tools/verible",
    "hdlToolkit.verible.formatArgs": ["--column_limit=100"],
  });
  assert.equal(
    preview.content.entries.find((entry) => entry.sourceKey === "old.unknown").status,
    "unsupported",
  );
  assert.deepEqual(source, {
    "old.verible.path": "/tools/verible",
    "old.format.width": 100,
    "old.unknown": true,
  });
});

test("withholds target conflicts and duplicate rule outputs", () => {
  const conflict = createMigrationPreview({
    sourceSettings: { old: "/new" },
    rules: [{ sourceKey: "old", targetKey: "new" }],
    existingTargetSettings: { new: "/existing" },
  });
  assert.equal(conflict.ok, true);
  assert.equal(conflict.content.complete, false);
  assert.deepEqual(conflict.content.proposedSettings, {});
  assert.equal(conflict.content.entries[0].status, "conflict");

  const duplicate = createMigrationPreview({
    sourceSettings: { a: 1, b: 2 },
    rules: [
      { sourceKey: "a", targetKey: "same" },
      { sourceKey: "b", targetKey: "same" },
    ],
  });
  assert.equal(duplicate.ok, false);
  assert.ok(duplicate.diagnostics.some((item) =>
    item.code === "duplicate-member"));
});

test("reports a failing transform instead of guessing a replacement", () => {
  const preview = createMigrationPreview({
    sourceSettings: { old: "invalid" },
    rules: [{
      sourceKey: "old",
      targetKey: "new",
      transform: () => {
        throw new Error("unsupported shape");
      },
    }],
  });
  assert.equal(preview.ok, true);
  assert.equal(preview.content.complete, false);
  assert.deepEqual(preview.content.proposedSettings, {});
  assert.equal(preview.content.entries[0].status, "failed");
  assert.match(preview.content.entries[0].message, /unsupported shape/);
  assert.ok(preview.diagnostics.some((item) =>
    item.code === "invalid-option"));
});
