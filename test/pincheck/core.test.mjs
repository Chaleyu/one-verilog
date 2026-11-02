import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { pincheck } from "./load-api.mjs";

const {
  PinCheckInputError,
  PINCHECK_OWNER_FILE,
  checkPinCheck,
  createOwnedPinCheckOutput,
  createPinCheckReport,
  createPinCheckRunPlan,
  createPreparedPinCheckBundle,
  buildPinCheckVivadoTclInvocation,
  executePinCheckTclStage,
  loadPinCheckConfig,
  loadPinCheckPins,
  parseDeviceQueryFiles,
  parseDeviceSnapshot,
  parsePinCheckConfig,
  parsePinTableText,
  preparePinCheck,
  serializePinCheckReport,
  tclQuote,
  validatePinCheck,
  writeDeviceSnapshot,
  writePinCheckReports,
  writePreparedPinCheckBundle,
} = pincheck;

const resourcesRoot = path.resolve("resources", "pincheck", "tcl");

function sandbox(t) {
  const directory = mkdtempSync(path.join(tmpdir(), "pincheck-core-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function scalarPin(overrides = {}) {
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

function config(overrides = {}) {
  return {
    schemaVersion: 1,
    part: "xc7a35tcpg236-1",
    pinsPath: path.resolve("pins.csv"),
    columns: {},
    interfaces: [],
    banks: { "35": 3.3 },
    standards: {},
    rules: {},
    vivadoVersion: "2025.2",
    configPath: path.resolve("pincheck.json"),
    baseDirectory: process.cwd(),
    ...overrides,
  };
}

function snapshot(pinMap = {
  U16: {
    properties: { BANK: "35", PIN_FUNC: "IO_L1P_T0_35" },
    sites: ["IOB_X0Y1"],
  },
}) {
  return {
    schemaVersion: 1,
    part: "xc7a35tcpg236-1",
    vivadoVersion: "2025.2",
    source: "vivado-query",
    pins: pinMap,
  };
}

test("config rejects unknown keys and resolves version/path metadata", (t) => {
  const directory = sandbox(t);
  writeFileSync(path.join(directory, "pins.csv"), [
    "port,package_pin,direction,kind,iostandard,bank",
    "led,U16,output,io,LVCMOS33,35",
  ].join("\n"));
  const configPath = path.join(directory, "pincheck.json");
  writeFileSync(configPath, JSON.stringify({
    schema_version: 1,
    part: "xc7a35tcpg236-1",
    pins: "pins.csv",
    banks: { "35": 3.3 },
    implementation: {
      top: "top",
      sources: ["top.v"],
    },
  }));
  const configValue = loadPinCheckConfig(configPath);
  assert.equal(configValue.pinsPath, path.join(directory, "pins.csv"));
  assert.equal(configValue.vivadoVersion, "2025.2");
  assert.equal(configValue.implementation.sources[0], path.join(directory, "top.v"));
  assert.throws(
    () => parsePinCheckConfig({
      schema_version: 1,
      part: "xc7a35tcpg236-1",
      pins: "pins.csv",
      interfacez: [],
    }, configPath),
    /unknown keys/u,
  );
});

test("CSV/TSV parsing preserves literal bits and rejects implicit buses", () => {
  const pins = parsePinTableText(
    "\uFEFFport,package_pin,direction,iostandard,bank\r\n"
      + "rx_p[0],a1,input,LVCMOS18,34\r\n",
  );
  assert.equal(pins.length, 1);
  assert.equal(pins[0].port, "rx_p[0]");
  assert.equal(pins[0].packagePin, "A1");
  assert.equal(pins[0].direction, "input");
  assert.throws(
    () => parsePinTableText(
      "port,package_pin,direction\ndata[7:0],A1,input\n",
    ),
    /invalid scalar\/bit port/u,
  );
  assert.throws(
    () => parsePinTableText(
      "port,package_pin,direction\nx];exec bad,A1,input\n",
    ),
    /invalid scalar\/bit port/u,
  );
});

test("delimiter parser supports quoted values and maps localized headers", () => {
  const pins = parsePinTableText(
    "port,package_pin,direction\n\"clock\",U16,OUTPUT\n",
  );
  assert.equal(pins[0].port, "clock");
  assert.throws(
    () => parsePinTableText("signal,ball,direction\nclock,U16,output\n"),
    /Missing column: port/u,
  );
  const mapped = parsePinTableText(
    "信号,球位,方向\nclock,U16,output\n",
    {
      port: "信号",
      package_pin: "球位",
      direction: "方向",
    },
  );
  assert.equal(mapped[0].port, "clock");
});

test("synchronous XLSX loading requires an explicitly preloaded adapter", () => {
  assert.throws(
    () => loadPinCheckPins("pins.xlsx"),
    (error) =>
      error instanceof PinCheckInputError
      && error.code === "XLSX_ADAPTER_REQUIRED",
  );
  let received;
  const pins = loadPinCheckPins("pins.xlsx", {}, {
    sheet: "Pins",
    xlsx: {
      load(filePath, columns, sheet) {
        received = { filePath, columns, sheet };
        return [scalarPin()];
      },
    },
  });
  assert.equal(pins[0].port, "led");
  assert.deepEqual(received, {
    filePath: "pins.xlsx",
    columns: {},
    sheet: "Pins",
  });
});

test("static rules preserve necessary conditions and incomplete evidence", () => {
  const pin = scalarPin();
  const findings = validatePinCheck(config(), [pin]);
  const rules = new Set(findings.map((finding) => finding.rule));
  assert.ok(rules.has("DEVICE_NOT_QUERIED"));
  assert.ok(!rules.has("VCCO_MISMATCH"));

  const mismatch = validatePinCheck(
    config({ banks: { "35": 1.8 } }),
    [pin],
    snapshot(),
  );
  assert.ok(mismatch.some((finding) => finding.rule === "VCCO_MISMATCH"));
  assert.ok(mismatch.some((finding) => finding.rule === "BALL_FOUND"));
});

test("period_ns is accepted only on input clock ports", (t) => {
  const outputClock = scalarPin({
    direction: "output",
    periodNs: "20",
  });
  const findings = validatePinCheck(config(), [outputClock]);
  assert.ok(findings.some(
    (finding) =>
      finding.rule === "PERIOD_INPUT_ONLY"
      && finding.message.includes("only supported on input clock ports"),
  ));

  const directory = sandbox(t);
  const source = path.join(directory, "top.v");
  const inputConfig = path.join(directory, "pincheck.json");
  const inputPins = path.join(directory, "pins.csv");
  writeFileSync(source, "module top(output clk); endmodule\n");
  writeFileSync(inputConfig, "{}\n");
  writeFileSync(inputPins, "port,package_pin,direction\nclk,U16,output\n");
  assert.throws(
    () => createPreparedPinCheckBundle(config({
      pinsPath: inputPins,
      configPath: inputConfig,
      baseDirectory: directory,
      implementation: {
        top: "top",
        sources: [source],
        constraints: [],
        adapters: [],
        ips: [],
        jobs: 1,
      },
    }), [outputClock], resourcesRoot),
    /period_ns is only supported on input clock ports/u,
  );
});

test("rules reject duplicate balls, power pins, and GT/GPIO mistakes", () => {
  const duplicate = validatePinCheck(
    config(),
    [scalarPin(), scalarPin({ port: "led_2" })],
    snapshot(),
  );
  assert.ok(duplicate.some((finding) => finding.rule === "PIN_DUP_BALL"));

  const power = validatePinCheck(
    config(),
    [scalarPin()],
    snapshot({
      U16: {
        properties: { BANK: "35", PIN_FUNC: "VCCINT" },
        sites: [],
      },
    }),
  );
  assert.ok(power.some((finding) => finding.rule === "NON_SIGNAL_BALL"));

  const gtAsGpio = validatePinCheck(
    config(),
    [scalarPin()],
    snapshot({
      U16: {
        properties: { BANK: "115", PIN_FUNC: "MGTXTXP0_115" },
        sites: [],
      },
    }),
  );
  assert.ok(gtAsGpio.some((finding) => finding.rule === "GT_AS_GPIO"));
});

test("serial interface rules expose lane and protocol incompleteness", () => {
  const cfg = config({
    interfaces: [{
      name: "link",
      type: "aurora",
      line_rate_gbps: 6.25,
      refclk_mhz: 156.25,
      encoding: "64b66b",
      lanes: 2,
    }],
  });
  const pins = [
    scalarPin({
      port: "tx_p[0]", kind: "gt", interface: "link", role: "tx",
      pair: "tx0", polarity: "p", lane: "0", bank: "", iostandard: "",
    }),
    scalarPin({
      port: "tx_n[0]", kind: "gt", interface: "link", role: "tx",
      pair: "tx0", polarity: "n", lane: "0", bank: "", iostandard: "",
    }),
  ];
  const findings = validatePinCheck(cfg, pins);
  const rules = new Set(findings.map((finding) => finding.rule));
  assert.ok(rules.has("GT_LANE_COUNT"));
  assert.ok(rules.has("IF_IMPLEMENTATION_REQUIRED"));
});

test("device query conversion rejects identity drift and writes exclusively", (t) => {
  const directory = sandbox(t);
  const parsed = parseDeviceQueryFiles(
    "part\txc7a35tcpg236-1\nversion\t2026.1\n",
    "U16\tBANK\t35\nU16\tPIN_FUNC\tIO_L23N_35\nU16\tPC_SITES\tIOB_X0Y1\n",
    "xc7a35tcpg236-1",
    "2026.1",
  );
  assert.equal(parsed.pins.U16.properties.BANK, "35");
  assert.deepEqual(parsed.pins.U16.sites, ["IOB_X0Y1"]);
  const target = path.join(directory, "device.json");
  writeDeviceSnapshot(target, parsed);
  assert.ok(existsSync(target));
  const written = JSON.parse(readFileSync(target, "utf8"));
  assert.equal(written.pins.U16.BANK, "35");
  assert.equal(written.pins.U16.properties, undefined);
  assert.equal(written.pins.U16.PC_SITES, "IOB_X0Y1");
  assert.throws(() => writeDeviceSnapshot(target, parsed), /Unable to create/u);
  assert.throws(
    () => parseDeviceSnapshot({
      schema_version: 1,
      part: "wrong",
      vivado_version: "2026.1",
      pins: { A1: { properties: { BANK: "0" }, sites: [] } },
    }, "xc7a35tcpg236-1", "2026.1"),
    /part mismatch/u,
  );
});

test("prepare renders pinned Tcl/XDC and records non-execution", (t) => {
  const directory = sandbox(t);
  const source = path.join(directory, "top.v");
  const inputConfig = path.join(directory, "pincheck.json");
  const inputPins = path.join(directory, "pins.csv");
  writeFileSync(source, "module top(output led); assign led = 1'b1; endmodule\n");
  writeFileSync(inputConfig, "{}\n");
  writeFileSync(inputPins, "port,package_pin,direction\nled,U16,output\n");
  const cfg = config({
    pinsPath: inputPins,
    configPath: inputConfig,
    baseDirectory: directory,
    implementation: {
      top: "top",
      sources: [source],
      constraints: [],
      adapters: [],
      ips: [],
      jobs: 2,
    },
  });
  const bundle = createPreparedPinCheckBundle(
    cfg,
    [scalarPin({ direction: "input", periodNs: "10" })],
    resourcesRoot,
  );
  assert.equal(bundle.manifest.execution, "not_run");
  assert.match(
    bundle.files["pins.xdc"],
    /set_property -dict \[list PACKAGE_PIN "U16" IOSTANDARD "LVCMOS33"\]/u,
  );
  assert.equal(
    bundle.files["pins.xdc"].match(/set_property/gu)?.length,
    1,
  );
  assert.doesNotMatch(bundle.files["pins.xdc"], /^\s*if\s/mu);
  assert.doesNotMatch(bundle.files["pins.xdc"], /-quiet| -regexp|^-regexp/mu);
  assert.match(
    bundle.files["pins.xdc"],
    /\[get_ports \{led\}\]/u,
  );
  assert.match(
    bundle.files["assertions.tcl"],
    /"pc_led"/u,
  );
  assert.match(bundle.files["settings.tcl"], /set expected_vivado "2025\.2"/u);
  assert.match(bundle.files["common.tcl"], /procedure|proc pc_version/u);
  const output = path.join(directory, "nested", "success", "prepared");
  writePreparedPinCheckBundle(output, bundle);
  assert.equal(
    readFileSync(path.join(output, "manifest.json"), "utf8"),
    bundle.files["manifest.json"],
  );
  assert.throws(
    () => writePreparedPinCheckBundle(output, bundle),
    /must be a new directory/u,
  );
  const nested = path.join(directory, "deep", "tree", "prepared");
  writePreparedPinCheckBundle(nested, bundle);
  assert.ok(existsSync(path.join(nested, "pins.xdc")));
});

test("owned query output is atomically claimed and refuses reuse", (t) => {
  const directory = sandbox(t);
  const target = path.join(directory, "nested", "new-output");
  const owned = createOwnedPinCheckOutput(target);
  assert.ok(existsSync(owned.claimPath));
  assert.equal(
    readFileSync(owned.claimPath, "utf8").trim(),
    owned.token,
  );
  assert.equal(path.basename(owned.claimPath), PINCHECK_OWNER_FILE);
  assert.throws(
    () => createOwnedPinCheckOutput(target),
    /must be a new directory/u,
  );
});

test("prepare requires reviewed bindings for declared interfaces", (t) => {
  const directory = sandbox(t);
  const source = path.join(directory, "top.v");
  const inputConfig = path.join(directory, "pincheck.json");
  const inputPins = path.join(directory, "pins.csv");
  writeFileSync(source, "module top(output led); endmodule\n");
  writeFileSync(inputConfig, "{}\n");
  writeFileSync(inputPins, "port,package_pin,direction\nled,U16,output\n");
  const cfg = config({
    pinsPath: inputPins,
    configPath: inputConfig,
    baseDirectory: directory,
    interfaces: [{ name: "link", type: "aurora" }],
    implementation: {
      top: "top",
      sources: [source],
      constraints: [],
      adapters: [],
      ips: [],
      jobs: 1,
    },
  });
  assert.throws(
    () => createPreparedPinCheckBundle(
      cfg,
      [scalarPin({ interface: "link" })],
      resourcesRoot,
    ),
    /binding is required/u,
  );
});

test("public check/prepare operations remain evidence-oriented", (t) => {
  const directory = sandbox(t);
  const source = path.join(directory, "top.v");
  const pins = path.join(directory, "pins.csv");
  const configPath = path.join(directory, "pincheck.json");
  writeFileSync(source, "module top(output led); endmodule\n");
  writeFileSync(pins, [
    "port,package_pin,direction,kind,iostandard,bank",
    "led,U16,output,io,LVCMOS33,35",
  ].join("\n"));
  writeFileSync(configPath, JSON.stringify({
    schema_version: 1,
    part: "xc7a35tcpg236-1",
    pins: "pins.csv",
    banks: { "35": 3.3 },
    implementation: { top: "top", sources: ["top.v"] },
  }));
  const checked = checkPinCheck(configPath);
  assert.equal(checked.report.status, "incomplete");
  assert.ok(checked.report.findings.some(
    (finding) => finding.rule === "DEVICE_NOT_QUERIED",
  ));
  const output = path.join(directory, "prepared");
  const prepared = preparePinCheck(configPath, resourcesRoot, {
    outputDirectory: output,
  });
  assert.equal(prepared.state, "prepared");
  assert.equal(prepared.report.stages.project_generation, "prepared");
  assert.equal(prepared.bundle.manifest.execution, "not_run");
  assert.ok(existsSync(path.join(output, "implementation", "pins.xdc")));
  assert.ok(existsSync(path.join(output, "report.json")));
  assert.equal(existsSync(path.join(output, "implementation", "implementation.ok")), false);
});

test("prepare writes all reports for static failure and creates no bundle", (t) => {
  const directory = sandbox(t);
  const source = path.join(directory, "top.v");
  const pins = path.join(directory, "pins.csv");
  const configPath = path.join(directory, "pincheck.json");
  writeFileSync(source, "module top(output led); endmodule\n");
  writeFileSync(pins, "port,package_pin,direction\nled,U16,output\n");
  writeFileSync(configPath, JSON.stringify({
    schema_version: 1,
    part: "xc7a35tcpg236-1",
    pins: "pins.csv",
    implementation: { top: "top", sources: ["top.v"] },
  }));
  const output = path.join(directory, "nested", "missing-parent", "failed");
  const result = preparePinCheck(configPath, resourcesRoot, {
    outputDirectory: output,
  });
  assert.equal(result.state, "failed");
  assert.equal(result.report.status, "failed");
  for (const name of [
    "report.json",
    "report.html",
    "report.md",
    "findings.csv",
    "junit.xml",
  ]) {
    assert.ok(existsSync(path.join(output, name)), `${name} must be written`);
  }
  assert.equal(existsSync(path.join(output, "implementation")), false);
});

test("report serialization covers all five formats and escaping", (t) => {
  const directory = sandbox(t);
  const report = createPinCheckReport({
    config: config(),
    pins: [scalarPin()],
    findings: [{
      severity: "incomplete",
      rule: "X",
      message: '<script>alert("x")</script>',
      ports: ["led"],
      evidence: "static",
    }],
    stages: {
      static: "completed",
      device_query: "not_run",
      project_generation: "not_run",
      ip_generation: "not_run",
      implementation: "not_run",
      drc: "not_run",
    },
    generatedAt: new Date("2026-11-01T00:00:00.000Z"),
  });
  assert.equal(report.status, "incomplete");
  assert.ok(report.findings.some(
    (finding) => finding.rule === "IMPLEMENTATION_NOT_VERIFIED",
  ));
  assert.doesNotMatch(serializePinCheckReport(report, "html"), /<script>/u);
  assert.match(serializePinCheckReport(report, "junit"), /<skipped/u);
  assert.match(serializePinCheckReport(report, "csv"), /^﻿"severity"/u);
  const paths = writePinCheckReports(directory, report);
  assert.deepEqual(Object.keys(paths).sort(), [
    "csv",
    "html",
    "json",
    "junit",
    "markdown",
  ]);
});

test("successful static evidence cannot claim implementation completion", () => {
  const report = createPinCheckReport({
    config: config(),
    pins: [scalarPin()],
    findings: [],
    stages: {
      static: "completed",
      device_query: "completed",
      project_generation: "prepared",
      ip_generation: "not_run",
      implementation: "not_run",
      drc: "not_run",
    },
    actualVivado: "2025.2",
    generatedAt: new Date("2026-11-01T00:00:00.000Z"),
  });
  assert.equal(report.status, "incomplete");
  assert.equal(
    report.findings.at(-1).rule,
    "IMPLEMENTATION_NOT_VERIFIED",
  );
});

test("complete report requires Vivado identity and coherent run stages", () => {
  const stages = {
    static: "completed",
    device_query: "completed",
    project_generation: "prepared",
    ip_generation: "completed",
    implementation: "completed",
    drc: "completed",
  };
  const passedReport = createPinCheckReport({
    config: config({ vivadoVersion: "2026.1" }),
    pins: [scalarPin()],
    findings: [],
    stages,
    actualVivado: "2026.1",
  });
  assert.equal(passedReport.status, "passed");

  const missingIdentity = createPinCheckReport({
    config: config({ vivadoVersion: "2026.1" }),
    pins: [scalarPin()],
    findings: [],
    stages,
  });
  assert.equal(missingIdentity.status, "incomplete");
  assert.ok(missingIdentity.findings.some(
    (finding) => finding.rule === "VIVADO_IDENTITY_NOT_OBSERVED",
  ));

  const mismatchedIdentity = createPinCheckReport({
    config: config({ vivadoVersion: "2026.1" }),
    pins: [scalarPin()],
    findings: [],
    stages,
    actualVivado: "2025.2",
  });
  assert.equal(mismatchedIdentity.status, "failed");
  assert.ok(mismatchedIdentity.findings.some(
    (finding) => finding.rule === "VIVADO_IDENTITY_MISMATCH",
  ));

  const incoherent = createPinCheckReport({
    config: config({ vivadoVersion: "2026.1" }),
    pins: [scalarPin()],
    findings: [],
    stages: {
      ...stages,
      device_query: "not_run",
    },
    actualVivado: "2026.1",
  });
  assert.equal(incoherent.status, "incomplete");
  assert.ok(incoherent.findings.some(
    (finding) => finding.rule === "VIVADO_STAGE_COHERENCE",
  ));

  const failedStage = createPinCheckReport({
    config: config({ vivadoVersion: "2026.1" }),
    pins: [scalarPin()],
    findings: [],
    stages: {
      ...stages,
      implementation: "failed",
    },
    actualVivado: "2026.1",
  });
  assert.equal(failedStage.status, "failed");
  assert.ok(failedStage.findings.some(
    (finding) => finding.rule === "VIVADO_STAGE_FAILED",
  ));
  assert.deepEqual(pincheck.PINCHECK_REPORT_RULE_IDS, [
    "IMPLEMENTATION_NOT_VERIFIED",
    "VIVADO_IDENTITY_MISMATCH",
    "VIVADO_IDENTITY_NOT_OBSERVED",
    "VIVADO_STAGE_COHERENCE",
    "VIVADO_STAGE_FAILED",
  ]);
});

test("run lifecycle is explicit, staged, and does not imply real success", () => {
  assert.throws(
    () => createPinCheckRunPlan({
      operation: "run",
      hasAdapters: true,
    }),
    /explicit user command/u,
  );
  const plan = createPinCheckRunPlan({
    operation: "run",
    hasAdapters: true,
    authorization: { userInitiated: true, trustedWorkspace: true },
  });
  assert.equal(plan.executesAdapters, true);
  assert.equal(plan.vivadoRunWaitStrategy, "resolved-wait-command");
  assert.equal(plan.rtlVerificationStatus, "template-ready-unverified");
  assert.equal(plan.stages.at(-1), "drc");
  const prepare = createPinCheckRunPlan({
    operation: "prepare",
    hasAdapters: true,
  });
  assert.equal(prepare.usesVivado, false);
  assert.equal(prepare.executesAdapters, false);
});

test("runner delegates one Tcl stage through an injected ToolRunner contract", async () => {
  const invocation = buildPinCheckVivadoTclInvocation(
    path.join(resourcesRoot, "query.tcl"),
    ["part", "out", "2026.1"],
  );
  assert.deepEqual(invocation.argv.slice(0, 6), [
    "-mode",
    "batch",
    "-nojournal",
    "-notrace",
    "-source",
    path.join(resourcesRoot, "query.tcl"),
  ]);
  assert.equal(
    invocation.executablePolicy,
    "native-exe-or-existing-safe-windows-batch-launcher",
  );
  let received;
  const controller = new AbortController();
  const result = await executePinCheckTclStage({
    operation: "query",
    authorization: { userInitiated: true, trustedWorkspace: true },
    invocation,
    runner: {
      async run(options) {
        received = options;
        return { stdout: "fixture", stderr: "", exitCode: 0 };
      },
    },
    launcher(candidate) {
      return {
        executable: "vivado",
        args: [...candidate.argv],
        cwd: "wrong-cwd",
        timeoutMs: 1,
        maxOutputBytes: 1,
        signal: new AbortController().signal,
      };
    },
    cwd: "owned-work",
    timeoutMs: 1000,
    maxOutputBytes: 1000,
    signal: controller.signal,
  });
  assert.equal(result.stdout, "fixture");
  assert.equal(received.executable, "vivado");
  assert.equal(received.cwd, "owned-work");
  assert.equal(received.timeoutMs, 1000);
  assert.equal(received.maxOutputBytes, 1000);
  assert.equal(received.signal, controller.signal);

  const fallbackController = new AbortController();
  let fallbackReceived;
  await executePinCheckTclStage({
    operation: "query",
    authorization: { userInitiated: true, trustedWorkspace: true },
    invocation,
    runner: {
      async run(options) {
        fallbackReceived = options;
        return { stdout: "", stderr: "", exitCode: 0 };
      },
    },
    launcher() {
      return {
        executable: "vivado",
        args: [...invocation.argv],
        cwd: "wrong-cwd",
        timeoutMs: 1,
        maxOutputBytes: 1,
        signal: fallbackController.signal,
      };
    },
    cwd: "owned-work",
    timeoutMs: 1000,
    maxOutputBytes: 1000,
  });
  assert.equal(fallbackReceived.signal, fallbackController.signal);
});

test("Tcl resolves canonical and singular wait aliases without info-only guessing", () => {
  const implement = readFileSync(
    path.join(resourcesRoot, "implement.tcl"),
    "utf8",
  );
  const query = readFileSync(path.join(resourcesRoot, "query.tcl"), "utf8");
  const common = readFileSync(path.join(resourcesRoot, "common.tcl"), "utf8");
  const project = implement.indexOf("create_project pincheck");
  const probe = implement.indexOf("pc_command_probe");
  const wait = implement.indexOf("wait_on_run");
  assert.ok(project >= 0);
  assert.ok(probe > project);
  assert.ok(wait > probe);
  const getRunsProbe = implement.indexOf(
    "command-probe-after-get-runs.tsv",
  );
  const waitedSynth = implement.indexOf(
    'pc_wait_for_run synth_1 "synth_design Complete!"',
  );
  const waitedImpl = implement.indexOf(
    'pc_wait_for_run impl_1 "route_design Complete!"',
  );
  assert.ok(getRunsProbe > probe);
  assert.ok(waitedSynth > getRunsProbe);
  assert.ok(waitedImpl > waitedSynth);
  assert.doesNotMatch(implement, /^\s*wait_on_run\s+(?:synth|impl)_1/mu);
  assert.match(common, /proc pc_command_resolution/u);
  assert.match(common, /proc pc_resolve_wait_command/u);
  assert.match(common, /foreach command \{wait_on_runs wait_on_run\}/u);
  assert.match(common, /list wait_on_runs -timeout \$timeout_minutes/u);
  assert.match(common, /-exit_condition ALL \$name/u);
  assert.match(common, /wait_on_run \$name/u);
  assert.match(common, /proc pc_wait_for_run/u);
  assert.match(common, /run-wait\.tsv/u);
  assert.doesNotMatch(implement, /skip.*wait_on_run/iu);
  assert.match(implement, /source \$adapter/u);
  assert.doesNotMatch(
    implement,
    /get_cells[^\n]*-quiet[^\n]*IS_BLACKBOX|get_drc_violations[^\n]*-quiet|get_nets[^\n]*-quiet[^\n]*ROUTE_STATUS/u,
  );
  const blackboxCheck = implement.indexOf("IS_BLACKBOX == 1");
  const drcCheck = implement.indexOf("foreach violation [get_drc_violations]");
  const routeCheck = implement.indexOf("ROUTE_STATUS == UNROUTED");
  const successMarker = implement.indexOf("implementation.ok");
  assert.ok(blackboxCheck >= 0);
  assert.ok(drcCheck > blackboxCheck);
  assert.ok(routeCheck > drcCheck);
  assert.ok(successMarker > routeCheck);
  const ownershipCheck = query.indexOf("pc_assert_owned_output $out $token");
  const queryProject = query.indexOf(
    "create_project pincheck_device $project_path",
  );
  assert.ok(ownershipCheck >= 0);
  assert.ok(queryProject > ownershipCheck);
  assert.doesNotMatch(query, /file mkdir \$out/u);
  assert.match(implement, /if \{\[file exists \$project_path\]\}/u);
  assert.doesNotMatch(query, /-force/u);
  assert.doesNotMatch(implement, /create_project[^\n]*-force/u);
  assert.doesNotMatch(common, /\beval\b/u);
  assert.doesNotMatch(query, /\beval\b|adapter_files/u);
  assert.doesNotMatch(implement, /\beval\b/u);
  assert.equal(
    tclQuote('name"]; puts HACKED'),
    '"name\\"\\]; puts HACKED"',
  );
});

test("Vivado 2026.1 preflight uses resolved wait command", () => {
  const fixture = readFileSync(
    path.join("test", "pincheck", "fixtures", "vivado-2026.1-command-loading.tsv"),
    "utf8",
  );
  const lazyFixture = readFileSync(
    path.join("test", "pincheck", "fixtures", "vivado-2026.1-lazy-command.tsv"),
    "utf8",
  );
  assert.match(fixture, /^after_get_runs\tlaunch_runs\t1\r?$/mu);
  assert.match(fixture, /^after_get_runs\twait_on_run\t0\r?$/mu);
  assert.match(lazyFixture, /^before\t0\r?$/mu);
  assert.match(lazyFixture, /^help_call_code\t0\r?$/mu);
  assert.match(lazyFixture, /^after\t0\r?$/mu);
  assert.match(lazyFixture, /^message\twait_on_runs\s+Description:/mu);
  assert.equal(
    pincheck.PINCHECK_VIVADO_WAIT_STRATEGY,
    "resolved-wait-command",
  );
  const prepared = createPreparedPinCheckBundle(
    config({
      implementation: {
        top: "top",
        sources: [
          path.join("test", "pincheck", "fixtures", "vivado-2026.1-command-loading.tsv"),
        ],
        constraints: [],
        adapters: [],
        ips: [],
        jobs: 1,
      },
      configPath: path.resolve("test/pincheck/fixtures/vivado-2026.1-command-loading.tsv"),
      pinsPath: path.resolve("test/pincheck/fixtures/vivado-2026.1-command-loading.tsv"),
    }),
    [scalarPin()],
    resourcesRoot,
    { stageTimeoutSeconds: 17 },
  );
  assert.match(
    prepared.files["settings.tcl"],
    /set stage_timeout_seconds 17/u,
  );
});
