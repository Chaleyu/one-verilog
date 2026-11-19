import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import zlib from "node:zlib";

import {
  DEFAULT_FST_LIMITS,
  formatFstTimescale,
  parseFst,
  resolveFstLimits,
} from "../../dist/waveform/fst/FstParser.js";
import { convertFstToJwave } from "../../dist/waveform/fst/FstToJwave.js";
import { parseVcd } from "../../dist/waveform/vcd/VcdParser.js";

const fixture = (name) => readFileSync(new URL(`../fixtures/waveform/${name}`, import.meta.url));

const REAL_FST = fixture("test1.vcd.fst");
const REAL_VCD = fixture("test1.vcd");
const SHORTSTRING_FST = fixture("nvc-shortstring.fst");

const REAL_FST_SHA256 = "bcc90fc95a366a4b4f16afa2d5fac350f7594dec06418df44b4699e759fd5b2a";
const REAL_VCD_SHA256 = "26f63a758c1afefd2f644806d1570d4b836be5c4b00f9b0a6a3bb4363e7f3174";
const SHORTSTRING_SHA256 = "a1ed37cd2f7baee59e5f9fb7d4f08189eaf670f0b019ee8ddb7b346fa7a6778d";

function sha256(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function codes(result) {
  return result.diagnostics.map((diagnostic) => diagnostic.code);
}

function requireDocument(result) {
  assert.ok(result.document, "expected a partial or complete document");
  return result.document;
}

// ---------------------------------------------------------------------------
// Synthetic FST writer (test only)
//
// The writer produces the standard block layout that GTKWave/vcd2fst emit:
// header, geometry, hierarchy (zlib+LZ4+LZ4-duo) and a standard value-change
// section with an initial-value frame. It is intentionally minimal: it exists
// to exercise parser branches that the real fixtures do not cover (stored
// geometry, standard value-change block, crafted FastLZ records, gzip
// wrapper).
// ---------------------------------------------------------------------------

const GZIP_HEADER = Buffer.from([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 255]);
const RCV = "xzhuwl-?";

function u64(value) {
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64BE(BigInt(value));
  return buffer;
}

function leb(value) {
  assert.ok(Number.isInteger(value) && value >= 0 && value < 2 ** 32);
  const bytes = [];
  let remaining = value;
  do {
    let byte = remaining & 0x7f;
    remaining = Math.floor(remaining / 0x80);
    if (remaining > 0) byte |= 0x80;
    bytes.push(byte);
  } while (remaining > 0);
  return Buffer.from(bytes);
}

function cstr(value) {
  return Buffer.concat([Buffer.from(value, "latin1"), Buffer.from([0])]);
}

function fixedString(value, length) {
  const buffer = Buffer.alloc(length);
  Buffer.from(value, "latin1").copy(buffer);
  return buffer;
}

function f64(value) {
  const buffer = Buffer.alloc(8);
  buffer.writeDoubleLE(value);
  return buffer;
}

/** Compress with zlib, or store raw when compression would not save bytes. */
function compressOrRaw(raw) {
  if (raw.length === 0) return { bytes: Buffer.alloc(0), uncompressed: 0 };
  const compressed = zlib.deflateSync(raw);
  return compressed.length < raw.length
    ? { bytes: compressed, uncompressed: raw.length }
    : { bytes: raw, uncompressed: raw.length };
}

/** Encode bytes as an LZ4 block that is literals only (valid final sequence). */
function lz4Literals(data) {
  const parts = [];
  if (data.length < 15) {
    parts.push(Buffer.from([data.length << 4]));
  } else {
    parts.push(Buffer.from([0xf0]));
    let remaining = data.length - 15;
    while (remaining >= 255) {
      parts.push(Buffer.from([255]));
      remaining -= 255;
    }
    parts.push(Buffer.from([remaining]));
  }
  parts.push(data);
  return Buffer.concat(parts);
}

function headerBlock({
  startTime = 0,
  endTime = 100,
  timescaleExponent = -9,
  version = "one-verilog fixture",
  date = "Thu Nov 20 2026",
  fileType = 0,
  scopeCount = 1,
  varCount = 1,
  maxHandle = 1,
  vcSectionCount = 1,
} = {}) {
  const content = Buffer.concat([
    u64(329),
    u64(startTime),
    u64(endTime),
    (() => {
      const buffer = Buffer.alloc(8);
      buffer.writeDoubleLE(Math.E);
      return buffer;
    })(),
    u64(0),
    u64(scopeCount),
    u64(varCount),
    u64(maxHandle),
    u64(vcSectionCount),
    Buffer.from([timescaleExponent & 0xff]),
    fixedString(version, 128),
    fixedString(date, 119),
    Buffer.from([fileType]),
    u64(0),
  ]);
  assert.equal(content.length, 329);
  return Buffer.concat([Buffer.from([0]), content]);
}

function geometryBlock(handles) {
  const raw = Buffer.concat(handles.map((handle) => leb(handle)));
  const stored = compressOrRaw(raw);
  return Buffer.concat([Buffer.from([3]), u64(24 + stored.bytes.length), u64(raw.length), u64(handles.length), stored.bytes]);
}

function hierarchyBlock(entries, compression = "zlib") {
  let type;
  let payload;
  if (compression === "zlib") {
    type = 4;
    payload = Buffer.concat([GZIP_HEADER, zlib.deflateRawSync(entries)]);
  } else if (compression === "lz4") {
    type = 6;
    payload = lz4Literals(entries);
  } else {
    type = 7;
    const level1 = lz4Literals(entries);
    payload = Buffer.concat([leb(level1.length), lz4Literals(level1)]);
  }
  return Buffer.concat([Buffer.from([type]), u64(16 + payload.length), u64(entries.length), payload]);
}

function scopeEntry(name, scopeType = 0) {
  return Buffer.concat([Buffer.from([254, scopeType]), cstr(name), cstr("")]);
}

function upscopeEntry() {
  return Buffer.from([255]);
}

function varEntry({ type = 16, direction = 0, name, length = 1, alias = 0 }) {
  return Buffer.concat([Buffer.from([type, direction]), cstr(name), leb(length), leb(alias)]);
}

function encodeFrame(handles, initialValues) {
  const parts = [];
  for (let index = 0; index < handles.length; index += 1) {
    const handle = handles[index];
    if (handle.kind === "string") continue;
    if (handle.kind === "real") parts.push(f64(initialValues[index]));
    else parts.push(Buffer.from(initialValues[index], "latin1"));
  }
  const raw = Buffer.concat(parts);
  const stored = compressOrRaw(raw);
  return Buffer.concat([
    leb(raw.length),
    leb(stored.bytes.length),
    leb(handles.length),
    stored.bytes,
  ]);
}

function packChar(packType) {
  if (packType === "lz4") return 0x34;
  if (packType === "fastlz1" || packType === "fastlz2") return 0x46;
  return 0x5a; // any other byte is interpreted as zlib
}

function encodeHandleRecords(handle, packType) {
  if (handle.changes.length === 0) return null;
  const parts = [];
  let previousIndex = -1;
  for (const change of handle.changes) {
    const delta = previousIndex < 0 ? change.index : change.index - previousIndex;
    previousIndex = change.index;
    if (handle.kind === "bits" && handle.bits === 1) {
      const text = change.text;
      if (text === "0") parts.push(leb(delta << 2));
      else if (text === "1") parts.push(leb((delta << 2) | 2));
      else {
        const valueIndex = RCV.indexOf(text);
        assert.notEqual(valueIndex, -1, `unsupported scalar fixture value ${text}`);
        parts.push(leb((delta << 4) | (valueIndex << 1) | 1));
      }
    } else if (handle.kind === "bits") {
      const twoState = /^[01]+$/u.test(change.text);
      parts.push(leb((delta << 1) | (twoState ? 0 : 1)));
      if (twoState) {
        const bytes = Buffer.alloc(Math.ceil(handle.bits / 8));
        for (let index = 0; index < handle.bits; index += 1) {
          if (change.text[index] === "1") bytes[index >> 3] |= 1 << (7 - (index & 7));
        }
        parts.push(bytes);
      } else {
        parts.push(Buffer.from(change.text, "latin1"));
      }
    } else if (handle.kind === "real") {
      parts.push(leb((delta << 1) | 1), f64(change.value));
    } else {
      const text = Buffer.from(change.text, "latin1");
      parts.push(leb((delta << 1) | 1), leb(text.length), text);
    }
  }
  const raw = Buffer.concat(parts);
  if (packType === "lz4") {
    return Buffer.concat([leb(raw.length), lz4Literals(raw)]);
  }
  if (packType === "fastlz1") {
    assert.ok(raw.length <= 32, "FastLZ literal fixture must stay below 33 bytes");
    return Buffer.concat([leb(raw.length), Buffer.from([raw.length - 1]), raw]);
  }
  if (packType === "fastlz2") {
    assert.ok(raw.length <= 32, "FastLZ literal fixture must stay below 33 bytes");
    return Buffer.concat([leb(raw.length), Buffer.from([0x20 | (raw.length - 1)]), raw]);
  }
  return Buffer.concat([leb(raw.length), zlib.deflateSync(raw)]);
}

function valueChangeBlock({
  kind = 1,
  startTime,
  endTime,
  handles,
  timeTable,
  initialValues,
  packType = "zlib",
}) {
  const frame = encodeFrame(handles, initialValues);
  const records = handles.map((handle) => encodeHandleRecords(handle, packType));
  const dataParts = [];
  const offsets = [];
  let dataLength = 0;
  for (const record of records) {
    if (record === null) {
      offsets.push(null);
    } else {
      // Offsets are relative to the pack-type byte (the value-change start).
      offsets.push(1 + dataLength);
      dataParts.push(record);
      dataLength += record.length;
    }
  }
  const data = Buffer.concat(dataParts);
  const chainParts = [];
  let previousOffset = 0;
  let zeros = 0;
  for (const offset of offsets) {
    if (offset === null) {
      zeros += 1;
      continue;
    }
    if (zeros > 0) {
      chainParts.push(leb(zeros << 1));
      zeros = 0;
    }
    chainParts.push(leb(((offset - previousOffset) << 1) | 1));
    previousOffset = offset;
  }
  if (zeros > 0) chainParts.push(leb(zeros << 1));
  const chain = Buffer.concat(chainParts);
  const rawTimes = [];
  let previousTime = 0;
  for (const time of timeTable) {
    rawTimes.push(leb(time - previousTime));
    previousTime = time;
  }
  const timeRaw = Buffer.concat(rawTimes);
  const timeStored = compressOrRaw(timeRaw);
  const body = Buffer.concat([
    Buffer.alloc(8), // section length placeholder
    u64(startTime),
    u64(endTime),
    u64(0),
    frame,
    leb(handles.length),
    Buffer.from([packChar(packType)]),
    data,
    chain,
    u64(chain.length),
    timeStored.bytes,
    u64(timeRaw.length),
    u64(timeStored.bytes.length),
    u64(timeTable.length),
  ]);
  body.writeBigUInt64BE(BigInt(body.length), 0);
  return Buffer.concat([Buffer.from([kind]), body]);
}

function skipTerminator() {
  return Buffer.concat([Buffer.from([255]), u64(0)]);
}

// A standard value-change file with every supported value kind.
const SCENARIO_A = (() => {
  const entries = Buffer.concat([
    scopeEntry("top"),
    varEntry({ name: "clk" }),
    varEntry({ name: "data [3:0]", length: 4 }),
    varEntry({ name: "state [3:0]", length: 4 }),
    varEntry({ type: 3, name: "temp", length: 64 }),
    varEntry({ type: 21, name: "label", length: 0 }),
    varEntry({ name: "clk_alias", alias: 1 }),
    upscopeEntry(),
  ]);
  const handles = [
    { kind: "bits", bits: 1, changes: [{ index: 0, text: "0" }, { index: 1, text: "1" }, { index: 2, text: "0" }] },
    { kind: "bits", bits: 4, changes: [{ index: 1, text: "1010" }, { index: 2, text: "1100" }] },
    { kind: "bits", bits: 4, changes: [{ index: 0, text: "10x1" }, { index: 2, text: "0011" }] },
    { kind: "real", changes: [{ index: 1, value: 1.5 }] },
    { kind: "string", changes: [{ index: 2, text: "hi" }] },
  ];
  return Buffer.concat([
    headerBlock({ startTime: 0, endTime: 30, scopeCount: 1, varCount: 6, maxHandle: 5 }),
    geometryBlock([1, 4, 4, 0, 0xffffffff]),
    hierarchyBlock(entries, "zlib"),
    valueChangeBlock({
      startTime: 0,
      endTime: 30,
      handles,
      timeTable: [10, 20, 30],
      initialValues: ["0", "0000", "0000", 0, undefined],
      packType: "zlib",
    }),
    skipTerminator(),
  ]);
})();

function singleSignalScenario({ hierarchyCompression, packType }) {
  const entries = Buffer.concat([
    scopeEntry("top"),
    varEntry({ name: "a" }),
    upscopeEntry(),
  ]);
  const handles = [{ kind: "bits", bits: 1, changes: [{ index: 0, text: "0" }, { index: 1, text: "1" }] }];
  return Buffer.concat([
    headerBlock({ startTime: 0, endTime: 5, varCount: 1, maxHandle: 1 }),
    geometryBlock([1]),
    hierarchyBlock(entries, hierarchyCompression),
    valueChangeBlock({
      startTime: 0,
      endTime: 5,
      handles,
      timeTable: [0, 5],
      initialValues: ["0"],
      packType,
    }),
    skipTerminator(),
  ]);
}

function headerOf(document) {
  return {
    startTime: document.header.startTime,
    endTime: document.header.endTime,
    version: document.header.version,
    date: document.header.date,
    timescaleExponent: document.header.timescaleExponent,
    timescaleText: document.header.timescaleText,
    fileType: document.header.fileType,
    scopeCount: document.header.scopeCount,
    varCount: document.header.varCount,
    maxHandle: document.header.maxHandle,
    vcSectionCount: document.header.vcSectionCount,
    doubleEndian: document.header.doubleEndian,
    gzipWrapped: document.header.gzipWrapped,
  };
}

function signalSummary(signal) {
  return {
    name: signal.name,
    handle: signal.handle,
    width: signal.width,
    kind: signal.kind,
    type: signal.type,
    isAlias: signal.isAlias,
    ...(signal.range === undefined ? {} : { range: signal.range }),
  };
}

function changesOf(document, signal) {
  return document.changes(signal).map((change) => [change.time, change.value.text]);
}

/** Normalize a VCD value to the fixed-width FST vector text. */
function normalizeVcdValue(signal, value) {
  if (value.kind === "scalar" || value.kind === "real") return value.text;
  const text = value.text;
  if (text.length >= signal.width) return text.slice(-signal.width);
  const pad = text[0] === "x" ? "x" : text[0] === "z" ? "z" : "0";
  return pad.repeat(signal.width - text.length) + text;
}

// ---------------------------------------------------------------------------
// Real fixtures
// ---------------------------------------------------------------------------

test("real Icarus fixture: header, hierarchy and time table", () => {
  const result = parseFst(REAL_FST);
  assert.equal(result.ok, true);
  assert.deepEqual(result.diagnostics, []);
  const document = requireDocument(result);
  assert.deepEqual(headerOf(document), {
    startTime: 0,
    endTime: 161000,
    version: "Icarus Verilog",
    date: "Thu Jul 22 22:29:56 2021",
    timescaleExponent: -12,
    timescaleText: "1ps",
    fileType: "verilog",
    scopeCount: 93,
    varCount: 965,
    maxHandle: 698,
    vcSectionCount: 1,
    doubleEndian: "little",
    gzipWrapped: false,
  });
  assert.equal(document.truncated, false);
  assert.equal(document.signals().length, 965);
  assert.equal(document.signals().filter((signal) => signal.isAlias).length, 267);
  assert.deepEqual(
    signalSummary(document.signals()[0]),
    {
      name: "friscv_rv32i_testbench.inst_rready",
      handle: 1,
      width: 1,
      kind: "scalar",
      type: "wire",
      isAlias: false,
    },
  );
  const times = document.times();
  assert.equal(times.length, 162);
  assert.equal(times[0], 0);
  assert.equal(times[1], 1000);
  assert.equal(times[times.length - 1], 161000);
  for (let index = 1; index < times.length; index += 1) {
    assert.ok(times[index] > times[index - 1], "times must ascend");
  }
});

test("real Icarus fixture: vector names keep the range separate and aliases share data", () => {
  const document = requireDocument(parseFst(REAL_FST));
  const data = document.findSignal("friscv_rv32i_testbench.mem_wdata");
  assert.ok(data, "mem_wdata must be found by its range-free name");
  assert.equal(data.width, 32);
  assert.equal(data.kind, "vector");
  assert.equal(data.range, "[31:0]");
  assert.equal(data.reference, "mem_wdata");
  assert.equal(document.findSignal("friscv_rv32i_testbench.mem_wdata [31:0]"), undefined);
  assert.deepEqual(changesOf(document, data), [
    [0, "00000000000000000000000000000000"],
  ]);

  const clock = document.findSignal("friscv_rv32i_testbench.aclk");
  const alias = document.findSignal("friscv_rv32i_testbench.data_ram.aclk");
  assert.ok(clock && alias);
  assert.equal(alias.isAlias, true);
  assert.equal(alias.handle, clock.handle);
  assert.notEqual(alias.index, clock.index);
  assert.deepEqual(changesOf(document, alias), changesOf(document, clock));
  assert.equal(document.changes(alias)[0].signalIndex, alias.index);
  assert.equal(document.valueAt(clock, 1500).text, "1");
  assert.equal(document.valueAt(clock, 1000).text, "1");
  assert.equal(document.valueAt(clock, 999).text, "0");
  assert.equal(document.lastChangeAtOrBefore(clock, 1000).time, 1000);
  assert.equal(document.valueAt("friscv_rv32i_testbench.nope", 0), undefined);
});

test("real Icarus fixture matches its source VCD for every signal and time", () => {
  const fstResult = parseFst(REAL_FST);
  const vcdResult = parseVcd(REAL_VCD.toString("utf8"));
  assert.equal(fstResult.ok, true);
  assert.equal(vcdResult.ok, true);
  assert.deepEqual(vcdResult.diagnostics, []);
  const fst = requireDocument(fstResult);
  const vcd = requireDocument(vcdResult);

  assert.deepEqual(fst.times(), vcd.times());
  assert.equal(fst.signals().length, vcd.signals().length);
  const vcdByName = new Map(vcd.signals().map((signal) => [signal.name, signal]));
  let compared = 0;
  const mismatches = [];
  for (const fstSignal of fst.signals()) {
    const vcdSignal = vcdByName.get(fstSignal.name);
    assert.ok(vcdSignal, `VCD is missing ${fstSignal.name}`);
    for (const time of fst.times()) {
      const fstValue = fst.valueAt(fstSignal, time);
      const vcdValue = vcd.valueAt(vcdSignal, time);
      compared += 1;
      if (fstValue === undefined && vcdValue === undefined) continue;
      if (fstValue === undefined || vcdValue === undefined) {
        mismatches.push([fstSignal.name, time, "one side undefined"]);
        continue;
      }
      if (fstValue.text !== normalizeVcdValue(vcdSignal, vcdValue)) {
        mismatches.push([fstSignal.name, time, fstValue.text, normalizeVcdValue(vcdSignal, vcdValue)]);
      }
    }
  }
  assert.equal(compared, 965 * 162);
  assert.deepEqual(mismatches.slice(0, 5), []);
  assert.equal(mismatches.length, 0, `expected no value mismatches, got ${mismatches.length}`);
});

test("fixtures are pinned by SHA-256 provenance", () => {
  assert.equal(sha256(REAL_FST), REAL_FST_SHA256);
  assert.equal(sha256(REAL_VCD), REAL_VCD_SHA256);
  assert.equal(sha256(SHORTSTRING_FST), SHORTSTRING_SHA256);
});

test("gzip-wrapped NVC fixture: wrapper, zlib value changes and variable-length strings", () => {
  const result = parseFst(SHORTSTRING_FST);
  assert.equal(result.ok, true);
  assert.deepEqual(result.diagnostics, []);
  const document = requireDocument(result);
  assert.equal(document.header.gzipWrapped, true);
  assert.equal(document.header.version, "nvc 1.13-devel");
  assert.equal(document.header.fileType, "vhdl");
  assert.equal(document.header.timescaleText, "1fs");
  assert.deepEqual(document.times(), [0, 10000000, 20000000, 30000000]);
  assert.deepEqual(document.signals().map(signalSummary), [
    {
      name: "string_test.test_string",
      handle: 1,
      width: 0,
      kind: "string",
      type: "generic_string",
      isAlias: false,
      range: "[1:50]",
    },
    {
      name: "string_test.str_length",
      handle: 2,
      width: 32,
      kind: "vector",
      type: "integer",
      isAlias: false,
    },
  ]);
  const label = document.findSignal("string_test.test_string");
  const changes = document.changes(label);
  // Two changes share the first timestamp; decoding must keep both, in order.
  assert.deepEqual(
    changes.map((change) => change.time),
    [0, 0, 10000000, 20000000],
  );
  assert.equal(changes[0].value.text, " ".repeat(50));
  assert.equal(changes[1].value.text, "En lång röd räv".padEnd(50, " "));
  assert.equal(changes[2].value.text, 'Viel "spaß" und überraschung¡'.padEnd(50, " "));
  assert.equal(changes[3].value.text, "3±0.3°C and ½×¾ cup of sugar".padEnd(50, " "));
  assert.equal(document.valueAt(label, 0).text, changes[1].value.text);
  assert.equal(document.valueAt(label, 9999999).text, changes[1].value.text);
  assert.equal(document.valueAt(label, 10000000).text, changes[2].value.text);
  const length = document.findSignal("string_test.str_length");
  assert.deepEqual(changesOf(document, length), [
    [0, "00000000000000000000000000001111"],
    [10000000, "00000000000000000000000000011101"],
    [20000000, "00000000000000000000000000011100"],
  ]);
});

// ---------------------------------------------------------------------------
// Synthetic standard-format coverage
// ---------------------------------------------------------------------------

test("standard value-change block decodes scalar, vector, real and string values with a frame", () => {
  const result = parseFst(SCENARIO_A);
  assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
  assert.deepEqual(result.diagnostics, []);
  const document = requireDocument(result);
  assert.deepEqual(headerOf(document), {
    startTime: 0,
    endTime: 30,
    version: "one-verilog fixture",
    date: "Thu Nov 20 2026",
    timescaleExponent: -9,
    timescaleText: "1ns",
    fileType: "verilog",
    scopeCount: 1,
    varCount: 6,
    maxHandle: 5,
    vcSectionCount: 1,
    doubleEndian: "little",
    gzipWrapped: false,
  });
  assert.deepEqual(document.times(), [0, 10, 20, 30]);
  assert.deepEqual(document.signals().map(signalSummary), [
    { name: "top.clk", handle: 1, width: 1, kind: "scalar", type: "wire", isAlias: false },
    { name: "top.data", handle: 2, width: 4, kind: "vector", type: "wire", isAlias: false, range: "[3:0]" },
    { name: "top.state", handle: 3, width: 4, kind: "vector", type: "wire", isAlias: false, range: "[3:0]" },
    { name: "top.temp", handle: 4, width: 64, kind: "real", type: "real", isAlias: false },
    { name: "top.label", handle: 5, width: 0, kind: "string", type: "generic_string", isAlias: false },
    { name: "top.clk_alias", handle: 1, width: 1, kind: "scalar", type: "wire", isAlias: true },
  ]);

  const clk = document.findSignal("top.clk");
  assert.deepEqual(changesOf(document, clk), [
    [0, "0"],
    [10, "0"],
    [20, "1"],
    [30, "0"],
  ]);
  const data = document.findSignal("top.data");
  assert.deepEqual(changesOf(document, data), [
    [0, "0000"],
    [20, "1010"],
    [30, "1100"],
  ]);
  assert.equal(document.valueAt(data, 10).text, "0000");
  assert.equal(document.valueAt(data, 25).numeric, 0b1010);
  const state = document.findSignal("top.state");
  assert.deepEqual(changesOf(document, state), [
    [0, "0000"],
    [10, "10x1"],
    [30, "0011"],
  ]);
  const temp = document.findSignal("top.temp");
  assert.deepEqual(changesOf(document, temp), [
    [0, "0"],
    [20, "1.5"],
  ]);
  assert.equal(document.valueAt(temp, 20).numeric, 1.5);
  const label = document.findSignal("top.label");
  assert.deepEqual(changesOf(document, label), [[30, "hi"]]);
  assert.equal(document.valueAt(label, 0), undefined);
  assert.equal(document.valueAt(label, 29), undefined);
  const alias = document.findSignal("top.clk_alias");
  assert.equal(alias.isAlias, true);
  assert.deepEqual(changesOf(document, alias), changesOf(document, clk));
  assert.equal(document.changes(alias)[1].signalIndex, alias.index);
  assert.equal(document.truncated, false);
});

test("FstToJwave converts the synthetic document to deterministic lanes", () => {
  const document = requireDocument(parseFst(SCENARIO_A));
  const converted = convertFstToJwave(document, { title: "synthetic" });
  assert.equal(converted.steps, 4);
  assert.equal(converted.signalCount, 6);
  assert.equal(converted.truncated, false);
  assert.deepEqual(converted.document.head, { text: "synthetic" });
  assert.deepEqual(converted.document.config, { hscale: 1 });
  const lanes = converted.document.signal;
  assert.deepEqual(lanes.map((lane) => lane.name), document.signals().map((signal) => signal.name));
  assert.deepEqual(lanes[0], { name: "top.clk", wave: "0010" });
  assert.deepEqual(lanes[1], { name: "top.data", wave: "====", data: ["0000", "0000", "1010", "1100"] });
  assert.deepEqual(lanes[2], { name: "top.state", wave: "====", data: ["0000", "10x1", "10x1", "0011"] });
  assert.deepEqual(lanes[3], { name: "top.temp", wave: "====", data: ["0", "0", "1.5", "1.5"] });
  assert.deepEqual(lanes[4], { name: "top.label", wave: "====", data: ["x", "x", "x", "hi"] });
});

test("LZ4 hierarchy and stored geometry decode the standard value-change block", () => {
  const result = parseFst(singleSignalScenario({ hierarchyCompression: "lz4", packType: "lz4" }));
  assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
  assert.deepEqual(result.diagnostics, []);
  const document = requireDocument(result);
  assert.deepEqual(document.times(), [0, 5]);
  const signal = document.findSignal("top.a");
  assert.equal(signal.kind, "scalar");
  assert.deepEqual(changesOf(document, signal), [
    [0, "0"],
    [5, "1"],
  ]);
});

test("LZ4-duo hierarchy decodes", () => {
  const result = parseFst(singleSignalScenario({ hierarchyCompression: "lz4-duo", packType: "lz4" }));
  assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
  assert.deepEqual(result.diagnostics, []);
  const document = requireDocument(result);
  assert.deepEqual(changesOf(document, document.findSignal("top.a")), [
    [0, "0"],
    [5, "1"],
  ]);
});

test("FastLZ level-1 packed value changes decode", () => {
  const result = parseFst(singleSignalScenario({ hierarchyCompression: "zlib", packType: "fastlz1" }));
  assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
  assert.deepEqual(result.diagnostics, []);
  assert.deepEqual(changesOf(requireDocument(result), requireDocument(result).findSignal("top.a")), [
    [0, "0"],
    [5, "1"],
  ]);
});

test("FastLZ level-2 packed value changes decode", () => {
  const result = parseFst(singleSignalScenario({ hierarchyCompression: "zlib", packType: "fastlz2" }));
  assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
  assert.deepEqual(result.diagnostics, []);
  assert.deepEqual(changesOf(requireDocument(result), requireDocument(result).findSignal("top.a")), [
    [0, "0"],
    [5, "1"],
  ]);
});

test("whole-file gzip wrapper parses to the same document", () => {
  const compressed = zlib.gzipSync(SCENARIO_A);
  const wrapped = Buffer.concat([
    Buffer.from([254]),
    u64(9 + compressed.length),
    u64(SCENARIO_A.length),
    compressed,
  ]);
  const result = parseFst(wrapped);
  assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
  const document = requireDocument(result);
  assert.equal(document.header.gzipWrapped, true);
  const plain = requireDocument(parseFst(SCENARIO_A));
  assert.deepEqual(document.times(), plain.times());
  assert.deepEqual(
    document.signals().map(signalSummary),
    plain.signals().map(signalSummary),
  );
  for (const signal of plain.signals()) {
    assert.deepEqual(changesOf(document, document.findSignal(signal.name)), changesOf(plain, signal));
  }
});

// ---------------------------------------------------------------------------
// Missing blocks, unknown blocks, malformed and truncated input
// ---------------------------------------------------------------------------

test("missing geometry is reconstructed from the hierarchy", () => {
  const entries = Buffer.concat([
    scopeEntry("top"),
    varEntry({ name: "clk" }),
    varEntry({ name: "data [7:0]", length: 8 }),
    varEntry({ type: 3, name: "temp", length: 64 }),
    varEntry({ type: 21, name: "label", length: 0 }),
    upscopeEntry(),
  ]);
  const result = parseFst(
    Buffer.concat([headerBlock({ maxHandle: 4, varCount: 4 }), hierarchyBlock(entries, "zlib")]),
  );
  assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
  assert.deepEqual(codes(result), ["geometry-reconstructed"]);
  assert.equal(result.diagnostics[0].severity, "warning");
  const document = requireDocument(result);
  assert.deepEqual(
    document.signals().map((signal) => [signal.name, signal.width, signal.kind]),
    [
      ["top.clk", 1, "scalar"],
      ["top.data", 8, "vector"],
      ["top.temp", 64, "real"],
      ["top.label", 0, "string"],
    ],
  );
});

test("missing hierarchy fails with a structured diagnostic", () => {
  const result = parseFst(Buffer.concat([headerBlock({ maxHandle: 1 }), geometryBlock([1])]));
  assert.equal(result.ok, false);
  assert.equal(result.document, undefined);
  assert.ok(codes(result).includes("missing-hierarchy"));
});

test("unknown block type is reported instead of being skipped", () => {
  const result = parseFst(
    Buffer.concat([
      headerBlock({ maxHandle: 1 }),
      geometryBlock([1]),
      Buffer.from([0x77]),
      u64(16),
      Buffer.alloc(16),
    ]),
  );
  assert.equal(result.ok, false);
  assert.ok(codes(result).includes("unknown-block-type"));
});

test("a non-standard header block length is an explicit unsupported-version error", () => {
  const result = parseFst(Buffer.concat([Buffer.from([0]), u64(100), Buffer.alloc(100)]));
  assert.equal(result.ok, false);
  assert.ok(codes(result).includes("unsupported-header"));
});

test("truncated and malformed inputs produce structured diagnostics", () => {
  const empty = parseFst(new Uint8Array(0));
  assert.equal(empty.ok, false);
  assert.deepEqual(codes(empty), ["empty-input"]);

  const garbage = parseFst(Buffer.from([0x42, 0, 0, 0, 0, 0, 0, 0, 8]));
  assert.equal(garbage.ok, false);
  assert.deepEqual(codes(garbage), ["invalid-magic"]);

  const truncated = parseFst(REAL_FST.subarray(0, 5000));
  assert.equal(truncated.ok, false);
  assert.ok(codes(truncated).includes("truncated"));

  const corrupt = Buffer.from(REAL_FST);
  // Geometry block starts at 10220; its zlib payload starts after 1 + 24 bytes.
  corrupt.fill(0, 10245, 10249);
  const corruptResult = parseFst(corrupt);
  assert.equal(corruptResult.ok, false);
  assert.ok(
    codes(corruptResult).includes("inflate-failure") || codes(corruptResult).includes("truncated"),
    JSON.stringify(codes(corruptResult)),
  );
});

test("unknown hierarchy entries are reported and cannot be guessed", () => {
  const entries = Buffer.concat([scopeEntry("top"), varEntry({ name: "a" }), Buffer.from([0x4d])]);
  const result = parseFst(
    Buffer.concat([
      headerBlock({ maxHandle: 1, varCount: 1 }),
      geometryBlock([1]),
      hierarchyBlock(entries, "zlib"),
    ]),
  );
  assert.equal(result.ok, false);
  assert.ok(codes(result).includes("unsupported-hierarchy"));
  assert.equal(requireDocument(result).signals().length, 1);
});

test("unsupported file type is a warning, not a hard failure", () => {
  const result = parseFst(
    Buffer.concat([
      headerBlock({ fileType: 9, maxHandle: 1, varCount: 1 }),
      geometryBlock([1]),
      hierarchyBlock(Buffer.concat([scopeEntry("top"), varEntry({ name: "a" }), upscopeEntry()])),
    ]),
  );
  assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
  assert.ok(codes(result).includes("unsupported-file-type"));
  assert.equal(requireDocument(result).header.fileType, "unknown");
});

// ---------------------------------------------------------------------------
// Limits and helpers
// ---------------------------------------------------------------------------

test("limits bound signals, changes and time steps and report truncation", () => {
  const limitedSignals = parseFst(REAL_FST, { limits: { maxSignals: 10 } });
  assert.equal(limitedSignals.ok, true, JSON.stringify(limitedSignals.diagnostics));
  const limitedDocument = requireDocument(limitedSignals);
  assert.equal(limitedDocument.signals().length, 10);
  assert.equal(limitedDocument.truncated, true);
  assert.ok(codes(limitedSignals).includes("signal-limit"));

  const limitedChanges = parseFst(REAL_FST, { limits: { maxChanges: 10 } });
  assert.equal(limitedChanges.ok, true);
  const changesDocument = requireDocument(limitedChanges);
  assert.equal(changesDocument.truncated, true);
  assert.ok(codes(limitedChanges).includes("change-limit"));
  let emitted = 0;
  const seenHandles = new Set();
  for (const signal of changesDocument.signals()) {
    if (seenHandles.has(signal.handle)) continue;
    seenHandles.add(signal.handle);
    emitted += changesDocument.changes(signal).length;
  }
  assert.ok(emitted <= 10, `expected at most 10 changes, got ${emitted}`);

  const limitedTimes = parseFst(REAL_FST, { limits: { maxTimeSteps: 10 } });
  assert.equal(limitedTimes.ok, true);
  const timeDocument = requireDocument(limitedTimes);
  assert.ok(timeDocument.times().length <= 10);
  assert.equal(timeDocument.truncated, true);
  assert.ok(codes(limitedTimes).includes("time-limit"));
});

test("resolveFstLimits clamps caller limits and formatFstTimescale is canonical", () => {
  const resolved = resolveFstLimits({ limits: { maxSignals: 3, maxChanges: 2 ** 40 } });
  assert.equal(resolved.maxSignals, 3);
  assert.equal(resolved.maxChanges, DEFAULT_FST_LIMITS.maxChanges);
  assert.deepEqual(resolveFstLimits().maxSignals, DEFAULT_FST_LIMITS.maxSignals);
  assert.equal(formatFstTimescale(0), "1s");
  assert.equal(formatFstTimescale(-3), "1ms");
  assert.equal(formatFstTimescale(-6), "1us");
  assert.equal(formatFstTimescale(-9), "1ns");
  assert.equal(formatFstTimescale(-12), "1ps");
  assert.equal(formatFstTimescale(-15), "1fs");
  assert.equal(formatFstTimescale(-7), "10^-7 s");
  assert.equal(formatFstTimescale(3), "10^3 s");
});

test("FstToJwave caps columns and reports truncation", () => {
  const document = requireDocument(parseFst(REAL_FST));
  const converted = convertFstToJwave(document);
  assert.equal(converted.steps, 162);
  assert.equal(converted.truncated, false);
  assert.equal(converted.signalCount, 965);
  const firstLane = converted.document.signal[0];
  assert.equal(firstLane.name, "friscv_rv32i_testbench.inst_rready");
  assert.equal(firstLane.wave.length, 162);
  assert.match(firstLane.wave, /^[01xz]+$/u);

  const capped = convertFstToJwave(document, { maxSteps: 5 });
  assert.equal(capped.steps, 5);
  assert.equal(capped.truncated, true);
  assert.equal(capped.document.signal[0].wave.length, 5);
});

test("parseFst accepts a plain Uint8Array as well as a Buffer", () => {
  const fromBuffer = parseFst(REAL_FST);
  const fromArray = parseFst(new Uint8Array(REAL_FST));
  assert.equal(fromBuffer.ok, true);
  assert.equal(fromArray.ok, true);
  assert.deepEqual(requireDocument(fromArray).times(), requireDocument(fromBuffer).times());
  assert.equal(requireDocument(fromArray).signals().length, 965);
});
