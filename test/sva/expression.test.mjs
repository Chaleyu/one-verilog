import assert from "node:assert/strict";
import { test } from "node:test";

import {
  parseSvaExpression,
  parseSvaGuardAnnotations,
} from "../../dist/sva/index.js";

test("finite guard parser canonicalizes identifiers, literals, and precedence", () => {
  const parsed = parseSvaExpression(
    "enable && (mode == 2'b01 || !fault)",
  );
  assert.equal(parsed.ok, true);
  assert.equal(
    parsed.expression,
    "(enable && ((mode == 2'b01) || !(fault)))",
  );
  assert.deepEqual(parsed.identifiers, ["enable", "fault", "mode"]);
});

test("finite guard parser rejects calls, assignment, indexing, strings, and injections", () => {
  const invalid = [
    "property(enable)",
    "$past(enable)",
    "enable = 1",
    "enable[3:0]",
    "mode ? enable : fault",
    "\"text\"",
    "enable); assert property (1'b1",
    "enable &&& fault",
    "2026-10-31",
  ];
  for (const expression of invalid) {
    const parsed = parseSvaExpression(expression);
    assert.equal(parsed.ok, false, expression);
    assert.equal(parsed.diagnostic.code, "invalid-guard");
    assert.equal(parsed.diagnostic.severity, "error");
  }
});

test("source annotations expose only iff and disable_iff with validated expressions", () => {
  const parsed = parseSvaGuardAnnotations(
    "a->b $iff (enable && !fault)$ $disable_iff (rst_n && clk_en)$ label",
  );
  assert.deepEqual(parsed.diagnostics, []);
  assert.deepEqual(parsed.guards.iff, ["(enable && !(fault))"]);
  assert.deepEqual(parsed.guards.disableIff, ["(rst_n && clk_en)"]);

  const invalid = parseSvaGuardAnnotations(
    "a->b $iff (enable); assert property (1'b1)$",
  );
  assert.equal(invalid.guards.iff, undefined);
  assert.equal(invalid.diagnostics.length, 1);
  assert.equal(invalid.diagnostics[0].code, "invalid-guard");

  const unsupported = parseSvaGuardAnnotations(
    "a->b $&(enable)$",
  );
  assert.equal(unsupported.diagnostics.length, 1);
  assert.match(unsupported.diagnostics[0].message, /unsupported/iu);
});
