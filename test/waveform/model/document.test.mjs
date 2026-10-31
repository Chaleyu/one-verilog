import assert from "node:assert/strict";
import { test } from "node:test";

import {
  flattenWaveSignals,
  parseJwave,
} from "../../../dist/waveform/model/index.js";

test("parses timing fields, nested groups, gap rows, anchors, nodes, and edges", () => {
  const source = JSON.stringify({
    $schema: "./jwave.schema.json",
    signal: [
      ["Top",
        {
          name: "clk",
          wave: "p...",
          data: "ignored",
          period: 2,
          phase: 0.5,
          custom_lane: { keep: true },
        },
        ["Nested",
          {},
          { node: ".a.." },
          { name: "bus", wave: "x=..", data: ["head"] },
        ],
      ],
    ],
    edge: ["a->a"],
    gaps: ". 1 s",
    head: { text: "Title", tick: 0, every: 2 },
    foot: { text: ["tspan", "Caption"], tock: "A B" },
    config: {
      hscale: 2,
      hbounds: [0, 4],
      marks: true,
      arcFontSize: 12,
      backend_option: "preserved",
    },
    clock: { signal: "clk", edge: "posedge" },
    reset: "rst_n",
    conditions: [{ name: "enable" }],
    extended_config: { timing_relationships: [] },
    unknown_root_extension: 7,
  });
  const result = parseJwave(source);
  assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
  assert.equal(result.document.rootKey, "signal");
  assert.equal(result.document.config.backend_option, "preserved");
  assert.equal(result.document.extra.unknown_root_extension, 7);
  assert.deepEqual(
    result.document.signal[0].items[0].extra.custom_lane,
    { keep: true },
  );
  assert.deepEqual(result.document.sva.clock, {
    signal: "clk",
    edge: "posedge",
  });
});

test("parses and flattens nested signal groups without dropping blank rows", () => {
  const result = parseJwave(JSON.stringify({
    signal: [
      ["Master",
        { name: "clk", wave: "p.." },
        ["Control", {}, { node: ".a." }],
      ],
      {},
    ],
    edge: ["a->a"],
  }));
  assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
  const rows = flattenWaveSignals(result.document);
  assert.deepEqual(
    rows.map((row) => [row.kind, row.depth, row.pointer]),
    [
      ["lane", 1, "/signal/0/1"],
      ["gap", 2, "/signal/0/2/1"],
      ["anchor", 2, "/signal/0/2/2"],
      ["gap", 0, "/signal/1"],
    ],
  );
  assert.deepEqual(
    rows.map((row) => row.groups.map(String)),
    [["Master"], ["Master", "Control"], ["Master", "Control"], []],
  );
});

test("reports duplicate nodes and missing edge references with pointers", () => {
  const result = parseJwave(JSON.stringify({
    signal: [
      { name: "a", wave: "01", node: ".x" },
      { name: "b", wave: "10", node: ".x" },
    ],
    edge: ["x->y"],
  }));
  assert.equal(result.ok, false);
  assert.ok(result.diagnostics.some((item) =>
    item.code === "duplicate-node"
    && item.pointer === "/signal/1"));
  assert.ok(result.diagnostics.some((item) =>
    item.code === "missing-node-reference"
    && item.pointer === "/edge/0"));
});

test("reports invalid wave, period, phase, config, and head/foot", () => {
  const result = parseJwave(JSON.stringify({
    signal: [
      { name: "bad", wave: "0?1" },
      { name: "periodic", wave: "0", period: 0 },
      { name: "phased", wave: "0", phase: 1000001 },
      { name: "open", wave: "0<1" },
    ],
    config: {
      hscale: 0,
      hbounds: [4, 3],
      marks: "yes",
      skin: "unknown",
    },
    head: { tick: [], every: 0 },
  }));
  assert.equal(result.ok, false);
  const codes = new Set(result.diagnostics.map((item) => item.code));
  assert.ok(codes.has("invalid-wave"));
  assert.ok(codes.has("invalid-period"));
  assert.ok(codes.has("invalid-phase"));
  assert.ok(codes.has("invalid-config"));
  assert.ok(codes.has("invalid-head-foot"));
});

test("accepts renderable assign and reg roots and preserves extensions", () => {
  const assign = parseJwave(JSON.stringify({
    assign: [
      ["out", ["&", "a", "b"]],
      ["deep", ["MUX", "sel", ["|", "a", "c"], "b"]],
    ],
    config: {
      fontWidth: 7.23,
      treeSpacing: 16,
      future_options: { any: true },
    },
    clock: "clk",
  }));
  assert.equal(assign.ok, true, JSON.stringify(assign.diagnostics));
  assert.equal(assign.document.kind, "assign");
  assert.equal(assign.document.assign[1].target, "deep");
  assert.deepEqual(assign.document.config.future_options, { any: true });
  assert.equal(assign.document.sva.clock, "clk");

  const reg = parseJwave(JSON.stringify({
    reg: [
      { bits: 4, name: "MODE", attr: ["rw", null, "reset"], type: 2 },
      { bits: 28, name: 1, rotate: 90, extension: "kept" },
    ],
    config: {
      hspace: 800,
      lanes: 2,
      fontsize: 14,
      custom: "kept",
    },
    reset: { signal: "rst_n", active: "low" },
  }));
  assert.equal(reg.ok, true, JSON.stringify(reg.diagnostics));
  assert.equal(reg.document.kind, "reg");
  assert.equal(reg.document.reg[1].extra.extension, "kept");
  assert.deepEqual(reg.document.sva.reset, {
    signal: "rst_n",
    active: "low",
  });
});

test("enforces caller-reducible quantity and pattern limits", () => {
  const source = JSON.stringify({
    signal: [
      { name: "a", wave: "01", node: ".a" },
      { name: "b", wave: "10", node: "b." },
    ],
    edge: ["a->b"],
  });
  const result = parseJwave(source, {
    limits: {
      maxSignalEntries: 1,
      maxWaveLength: 1,
      maxDiagnostics: 4,
    },
  });
  assert.equal(result.ok, false);
  assert.ok(result.diagnostics.some((item) =>
    item.code === "signal-limit"));
  assert.ok(result.diagnostics.some((item) =>
    item.code === "invalid-wave"));
  assert.ok(result.diagnostics.length <= 5);
});
