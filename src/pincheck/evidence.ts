import {
  existsSync,
  readFileSync,
  statSync,
} from "node:fs";
import * as path from "node:path";

import {
  PinCheckInputError,
  type PinCheckConfig,
  type PinCheckFinding,
  type PinCheckInterfaceBinding,
  type PinCheckPin,
  type PinCheckVivadoVersion,
} from "./types";

export const PINCHECK_IMPLEMENTATION_RULE_IDS = [
  "DRC_EVIDENCE_INVALID",
  "DRC_VIOLATION",
  "IMPLEMENTATION_BINDING_MISMATCH",
  "IMPLEMENTATION_ENDPOINT_MISMATCH",
  "IMPLEMENTED_PIN_MISMATCH",
  "IMPLEMENTED_PORT_COVERAGE",
  "IMPLEMENTATION_MARKER_INVALID",
  "IMPLEMENTATION_NOT_VERIFIED",
  "IMPLEMENTATION_RESOURCE_MISMATCH",
  "RUN_WAIT_EVIDENCE_INVALID",
  "RUN_WAIT_STATUS_MISMATCH",
  "VIVADO_EVIDENCE_MISSING",
  "VIVADO_FAILED",
] as const;

export type PinCheckImplementationRuleId =
  (typeof PINCHECK_IMPLEMENTATION_RULE_IDS)[number];

const IMPLEMENTATION_RULE_ID_SET = new Set<string>(
  PINCHECK_IMPLEMENTATION_RULE_IDS,
);

export interface PinCheckPortEvidence {
  readonly port: string;
  readonly packagePin: string;
  readonly direction: string;
  readonly iostandard: string;
}

export interface PinCheckDrcEvidence {
  readonly name: string;
  readonly severity: string;
  readonly message: string;
}

export interface PinCheckRunWaitEvidence {
  readonly run: string;
  readonly expected: string;
  readonly method: string;
  readonly attempts: number;
  readonly elapsedSeconds: number;
  readonly status: string;
}

export interface PinCheckCommandEvidence {
  readonly stage: string;
  readonly command: string;
  readonly infoAvailable: boolean;
  readonly callable: boolean;
  readonly resolution: "direct" | "callable" | "unavailable";
}

export interface PinCheckImplementationCollection {
  readonly passed: boolean;
  readonly findings: readonly PinCheckFinding[];
  readonly ports: readonly PinCheckPortEvidence[];
  readonly drc: readonly PinCheckDrcEvidence[];
  readonly runWaits: readonly PinCheckRunWaitEvidence[];
  readonly commands: readonly PinCheckCommandEvidence[];
}

export interface PinCheckExpectedBinding extends PinCheckInterfaceBinding {
  readonly interface: string;
}

export interface CollectPinCheckImplementationOptions {
  readonly directory: string;
  readonly returnCode: number;
  readonly expectedPins: readonly PinCheckPin[];
  readonly expectedBindings: readonly PinCheckExpectedBinding[];
  readonly part: string;
  readonly vivadoVersion: PinCheckVivadoVersion;
}

const REQUIRED_ARTIFACTS = [
  "implementation.ok",
  "ports.tsv",
  "bindings.tsv",
  "resources.tsv",
  "endpoints.tsv",
  "drc.tsv",
  "drc.rpt",
  "route_status.rpt",
  "timing_summary.rpt",
  "routed.dcp",
  "command-probe-after-project.tsv",
  "command-probe-after-get-runs.tsv",
  "run-wait.tsv",
] as const;

const REQUIRED_NONEMPTY_ARTIFACTS = new Set([
  "implementation.ok",
  "ports.tsv",
  "drc.rpt",
  "route_status.rpt",
  "timing_summary.rpt",
  "routed.dcp",
  "command-probe-after-project.tsv",
  "command-probe-after-get-runs.tsv",
  "run-wait.tsv",
]);

export function collectPinCheckImplementation(
  options: CollectPinCheckImplementationOptions,
): PinCheckImplementationCollection {
  const findings: PinCheckFinding[] = [];
  if (options.returnCode !== 0) {
    findings.push({
      severity: "error",
      rule: "VIVADO_FAILED",
      message:
        `Vivado returned ${String(options.returnCode)}.`
        + failureDetail(options.directory),
      ports: [],
      evidence: "execution",
    });
    return {
      passed: false,
      findings,
      ports: [],
      drc: [],
      runWaits: [],
      commands: [],
    };
  }
  const missing = REQUIRED_ARTIFACTS.filter((name) => {
    const filePath = path.join(options.directory, name);
    return !isFile(filePath)
      || (
        REQUIRED_NONEMPTY_ARTIFACTS.has(name)
        && statSync(filePath).size === 0
      );
  });
  if (missing.length > 0) {
    findings.push({
      severity: "error",
      rule: "VIVADO_EVIDENCE_MISSING",
      message: `Missing implementation evidence: ${missing.join(", ")}`,
      ports: [],
      evidence: "execution",
    });
    return {
      passed: false,
      findings,
      ports: [],
      drc: [],
      runWaits: [],
      commands: [],
    };
  }

  let ports: readonly PinCheckPortEvidence[];
  let drc: readonly PinCheckDrcEvidence[];
  let runWaits: readonly PinCheckRunWaitEvidence[];
  let commands: readonly PinCheckCommandEvidence[];
  try {
    validateMarker(
      readText(options.directory, "implementation.ok"),
      options.part,
      options.vivadoVersion,
    );
    ports = parsePortEvidence(readText(options.directory, "ports.tsv"));
    drc = parseDrcEvidence(readText(options.directory, "drc.tsv"));
    runWaits = parseRunWaitEvidence(readText(options.directory, "run-wait.tsv"));
    commands = [
      ...parseCommandEvidence(
        "after-project",
        readText(options.directory, "command-probe-after-project.tsv"),
      ),
      ...parseCommandEvidence(
        "after-get-runs",
        readText(options.directory, "command-probe-after-get-runs.tsv"),
      ),
    ];
    validateBindings(
      options.directory,
      options.expectedBindings,
      findings,
    );
  } catch (error) {
    const rule = error instanceof PinCheckInputError
      && IMPLEMENTATION_RULE_ID_SET.has(error.code)
      ? error.code
      : "VIVADO_EVIDENCE_MISSING";
    findings.push({
      severity: "error",
      rule,
      message: error instanceof Error ? error.message : String(error),
      ports: [],
      evidence: "execution",
    });
    return {
      passed: false,
      findings,
      ports: [],
      drc: [],
      runWaits: [],
      commands: [],
    };
  }

  validatePortCoverage(options.expectedPins, ports, findings);
  validateRuns(runWaits, findings);
  validateWaitCommandProbes(commands, findings);
  for (const violation of drc) {
    const severity = violation.severity.toLowerCase();
    if (severity === "error" || severity === "critical warning") {
      findings.push({
        severity: severity === "error" ? "error" : "error",
        rule: "DRC_VIOLATION",
        message: `${violation.name}: ${violation.message}`,
        ports: [],
        evidence: "execution",
      });
    } else {
      findings.push({
        severity: "warning",
        rule: "DRC_VIOLATION",
        message: `${violation.name}: ${violation.message}`,
        ports: [],
        evidence: "execution",
      });
    }
  }
  return {
    passed: !findings.some((finding) => finding.severity === "error"),
    findings,
    ports,
    drc,
    runWaits,
    commands,
  };
}

export function expectedBindingsFromConfig(
  config: Pick<PinCheckConfig, "interfaces">,
): readonly PinCheckExpectedBinding[] {
  return config.interfaces.map((interfaceConfig) => {
    if (interfaceConfig.binding === undefined) {
      throw new PinCheckInputError(
        "BINDING_REQUIRED",
        `${interfaceConfig.name}: binding is required before run`,
      );
    }
    return {
      interface: interfaceConfig.name,
      ...interfaceConfig.binding,
    };
  });
}

export function parsePortEvidence(text: string): readonly PinCheckPortEvidence[] {
  return table(
    text,
    "ports.tsv",
    "IMPLEMENTED_PORT_COVERAGE",
    4,
  ).map(([port, packagePin, direction, iostandard]) => ({
    port: port!,
    packagePin: packagePin!,
    direction: direction!,
    iostandard: iostandard ?? "",
  }));
}

export function parseDrcEvidence(text: string): readonly PinCheckDrcEvidence[] {
  return table(
    text,
    "drc.tsv",
    "DRC_EVIDENCE_INVALID",
    3,
  ).map(([name, severity, message]) => ({
    name: name!,
    severity: severity!,
    message: message!,
  }));
}

export function parseRunWaitEvidence(
  text: string,
): readonly PinCheckRunWaitEvidence[] {
  const rows = table(
    text,
    "run-wait.tsv",
    "RUN_WAIT_EVIDENCE_INVALID",
  );
  if (
    rows.length === 0
    || rows[0]!.join("\t")
      !== "run\texpected\tmethod\tattempts\telapsed_seconds\tstatus"
  ) {
    throw evidenceError(
      "RUN_WAIT_EVIDENCE_INVALID",
      "run-wait.tsv has an invalid header",
    );
  }
  return rows.slice(1).map((row, index) => {
    if (row.length !== 6) {
      throw evidenceError(
        "RUN_WAIT_EVIDENCE_INVALID",
        `run-wait.tsv row ${String(index + 2)} must have six columns`,
      );
    }
    const attempts = Number(row[3]);
    const elapsedSeconds = Number(row[4]);
    if (
      !Number.isInteger(attempts)
      || attempts <= 0
      || !Number.isInteger(elapsedSeconds)
      || elapsedSeconds < 0
    ) {
      throw evidenceError(
        "RUN_WAIT_EVIDENCE_INVALID",
        `run-wait.tsv row ${String(index + 2)} has invalid numbers`,
      );
    }
    return {
      run: row[0]!,
      expected: row[1]!,
      method: row[2]!,
      attempts,
      elapsedSeconds,
      status: row[5]!,
    };
  });
}

export function parseCommandEvidence(
  stage: string,
  text: string,
): readonly PinCheckCommandEvidence[] {
  const rows = table(
    text,
    `${stage} command probe`,
    "RUN_WAIT_EVIDENCE_INVALID",
  );
  if (rows.length === 0) {
    throw evidenceError(
      "RUN_WAIT_EVIDENCE_INVALID",
      `${stage} command probe has an invalid header`,
    );
  }
  const header = rows[0]!.join("\t");
  if (header === "command\tavailable") {
    return rows.slice(1).map((row, index) => {
      if (
        row.length !== 2
        || (row[1] !== "0" && row[1] !== "1")
      ) {
        throw evidenceError(
          "RUN_WAIT_EVIDENCE_INVALID",
          `${stage} command probe row ${String(index + 2)} is invalid`,
        );
      }
      const available = row[1] === "1";
      return {
        stage,
        command: row[0]!,
        infoAvailable: available,
        callable: available,
        resolution: available ? "direct" : "unavailable",
      };
    });
  }
  if (header !== "command\tinfo_available\tcallable\tresolution") {
    throw evidenceError(
      "RUN_WAIT_EVIDENCE_INVALID",
      `${stage} command probe has an invalid header`,
    );
  }
  return rows.slice(1).map((row, index) => {
    if (
      row.length !== 4
      || (row[1] !== "0" && row[1] !== "1")
      || (row[2] !== "0" && row[2] !== "1")
      || !["direct", "callable", "unavailable"].includes(row[3]!)
    ) {
      throw evidenceError(
        "RUN_WAIT_EVIDENCE_INVALID",
        `${stage} command probe row ${String(index + 2)} is invalid`,
      );
    }
    return {
      stage,
      command: row[0]!,
      infoAvailable: row[1] === "1",
      callable: row[2] === "1",
      resolution: row[3] as PinCheckCommandEvidence["resolution"],
    };
  });
}

function validateMarker(
  text: string,
  part: string,
  version: PinCheckVivadoVersion,
): void {
  const marker = text.trim().split(";");
  if (
    !marker.includes(`Vivado=${version}`)
    || !marker.includes(`Part=${part}`)
    || !marker.includes("Stage=route_design")
  ) {
    throw evidenceError(
      "IMPLEMENTATION_MARKER_INVALID",
      "implementation.ok marker identity mismatch",
    );
  }
}

function validatePortCoverage(
  expectedPins: readonly PinCheckPin[],
  ports: readonly PinCheckPortEvidence[],
  findings: PinCheckFinding[],
): void {
  const actual = new Map(ports.map((port) => [port.port, port]));
  if (ports.length !== expectedPins.length || actual.size !== expectedPins.length) {
    findings.push({
      severity: "error",
      rule: "IMPLEMENTED_PORT_COVERAGE",
      message: "Missing, duplicate, or additional implemented ports",
      ports: [],
      evidence: "execution",
    });
  }
  for (const pin of expectedPins) {
    const observed = actual.get(pin.port);
    if (
      observed === undefined
      || observed.packagePin !== pin.packagePin
      || observed.direction !== pin.direction
      || (pin.kind === "io" && observed.iostandard !== pin.iostandard)
    ) {
      findings.push({
        severity: "error",
        rule: "IMPLEMENTED_PIN_MISMATCH",
        message: `Expected ${pin.packagePin}/${pin.direction}/${
          pin.kind === "io" ? pin.iostandard : ""
        }; observed ${JSON.stringify(observed)}`,
        ports: [pin.port],
        evidence: "execution",
      });
    }
  }
}

function validateRuns(
  rows: readonly PinCheckRunWaitEvidence[],
  findings: PinCheckFinding[],
): void {
  const expected = new Map([
    ["synth_1", "synth_design Complete!"],
    ["impl_1", "route_design Complete!"],
  ]);
  const counts = new Map<string, number>();
  for (const row of rows) {
    counts.set(row.run, (counts.get(row.run) ?? 0) + 1);
  }
  const exactRunSet =
    rows.length === expected.size
    && counts.size === expected.size
    && [...expected.keys()].every((run) => counts.get(run) === 1);
  if (!exactRunSet) {
    findings.push({
      severity: "error",
      rule: "RUN_WAIT_EVIDENCE_INVALID",
      message: `Expected two run-wait rows, observed ${String(rows.length)}`,
      ports: [],
      evidence: "execution",
    });
  }
  for (const row of rows) {
    if (
      expected.get(row.run) !== row.expected
      || (
        row.method !== "wait_on_runs"
        && row.method !== "wait_on_run"
      )
      || row.status !== row.expected
    ) {
      findings.push({
        severity: "error",
        rule: "RUN_WAIT_STATUS_MISMATCH",
        message:
          `${row.run}: expected ${row.expected}, method=${row.method}, `
          + `status=${row.status}`,
        ports: [],
        evidence: "execution",
      });
    }
  }
}

function validateBindings(
  directory: string,
  expected: readonly PinCheckExpectedBinding[],
  findings: PinCheckFinding[],
): void {
  const bindingRows = table(
    readText(directory, "bindings.tsv"),
    "bindings.tsv",
    "IMPLEMENTATION_BINDING_MISMATCH",
    4,
  );
  const resourceRows = table(
    readText(directory, "resources.tsv"),
    "resources.tsv",
    "IMPLEMENTATION_RESOURCE_MISMATCH",
    4,
  );
  const endpointRows = table(
    readText(directory, "endpoints.tsv"),
    "endpoints.tsv",
    "IMPLEMENTATION_ENDPOINT_MISMATCH",
    5,
  );
  if (expected.length === 0) {
    if (bindingRows.length || resourceRows.length || endpointRows.length) {
      findings.push({
        severity: "error",
        rule: "IMPLEMENTATION_BINDING_MISMATCH",
        message: "Unexpected interface evidence exists for a design with no interfaces",
        ports: [],
        evidence: "execution",
      });
    }
    return;
  }

  if (bindingRows.length !== expected.length) {
    findings.push({
      severity: "error",
      rule: "IMPLEMENTATION_BINDING_MISMATCH",
      message:
        `Expected ${String(expected.length)} binding rows, observed `
        + String(bindingRows.length),
      ports: [],
      evidence: "execution",
    });
  }
  for (const expectedBinding of expected) {
    const candidates = bindingRows.filter(
      (row) => row[0] === expectedBinding.interface,
    );
    if (
      candidates.length !== 1
      || candidates[0]![1] !== expectedBinding.cell
      || (
        !wildcardMatch(expectedBinding.refPattern, candidates[0]![2]!)
        && !wildcardMatch(expectedBinding.refPattern, candidates[0]![3]!)
      )
    ) {
      findings.push({
        severity: "error",
        rule: "IMPLEMENTATION_BINDING_MISMATCH",
        message:
          `${expectedBinding.interface}: expected one ${expectedBinding.cell} `
          + `matching ${expectedBinding.refPattern}`,
        ports: [],
        evidence: "execution",
      });
    }
    for (const expectedResource of expectedBinding.resources) {
      const primitiveNames = new Set<string>();
      const matchingResources = resourceRows.filter((row) =>
        row[0] === expectedBinding.interface
        && row[1]!.startsWith(`${expectedBinding.cell}/`)
        && wildcardMatch(expectedResource.refPattern, row[2]!)
      );
      for (const row of matchingResources) {
        primitiveNames.add(row[1]!);
      }
      if (
        primitiveNames.size < expectedResource.min
        || matchingResources.length !== primitiveNames.size
      ) {
        findings.push({
          severity: "error",
          rule: "IMPLEMENTATION_RESOURCE_MISMATCH",
          message:
            `${expectedBinding.interface}: ${expectedResource.refPattern} `
            + `unique count ${String(primitiveNames.size)} `
            + `< ${String(expectedResource.min)} or duplicate primitive rows`,
          ports: [],
          evidence: "execution",
        });
      }
      if (matchingResources.some((row) => row[3]!.trim() === "")) {
        findings.push({
          severity: "error",
          rule: "IMPLEMENTATION_RESOURCE_MISMATCH",
          message:
            `${expectedBinding.interface}: resource evidence has an empty LOC`,
          ports: [],
          evidence: "execution",
        });
      }
    }
    const expectedEndpoints = Object.entries(expectedBinding.endpoints);
    const observedEndpoints = endpointRows.filter(
      (row) => row[0] === expectedBinding.interface,
    );
    if (observedEndpoints.length !== expectedEndpoints.length) {
      findings.push({
        severity: "error",
        rule: "IMPLEMENTATION_ENDPOINT_MISMATCH",
        message:
          `${expectedBinding.interface}: expected ${String(expectedEndpoints.length)} `
          + `endpoints, observed ${String(observedEndpoints.length)}`,
        ports: [],
        evidence: "execution",
      });
      continue;
    }
    for (const [port, expectedEndpoint] of expectedEndpoints) {
      const row = observedEndpoints.find((candidate) => candidate[1] === port);
      if (
        row === undefined
        || row[2] !== expectedEndpoint.pin
        || !wildcardMatch(expectedEndpoint.refPattern, row[3]!)
        || row[4]!.trim() === ""
        || (
          expectedEndpoint.loc !== undefined
          && row[4] !== expectedEndpoint.loc
        )
      ) {
        findings.push({
          severity: "error",
          rule: "IMPLEMENTATION_ENDPOINT_MISMATCH",
          message:
            `${expectedBinding.interface}/${port}: endpoint content mismatch`,
          ports: [port],
          evidence: "execution",
        });
      }
    }
  }
}

function validateWaitCommandProbes(
  commands: readonly PinCheckCommandEvidence[],
  findings: PinCheckFinding[],
): void {
  const afterGetRuns = commands.filter((command) =>
    command.stage === "after-get-runs"
    && (
      command.command === "wait_on_runs"
      || command.command === "wait_on_run"
    ));
  if (
    afterGetRuns.length === 0
    || !afterGetRuns.some((command) => command.callable)
  ) {
    findings.push({
      severity: "error",
      rule: "RUN_WAIT_EVIDENCE_INVALID",
      message:
        "Expected an after-get-runs callable wait_on_runs/wait_on_run probe",
      ports: [],
      evidence: "execution",
    });
  }
}

function table(
  text: string,
  label: string,
  errorCode: PinCheckImplementationRuleId,
  expectedColumns?: number,
): readonly (readonly string[])[] {
  const rows = text.replace(/\r\n/gu, "\n").split("\n").filter(
    (line) => line.length > 0,
  ).map((line) => line.split("\t"));
  if (expectedColumns !== undefined && rows.some((row) => row.length !== expectedColumns)) {
    throw evidenceError(
      errorCode,
      `${label} must have ${String(expectedColumns)} columns`,
    );
  }
  return rows;
}

function readText(directory: string, name: string): string {
  const filePath = path.join(directory, name);
  if (!isFile(filePath)) {
    throw evidenceError(
      "VIVADO_EVIDENCE_MISSING",
      `Missing evidence file: ${name}`,
    );
  }
  return readFileSync(filePath, "utf8");
}

function isFile(filePath: string): boolean {
  return existsSync(filePath) && statSync(filePath).isFile();
}

function wildcardMatch(pattern: string, value: string): boolean {
  let expression = "^";
  for (const character of pattern) {
    if (character === "*") expression += ".*";
    else if (character === "?") expression += ".";
    else expression += character.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  }
  return new RegExp(`${expression}$`, "u").test(value);
}

function failureDetail(directory: string): string {
  const filePath = path.join(directory, "failure.txt");
  if (!existsSync(filePath) || !statSync(filePath).isFile()) return "";
  const detail = readFileSync(filePath, "utf8");
  return detail.trim() ? `\n${detail.slice(0, 3000)}` : "";
}

function evidenceError(
  code: PinCheckImplementationRuleId,
  message: string,
): PinCheckInputError {
  return new PinCheckInputError(code, message);
}
