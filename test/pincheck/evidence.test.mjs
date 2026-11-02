import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { pincheck } from "./load-api.mjs";

const {
  PinCheckInputError,
  collectPinCheckImplementation,
  parseDrcEvidence,
} = pincheck;

function sandbox(t) {
  const directory = mkdtempSync(path.join(tmpdir(), "pincheck-evidence-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function pin(overrides = {}) {
  return {
    port: "led",
    packagePin: "U16",
    direction: "output",
    kind: "io",
    iostandard: "LVCMOS33",
    interface: "",
    role: "",
    pair: "",
    polarity: "",
    lane: "",
    bank: "35",
    periodNs: "",
    sourceLine: 2,
    raw: {},
    ...overrides,
  };
}

function writeEvidence(directory, overrides = {}) {
  const defaults = {
    "implementation.ok":
      "Vivado=2026.1;Part=xc7a35tcpg236-1;Stage=route_design\n",
    "ports.tsv": "led\tU16\toutput\tLVCMOS33\n",
    "bindings.tsv": "",
    "resources.tsv": "",
    "endpoints.tsv": "",
    "drc.tsv": "",
    "drc.rpt": "No violations\n",
    "route_status.rpt": "Fully routed\n",
    "timing_summary.rpt": "Timing summary\n",
    "routed.dcp": "fixture dcp\n",
    "command-probe-after-project.tsv":
      "command\tinfo_available\tcallable\tresolution\n"
        + "launch_runs\t1\t1\tdirect\n"
        + "wait_on_runs\t0\t1\tcallable\n"
        + "wait_on_run\t0\t1\tcallable\n",
    "command-probe-after-get-runs.tsv":
      "command\tinfo_available\tcallable\tresolution\n"
        + "launch_runs\t1\t1\tdirect\n"
        + "wait_on_runs\t0\t1\tcallable\n"
        + "wait_on_run\t0\t1\tcallable\n",
    "run-wait.tsv": [
      "run\texpected\tmethod\tattempts\telapsed_seconds\tstatus",
      "synth_1\tsynth_design Complete!\twait_on_runs\t1\t1\tsynth_design Complete!",
      "impl_1\troute_design Complete!\twait_on_runs\t1\t2\troute_design Complete!",
      "",
    ].join("\n"),
  };
  for (const [name, content] of Object.entries({
    ...defaults,
    ...overrides,
  })) {
    if (content === null) continue;
    writeFileSync(path.join(directory, name), content);
  }
}

function collect(directory, returnCode = 0) {
  return collectPinCheckImplementation({
    directory,
    returnCode,
    expectedPins: [pin()],
    expectedBindings: [],
    part: "xc7a35tcpg236-1",
    vivadoVersion: "2026.1",
  });
}

test("post-route evidence verifies ports, polling runs, and DRC", (t) => {
  const directory = sandbox(t);
  writeEvidence(directory);
  const result = collect(directory);
  assert.equal(result.passed, true);
  assert.deepEqual(result.findings, []);
  assert.equal(result.ports[0].port, "led");
  assert.deepEqual(result.runWaits.map((row) => row.method), [
    "wait_on_runs",
    "wait_on_runs",
  ]);
});

test("missing evidence and nonzero Vivado exit can never pass", (t) => {
  const directory = sandbox(t);
  writeEvidence(directory, { "routed.dcp": null });
  const missing = collect(directory);
  assert.equal(missing.passed, false);
  assert.equal(missing.findings[0].rule, "VIVADO_EVIDENCE_MISSING");

  const directoryMasquerade = sandbox(t);
  writeEvidence(directoryMasquerade, { "bindings.tsv": null });
  mkdirSync(path.join(directoryMasquerade, "bindings.tsv"));
  const masquerade = collect(directoryMasquerade);
  assert.equal(masquerade.passed, false);
  assert.ok(masquerade.findings.some(
    (finding) =>
      finding.rule === "VIVADO_EVIDENCE_MISSING"
      && finding.message.includes("bindings.tsv"),
  ));

  const emptyReport = sandbox(t);
  writeEvidence(emptyReport, { "timing_summary.rpt": "" });
  const empty = collect(emptyReport);
  assert.equal(empty.passed, false);
  assert.ok(empty.findings.some(
    (finding) =>
      finding.rule === "VIVADO_EVIDENCE_MISSING"
      && finding.message.includes("timing_summary.rpt"),
  ));

  const completeDirectory = sandbox(t);
  writeEvidence(completeDirectory);
  const failed = collect(completeDirectory, 7);
  assert.equal(failed.passed, false);
  assert.equal(failed.findings[0].rule, "VIVADO_FAILED");
});

test("run-wait requires exactly one row for synth_1 and impl_1", (t) => {
  const directory = sandbox(t);
  writeEvidence(directory, {
    "run-wait.tsv": [
      "run\texpected\tmethod\tattempts\telapsed_seconds\tstatus",
      "synth_1\tsynth_design Complete!\twait_on_runs\t1\t1\tsynth_design Complete!",
      "synth_1\tsynth_design Complete!\twait_on_runs\t1\t2\tsynth_design Complete!",
      "",
    ].join("\n"),
  });
  const result = collect(directory);
  assert.equal(result.passed, false);
  assert.ok(result.findings.some(
    (finding) => finding.rule === "RUN_WAIT_EVIDENCE_INVALID",
  ));
});

test("malformed evidence retains its specific public rule ID", (t) => {
  const markerDirectory = sandbox(t);
  writeEvidence(markerDirectory, {
    "implementation.ok": "Vivado=2025.2;Part=wrong;Stage=route_design\n",
  });
  const marker = collect(markerDirectory);
  assert.equal(marker.passed, false);
  assert.equal(marker.findings[0].rule, "IMPLEMENTATION_MARKER_INVALID");

  const drcDirectory = sandbox(t);
  writeEvidence(drcDirectory, {
    "drc.tsv": "only-two\tcolumns\n",
  });
  const drc = collect(drcDirectory);
  assert.equal(drc.passed, false);
  assert.equal(drc.findings[0].rule, "DRC_EVIDENCE_INVALID");
  assert.throws(
    () => parseDrcEvidence("only-two\tcolumns\n"),
    (error) =>
      error instanceof PinCheckInputError
      && error.code === "DRC_EVIDENCE_INVALID",
  );

  const bindingDirectory = sandbox(t);
  writeEvidence(bindingDirectory, {
    "bindings.tsv": "too\tfew\n",
  });
  const binding = collect(bindingDirectory);
  assert.equal(binding.passed, false);
  assert.equal(binding.findings[0].rule, "IMPLEMENTATION_BINDING_MISMATCH");
});

test("resource counting uses cell-prefixed unique primitives and requires LOC", (t) => {
  const directory = sandbox(t);
  writeEvidence(directory, {
    "bindings.tsv":
      "link\tu_link\taurora_core\t\n",
    "resources.tsv": [
      "link\tu_link/gt_a\tGTXE2_CHANNEL\tGTXE2_CHANNEL_X0Y0",
      "link\tu_link/gt_a\tGTXE2_CHANNEL\tGTXE2_CHANNEL_X0Y0",
      "link\tother/gt_b\tGTXE2_CHANNEL\tGTXE2_CHANNEL_X0Y1",
      "",
    ].join("\n"),
    "endpoints.tsv":
      "link\tled\tu_link/gt_a/TXOUT\tGTXE2_CHANNEL\t\n",
  });
  const expectedBindings = [{
    interface: "link",
    cell: "u_link",
    refPattern: "aurora_core*",
    resources: [{ refPattern: "GTXE2_CHANNEL", min: 2 }],
    endpoints: {
      led: {
        pin: "u_link/gt_a/TXOUT",
        refPattern: "GTXE2_CHANNEL",
      },
    },
  }];
  const result = collectPinCheckImplementation({
    directory,
    returnCode: 0,
    expectedPins: [pin()],
    expectedBindings,
    part: "xc7a35tcpg236-1",
    vivadoVersion: "2026.1",
  });
  assert.equal(result.passed, false);
  const rules = new Set(result.findings.map((finding) => finding.rule));
  assert.ok(rules.has("IMPLEMENTATION_RESOURCE_MISMATCH"));
  assert.ok(rules.has("IMPLEMENTATION_ENDPOINT_MISMATCH"));
});

test("post-route port, wait-state, and DRC mismatches fail", (t) => {
  const directory = sandbox(t);
  writeEvidence(directory, {
    "ports.tsv": "led\tV17\toutput\tLVCMOS18\n",
    "run-wait.tsv": [
      "run\texpected\tmethod\tattempts\telapsed_seconds\tstatus",
      "synth_1\tsynth_design Complete!\twait_on_runs\t1\t1\tRunning",
      "impl_1\troute_design Complete!\twait_on_runs\t1\t2\troute_design Complete!",
      "",
    ].join("\n"),
    "drc.tsv": "NSTD-1\tCritical Warning\tUnspecified standard\n",
  });
  const result = collect(directory);
  assert.equal(result.passed, false);
  const rules = new Set(result.findings.map((finding) => finding.rule));
  assert.ok(rules.has("IMPLEMENTED_PIN_MISMATCH"));
  assert.ok(rules.has("RUN_WAIT_STATUS_MISMATCH"));
  assert.ok(rules.has("DRC_VIOLATION"));
});

test("wait_on_run availability must be recorded after get_runs", (t) => {
  const directory = sandbox(t);
  writeEvidence(directory, {
    "command-probe-after-get-runs.tsv": "command\tavailable\nlaunch_runs\t1\n",
  });
  const result = collect(directory);
  assert.equal(result.passed, false);
  assert.ok(result.findings.some(
    (finding) => finding.rule === "RUN_WAIT_EVIDENCE_INVALID",
  ));
  const availableDirectory = sandbox(t);
  writeEvidence(availableDirectory, {
    "command-probe-after-get-runs.tsv":
      "command\tinfo_available\tcallable\tresolution\n"
        + "launch_runs\t1\t1\tdirect\n"
        + "wait_on_runs\t0\t0\tunavailable\n"
        + "wait_on_run\t0\t1\tcallable\n",
  });
  assert.equal(collect(availableDirectory).passed, true);
});

test("interface evidence must match typed expected bindings and content", (t) => {
  const directory = sandbox(t);
  writeEvidence(directory, {
    "bindings.tsv": "",
    "resources.tsv": "",
    "endpoints.tsv": "",
  });
  const empty = collectPinCheckImplementation({
    directory,
    returnCode: 0,
    expectedPins: [pin()],
    expectedBindings: [{
      interface: "link",
      cell: "u_link",
      refPattern: "aurora_core*",
      resources: [{ refPattern: "GTXE2_CHANNEL", min: 1 }],
      endpoints: {
        led: {
          pin: "u_link/gt/TXOUT",
          refPattern: "GTXE2_CHANNEL",
        },
      },
    }],
    part: "xc7a35tcpg236-1",
    vivadoVersion: "2026.1",
  });
  assert.equal(empty.passed, false);
  const emptyRules = new Set(empty.findings.map((finding) => finding.rule));
  assert.ok(emptyRules.has("IMPLEMENTATION_BINDING_MISMATCH"));
  assert.ok(emptyRules.has("IMPLEMENTATION_RESOURCE_MISMATCH"));
  assert.ok(emptyRules.has("IMPLEMENTATION_ENDPOINT_MISMATCH"));

  writeEvidence(directory, {
    "bindings.tsv":
      "link\tu_link\taurora_core_x0y0\taurora_core\n",
    "resources.tsv":
      "link\tu_link/gt\tGTXE2_CHANNEL\tGTXE2_CHANNEL_X0Y0\n",
    "endpoints.tsv":
      "link\tled\tu_link/gt/TXOUT\tGTXE2_CHANNEL\tGTXE2_CHANNEL_X0Y0\n",
  });
  const matched = collectPinCheckImplementation({
    directory,
    returnCode: 0,
    expectedPins: [pin()],
    expectedBindings: [{
      interface: "link",
      cell: "u_link",
      refPattern: "aurora_core*",
      resources: [{ refPattern: "GTXE2_CHANNEL", min: 1 }],
      endpoints: {
        led: {
          pin: "u_link/gt/TXOUT",
          refPattern: "GTXE2_CHANNEL",
          loc: "GTXE2_CHANNEL_X0Y0",
        },
      },
    }],
    part: "xc7a35tcpg236-1",
    vivadoVersion: "2026.1",
  });
  assert.equal(matched.passed, true);
});
