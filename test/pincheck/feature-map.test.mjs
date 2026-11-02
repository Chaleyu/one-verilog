import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { pincheck } from "./load-api.mjs";

// This is the migration inventory from pin_check 0.2 plus the input-clock
// direction guard required by the integrated schema.
const SOURCE_RULE_IDS = [
  "BALL_FOUND",
  "BALL_NOT_FOUND",
  "BANK_MISMATCH",
  "BANK_UNKNOWN",
  "BANK_VOLTAGE_UNKNOWN",
  "DDR_PAIR",
  "DDR_PIN_KIND",
  "DDR_ROLE",
  "DDR_WIDTH",
  "DEDICATED_ADAPTER",
  "DEVICE_NOT_QUERIED",
  "GPIO_AS_GT",
  "GT_AS_GPIO",
  "GT_DIRECTION",
  "GT_FUNCTION_MISMATCH",
  "GT_FUNCTION_UNKNOWN",
  "GT_LANE_COUNT",
  "GT_LANE_DUP",
  "GT_LANE_ROLE",
  "GT_LANE_SEQUENCE",
  "GT_PAIR_MISSING",
  "GT_RESOURCES",
  "GT_TX_RX_MISMATCH",
  "GT_UNASSIGNED",
  "IF_EMPTY",
  "IF_IMPLEMENTATION_REQUIRED",
  "IF_PARAMETER",
  "IF_ROLE",
  "IF_UNKNOWN",
  "IF_UNSUPPORTED",
  "IOSTANDARD_MISSING",
  "JESD_SYSREF",
  "NON_SIGNAL_BALL",
  "PAIR_ATTRIBUTES",
  "PAIR_DEVICE_MISMATCH",
  "PAIR_DEVICE_UNKNOWN",
  "PAIR_METADATA",
  "PAIR_POLARITY_MISMATCH",
  "PAIR_POLARITY_UNKNOWN",
  "PAIR_SHAPE",
  "PERIOD_INPUT_ONLY",
  "PIN_DUP_BALL",
  "PIN_DUP_PORT",
  "PCIE_RESET",
  "REFCLK_DIRECTION",
  "RULE_BANK",
  "SPECIAL_IOSTANDARD",
  "STANDARD_VOLTAGE_UNKNOWN",
  "VCCO_MISMATCH",
];

const SOURCE_TEST_GROUPS = {
  parser: [
    "bom and literal bus bit",
    "column mapping and TSV",
    "missing/duplicate headers",
    "bus range rejection",
    "Tcl injection rejection",
    "direction and finite period validation",
    "optional XLSX adapter",
  ],
  rules: SOURCE_RULE_IDS,
  generation: [
    "deterministic Tcl and XDC",
    "new output only",
    "real HDL required",
    "IP recipe",
    "complete binding endpoints",
    "resource and net assertions",
    "Tcl quoting",
  ],
  evidence: [
    "snapshot part/version guard",
    "device query conversion",
    "missing evidence fails",
    "nonzero execution fails",
    "HTML/XML escaping",
  ],
  lifecycle: [
    "check never claims implementation",
    "query",
    "prepare executes nothing",
    "run requires explicit trusted authorization",
    "resolved wait_on_runs/wait_on_run compatibility",
    "timeout and cancellation",
    "exactly five report formats",
  ],
};

test("public API inventories every supported static rule", () => {
  assert.deepEqual(
    [...pincheck.PINCHECK_RULE_IDS].sort(),
    [...SOURCE_RULE_IDS].sort(),
  );
  assert.equal(
    new Set(SOURCE_RULE_IDS).size,
    SOURCE_RULE_IDS.length,
  );
  const implementation = readFileSync(
    path.resolve("src", "pincheck", "rules.ts"),
    "utf8",
  );
  for (const rule of SOURCE_RULE_IDS) {
    assert.ok(
      implementation.split(`"${rule}"`).length > 2,
      `${rule} is inventoried but not emitted by the rule engine`,
    );
  }
  const implementationSources = [
    readFileSync(path.resolve("src", "pincheck", "evidence.ts"), "utf8"),
    readFileSync(path.resolve("src", "pincheck", "report.ts"), "utf8"),
  ].join("\n");
  for (const rule of pincheck.PINCHECK_IMPLEMENTATION_RULE_IDS) {
    assert.ok(
      implementationSources.split(`"${rule}"`).length > 2
        || implementationSources.split(rule).length > 2,
      `${rule} is public but has no evidence/report emission path`,
    );
  }
  const reportSource = readFileSync(
    path.resolve("src", "pincheck", "report.ts"),
    "utf8",
  );
  for (const rule of pincheck.PINCHECK_REPORT_RULE_IDS) {
    assert.ok(
      reportSource.split(rule).length > 2,
      `${rule} is public but has no report finalizer path`,
    );
  }
});

test("original feature groups have an explicit migration surface", () => {
  assert.deepEqual(
    Object.keys(SOURCE_TEST_GROUPS),
    ["parser", "rules", "generation", "evidence", "lifecycle"],
  );
  assert.equal(SOURCE_TEST_GROUPS.generation.length, 7);
  assert.equal(SOURCE_TEST_GROUPS.evidence.length, 5);
  assert.deepEqual(pincheck.PINCHECK_REPORT_FORMATS, [
    "json",
    "html",
    "markdown",
    "csv",
    "junit",
  ]);
  assert.deepEqual(pincheck.PIN_CHECK_INPUT_CAPABILITIES, {
    csv: "implemented",
    tsv: "implemented",
    xlsx: "adapter-required",
  });
  assert.deepEqual(pincheck.PINCHECK_SOURCE_PROVENANCE, {
    sourcePath: "pin_check/0.2.0",
    sourceVersion: "0.2.0",
    sourceLicense: "not-declared",
    integrationAuthorization:
      "user-authorized local one-verilog integration of a user-local "
      + "pin_check source; public redistribution not requested",
    implementationBasis:
      "behavior-compatible TypeScript and Tcl implementation; "
      + "no license is inferred or fabricated",
  });
  assert.match(
    pincheck.PINCHECK_SOURCE_PROVENANCE.sourcePath,
    /^pin_check\/0\.2\.0$/u,
  );
  assert.equal(
    new Set(pincheck.PINCHECK_IMPLEMENTATION_RULE_IDS).size,
    pincheck.PINCHECK_IMPLEMENTATION_RULE_IDS.length,
  );
  assert.equal(
    new Set(pincheck.PINCHECK_REPORT_RULE_IDS).size,
    pincheck.PINCHECK_REPORT_RULE_IDS.length,
  );
});

test("Tcl owns every Vivado stage and TypeScript owns static/reporting", () => {
  assert.deepEqual(
    pincheck.createPinCheckRunPlan({
      operation: "run",
      hasAdapters: true,
      authorization: { userInitiated: true, trustedWorkspace: true },
    }).stages,
    [
      "static",
      "device_query",
      "project_generation",
      "ip_generation",
      "implementation",
      "drc",
    ],
  );
  assert.equal(
    pincheck.createPinCheckRunPlan({
      operation: "check",
      hasAdapters: false,
    }).usesVivado,
    false,
  );
});
