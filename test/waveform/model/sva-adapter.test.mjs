import assert from "node:assert/strict";
import { test } from "node:test";

import {
  parseJwave,
  toSvaWaveInput,
} from "../../../dist/waveform/model/index.js";

function timingDocument(value) {
  const parsed = parseJwave(JSON.stringify(value));
  assert.equal(parsed.ok, true, JSON.stringify(parsed.diagnostics));
  return parsed.document;
}

test("maps node samples using index * period - phase rather than character delta", () => {
  const document = timingDocument({
    signal: [
      {
        name: "source",
        wave: "0000",
        node: "..a.",
        period: 2,
        phase: 1,
      },
      {
        name: "target",
        wave: "00000",
        node: "....b",
        period: 1,
        phase: 0,
      },
    ],
    edge: ["a->b"],
    clock: { signal: "clk", edge: "posedge" },
    reset: { signal: "rst_n", active: "low" },
    conditions: [{ name: "enable", when: "high" }],
    custom_properties: [{ name: "future_rule", enabled: true }],
  });
  const result = toSvaWaveInput(document);
  assert.equal(result.supported, true, JSON.stringify(result.diagnostics));
  assert.equal(result.handoff.nodes.get("a").index, 2);
  assert.equal(result.handoff.nodes.get("a").time, 3);
  assert.equal(result.handoff.nodes.get("b").index, 4);
  assert.equal(result.handoff.nodes.get("b").time, 4);
  assert.equal(result.handoff.edges[0].sampleDelta, 1);
  assert.equal(result.handoff.edges[0].from.signal, "source");
  assert.equal(result.handoff.edges[0].to.signal, "target");
  assert.deepEqual(result.handoff.clock, {
    signal: "clk",
    edge: "posedge",
  });
  assert.deepEqual(result.handoff.reset, {
    signal: "rst_n",
    active: "low",
  });
  assert.deepEqual(result.handoff.conditions, [{
    name: "enable",
    when: "high",
  }]);
  assert.deepEqual(result.handoff.customProperties, [{
    name: "future_rule",
    enabled: true,
  }]);
});

test("rejects fractional sampling without rounding", () => {
  const document = timingDocument({
    signal: [
      { name: "a", wave: "001", node: ".a.", phase: 0.5 },
      { name: "b", wave: "0001", node: "...b" },
    ],
    edge: ["a->b"],
  });
  const result = toSvaWaveInput(document);
  assert.equal(result.supported, false);
  assert.ok(result.diagnostics.some((item) =>
    item.code === "unsupported-sva-sampling"
    && /0\.5/.test(item.message)));
});

test("allows fractional phase only when the resulting sample time is an integer", () => {
  const document = timingDocument({
    signal: [
      { name: "a", wave: "00", node: ".a", period: 2, phase: 1 },
      { name: "b", wave: "000", node: "..b" },
    ],
    edge: ["a->b"],
  });
  const result = toSvaWaveInput(document);
  assert.equal(result.supported, true, JSON.stringify(result.diagnostics));
  assert.equal(result.handoff.nodes.get("a").time, 1);
  assert.equal(result.handoff.edges[0].sampleDelta, 1);
});

test("rejects negative delays, subcycles, and analog timing instead of guessing", () => {
  const negative = timingDocument({
    signal: [
      { name: "a", wave: "001", node: "..a" },
      { name: "b", wave: "01", node: ".b" },
    ],
    edge: ["a->b"],
  });
  const negativeResult = toSvaWaveInput(negative);
  assert.equal(negativeResult.supported, false);
  assert.ok(negativeResult.diagnostics.some((item) =>
    /backwards/.test(item.message)));

  const subcycle = timingDocument({
    signal: [{ name: "a", wave: "0<1>0", node: "..a.." }],
    edge: ["a->a"],
  });
  const subcycleResult = toSvaWaveInput(subcycle);
  assert.equal(subcycleResult.supported, false);
  assert.ok(subcycleResult.diagnostics.some((item) =>
    /Sub-cycle|non-uniform/.test(item.message)));

  const analog = timingDocument({
    signal: [{ name: "a", wave: ["pw", { d: "m0,0 l1,1" }], node: "a" }],
    edge: ["a->a"],
  });
  const analogResult = toSvaWaveInput(analog);
  assert.equal(analogResult.supported, false);
  assert.ok(analogResult.diagnostics.some((item) =>
    /string signal name and uniform wave timing/.test(item.message)));
});

test("flattens chained upstream SVA edges into timed segments", () => {
  const document = timingDocument({
    signal: [
      { name: "a", wave: "0000", node: "a..." },
      { name: "b", wave: "0000", node: ".b.." },
      { name: "c", wave: "0000", node: "..c." },
    ],
    edge: ["a~>b~>c chain"],
  });
  const result = toSvaWaveInput(document);
  assert.equal(result.supported, true, JSON.stringify(result.diagnostics));
  assert.deepEqual(
    result.handoff.edges.map((edge) => [
      edge.from.name,
      edge.to.name,
      edge.shape,
      edge.sampleDelta,
    ]),
    [
      ["a", "b", "~>", 1],
      ["b", "c", "~>", 1],
    ],
  );
  assert.equal(result.handoff.edges[0].edgeLabel, "chain");
});

test("rejects nodes beyond the lane wave length", () => {
  const document = timingDocument({
    signal: [{ name: "a", wave: "01", node: "...a" }],
    edge: ["a->a"],
  });
  const result = toSvaWaveInput(document);
  assert.equal(result.supported, false);
  assert.ok(result.diagnostics.some((item) =>
    /beyond the wave pattern length/.test(item.message)));
});

test("returns an explicit unsupported result for assign and reg roots", () => {
  const assign = parseJwave(JSON.stringify({
    assign: [["out", ["&", "a", "b"]]],
  }));
  const reg = parseJwave(JSON.stringify({
    reg: [{ bits: 8, name: "CTRL" }],
  }));
  assert.equal(assign.ok, true);
  assert.equal(reg.ok, true);

  for (const document of [assign.document, reg.document]) {
    const result = toSvaWaveInput(document);
    assert.equal(result.supported, false);
    assert.ok(result.diagnostics.some((item) =>
      item.code === "unsupported-sva-root"));
  }
});
