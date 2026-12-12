import assert from "node:assert/strict";
import { test } from "node:test";

import {
  buildProjectContextText,
  clampMaxDeclarations,
  PROJECT_CONTEXT_DEFAULT_DECLARATIONS,
  PROJECT_CONTEXT_MAX_DECLARATIONS,
  PROJECT_CONTEXT_MAX_TEXT_LENGTH,
} from "../../dist/project/ProjectContext.js";

function snapshot(overrides = {}) {
  return {
    root: "file:///repo/proj",
    name: "proj",
    status: "ready",
    sourceCount: 2,
    declarationCount: 2,
    ...overrides,
  };
}

function declaration(overrides = {}) {
  return {
    kind: "module",
    name: "top",
    filePath: "rtl/top.sv",
    ports: [],
    parameters: [],
    instances: [],
    ...overrides,
  };
}

test("clamps maxDeclarations to 1..200 with a default of 60", () => {
  assert.equal(PROJECT_CONTEXT_DEFAULT_DECLARATIONS, 60);
  assert.equal(PROJECT_CONTEXT_MAX_DECLARATIONS, 200);
  assert.equal(clampMaxDeclarations(undefined), 60);
  assert.equal(clampMaxDeclarations("40"), 60);
  assert.equal(clampMaxDeclarations(Number.NaN), 60);
  assert.equal(clampMaxDeclarations(Number.POSITIVE_INFINITY), 60);
  assert.equal(clampMaxDeclarations(0), 1);
  assert.equal(clampMaxDeclarations(-7), 1);
  assert.equal(clampMaxDeclarations(3.9), 3);
  assert.equal(clampMaxDeclarations(5_000), 200);
});

test("renders a deterministic Markdown summary of the selected root", () => {
  const project = snapshot({
    diagnosticCount: 3,
    topDeclaration: { kind: "module", name: "top", filePath: "rtl/top.sv" },
    declarations: [
      declaration({
        ports: [
          { name: "clk", direction: "input" },
          { name: "q", direction: "output", typeText: "logic [7:0]" },
        ],
        parameters: [{ name: "WIDTH", kind: "parameter", defaultValue: "8" }],
        instances: [{ name: "u_sub", typeName: "sub" }],
      }),
      declaration({ kind: "interface", name: "bus_if", filePath: "rtl/bus_if.sv" }),
    ],
    hierarchy: [
      {
        label: "top",
        state: "resolved",
        children: [
          { label: "u_sub : sub", state: "resolved" },
          {
            label: "u_missing : missing",
            state: "unresolved",
            detail: "No declaration named missing.",
          },
        ],
      },
    ],
    compilation: {
      filelists: [
        {
          path: "rtl/compile.f",
          files: ["rtl/top.sv", "rtl/sub.sv"],
          includeDirectories: ["inc"],
          defines: ["FOO=1"],
          diagnostics: [
            {
              severity: "error",
              code: "filelist",
              message: "Missing source rtl/x.sv",
              filePath: "rtl/compile.f",
            },
          ],
        },
      ],
      defines: ["FOO=1", "BAR"],
      includeDirectories: ["inc", "gen"],
      diagnostics: [
        {
          severity: "warning",
          code: "unresolved-include",
          message: "Include rtl/missing.svh was not found",
          filePath: "rtl/top.sv",
        },
        { severity: "error", code: "parse-error", message: "unexpected token" },
      ],
    },
  });

  const text = buildProjectContextText({ project, includeDiagnostics: true });

  assert.match(text, /^# One Verilog project context\n/u);
  assert.match(text, /- project: proj\n/u);
  assert.match(text, /- root: file:\/\/\/repo\/proj\n/u);
  assert.match(text, /- status: ready\n/u);
  assert.match(text, /- source files: 2\n/u);
  assert.match(text, /- declarations indexed: 2\n/u);
  assert.match(text, /- top declaration: module top \(rtl\/top\.sv\)\n/u);
  assert.match(text, /- diagnostics: 3\n/u);
  assert.match(text, /## Declarations\n- showing 2 of 2\n/u);
  assert.match(text, /### module top \(rtl\/top\.sv\)/u);
  assert.match(text, /- ports \(2\): clk \(input\), q \(output logic \[7:0\]\)/u);
  assert.match(text, /- parameters \(1\): WIDTH \(parameter = 8\)/u);
  assert.match(text, /- instances \(1\): u_sub : sub/u);
  assert.match(text, /### interface bus_if \(rtl\/bus_if\.sv\)/u);
  assert.match(text, /## Hierarchy\n- top \[resolved\]\n  - u_sub : sub \[resolved\]\n  - u_missing : missing \[unresolved\] - No declaration named missing\.\n/u);
  assert.match(text, /## Compilation\n- filelists: 1\n- defines: FOO=1, BAR\n- include dirs: inc, gen\n/u);
  assert.match(text, /### Filelist rtl\/compile\.f\n- source files \(2\): rtl\/top\.sv, rtl\/sub\.sv\n- defines: FOO=1\n- include dirs: inc\n/u);
  assert.match(text, /## Diagnostics\n- \[warning\] unresolved-include Include rtl\/missing\.svh was not found \(rtl\/top\.sv\)\n- \[error\] parse-error unexpected token\n- \[error\] filelist Missing source rtl\/x\.sv \(rtl\/compile\.f\)\n/u);
  assert.doesNotMatch(text, /Error|undefined|NaN/u);
});

test("omits warnings unless includeDiagnostics is enabled", () => {
  const project = snapshot({
    compilation: {
      filelists: [],
      defines: [],
      includeDirectories: [],
      diagnostics: [
        { severity: "warning", code: "macro-unresolved", message: "Undefined macro FOO" },
        { severity: "info", code: "missing-tool", message: "Verible is not installed" },
      ],
    },
  });

  const errorsOnly = buildProjectContextText({ project });
  assert.match(errorsOnly, /## Diagnostics\n- no error diagnostics; warnings and informational diagnostics were omitted \(set includeDiagnostics to include them\)\n/u);

  const all = buildProjectContextText({ project, includeDiagnostics: true });
  assert.match(all, /- \[warning\] macro-unresolved Undefined macro FOO\n/u);
  assert.match(all, /- \[info\] missing-tool Verible is not installed\n/u);
});

test("reports missing projects as text instead of throwing", () => {
  const text = buildProjectContextText({});
  assert.match(text, /No One Verilog HDL project root is available for this request\./u);
  assert.match(text, /- workspace project roots: 0\n/u);
  assert.match(text, /read-only and never runs external processes/u);

  const withResource = buildProjectContextText({ resource: "/tmp/outside.sv" });
  assert.match(withResource, /- requested resource: \/tmp\/outside\.sv\n/u);
});

test("lists available roots deterministically when no root can be selected", () => {
  const text = buildProjectContextText({
    availableRoots: [
      { root: "file:///repo/b", name: "beta", status: "ready" },
      { root: "file:///repo/a", name: "alpha", status: "indexing" },
      { root: "file:///repo/b", name: "beta", status: "failed" },
    ],
  });
  assert.match(text, /Multiple One Verilog HDL project roots are available/u);
  const first = text.indexOf("- alpha - indexing - file:///repo/a");
  const second = text.indexOf("- beta - failed - file:///repo/b");
  const third = text.indexOf("- beta - ready - file:///repo/b");
  assert.ok(first >= 0 && second > first && third > second);
  assert.equal(text, buildProjectContextText({
    availableRoots: [
      { root: "file:///repo/b", name: "beta", status: "ready" },
      { root: "file:///repo/a", name: "alpha", status: "indexing" },
      { root: "file:///repo/b", name: "beta", status: "failed" },
    ],
  }));
});

test("explains a resource outside every known root", () => {
  const text = buildProjectContextText({
    resource: "/tmp/elsewhere.sv",
    availableRoots: [{ root: "file:///repo/a", name: "alpha", status: "ready" }],
  });
  assert.match(text, /The requested resource is not inside a known One Verilog HDL project root: \/tmp\/elsewhere\.sv/u);
  assert.match(text, /- alpha - ready - file:\/\/\/repo\/a\n/u);
});

test("bounds declarations, per-declaration details, and the final text", () => {
  const declarations = Array.from({ length: 500 }, (_, index) => declaration({
    name: `m${String(index)}`,
    filePath: `rtl/m${String(index)}.sv`,
    ports: Array.from({ length: 30 }, (_, port) => ({
      name: `p${String(port)}`,
      direction: "input",
    })),
    parameters: Array.from({ length: 30 }, (_, parameter) => ({
      name: `P${String(parameter)}`,
      kind: "parameter",
    })),
    instances: Array.from({ length: 30 }, (_, instance) => ({
      name: `u${String(instance)}`,
      typeName: "leaf",
    })),
  }));
  const project = snapshot({
    declarationCount: declarations.length,
    declarations,
  });

  const defaulted = buildProjectContextText({ project });
  assert.match(defaulted, /- showing 60 of 500\n/u);
  assert.match(defaulted, /- ports \(30\): p0 \(input\), p1 \(input\), p2 \(input\), p3 \(input\), p4 \(input\), p5 \(input\), p6 \(input\), p7 \(input\), p8 \(input\), p9 \(input\), p10 \(input\), p11 \(input\), \.\.\. \(\+18 more\)/u);

  const clampedLow = buildProjectContextText({ project, maxDeclarations: 0 });
  assert.match(clampedLow, /- showing 1 of 500\n/u);
  assert.doesNotMatch(clampedLow, /### module m1 \(/u);

  const clampedHigh = buildProjectContextText({ project, maxDeclarations: 10_000 });
  assert.match(clampedHigh, /- showing 200 of 500\n/u);
  for (const text of [defaulted, clampedLow, clampedHigh]) {
    assert.ok(text.length <= PROJECT_CONTEXT_MAX_TEXT_LENGTH);
  }
});

test("bounds hierarchy rendering and marks truncation", () => {
  let deep = { label: "leaf", state: "resolved" };
  for (let index = 299; index >= 0; index -= 1) {
    deep = { label: `n${String(index)}`, state: "resolved", children: [deep] };
  }
  const wide = Array.from({ length: 400 }, (_, index) => ({
    label: `u${String(index)}`,
    state: "resolved",
  }));
  const text = buildProjectContextText({
    project: snapshot({ hierarchy: [deep, ...wide] }),
  });
  const hierarchy = text.slice(text.indexOf("## Hierarchy"), text.indexOf("## Compilation"));
  assert.match(hierarchy, /- n0 \[resolved\]/u);
  assert.match(hierarchy, /hierarchy truncated after \d+ nodes/u);
  assert.ok(hierarchy.split("\n").length <= 130);
});

test("renders partial and unavailable compilation context", () => {
  const unavailable = buildProjectContextText({
    project: snapshot({ status: "indexing" }),
  });
  assert.match(unavailable, /## Compilation\n- not available \(status: indexing\)\n/u);
  assert.match(unavailable, /## Declarations\n- none exposed \(status: indexing\)\n/u);
  assert.match(unavailable, /## Diagnostics\n- none\n/u);

  const withoutTop = buildProjectContextText({ project: snapshot() });
  assert.match(withoutTop, /- top declaration: none \(no static hierarchy top is saved\)\n/u);
  assert.match(withoutTop, /- no static hierarchy nodes \(save a top declaration to build the hierarchy\)\n/u);
});

test("collapses whitespace and control characters in rendered values", () => {
  const text = buildProjectContextText({
    resource: "rtl/\n top.sv",
    project: snapshot({
      declarations: [declaration({ name: "top\nname", filePath: "rtl/\ttop.sv" })],
      topDeclaration: { kind: "module", name: "top\nname", filePath: "rtl/\ttop.sv" },
    }),
  });
  assert.match(text, /- requested resource: rtl\/ top\.sv\n/u);
  assert.match(text, /### module top name \(rtl\/ top\.sv\)/u);
  assert.match(text, /- top declaration: module top name \(rtl\/ top\.sv\)\n/u);
  assert.doesNotMatch(text, /top\nname/u);
});
