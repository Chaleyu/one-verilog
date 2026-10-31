import assert from "node:assert/strict";
import { test } from "node:test";

import { ToolRunError } from "../../dist/core/ToolRunner.js";
import { FormatTaskGate } from "../../dist/format/FormatTaskGate.js";

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

test("FormatTaskGate transfers slots without exceeding two active tasks", async () => {
  const gate = new FormatTaskGate();
  let active = 0;
  let maximumActive = 0;

  await Promise.all(
    Array.from({ length: 12 }, async () => gate.run(
      undefined,
      5_000,
      async () => {
        active += 1;
        maximumActive = Math.max(maximumActive, active);
        await delay(10);
        active -= 1;
      },
    )),
  );

  assert.equal(maximumActive, 2);
});

test("FormatTaskGate timeout includes time spent waiting for a slot", async () => {
  const gate = new FormatTaskGate();
  const first = gate.run(undefined, 5_000, () => delay(200));
  const second = gate.run(undefined, 5_000, () => delay(200));
  const queued = gate.run(undefined, 40, () => Promise.resolve());

  await assert.rejects(queued, (error) => {
    assert.ok(error instanceof ToolRunError);
    assert.equal(error.code, "timeout");
    return true;
  });
  await Promise.all([first, second]);
});

test("FormatTaskGate removes a cancelled queued request", async () => {
  const gate = new FormatTaskGate();
  const controller = new AbortController();
  const first = gate.run(undefined, 5_000, () => delay(100));
  const second = gate.run(undefined, 5_000, () => delay(100));
  const queued = gate.run(controller.signal, 5_000, () => Promise.resolve());
  controller.abort();

  await assert.rejects(queued, (error) => {
    assert.ok(error instanceof ToolRunError);
    assert.equal(error.code, "aborted");
    return true;
  });
  await Promise.all([first, second]);

  let ran = false;
  await gate.run(undefined, 1_000, async () => {
    ran = true;
  });
  assert.equal(ran, true);
});
