import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import { generateSva } from "../../dist/sva/index.js";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const veribleSyntax = process.env.VERIBLE_SYNTAX ?? join(
  projectRoot,
  ".research/tools/verible/verible-v0.0-4298-g085eef05-win64/verible-verilog-syntax.exe",
);
const xvlog = "D:/Xilinx/2026.1/Vivado/bin/xvlog.bat";

function node(id, signal, event, index) {
  return {
    id,
    signal,
    event,
    waveIndex: index,
    sampleTime: index,
    ...(event === "level" || event === "stable"
      ? { expectedLevel: "high" }
      : {}),
  };
}

function edge(sourceNode, targetNode, operator, extra = {}) {
  const nodes = new Map([
    ["req", 1],
    ["ack", 3],
    ["data", 1],
    ["copy", 3],
    ["stable_a", 1],
    ["stable_b", 3],
    ["change_a", 1],
    ["change_b", 3],
  ]);
  return {
    sourceNode,
    targetNode,
    operator,
    sampleDelta: (nodes.get(targetNode) ?? 3) - (nodes.get(sourceNode) ?? 1),
    ...extra,
  };
}

function syntaxFixture() {
  return generateSva({
    nodes: [
      node("req", "req", "rise", 1),
      node("ack", "ack", "fall", 3),
      node("data", "data", "change", 1),
      node("copy", "copy", "change", 3),
      node("stable_a", "data", "stable", 1),
      node("stable_b", "copy", "stable", 3),
      node("change_a", "data", "change", 1),
      node("change_b", "copy", "change", 3),
    ],
    edges: [
      edge("req", "ack", "->", {
        guards: {
          iff: ["enable && mode == 2'b01"],
          disableIff: ["kill"],
        },
      }),
      edge("req", "ack", "|=>"),
      edge("req", "ack", "~>", {
        flexibleDelay: { minCycles: 1, maxCycles: 4 },
      }),
      edge("stable_a", "stable_b", "<->"),
      edge("change_a", "change_b", "<~>"),
      edge("req", "ack", "+", {
        sourceNode: "req",
        targetNode: "ack",
      }),
    ],
  }, {
    sampling: {
      clockSignal: "clk",
      clockEdge: "negedge",
      period: 1,
      phase: 1,
    },
    reset: { signal: "rst_n", active: "low" },
    module: {
      name: "sva_compile_fixture",
      signalDeclarations: [
        { name: "req" },
        { name: "ack" },
        { name: "enable" },
        { name: "kill" },
        { name: "mode", width: 2 },
        { name: "data", width: 8 },
        { name: "copy", width: 8 },
      ],
    },
    protocolTemplates: [{
      kind: "latency",
      name: "req_ack_window",
      triggerSignal: "req",
      triggerEvent: "rise",
      responseSignal: "ack",
      responseEvent: "fall",
      minCycles: 1,
      maxCycles: 3,
      guards: { iff: ["enable"] },
    }],
  });
}

test("generated SVA parses with the fixed real Verible syntax tool", async (t) => {
  const fixture = syntaxFixture();
  // + is rejected here because its two nodes are not at the same sample.
  assert.equal(fixture.ok, false);
  assert.equal(fixture.diagnostics.some((entry) =>
    entry.code === "invalid-conjunction-timing"), true);

  const validFixture = generateSva({
    nodes: [
      node("req", "req", "rise", 1),
      node("ack", "ack", "fall", 3),
      node("data", "data", "change", 1),
      node("copy", "copy", "change", 3),
      node("stable_a", "data", "stable", 1),
      node("stable_b", "copy", "stable", 3),
      node("change_a", "data", "change", 1),
      node("change_b", "copy", "change", 3),
      node("req_same", "req", "level", 1),
    ],
    edges: [
      edge("req", "ack", "->", {
        guards: {
          iff: ["enable && mode == 2'b01"],
          disableIff: ["kill"],
        },
      }),
      edge("req", "ack", "|=>"),
      edge("req", "ack", "~>", {
        flexibleDelay: { minCycles: 1, maxCycles: 4 },
      }),
      edge("stable_a", "stable_b", "<->"),
      edge("change_a", "change_b", "<~>"),
      edge("req", "req_same", "+", { sampleDelta: 0 }),
    ],
  }, {
    sampling: {
      clockSignal: "clk",
      clockEdge: "negedge",
      period: 1,
      phase: 1,
    },
    reset: { signal: "rst_n", active: "low" },
    module: {
      name: "sva_compile_fixture",
      signalDeclarations: [
        { name: "req" },
        { name: "ack" },
        { name: "enable" },
        { name: "kill" },
        { name: "mode", width: 2 },
        { name: "data", width: 8 },
        { name: "copy", width: 8 },
      ],
    },
    protocolTemplates: [{
      kind: "latency",
      name: "req_ack_window",
      triggerSignal: "req",
      triggerEvent: "rise",
      responseSignal: "ack",
      responseEvent: "fall",
      minCycles: 1,
      maxCycles: 3,
      guards: { iff: ["enable"] },
    }],
  });
  assert.equal(
    validFixture.ok,
    true,
    JSON.stringify(validFixture.diagnostics),
  );

  const root = await mkdtemp(join(tmpdir(), "sva-syntax-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sourcePath = join(root, "sva_compile_fixture.sv");
  await writeFile(sourcePath, `${validFixture.artifact.code}\n`, "utf8");

  const verible = spawnSync(veribleSyntax, [sourcePath], {
    cwd: root,
    encoding: "utf8",
    shell: false,
    windowsHide: true,
  });
  assert.equal(
    verible.status,
    0,
    `Verible failed:\n${verible.stdout}\n${verible.stderr}\n${verible.error?.message ?? ""}`,
  );
});

test("generated SVA compiles with the real local Vivado xvlog", {
  skip: process.platform !== "win32",
}, async (t) => {
  const fixture = syntaxFixture();
  const validFixture = generateSva({
    nodes: [
      node("req", "req", "rise", 1),
      node("ack", "ack", "fall", 3),
    ],
    edges: [
      edge("req", "ack", "->", {
        guards: { iff: ["enable && mode == 2'b01"] },
      }),
      edge("req", "ack", "|=>"),
      edge("req", "ack", "~>", {
        flexibleDelay: { minCycles: 1, maxCycles: 4 },
      }),
    ],
  }, {
    sampling: {
      clockSignal: "clk",
      clockEdge: "negedge",
      period: 1,
      phase: 1,
    },
    reset: { signal: "rst_n", active: "low" },
    module: {
      name: "sva_vivado_fixture",
      signalDeclarations: [
        { name: "req" },
        { name: "ack" },
        { name: "enable" },
        { name: "mode", width: 2 },
      ],
    },
  });
  assert.equal(fixture.ok, false);
  assert.equal(validFixture.ok, true);

  const root = await mkdtemp(join(tmpdir(), "sva-vivado-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sourcePath = join(root, "sva_vivado_fixture.sv");
  await writeFile(sourcePath, `${validFixture.artifact.code}\n`, "utf8");
  const command =
    `& '${xvlog.replaceAll("'", "''")}' -sv '${sourcePath.replaceAll("'", "''")}'`;
  const compiler = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", command],
    {
      cwd: root,
      encoding: "utf8",
      shell: false,
      windowsHide: true,
      timeout: 60_000,
    },
  );
  const output = `${compiler.stdout}\n${compiler.stderr}\n${compiler.error?.message ?? ""}`;
  if (/license|feature[^\n]*not available|checkout failed/i.test(output)) {
    t.skip(`Vivado xvlog license unavailable: ${output.trim()}`);
    return;
  }
  assert.equal(compiler.status, 0, `xvlog failed:\n${output}`);
});
