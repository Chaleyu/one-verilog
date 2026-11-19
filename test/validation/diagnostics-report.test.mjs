import assert from "node:assert/strict";
import { test } from "node:test";

import {
  countDiagnostics,
  createBaseline,
  createDiagnosticsReport,
  createSarifLog,
  DIAGNOSTICS_BASELINE_FORMAT,
  DIAGNOSTICS_BASELINE_SCHEMA_VERSION,
  filterAgainstBaseline,
  normalizeDiagnostics,
  parseBaseline,
  renderJUnit,
  renderMarkdown,
  renderSarif,
  serializeBaseline,
  sortDiagnostics,
  validateBaseline,
} from "../../dist/validation/DiagnosticsReport.js";

const GENERATED_AT = "2026-11-19T00:00:00.000Z";
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u;

/** Base diagnostic; every test overrides only what it is exercising. */
function diag(overrides = {}) {
  return {
    source: "xvlog",
    filePath: "/work/a.sv",
    line: 1,
    column: 1,
    severity: "error",
    code: "E1",
    message: "bad",
    ...overrides,
  };
}

function markerSummary(diagnostics) {
  return diagnostics.map((diagnostic) => ({
    source: diagnostic.source,
    filePath: diagnostic.filePath,
    line: diagnostic.line,
    column: diagnostic.column,
    severity: diagnostic.severity,
    code: diagnostic.code,
    message: diagnostic.message,
  }));
}

function mutableBaseline(diagnostics = [diag()]) {
  return JSON.parse(
    serializeBaseline(createBaseline(diagnostics, { generatedAt: GENERATED_AT })),
  );
}

function countOccurrences(text, needle) {
  return text.split(needle).length - 1;
}

test("normalizes ValidationDiagnostic-shaped input and aliases", () => {
  const normalized = normalizeDiagnostics([
    {
      source: "xvlog",
      path: "/work/a.sv",
      line: 0,
      column: 0,
      severity: "warning",
      code: "  VRFC 10-4982  ",
      message: "first\r\nsecond",
    },
    {
      backend: "verilator",
      filePath: "C:\\work\\b.sv",
      line: 3,
      endLine: 5,
      endColumn: 4,
      severity: "information",
      code: "",
      message: "span",
    },
    {
      source: "ghdl",
      filePath: "",
      line: 2,
      severity: "hint",
      code: null,
      message: "missing path",
    },
  ]);

  const [xvlog, ghdl, verilator] = normalized;
  assert.equal(xvlog.source, "xvlog");
  assert.equal(xvlog.filePath, "/work/a.sv");
  assert.equal(xvlog.line, 1);
  assert.equal(xvlog.column, 1);
  assert.equal(xvlog.endLine, 1);
  assert.equal(xvlog.endColumn, 1);
  assert.equal(xvlog.code, "VRFC 10-4982");
  assert.equal(xvlog.message, "first\nsecond");

  assert.equal(ghdl.source, "ghdl");
  assert.equal(ghdl.filePath, "<unknown>");
  assert.equal(ghdl.code, null);

  assert.equal(verilator.source, "verilator");
  assert.equal(verilator.filePath, "C:/work/b.sv");
  assert.equal(verilator.column, 1);
  assert.equal(verilator.endLine, 5);
  assert.equal(verilator.endColumn, 4);
  assert.equal(verilator.code, null);
});

test("dedupes by source/file/span/code/message and keeps the most severe", () => {
  const normalized = normalizeDiagnostics([
    diag({
      severity: "warning",
      relatedInformation: [
        { message: "first cause", filePath: "/work/r.sv", line: 1 },
      ],
    }),
    diag({
      severity: "error",
      relatedInformation: [
        { message: "second cause", filePath: "/work/r2.sv", line: 2 },
      ],
    }),
  ]);

  assert.equal(normalized.length, 1);
  assert.equal(normalized[0].severity, "error");
  assert.deepEqual(
    normalized[0].relatedInformation.map((related) => related.message),
    ["first cause", "second cause"],
  );
});

test("keeps diagnostics that differ by source, code, message or span", () => {
  const normalized = normalizeDiagnostics([
    diag(),
    diag({ source: "verilator" }),
    diag({ code: "E2" }),
    diag({ message: "other" }),
    diag({ endLine: 2, endColumn: 3 }),
  ]);
  assert.equal(normalized.length, 5);
});

test("sorts deterministically by file, line, column, severity and source", () => {
  const input = [
    diag({ filePath: "/work/b.sv", line: 1, code: "B" }),
    diag({ filePath: "/work/a.sv", line: 9, code: "A9" }),
    diag({
      filePath: "/work/a.sv",
      line: 2,
      column: 5,
      severity: "warning",
      source: "verilator",
      code: "A25",
    }),
    diag({
      filePath: "/work/a.sv",
      line: 2,
      column: 1,
      severity: "error",
      source: "xvlog",
      code: "A2E",
    }),
    diag({
      filePath: "/work/a.sv",
      line: 2,
      column: 1,
      severity: "error",
      source: "verilator",
      code: "A2V",
    }),
    diag({
      filePath: "/work/a.sv",
      line: 2,
      column: 1,
      severity: "hint",
      source: "aaa",
      code: "A2H",
    }),
  ];
  const before = markerSummary(input);

  const sorted = sortDiagnostics(normalizeDiagnostics(input));
  assert.deepEqual(
    sorted.map((diagnostic) => diagnostic.code),
    ["A2V", "A2E", "A2H", "A25", "A9", "B"],
  );
  // Sorting must not mutate the caller's collection.
  assert.deepEqual(markerSummary(input), before);
  // Re-normalizing an already normalized collection is stable.
  assert.deepEqual(markerSummary(normalizeDiagnostics(sorted)), markerSummary(sorted));
});

test("counts severity buckets and summarizes sources", () => {
  const diagnostics = normalizeDiagnostics([
    diag({ severity: "error", message: "e" }),
    diag({ severity: "warning", message: "w", code: "W" }),
    diag({ severity: "information", message: "i", code: "I" }),
    diag({ severity: "hint", message: "h", code: "H" }),
  ]);
  assert.deepEqual(countDiagnostics(diagnostics), {
    total: 4,
    error: 1,
    warning: 1,
    information: 1,
    hint: 1,
  });

  const report = createDiagnosticsReport({
    diagnostics,
    backends: [
      { source: "xvlog", status: "completed" },
      { source: "ghdl", status: "not-run" },
    ],
  });
  assert.equal(report.counts.total, 4);
  assert.equal(report.tool.name, "one-verilog");
  assert.deepEqual(
    report.sources.map((source) => ({
      source: source.source,
      status: source.status,
      total: source.counts.total,
    })),
    [
      { source: "ghdl", status: "not-run", total: 0 },
      { source: "xvlog", status: "completed", total: 4 },
    ],
  );
});

test("markdown lists backends that did not run without implying a clean result", () => {
  const report = createDiagnosticsReport({
    diagnostics: [diag()],
    backends: [
      { source: "xvlog", status: "completed" },
      { source: "ghdl", status: "not-run" },
      { source: "vlog", status: "disabled" },
    ],
  });
  const markdown = renderMarkdown(report);
  assert.ok(markdown.includes("| ghdl | not-run | 0 |"));
  assert.ok(markdown.includes("| vlog | disabled | 0 |"));
  assert.ok(markdown.includes("| xvlog | completed | 1 |"));
  assert.ok(
    markdown.includes(
      "Backends without a completed validation run: `ghdl` (not-run), `vlog` (disabled).",
    ),
  );
  assert.ok(markdown.includes("not evidence of a clean run"));
  assert.ok(!markdown.includes("`xvlog` (completed)"));
});

test("markdown escapes table cells, code spans and newlines", () => {
  const report = createDiagnosticsReport({
    diagnostics: [
      diag({
        filePath: "/work/a`b.sv",
        message: "danger | <script> & \"quote\"\nsecond line",
      }),
    ],
  });
  const markdown = renderMarkdown(report);
  assert.ok(markdown.includes("``/work/a`b.sv``"));
  assert.ok(
    markdown.includes(
      'danger \\| &lt;script&gt; &amp; "quote" second line',
    ),
  );
  assert.equal(countOccurrences(markdown, "<script>"), 0);
});

test("markdown handles empty diagnostics and clean backends", () => {
  const empty = renderMarkdown(createDiagnosticsReport({ diagnostics: [] }));
  assert.ok(empty.includes("# Validation diagnostics"));
  assert.ok(empty.includes("- Total: 0"));
  assert.ok(empty.includes("No source reported diagnostics or run status."));
  assert.ok(empty.includes("No diagnostics were reported."));

  const clean = renderMarkdown(
    createDiagnosticsReport({
      diagnostics: [],
      backends: [{ source: "iverilog", status: "completed" }],
    }),
  );
  assert.ok(clean.includes("| iverilog | completed | 0 |"));
  assert.ok(!clean.includes("Backends without a completed validation run"));
});

test("renders SARIF 2.1.0 with driver, rules, artifacts and regions", () => {
  const report = createDiagnosticsReport({
    diagnostics: [
      diag({
        filePath: "/work/with space/a & b.sv",
        line: 4,
        column: 2,
        endLine: 6,
        endColumn: 3,
        code: "E1",
        message: "msg",
      }),
      {
        source: "ghdl",
        path: "C:\\work\\\u00fc.sv",
        line: 2,
        severity: "hint",
        code: null,
        message: "note",
      },
    ],
    tool: { name: "one-verilog", version: "1.3.0" },
  });
  const sarif = JSON.parse(renderSarif(report));
  assert.equal(sarif.version, "2.1.0");
  assert.equal(sarif.$schema, "https://json.schemastore.org/sarif-2.1.0.json");
  const run = sarif.runs[0];
  assert.equal(run.tool.driver.name, "one-verilog");
  assert.equal(run.tool.driver.version, "1.3.0");
  assert.deepEqual(
    run.tool.driver.rules.map((rule) => rule.id),
    ["ghdl", "xvlog/E1"],
  );
  assert.deepEqual(
    run.tool.driver.rules.map((rule) => rule.defaultConfiguration.level),
    ["note", "error"],
  );
  assert.deepEqual(
    run.artifacts.map((artifact) => artifact.location.uri),
    [
      "file:///work/with%20space/a%20%26%20b.sv",
      "file:///C:/work/%C3%BC.sv",
    ],
  );
  assert.equal(run.results.length, 2);
  assert.equal(run.results[0].ruleId, "xvlog/E1");
  assert.equal(run.results[0].ruleIndex, 1);
  assert.equal(run.results[0].level, "error");
  assert.deepEqual(
    run.results[0].locations[0].physicalLocation.region,
    { startLine: 4, startColumn: 2, endLine: 6, endColumn: 3 },
  );
  assert.equal(
    run.results[0].locations[0].physicalLocation.artifactLocation.index,
    0,
  );
  assert.equal(run.results[1].ruleId, "ghdl");
  assert.equal(run.results[1].ruleIndex, 0);
  assert.equal(run.results[1].level, "note");
  assert.deepEqual(
    run.results[1].locations[0].physicalLocation.region,
    { startLine: 2, startColumn: 1 },
  );
  assert.equal(run.properties.counts.total, 2);
  assert.equal(run.results[0].properties.severity, "error");
  assert.equal(run.results[0].properties.code, "E1");
});

test("SARIF keeps related locations with encoded URIs and regions", () => {
  const report = createDiagnosticsReport({
    diagnostics: [
      diag({
        relatedInformation: [
          {
            message: "cause",
            filePath: "/work/with space/b.sv",
            line: 7,
            column: 3,
            endLine: 8,
            endColumn: 4,
          },
        ],
      }),
    ],
  });
  const run = createSarifLog(report).runs[0];
  assert.deepEqual(run.results[0].relatedLocations[0], {
    id: 1,
    message: { text: "cause" },
    physicalLocation: {
      artifactLocation: {
        uri: "file:///work/with%20space/b.sv",
        index: 1,
      },
      region: { startLine: 7, startColumn: 3, endLine: 8, endColumn: 4 },
    },
  });
});

test("SARIF and JUnit keep empty runs valid", () => {
  const report = createDiagnosticsReport({ diagnostics: [] });
  const sarif = JSON.parse(renderSarif(report));
  assert.deepEqual(sarif.runs[0].results, []);
  assert.deepEqual(sarif.runs[0].artifacts, []);
  assert.deepEqual(sarif.runs[0].tool.driver.rules, []);
  assert.equal(sarif.runs[0].properties.counts.total, 0);

  const junit = renderJUnit(report);
  assert.ok(junit.includes('tests="0" failures="0" errors="0" skipped="0"'));
  assert.ok(junit.endsWith("</testsuite>\n"));
  assert.equal(countOccurrences(junit, "<testcase"), 0);
});

test("renders JUnit with one testcase per file and escaped failures", () => {
  const report = createDiagnosticsReport({
    diagnostics: [
      diag({
        filePath: "/work/a&b.sv",
        message: 'bad <tag> & "quote"',
        line: 3,
        column: 2,
        severity: "error",
        code: "E1",
      }),
      diag({
        filePath: "/work/a&b.sv",
        message: "only a warning",
        line: 5,
        severity: "warning",
        code: "W1",
      }),
      diag({
        filePath: "/work/clean.sv",
        message: "only a hint",
        severity: "hint",
        code: "H1",
      }),
    ],
  });
  const junit = renderJUnit(report);
  assert.ok(junit.startsWith('<?xml version="1.0" encoding="UTF-8"?>'));
  assert.ok(
    junit.includes(
      '<testsuite name="one-verilog validation" tests="2" failures="1" '
        + 'errors="0" skipped="0">',
    ),
  );
  assert.equal(countOccurrences(junit, "<testcase"), 2);
  assert.equal(countOccurrences(junit, "<failure"), 1);
  assert.ok(junit.includes('name="/work/a&amp;b.sv"'));
  assert.ok(junit.includes('classname="one-verilog.validation"'));
  assert.ok(junit.includes('type="xvlog/E1"'));
  assert.ok(junit.includes('message="bad &lt;tag&gt; &amp; &quot;quote&quot;"'));
  assert.ok(junit.includes("only a warning"));
  assert.ok(junit.includes("only a hint"));
  assert.ok(junit.includes(":3:2: error xvlog [E1]"));
});

test("creates, serializes and round-trips a versioned baseline", () => {
  const diagnostics = [
    diag({ filePath: "/work/b.sv", line: 2, message: "second" }),
    diag({
      filePath: "/work/a.sv",
      line: 9,
      message: "first",
      severity: "warning",
      code: "W",
    }),
  ];
  const baseline = createBaseline(diagnostics, {
    generatedAt: GENERATED_AT,
    root: "/work",
    note: "known issues",
  });
  assert.equal(baseline.format, DIAGNOSTICS_BASELINE_FORMAT);
  assert.equal(baseline.schemaVersion, DIAGNOSTICS_BASELINE_SCHEMA_VERSION);
  assert.equal(baseline.generatedAt, GENERATED_AT);
  assert.equal(baseline.generator, "one-verilog");
  assert.equal(baseline.root, "/work");
  assert.equal(baseline.note, "known issues");
  assert.deepEqual(baseline.counts, {
    total: 2,
    error: 1,
    warning: 1,
    information: 0,
    hint: 0,
  });
  assert.deepEqual(
    baseline.entries.map((entry) => [entry.filePath, entry.line]),
    [
      ["/work/a.sv", 9],
      ["/work/b.sv", 2],
    ],
  );

  const text = serializeBaseline(baseline);
  assert.ok(text.endsWith("\n"));
  assert.ok(text.includes('\n  "schemaVersion": 1,'));
  const parsed = parseBaseline(text);
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.baseline, baseline);
  assert.deepEqual(validateBaseline(JSON.parse(text)), []);

  const reordered = createBaseline([...diagnostics].reverse(), {
    generatedAt: GENERATED_AT,
    root: "/work",
    note: "known issues",
  });
  assert.equal(serializeBaseline(reordered), text);

  assert.match(createBaseline([]).generatedAt, ISO_TIMESTAMP);
});

test("rejects invalid baselines with concrete errors", () => {
  const notJson = parseBaseline("{ not json");
  assert.equal(notJson.ok, false);
  assert.match(notJson.errors[0], /not valid JSON/u);

  assert.deepEqual(validateBaseline(null), ["baseline must be a JSON object"]);

  const wrongFormat = mutableBaseline();
  wrongFormat.format = "other";
  assert.match(validateBaseline(wrongFormat).join("; "), /format must be/u);

  const wrongVersion = mutableBaseline();
  wrongVersion.schemaVersion = 2;
  assert.match(
    validateBaseline(wrongVersion).join("; "),
    /schemaVersion must be 1/u,
  );

  const badTimestamp = mutableBaseline();
  badTimestamp.generatedAt = "yesterday";
  assert.match(
    validateBaseline(badTimestamp).join("; "),
    /generatedAt must be an ISO 8601/u,
  );

  const badSeverity = mutableBaseline();
  badSeverity.entries[0].severity = "fatal";
  assert.match(
    validateBaseline(badSeverity).join("; "),
    /severity must be one of error, warning, information, hint/u,
  );

  const badSpan = mutableBaseline();
  badSpan.entries[0].endLine = 0;
  assert.match(
    validateBaseline(badSpan).join("; "),
    /endLine must be a positive integer/u,
  );

  const duplicate = mutableBaseline();
  duplicate.entries.push(structuredClone(duplicate.entries[0]));
  duplicate.counts.total += 1;
  duplicate.counts.error += 1;
  assert.match(
    validateBaseline(duplicate).join("; "),
    /entries\[1\] duplicates entries\[0\]/u,
  );

  const mismatchedCounts = mutableBaseline();
  mismatchedCounts.counts.total = 2;
  mismatchedCounts.counts.error = 2;
  assert.match(
    validateBaseline(mismatchedCounts).join("; "),
    /counts do not match entries/u,
  );
});

test("filters a current run into new, resolved and unchanged", () => {
  const known = diag({ message: "known", code: "E1" });
  const gone = diag({ message: "gone", code: "E2", filePath: "/work/old.sv" });
  const baseline = createBaseline([known, gone], { generatedAt: GENERATED_AT });
  const added = diag({ message: "fresh", code: "E3", filePath: "/work/new.sv" });

  const result = filterAgainstBaseline([known, added], baseline);
  assert.deepEqual(result.counts, {
    current: 2,
    baseline: 2,
    new: 1,
    resolved: 1,
    unchanged: 1,
  });
  assert.deepEqual(result.new.map((diagnostic) => diagnostic.message), ["fresh"]);
  assert.deepEqual(
    result.unchanged.map((diagnostic) => diagnostic.message),
    ["known"],
  );
  assert.deepEqual(
    result.resolved.map((entry) => entry.message),
    ["gone"],
  );
});

test("a severity change is reported as new and resolved, never hidden", () => {
  const baseline = createBaseline([diag({ severity: "warning" })], {
    generatedAt: GENERATED_AT,
  });
  const result = filterAgainstBaseline([diag({ severity: "error" })], baseline);
  assert.equal(result.counts.unchanged, 0);
  assert.equal(result.counts.new, 1);
  assert.equal(result.counts.resolved, 1);
  assert.equal(result.new[0].severity, "error");
  assert.equal(result.resolved[0].severity, "warning");
});

test("filters against empty baseline and empty current runs", () => {
  const emptyBaseline = createBaseline([], { generatedAt: GENERATED_AT });
  const current = diag({ message: "fresh" });
  const allNew = filterAgainstBaseline([current], emptyBaseline);
  assert.deepEqual(allNew.counts, {
    current: 1,
    baseline: 0,
    new: 1,
    resolved: 0,
    unchanged: 0,
  });
  assert.equal(allNew.resolved.length, 0);

  const baseline = createBaseline([diag()], { generatedAt: GENERATED_AT });
  const allResolved = filterAgainstBaseline([], baseline);
  assert.deepEqual(allResolved.counts, {
    current: 0,
    baseline: 1,
    new: 0,
    resolved: 1,
    unchanged: 0,
  });
  assert.deepEqual(allResolved.resolved.map((entry) => entry.message), ["bad"]);

  assert.throws(
    () => filterAgainstBaseline([], { ...baseline, schemaVersion: 2 }),
    /Unsupported diagnostics baseline/u,
  );
});

test("createBaseline rejects an invalid generatedAt", () => {
  assert.throws(
    () => createBaseline([], { generatedAt: "not-a-date" }),
    (error) =>
      error instanceof RangeError
      && /not a valid timestamp/u.test(error.message),
  );
});
