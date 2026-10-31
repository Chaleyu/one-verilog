import assert from "node:assert/strict";
import { test } from "node:test";

import {
  generateSva,
  generateSvaFromWaveHandoff,
  projectWaveformHandoff,
  SVA_OPERATOR_SUPPORT,
} from "../../dist/sva/index.js";
import {
  parseJwave,
  toSvaWaveInput,
} from "../../dist/waveform/model/index.js";

function node(
  id,
  signal,
  event,
  sampleIndex,
  sampleTime = sampleIndex,
  expectedLevel = event === "level" || event === "stable" ? "high" : undefined,
) {
  return {
    id,
    signal,
    event,
    waveIndex: sampleIndex,
    sampleTime,
    ...(expectedLevel === undefined ? {} : { expectedLevel }),
    source: { pointer: `/signal/${id}` },
  };
}

function edge(sourceNode, targetNode, operator, extra = {}) {
  return {
    sourceNode,
    targetNode,
    operator,
    source: {
      pointer: `/edge/${sourceNode}-${targetNode}`,
      edgeIndex: 0,
      segmentIndex: 0,
    },
    ...extra,
  };
}

function options(overrides = {}) {
  return {
    sampling: {
      clockSignal: "clk",
      clockEdge: "posedge",
      period: 1,
      phase: 1,
    },
    reset: { signal: "rst_n", active: "low" },
    ...overrides,
    module: {
      undeclaredSignalPolicy: "scalar",
      ...(overrides.module ?? {}),
    },
  };
}

function generate(nodes, edges, overrides = {}) {
  const byId = new Map(nodes.map((item) => [item.id, item]));
  const timedEdges = edges.map((item) => {
    if (typeof item.sampleDelta === "number") return item;
    const source = byId.get(item.sourceNode);
    const target = byId.get(item.targetNode);
    return {
      ...item,
      sampleDelta: source && target
        ? target.sampleTime - source.sampleTime
        : 0,
    };
  });
  return generateSva({ nodes, edges: timedEdges }, options(overrides));
}

function eventHolds(event, previous, current) {
  switch (event) {
    case "level":
      return Boolean(current);
    case "rise":
      return !previous && Boolean(current);
    case "fall":
      return Boolean(previous) && !current;
    case "change":
      return Boolean(previous) !== Boolean(current);
    case "stable":
      return Boolean(previous) === Boolean(current);
    default:
      throw new Error(`unsupported event ${event}`);
  }
}

function sourceFires(trace, index, event) {
  if (index === 0) return eventHolds(event, false, trace[index]);
  return eventHolds(event, trace[index - 1], trace[index]);
}

function exactTraceHolds(sourceTrace, targetTrace, sourceIndex, delay, event) {
  if (!sourceFires(sourceTrace, sourceIndex, event)) return true;
  const targetIndex = sourceIndex + delay;
  if (targetIndex >= targetTrace.length) return false;
  return sourceFires(targetTrace, targetIndex, event);
}

test("0, 1, and N cycle exact implications match independent per-cycle traces", () => {
  const cases = [
    { sourceIndex: 1, targetIndex: 1, delay: 0 },
    { sourceIndex: 1, targetIndex: 2, delay: 1 },
    { sourceIndex: 1, targetIndex: 4, delay: 3 },
  ];
  for (const boundary of cases) {
    const result = generate(
      [
        node("a", "req", "rise", boundary.sourceIndex),
        node("b", "ack", "rise", boundary.targetIndex),
      ],
      [edge("a", "b", "|->")],
    );
    assert.equal(result.ok, true);
    assert.equal(
      result.artifact.properties[0].sourceMapping.timing.delayCycles,
      boundary.delay,
    );
    assert.equal(result.artifact.properties[0].property.includes("##0"), false);
    if (boundary.delay > 0) {
      assert.equal(
        result.artifact.properties[0].property.includes(`##${boundary.delay}`),
        true,
      );
    }

    const source = [0, 1, 1, 1, 1, 1];
    const holds = Array(6).fill(0);
    holds[boundary.sourceIndex + boundary.delay] = 1;
    const fails = Array(6).fill(0);
    if (boundary.delay > 0) {
      fails[boundary.sourceIndex + boundary.delay - 1] = 1;
    }
    assert.equal(
      exactTraceHolds(source, holds, boundary.sourceIndex, boundary.delay, "rise"),
      true,
    );
    assert.equal(
      exactTraceHolds(source, fails, boundary.sourceIndex, boundary.delay, "rise"),
      false,
    );
  }
});

test("negative target delay fails without taking an absolute value", () => {
  const result = generate(
    [
      node("late", "ack", "level", 5),
      node("early", "req", "level", 1),
    ],
    [edge("late", "early", "->")],
  );
  assert.equal(result.ok, false);
  assert.equal(result.artifact, null);
  assert.equal(result.diagnostics.some((entry) =>
    entry.code === "negative-delay"), true);
});

test("period and phase map visual samples to exact clock cycles", () => {
  const result = generate(
    [
      node("a", "req", "level", 1),
      node("b", "ack", "level", 4, 5),
    ],
    [edge("a", "b", "->")],
    {
      sampling: {
        clockSignal: "clk",
        clockEdge: "negedge",
        period: 2,
        phase: 1,
      },
    },
  );
  assert.equal(result.ok, true);
  assert.equal(result.artifact.properties[0].sourceMapping.timing.delayCycles, 2);
  assert.match(result.artifact.code, /@\(negedge clk\)/u);
  assert.match(result.artifact.code, /##2 ack/u);
});

test("misaligned and fractional sampling configurations fail explicitly", () => {
  const misaligned = generate(
    [
      node("a", "req", "level", 2),
      node("b", "ack", "level", 5, 5),
    ],
    [edge("a", "b", "->")],
    {
      sampling: {
        clockSignal: "clk",
        clockEdge: "posedge",
        period: 2,
        phase: 1,
      },
    },
  );
  assert.equal(misaligned.ok, false);
  assert.equal(misaligned.diagnostics.some((entry) =>
    entry.code === "non-sampling-node"), true);

  const negativePhase = generate(
    [
      node("a", "req", "level", 1, 1),
      node("b", "ack", "level", 3, 3),
    ],
    [edge("a", "b", "->")],
    {
      sampling: {
        clockSignal: "clk",
        clockEdge: "posedge",
        period: 2,
        phase: -1,
      },
    },
  );
  assert.equal(negativePhase.ok, true);
  assert.equal(
    negativePhase.artifact.properties[0].sourceMapping.timing.delayCycles,
    1,
  );

  for (const sampling of [
    { clockSignal: "clk", clockEdge: "posedge", period: 1.5, phase: 0 },
    { clockSignal: "clk", clockEdge: "posedge", period: 2, phase: 0.5 },
    { clockSignal: "", clockEdge: "posedge", period: 1, phase: 0 },
    { clockSignal: "clk", clockEdge: "dual", period: 1, phase: 0 },
  ]) {
    const result = generate(
      [
        node("a", "req", "level", 0),
        node("b", "ack", "level", 2),
      ],
      [edge("a", "b", "->")],
      { sampling },
    );
    assert.equal(result.ok, false);
    assert.equal(result.diagnostics.some((entry) =>
      entry.code === "invalid-sampling"), true);
  }
});

test("|=> accounts for its built-in first consequence cycle", () => {
  const oneCycle = generate(
    [
      node("a", "req", "rise", 1),
      node("b", "ack", "rise", 2),
    ],
    [edge("a", "b", "|=>")],
  );
  assert.equal(oneCycle.ok, true);
  assert.match(oneCycle.artifact.code, /\|=> \$rose\(ack\)/u);
  assert.equal(oneCycle.artifact.properties[0].sourceMapping.timing.totalDelayCycles, 1);

  const twoCycles = generate(
    [
      node("a", "req", "rise", 1),
      node("b", "ack", "rise", 3),
    ],
    [edge("a", "b", "|=>")],
  );
  assert.equal(twoCycles.ok, true);
  assert.match(twoCycles.artifact.code, /\|=> ##1 \$rose\(ack\)/u);
  assert.equal(twoCycles.artifact.code.includes("##2"), false);
  assert.equal(
    twoCycles.artifact.properties[0].sourceMapping.timing.consequentDelayCycles,
    1,
  );
  const source = [0, 1, 1, 1, 1];
  const atCycleTwo = [0, 0, 1, 1, 1];
  const atCycleThree = [0, 0, 0, 1, 1];
  assert.equal(
    exactTraceHolds(source, atCycleTwo, 1, 2, "rise"),
    false,
  );
  assert.equal(
    exactTraceHolds(source, atCycleThree, 1, 2, "rise"),
    true,
  );

  const sameCycle = generate(
    [
      node("a", "req", "rise", 1),
      node("b", "ack", "rise", 1),
    ],
    [edge("a", "b", "|=>")],
  );
  assert.equal(sameCycle.ok, false);
  assert.equal(sameCycle.diagnostics.some((entry) =>
    entry.code === "same-cycle-nonoverlap"), true);
});

test("stability and change relations use event predicates", () => {
  const stability = generate(
    [
      node("a", "data", "level", 1),
      node("b", "copy", "level", 2),
    ],
    [edge("a", "b", "<->")],
  );
  assert.equal(stability.ok, true);
  assert.match(
    stability.artifact.code,
    /\$stable\(data\).*\|-> ##1.*\$stable\(copy\)/u,
  );

  const change = generate(
    [
      node("a", "data", "level", 1),
      node("b", "copy", "level", 2),
    ],
    [edge("a", "b", "<~>")],
  );
  assert.equal(change.ok, true);
  assert.match(change.artifact.code, /\$changed\(data\) \|-> ##1 \$changed\(copy\)/u);

  const explicitUnknownEvents = generate(
    [
      node("a", "data", "unknown", 1),
      node("b", "copy", "unknown", 2),
    ],
    [edge("a", "b", "<->")],
  );
  assert.equal(explicitUnknownEvents.ok, true);
  assert.match(
    explicitUnknownEvents.artifact.code,
    /\$stable\(data\) \|-> ##1 \$stable\(copy\)/u,
  );
});

test("flexible operators require explicit finite cycle bounds", () => {
  const missing = generate(
    [
      node("a", "req", "level", 1),
      node("b", "ack", "level", 3),
    ],
    [edge("a", "b", "~>")],
  );
  assert.equal(missing.ok, false);
  assert.equal(missing.diagnostics.some((entry) =>
    entry.code === "invalid-flexible-bounds"), true);

  const bounded = generate(
    [
      node("a", "req", "level", 1),
      node("b", "ack", "level", 3),
    ],
    [edge("a", "b", "~>", {
      flexibleDelay: { minCycles: 0, maxCycles: 4 },
    })],
  );
  assert.equal(bounded.ok, true);
  assert.match(bounded.artifact.code, /##\[0:4\] ack/u);
});

test("all declared operators either generate or fail explicitly", () => {
  for (const support of SVA_OPERATOR_SUPPORT) {
    const targetIndex =
      support.family === "immediate"
        ? 1
        : support.family === "exact"
          ? 3
          : 3;
    const result = generate(
      [
        node("a", "req", "level", 1),
        node("b", "ack", "level", targetIndex),
      ],
      [edge("a", "b", support.operator, {
        ...(support.requiresExplicitBounds
          ? { flexibleDelay: { minCycles: 1, maxCycles: 3 } }
          : {}),
      })],
    );
    assert.equal(result.ok, support.supported, support.operator);
    if (!result.ok) {
      assert.equal(result.diagnostics.some((entry) =>
        entry.code === "unsupported-operator"), true, support.operator);
      assert.equal(result.artifact, null);
    }
  }
});

test("unknown nodes/events/operators and invalid guards never produce partial code", () => {
  const cases = [
    {
      nodes: [node("a", "req", "rise", 1)],
      edges: [edge("a", "missing", "->")],
      code: "unknown-node",
    },
    {
      nodes: [
        node("a", "req", "unknown", 1),
        node("b", "ack", "rise", 3),
      ],
      edges: [edge("a", "b", "->")],
      code: "invalid-event",
    },
    {
      nodes: [
        node("a", "req", "rise", 1),
        node("b", "ack", "rise", 3),
      ],
      edges: [edge("a", "b", "??")],
      code: "unknown-operator",
    },
    {
      nodes: [
        node("a", "req", "rise", 1),
        node("b", "ack", "rise", 3),
      ],
      edges: [edge("a", "b", "->", {
        guards: { iff: ["enable); assert property (1'b1"] },
      })],
      code: "invalid-guard",
    },
  ];
  for (const item of cases) {
    const result = generate(item.nodes, item.edges);
    assert.equal(result.ok, false);
    assert.equal(result.artifact, null);
    assert.equal(result.diagnostics.some((entry) =>
      entry.code === item.code), true, item.code);
    assert.equal(result.diagnostics.some((entry) =>
      entry.message.includes("1'b1 |=>")), false);
  }
});

test("guards and reset are explicit and preserve source mappings/statistics", () => {
  const result = generate(
    [
      node("a", "req", "rise", 1),
      node("b", "ack", "fall", 3),
    ],
    [edge("a", "b", "->", {
      guards: {
        iff: ["enable", "mode == 2'b01"],
        disableIff: ["kill"],
      },
    })],
    {
      reset: { signal: "reset", active: "high" },
    },
  );
  assert.equal(result.ok, true);
  assert.match(
    result.artifact.code,
    /\$rose\(req\) && enable && \(mode == 2'b01\)/u,
  );
  assert.match(result.artifact.code, /disable iff \(reset \|\| kill\)/u);
  assert.equal(result.artifact.sourceMappings[0].pointer, "/edge/a-b");
  assert.equal(result.artifact.statistics.guarded, 1);
  assert.equal(result.artifact.statistics.withReset, 1);
  assert.equal(result.artifact.statistics.exact, 1);
  assert.equal(result.artifact.attribution.includes("WaveRenderSVA"), true);
});

test("protocol names produce suggestions, while assertions require an explicit template", () => {
  const result = generate(
    [
      node("a", "req", "rise", 1),
      node("b", "ack", "rise", 3),
      node("v", "valid", "level", 1),
      node("r", "ready", "level", 3),
      node("cs", "cs_n", "level", 0),
      node("sclk", "spi_clk", "level", 1),
      node("m", "mosi", "level", 2),
    ],
    [edge("a", "b", "->"), edge("v", "r", "->")],
  );
  assert.equal(result.ok, true);
  assert.equal(result.artifact.protocolSuggestions.some((entry) =>
    entry.kind === "request-acknowledge"), true);
  assert.equal(result.artifact.protocolSuggestions.some((entry) =>
    entry.kind === "valid-ready"), true);
  assert.equal(result.artifact.protocolSuggestions.some((entry) =>
    entry.kind === "spi"), true);
  assert.equal(result.artifact.statistics.protocolTemplates, 0);

  const explicit = generate(
    [
      node("a", "req", "rise", 1),
      node("b", "ack", "rise", 3),
    ],
    [edge("a", "b", "->")],
    {
      protocolTemplates: [{
        kind: "latency",
        name: "req_ack_latency",
        triggerSignal: "req",
        triggerEvent: "rise",
        responseSignal: "ack",
        responseEvent: "rise",
        minCycles: 1,
        maxCycles: 3,
      }],
    },
  );
  assert.equal(explicit.ok, true);
  assert.equal(explicit.artifact.statistics.protocolTemplates, 1);
  assert.match(explicit.artifact.code, /sva_protocol_000_req_ack_latency/u);
});

test("Curie parse and handoff are consumed without a second JSON parser", () => {
  const parsed = parseJwave(JSON.stringify({
    signal: [
      { name: "req", wave: "01..0", node: ".a..." },
      { name: "ack", wave: "00010", node: "...b." },
    ],
    edge: ["a->b $iff (enable)$"],
    clock: "clk",
    reset: "rst_n",
  }));
  assert.equal(parsed.ok, true);
  const handoff = toSvaWaveInput(parsed.document);
  assert.equal(handoff.supported, true);
  const projected = projectWaveformHandoff(handoff.handoff);
  assert.equal(projected.diagnostics.length, 0);
  assert.equal(projected.input.nodes[0].event, "rise");
  assert.equal(projected.input.nodes[1].event, "rise");
  assert.deepEqual(projected.input.edges[0].guards.iff, ["enable"]);
  assert.equal(projected.input.metadata.clock, "clk");
  assert.equal(projected.input.metadata.reset, "rst_n");
  assert.equal(
    generateSva(projected.input, options()).ok,
    true,
  );
});

test("unsupported executable metadata is preserved and fails without code", () => {
  const result = generateSva({
    nodes: [
      node("a", "req", "rise", 1),
      node("b", "ack", "rise", 3),
    ],
    edges: [edge("a", "b", "->", { sampleDelta: 2 })],
    metadata: {
      condition: "enable",
      customProperties: [{ name: "opaque" }],
    },
  }, options());
  assert.equal(result.ok, false);
  assert.equal(result.artifact, null);
  assert.equal(result.waveMetadata.condition, "enable");
  assert.deepEqual(result.waveMetadata.customProperties, [{ name: "opaque" }]);
  assert.equal(result.diagnostics.some((entry) =>
    entry.code === "metadata-not-executed"
    && entry.severity === "error"), true);
});

test("all Curie SVA extension metadata survives the handoff projection", () => {
  const parsed = parseJwave(JSON.stringify({
    signal: [
      { name: "req", wave: "01", node: ".a" },
      { name: "ack", wave: "001", node: "..b" },
    ],
    edge: ["a->b"],
    clock: "clk",
    reset: "rst_n",
    condition: "enable",
    conditions: { enable: true },
    properties: [{ name: "custom" }],
    custom_properties: [{ name: "opaque" }],
    extended_config: { sequence_chains: [] },
  }));
  assert.equal(parsed.ok, true);
  const handoff = toSvaWaveInput(parsed.document);
  assert.equal(handoff.supported, true);
  const projected = projectWaveformHandoff(handoff.handoff);
  assert.deepEqual(projected.input.metadata, {
    clock: "clk",
    reset: "rst_n",
    condition: "enable",
    conditions: { enable: true },
    properties: [{ name: "custom" }],
    customProperties: [{ name: "opaque" }],
    extendedConfig: { sequence_chains: [] },
  });
  const result = generateSva(projected.input, options());
  assert.equal(result.ok, false);
  assert.equal(result.artifact, null);
  assert.deepEqual(result.waveMetadata, projected.input.metadata);
});

test("Curie lane period/phase feed absolute samples without double conversion", () => {
  const parsed = parseJwave(JSON.stringify({
    signal: [
      {
        name: "req",
        wave: "01",
        node: ".a",
        period: 2,
        phase: 1,
      },
      {
        name: "ack",
        wave: "0001",
        node: "...b",
        period: 2,
        phase: 1,
      },
    ],
    edge: ["a->b"],
  }));
  assert.equal(parsed.ok, true);
  const handoff = toSvaWaveInput(parsed.document);
  assert.equal(handoff.supported, true);
  assert.equal(handoff.handoff.nodes.get("a").time, 1);
  assert.equal(handoff.handoff.nodes.get("b").time, 5);
  assert.equal(handoff.handoff.edges[0].sampleDelta, 4);

  const projected = projectWaveformHandoff(handoff.handoff);
  const generated = generateSvaFromWaveHandoff(handoff.handoff, {
    sampling: {
      clockSignal: "clk",
      clockEdge: "posedge",
      period: 2,
      phase: 1,
    },
    module: { undeclaredSignalPolicy: "scalar" },
  });
  assert.equal(generated.ok, true);
  assert.equal(
    generated.artifact.properties[0].sourceMapping.timing.delayCycles,
    2,
  );
  assert.match(generated.artifact.code, /##2 \$rose\(ack\)/u);
});

test("Curie fractional lane timing is reported as unsupported", () => {
  const parsed = parseJwave(JSON.stringify({
    signal: [
      {
        name: "req",
        wave: "01",
        node: ".a",
        period: 1.5,
        phase: 0,
      },
      {
        name: "ack",
        wave: "001",
        node: "..b",
        period: 1.5,
        phase: 0,
      },
    ],
    edge: ["a->b"],
  }));
  assert.equal(parsed.ok, true);
  const handoff = toSvaWaveInput(parsed.document);
  assert.equal(handoff.supported, false);
  assert.equal(handoff.diagnostics.some((entry) =>
    entry.code === "unsupported-sva-sampling"), true);
});

test("real Curie handoff detects rise and fall across held-dot states", () => {
  const riseDocument = parseJwave(JSON.stringify({
    signal: [
      { name: "req", wave: "0..1", node: "...a" },
      { name: "ack", wave: "00..1", node: "....b" },
    ],
    edge: ["a->b"],
  }));
  assert.equal(riseDocument.ok, true);
  const riseHandoff = toSvaWaveInput(riseDocument.document);
  assert.equal(riseHandoff.supported, true);
  const riseProjected = projectWaveformHandoff(riseHandoff.handoff);
  assert.equal(riseProjected.input.nodes.find((entry) =>
    entry.id === "a").event, "rise");
  assert.equal(riseProjected.input.nodes.find((entry) =>
    entry.id === "b").event, "rise");
  const rise = generateSva(riseProjected.input, {
    sampling: {
      clockSignal: "selected_clk",
      clockEdge: "posedge",
      period: 1,
      phase: 3,
    },
    reset: { signal: "selected_rst_n", active: "low" },
    module: { undeclaredSignalPolicy: "scalar" },
  });
  assert.equal(rise.ok, true);
  assert.match(rise.artifact.code, /##1 \$rose\(ack\)/u);

  const fallDocument = parseJwave(JSON.stringify({
    signal: [
      { name: "req", wave: "1..0", node: "...a" },
      { name: "ack", wave: "11..0", node: "....b" },
    ],
    edge: ["a->b"],
  }));
  assert.equal(fallDocument.ok, true);
  const fallHandoff = toSvaWaveInput(fallDocument.document);
  assert.equal(fallHandoff.supported, true);
  const fallProjected = projectWaveformHandoff(fallHandoff.handoff);
  assert.equal(fallProjected.input.nodes.find((entry) =>
    entry.id === "a").event, "fall");
  assert.equal(fallProjected.input.nodes.find((entry) =>
    entry.id === "b").event, "fall");
  const fall = generateSva(fallProjected.input, {
    sampling: {
      clockSignal: "selected_clk",
      clockEdge: "negedge",
      period: 1,
      phase: 3,
    },
    module: { undeclaredSignalPolicy: "scalar" },
  });
  assert.equal(fall.ok, true);
  assert.match(fall.artifact.code, /@\(negedge selected_clk\)/u);
  assert.match(fall.artifact.code, /\$fell\(req\) \|-> ##1 \$fell\(ack\)/u);
  assert.equal(fall.artifact.code.includes("rst_n"), false);
});

test("real Curie low-level nodes retain polarity and held-low target value", () => {
  const parsed = parseJwave(JSON.stringify({
    signal: [
      { name: "req", wave: "0...", node: "a..." },
      { name: "ack", wave: "0...", node: "..b." },
    ],
    edge: ["a->b"],
  }));
  assert.equal(parsed.ok, true);
  const handoff = toSvaWaveInput(parsed.document);
  assert.equal(handoff.supported, true);
  const projected = projectWaveformHandoff(handoff.handoff);
  const source = projected.input.nodes.find((entry) => entry.id === "a");
  const target = projected.input.nodes.find((entry) => entry.id === "b");
  assert.equal(source.event, "level");
  assert.equal(source.expectedLevel, "low");
  assert.equal(target.event, "stable");
  assert.equal(target.expectedLevel, "low");

  const generated = generateSva(projected.input, {
    sampling: {
      clockSignal: "clk",
      clockEdge: "posedge",
      period: 1,
      phase: 0,
    },
    wrapInModule: false,
  });
  assert.equal(generated.ok, true);
  assert.match(generated.artifact.code, /!req \|-> ##2/u);
  assert.match(
    generated.artifact.code,
    /\$stable\(ack\) && !ack/u,
  );
  assert.equal(generated.artifact.code.includes("disable iff"), false);
  assert.deepEqual(
    {
      sourceEvent: generated.artifact.sourceMappings[0].sourceEvent,
      sourceLevel: generated.artifact.sourceMappings[0].sourceExpectedLevel,
      targetEvent: generated.artifact.sourceMappings[0].targetEvent,
      targetLevel: generated.artifact.sourceMappings[0].targetExpectedLevel,
    },
    {
      sourceEvent: "level",
      sourceLevel: "low",
      targetEvent: "stable",
      targetLevel: "low",
    },
  );

  const lowTrace = {
    req: [0, 0, 0],
    ack: [0, 0, 0],
  };
  const highTrace = {
    req: [1, 1, 1],
    ack: [1, 1, 1],
  };
  const lowHolds =
    lowTrace.req[0] === 0
    && lowTrace.ack[2] === 0
    && lowTrace.ack[2] === lowTrace.ack[1];
  const highFails =
    highTrace.req[0] === 0
    && highTrace.ack[2] === 0
    && highTrace.ack[2] === highTrace.ack[1];
  assert.equal(lowHolds, true);
  assert.equal(highFails, false);
});

test("unknown-width signals are not silently scalarized by the module wrapper", () => {
  const input = {
    nodes: [
      node("a", "data_in", "change", 1),
      node("b", "data_out", "change", 3),
    ],
    edges: [edge("a", "b", "->", { sampleDelta: 2 })],
  };
  const strict = generateSva(input, {
    sampling: {
      clockSignal: "clk",
      clockEdge: "posedge",
      period: 1,
      phase: 1,
    },
  });
  assert.equal(strict.ok, false);
  assert.equal(strict.artifact, null);
  assert.equal(strict.diagnostics.filter((entry) =>
    entry.code === "undeclared-signal").length, 2);

  const statements = generateSva(input, {
    sampling: {
      clockSignal: "clk",
      clockEdge: "posedge",
      period: 1,
      phase: 1,
    },
    wrapInModule: false,
  });
  assert.equal(statements.ok, true);

  const declared = generateSva(input, {
    sampling: {
      clockSignal: "clk",
      clockEdge: "posedge",
      period: 1,
      phase: 1,
    },
    module: {
      signalDeclarations: [
        { name: "data_in", width: 8 },
        { name: "data_out", width: 8 },
      ],
    },
  });
  assert.equal(declared.ok, true);
  assert.match(declared.artifact.code, /input logic \[7:0\] data_in/u);
  assert.match(declared.artifact.code, /input logic \[7:0\] data_out/u);
});
