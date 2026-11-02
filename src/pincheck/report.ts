import { writeFileSync } from "node:fs";
import * as path from "node:path";

import {
  PINCHECK_REPORT_FORMATS,
  type PinCheckFinding,
  type PinCheckReport,
  type PinCheckReportFormat,
  type PinCheckReportInput,
} from "./types";

export const PINCHECK_REPORT_RULE_IDS = [
  "IMPLEMENTATION_NOT_VERIFIED",
  "VIVADO_IDENTITY_MISMATCH",
  "VIVADO_IDENTITY_NOT_OBSERVED",
  "VIVADO_STAGE_COHERENCE",
  "VIVADO_STAGE_FAILED",
] as const;

const REPORT_RULE = {
  implementationNotVerified: "IMPLEMENTATION_NOT_VERIFIED",
  vivadoIdentityMismatch: "VIVADO_IDENTITY_MISMATCH",
  vivadoIdentityNotObserved: "VIVADO_IDENTITY_NOT_OBSERVED",
  vivadoStageCoherence: "VIVADO_STAGE_COHERENCE",
  vivadoStageFailed: "VIVADO_STAGE_FAILED",
} as const;

export function createPinCheckReport(
  input: PinCheckReportInput,
): PinCheckReport {
  const findings = finalizeFindings(
    input.findings,
    input.stages,
    input.config.vivadoVersion,
    input.actualVivado,
  );
  const status = findings.some((finding) => finding.severity === "error")
    ? "failed"
    : findings.some((finding) => finding.severity === "incomplete")
    ? "incomplete"
    : "passed";
  return {
    schema_version: 1,
    generated_utc: (input.generatedAt ?? new Date()).toISOString(),
    part: input.config.part,
    target_vivado: input.config.vivadoVersion,
    actual_vivado: input.actualVivado ?? null,
    status,
    scope: "schematic_pin_implementation",
    pin_count: input.pins.length,
    stages: input.stages,
    timing_signoff: "not_claimed",
    board_validation: "not_performed",
    artifacts: input.artifacts ?? {},
    findings,
  };
}

export function serializePinCheckReport(
  report: PinCheckReport,
  format: PinCheckReportFormat,
): string {
  if (format === "json") return `${JSON.stringify(report, null, 2)}\n`;
  if (format === "markdown") return renderMarkdown(report);
  if (format === "csv") return renderCsv(report.findings);
  if (format === "junit") return renderJunit(report.findings);
  return renderHtml(report);
}

export function writePinCheckReports(
  outputDirectory: string,
  report: PinCheckReport,
): Readonly<Record<PinCheckReportFormat, string>> {
  const names: Record<PinCheckReportFormat, string> = {
    json: "report.json",
    html: "report.html",
    markdown: "report.md",
    csv: "findings.csv",
    junit: "junit.xml",
  };
  const written: Partial<Record<PinCheckReportFormat, string>> = {};
  for (const format of PINCHECK_REPORT_FORMATS) {
    const target = path.join(outputDirectory, names[format]);
    writeFileSync(target, serializePinCheckReport(report, format), {
      encoding: "utf8",
      flag: "wx",
    });
    written[format] = target;
  }
  return written as Record<PinCheckReportFormat, string>;
}

function renderMarkdown(report: PinCheckReport): string {
  const lines = [
    "# FPGA pin validation",
    "",
    `Status: **${report.status}**; part: \`${markdown(report.part)}\`; pins: ${String(report.pin_count)}.`,
    "",
    `Target Vivado: ${report.target_vivado}; actual execution version: ${report.actual_vivado ?? "not observed"}.`,
    "",
    "Timing sign-off and physical board validation are not claimed.",
    "",
    "| Stage | Status |",
    "|---|---|",
    ...Object.entries(report.stages).map(
      ([stage, status]) => `| ${markdown(stage)} | ${markdown(status)} |`,
    ),
    "",
    "| Severity | Rule | Ports | Finding | Evidence |",
    "|---|---|---|---|---|",
    ...report.findings.map((finding) =>
      `| ${markdown(finding.severity)} | ${markdown(finding.rule)} | `
      + `${markdown(finding.ports.join(", "))} | ${markdown(finding.message)} | `
      + `${markdown(finding.evidence)} |`),
    "",
  ];
  return lines.join("\n");
}

function renderCsv(findings: readonly PinCheckFinding[]): string {
  const rows = [
    ["severity", "rule", "ports", "message", "evidence"],
    ...findings.map((finding) => [
      finding.severity,
      finding.rule,
      finding.ports.join(", "),
      finding.message,
      finding.evidence,
    ]),
  ];
  return "\uFEFF" + rows.map((row) =>
    row.map(csvCell).join(",")).join("\n") + "\n";
}

function renderJunit(findings: readonly PinCheckFinding[]): string {
  const failures = findings.filter(
    (finding) => finding.severity === "error",
  ).length;
  const skipped = findings.filter(
    (finding) => finding.severity === "incomplete",
  ).length;
  const cases = findings.map((finding, index) => {
    const name = xml(`${finding.rule}:${String(index)}`);
    const classname = xml(finding.evidence);
    if (finding.severity === "error" || finding.severity === "incomplete") {
      const element = finding.severity === "error" ? "failure" : "skipped";
      return `    <testcase name="${name}" classname="${classname}">`
        + `<${element} message="${xml(finding.message)}"/></testcase>`;
    }
    return `    <testcase name="${name}" classname="${classname}">`
      + `<system-out>${xml(finding.message)}</system-out></testcase>`;
  });
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    `<testsuite name="pincheck" tests="${String(findings.length)}" `
      + `failures="${String(failures)}" skipped="${String(skipped)}">`,
    ...cases,
    "</testsuite>",
    "",
  ].join("\n");
}

function renderHtml(report: PinCheckReport): string {
  const rows = report.findings.map((finding) =>
    "<tr>"
    + [
      finding.severity,
      finding.rule,
      finding.ports.join(", "),
      finding.message,
      finding.evidence,
    ].map((value) => `<td>${html(value)}</td>`).join("")
    + "</tr>").join("");
  return [
    "<!doctype html>",
    '<html lang="en"><head><meta charset="utf-8">',
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'">',
    "<title>FPGA pin validation</title>",
    "<style>body{font:15px system-ui;margin:2rem}table{border-collapse:collapse;width:100%}"
      + "td,th{border:1px solid #bbb;padding:.5rem;text-align:left}</style></head><body>",
    `<h1>FPGA pin validation: ${html(report.status)}</h1>`,
    `<p>${html(report.part)}; ${String(report.pin_count)} pins</p>`,
    `<p>Target Vivado: ${html(report.target_vivado)}; actual: `
      + `${html(report.actual_vivado ?? "not observed")}</p>`,
    "<p>Scope: schematic pin implementation. Timing sign-off and physical "
      + "board validation are not claimed.</p>",
    "<pre>" + html(JSON.stringify(report.stages, null, 2)) + "</pre>",
    "<table><tr><th>Severity</th><th>Rule</th><th>Ports</th>"
      + "<th>Finding</th><th>Evidence</th></tr>",
    rows,
    "</table></body></html>",
    "",
  ].join("\n");
}

function finalizeFindings(
  findings: readonly PinCheckFinding[],
  stages: PinCheckReportInput["stages"],
  targetVivado: PinCheckReportInput["config"]["vivadoVersion"],
  actualVivado: PinCheckReportInput["actualVivado"],
): readonly PinCheckFinding[] {
  const completed = stages.implementation === "completed"
    && stages.drc === "completed";
  const finalized = findings.map((finding) =>
    completed && finding.rule === "IF_IMPLEMENTATION_REQUIRED"
      ? {
        ...finding,
        severity: "info" as const,
        message:
          `${finding.message} [implementation evidence collected; review protocol limits]`,
        evidence: "execution" as const,
      }
      : finding);
  const stageFailed = Object.entries(stages).filter(([, status]) =>
    status === "failed" || status === "unavailable_or_failed");
  if (
    stageFailed.length > 0
    && !finalized.some((finding) =>
      finding.rule === REPORT_RULE.vivadoStageFailed)
  ) {
    finalized.push({
      severity: "error",
      rule: REPORT_RULE.vivadoStageFailed,
      message: stageFailed.map(([name, status]) =>
        `${name}=${status}`).join(", "),
      ports: [],
      evidence: "execution",
    });
  }
  if (completed) {
    if (actualVivado === undefined) {
      finalized.push({
        severity: "incomplete",
        rule: REPORT_RULE.vivadoIdentityNotObserved,
        message: "Completed run has no actual Vivado identity",
        ports: [],
        evidence: "execution",
      });
    } else if (actualVivado !== targetVivado) {
      finalized.push({
        severity: "error",
        rule: REPORT_RULE.vivadoIdentityMismatch,
        message:
          `Target Vivado ${targetVivado}; actual execution version ${actualVivado}`,
        ports: [],
        evidence: "execution",
      });
    }
    const coherent =
      stages.static === "completed"
      && stages.device_query === "completed"
      && (
        stages.project_generation === "prepared"
        || stages.project_generation === "completed"
      )
      && stages.ip_generation === "completed"
      && stages.implementation === "completed"
      && stages.drc === "completed";
    if (!coherent) {
      finalized.push({
        severity: "incomplete",
        rule: REPORT_RULE.vivadoStageCoherence,
        message: "Completed run has incompatible prerequisite stage statuses",
        ports: [],
        evidence: "execution",
      });
    }
  }
  if (
    !completed
    && !finalized.some((finding) =>
      finding.rule === REPORT_RULE.implementationNotVerified)
  ) {
    finalized.push({
      severity: "incomplete",
      rule: REPORT_RULE.implementationNotVerified,
      message:
        "No successful routed design, port/resource audit and DRC evidence",
      ports: [],
      evidence: "execution",
    });
  }
  return finalized;
}

function csvCell(value: string): string {
  const protectedValue = /^[=+\-@]/u.test(value) ? `'${value}` : value;
  return `"${protectedValue.replaceAll("\"", "\"\"")}"`;
}

function markdown(value: string): string {
  return value.replaceAll("|", "\\|").replace(/\r?\n/gu, " ");
}

function html(value: string): string {
  return value.replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("\"", "&quot;")
    .replaceAll("'", "&#39;");
}

function xml(value: string): string {
  return html(value);
}
