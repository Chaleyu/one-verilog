import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { parseFst } from "../../dist/waveform/fst/FstParser.js";

const fixture = (name) => readFileSync(new URL(`../fixtures/waveform/${name}`, import.meta.url));

const REAL_FST = fixture("test1.vcd.fst");

test("parses the real Icarus FST fixture", () => {
  const result = parseFst(REAL_FST);
  assert.equal(result.ok, true);
  assert.deepEqual(result.diagnostics, []);
  const document = result.document;
  assert.equal(document.header.version, "Icarus Verilog");
  assert.equal(document.header.startTime, 0);
  assert.equal(document.header.endTime, 161000);
  assert.equal(document.header.timescaleText, "1ps");
  assert.equal(document.signals().length, 965);
  assert.equal(document.times().length, 162);
  assert.equal(document.times()[0], 0);
  assert.equal(document.times()[161], 161000);
  assert.equal(document.truncated, false);
});

test("exposes signals, aliases and value-at-time queries", () => {
  const document = parseFst(REAL_FST).document;
  const clock = document.findSignal("friscv_rv32i_testbench.aclk");
  const alias = document.findSignal("friscv_rv32i_testbench.data_ram.aclk");
  assert.ok(clock);
  assert.ok(alias);
  assert.equal(alias.isAlias, true);
  assert.equal(alias.handle, clock.handle);
  assert.equal(document.valueAt(clock, 1500).text, "1");
  assert.equal(document.valueAt(clock, 999).text, "0");
  assert.ok(document.changes(clock).length > 100);
  const data = document.findSignal("friscv_rv32i_testbench.mem_wdata");
  assert.equal(data.width, 32);
  assert.equal(data.range, "[31:0]");
});

test("rejects truncated and non-FST buffers with structured diagnostics", () => {
  const truncated = parseFst(REAL_FST.subarray(0, 5000));
  assert.equal(truncated.ok, false);
  assert.ok(truncated.diagnostics.some((diagnostic) => diagnostic.code === "truncated"));

  const empty = parseFst(new Uint8Array(0));
  assert.equal(empty.ok, false);
  assert.deepEqual(empty.diagnostics.map((diagnostic) => diagnostic.code), ["empty-input"]);

  const garbage = parseFst(new Uint8Array([0x42, 0, 0, 0, 0, 0, 0, 0, 0]));
  assert.equal(garbage.ok, false);
  assert.deepEqual(garbage.diagnostics.map((diagnostic) => diagnostic.code), ["invalid-magic"]);
});

test("the 965-lane Icarus recording fits the JWave preview budget before rendering",async () => {
  const { simulationPreview } = await import("../../dist/waveform/SimulationPreview.js");
  const { convertFstToJwave } = await import("../../dist/waveform/fst/FstToJwave.js");
  const { parseJwave } = await import("../../dist/waveform/model/Parser.js");
  const original = parseFst(REAL_FST).document;
  const result = simulationPreview(original,"test1.vcd.fst",convertFstToJwave);
  assert.equal(result.signalCount,64);
  assert.equal(result.steps,128);
  assert.equal(result.truncated,true);
  const parsed = parseJwave(result.content);
  assert.equal(parsed.ok,true,JSON.stringify(parsed.diagnostics.slice(0,3)));
  assert.equal(original.signals().length,965);
  assert.equal(original.times().length,162);
});
