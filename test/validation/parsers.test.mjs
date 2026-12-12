import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";

import {
  parseBackendOutput,
  parseIcarusDiagnostics,
  parseSlangDiagnostics,
  parseVeribleDiagnostics,
  parseVerilatorDiagnostics,
  parseVlogDiagnostics,
  parseXvlogDiagnostics,
} from "../../dist/validation/index.js";

const root = path.resolve("test", "validation", "fixtures", "project with spaces");
const context = { baseDirectory: root };

test("parses Vivado VRFC diagnostics with real output shape", () => {
  const output = [
    "INFO: [VRFC 10-2263] Analyzing Verilog file",
    "ERROR: [VRFC 10-4982] syntax error near '=' [D:/work/path with spaces/invalid.v:4]",
    "ERROR: [VRFC 10-8530] module 'invalid_syntax' is ignored [D:/work/path with spaces/invalid.v:1]",
  ].join("\n");
  const diagnostics = parseXvlogDiagnostics(output, context);
  assert.equal(diagnostics.length, 2);
  assert.deepEqual(
    diagnostics.map((diagnostic) => ({
      source: diagnostic.source,
      path: diagnostic.path,
      line: diagnostic.line,
      column: diagnostic.column,
      severity: diagnostic.severity,
      code: diagnostic.code,
    })),
    [
      {
        source: "xvlog",
        path: path.normalize("D:/work/path with spaces/invalid.v"),
        line: 4,
        column: 1,
        severity: "error",
        code: "VRFC 10-4982",
      },
      {
        source: "xvlog",
        path: path.normalize("D:/work/path with spaces/invalid.v"),
        line: 1,
        column: 1,
        severity: "error",
        code: "VRFC 10-8530",
      },
    ],
  );
});

test("remote Windows diagnostics preserve absolute paths and still apply path mappings", () => {
  const source = String.raw`D:\rtl\top.sv`;
  const message = `ERROR: [VRFC 10-1] syntax error [${source}:7]`;
  assert.equal(parseXvlogDiagnostics(message, context)[0].path, path.normalize(source));
  const mapped = parseXvlogDiagnostics(message, {
    ...context,
    mapPath: (id, reported) => {
      assert.equal(id, "xvlog");
      assert.equal(reported, source);
      return "local/top.sv";
    },
  });
  assert.equal(mapped[0].path, path.join(root, "local", "top.sv"));
});

test("parses Questa vlog paths containing spaces and actual message codes", () => {
  const diagnostics = parseVlogDiagnostics(
    '** Error (suppressible): (vlog-13205) C:/work/path with spaces/top.sv(7): (vlog-13205) near "assign": syntax error',
    context,
  );
  assert.equal(diagnostics.length, 1);
  assert.equal(diagnostics[0].source, "vlog");
  assert.equal(diagnostics[0].line, 7);
  assert.equal(diagnostics[0].column, 1);
  assert.equal(diagnostics[0].severity, "error");
  assert.equal(diagnostics[0].code, "vlog-13205");
  assert.match(diagnostics[0].message, /syntax error/);
});

test("parses Icarus chunks without leaking continuation lines", () => {
  const output = [
    "/work/top.sv:33: syntax error",
    "near '='",
    "/work/top.sv:34: warning: signal is unused",
  ].join("\n");
  const diagnostics = parseIcarusDiagnostics(output, context);
  assert.equal(diagnostics.length, 2);
  assert.equal(diagnostics[0].severity, "error");
  assert.equal(diagnostics[0].code, "syntax");
  assert.match(diagnostics[0].message, /near '='/);
  assert.equal(diagnostics[1].severity, "warning");
  assert.equal(diagnostics[1].line, 34);
});

test("parses Verilator and Slang one-based locations and rule codes", () => {
  const verilator = parseVerilatorDiagnostics(
    [
      "%Warning-WIDTH: /work/top.sv:12:4: Operator ASSIGN expects 8 bits",
      "    : Context: assignment in original scope",
    ].join("\n"),
    context,
  );
  assert.deepEqual(verilator[0], {
    source: "verilator",
    path: path.normalize("/work/top.sv"),
    line: 12,
    column: 4,
    severity: "warning",
    code: "WIDTH",
    message:
      "Operator ASSIGN expects 8 bits\n: Context: assignment in original scope",
  });

  const slang = parseSlangDiagnostics(
    "/work/top.sv:9:3: warning: implicit conversion changes signedness [-Wimplicit-conversion]",
    context,
  );
  assert.equal(slang[0].line, 9);
  assert.equal(slang[0].column, 3);
  assert.equal(slang[0].severity, "warning");
  assert.equal(slang[0].code, "implicit-conversion");
});

test("parses Verible ranges and keeps syntax distinct from lint", () => {
  const output =
    "/work/top.sv:5:7-12: unpacked dimensions should be ordered [unpacked-dimensions-range-ordering]";
  const lint = parseVeribleDiagnostics("verible-lint", output, context);
  assert.equal(lint[0].source, "verible-lint");
  assert.equal(lint[0].line, 5);
  assert.equal(lint[0].column, 7);
  assert.equal(lint[0].endColumn, 12);
  assert.equal(lint[0].code, "unpacked-dimensions-range-ordering");

  const syntax = parseVeribleDiagnostics(
    "verible-syntax",
    "/work/top.sv:3:1: syntax error",
    context,
  );
  assert.equal(syntax[0].severity, "error");
  assert.equal(syntax[0].code, "syntax");
});

test("combined parser reads stdout and stderr into tool-specific sources", () => {
  const diagnostics = parseBackendOutput(
    "xvlog",
    "",
    "WARNING: [VRFC 10-456] signal is unused [C:/work/top.v:7]",
    context,
  );
  assert.equal(diagnostics.length, 1);
  assert.equal(diagnostics[0].source, "xvlog");
  assert.equal(diagnostics[0].severity, "warning");
  assert.equal(diagnostics[0].path, path.normalize("C:/work/top.v"));
});
