import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import {
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import { ToolRunError, ToolRunner } from "../../dist/core/ToolRunner.js";
import {
  buildVeribleArguments,
  formatVerible,
} from "../../dist/format/VeribleFormatter.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const executable = process.env.VERIBLE_FORMAT_EXECUTABLE
  ?? join(
    root,
    ".research",
    "tools",
    "verible",
    "verible-v0.0-4298-g085eef05-win64",
    "verible-verilog-format.exe",
  );
const unavailableReason = existsSync(executable)
  ? false
  : "Set VERIBLE_FORMAT_EXECUTABLE to run the real Verible integration test.";

test("Verible formats stdin and preserves LF plus absent final newline", {
  skip: unavailableReason,
}, async (t) => {
  const runner = new ToolRunner();
  t.after(() => runner.dispose());
  const source = "module m;\nlogic a;\nassign a=1'b0;\nendmodule";

  const formatted = await formatVerible(runner, executable, source, {
    fileName: join(root, "fixtures", "sample.sv"),
    tabSize: 2,
    insertSpaces: true,
    timeoutMs: 10_000,
  });

  assert.match(formatted, /\n  logic a;\n/);
  assert.match(formatted, /\n  assign a = 1'b0;\n/);
  assert.equal(formatted.endsWith("\n"), false);
});

test("Verible preserves BOM, CRLF, trailing blank lines, and inserts spaces", {
  skip: unavailableReason,
}, async (t) => {
  const runner = new ToolRunner();
  t.after(() => runner.dispose());
  const source = "\uFEFFmodule m;\r\nlogic a;\r\nendmodule\r\n\r\n";

  const formatted = await formatVerible(runner, executable, source, {
    fileName: join(root, "fixtures", "crlf.sv"),
    tabSize: 4,
    insertSpaces: false,
    timeoutMs: 10_000,
  });

  assert.equal(formatted.startsWith("\uFEFF"), true);
  assert.equal(formatted.includes("\n"), true);
  assert.equal(formatted.replace(/\r\n/g, "").includes("\n"), false);
  assert.match(formatted, /\r\n    logic a;\r\n/);
  assert.equal(formatted.includes("\t"), false);
  assert.equal(formatted.endsWith("\r\n\r\n"), true);
});

test("Verible selection uses inclusive 1-based lines and accepts format arguments", {
  skip: unavailableReason,
}, async (t) => {
  const runner = new ToolRunner();
  t.after(() => runner.dispose());
  const source = "module m;\nlogic a;\nassign a=1'b0;\nendmodule\n";
  const options = {
    fileName: join(root, "fixtures", "selection.sv"),
    tabSize: 2,
    insertSpaces: true,
    timeoutMs: 10_000,
    selectedLines: { startLine: 1, endLine: 1 },
  };
  const args = buildVeribleArguments(options, "\n");
  assert.ok(args.includes("--lines=2-2"));
  assert.ok(args.includes("--failsafe_success=false"));

  const formatted = await formatVerible(runner, executable, source, options);
  const originalLines = source.split("\n");
  const formattedLines = formatted.split("\n");
  assert.equal(formattedLines[0], originalLines[0]);
  assert.equal(formattedLines[1], "  logic a;");
  assert.equal(formattedLines[2], originalLines[2]);
  assert.equal(formattedLines[3], originalLines[3]);
});

test("Verible syntax errors fail instead of returning the original text", {
  skip: unavailableReason,
}, async (t) => {
  const runner = new ToolRunner();
  t.after(() => runner.dispose());

  await assert.rejects(
    formatVerible(runner, executable, "module broken(", {
      fileName: join(root, "fixtures", "broken.sv"),
      tabSize: 2,
      insertSpaces: true,
      timeoutMs: 10_000,
    }),
    (error) => {
      assert.ok(error instanceof ToolRunError);
      assert.equal(error.code, "exit");
      return true;
    },
  );
});

test("Verible rejects input files and dangerous flags inside a flagfile", {
  skip: unavailableReason,
}, async (t) => {
  const runner = new ToolRunner();
  t.after(() => runner.dispose());
  const directory = await mkdtemp(join(tmpdir(), "verible-safe-args-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const sourceFile = join(directory, "must-not-change.sv");
  const sourceOnDisk = "module must_not_change;\nlogic untouched;\nendmodule\n";
  await writeFile(sourceFile, sourceOnDisk);
  const baseOptions = {
    fileName: join(directory, "stdin.sv"),
    tabSize: 2,
    insertSpaces: true,
    timeoutMs: 10_000,
  };

  assert.throws(
    () => buildVeribleArguments({
      ...baseOptions,
      formatArgs: ["--inplace", sourceFile],
    }, "\n"),
    /controlled by one-verilog/,
  );
  assert.throws(
    () => buildVeribleArguments({
      ...baseOptions,
      formatArgs: [sourceFile],
    }, "\n"),
    /only accepts recognized formatter flags/,
  );
  assert.throws(
    () => buildVeribleArguments({
      ...baseOptions,
      formatArgs: ["--show_largest_token_partitions=10"],
    }, "\n"),
    /controlled by one-verilog/,
  );
  await assert.rejects(
    formatVerible(
      runner,
      executable,
      "module guarded_input;\nlogic a;\nendmodule\n",
      {
        ...baseOptions,
        formatArgs: ["--inplace", sourceFile],
      },
    ),
    /controlled by one-verilog/,
  );
  assert.equal(await readFile(sourceFile, "utf8"), sourceOnDisk);

  const safeArguments = buildVeribleArguments(baseOptions, "\n");
  assert.equal(safeArguments.at(-2), "--inplace=false");
  assert.equal(safeArguments.at(-1), "-");

  const flagFile = join(directory, "formatter.flags");
  await writeFile(
    flagFile,
    [
      "--inplace=true",
      "--show_token_partition_tree=true",
      "--verbose=true",
      "--column_limit=120",
    ].join("\n"),
    "utf8",
  );
  await assert.rejects(formatVerible(
    runner,
    executable,
    "module stdin_only;\nlogic a;\nendmodule\n",
    {
      ...baseOptions,
      formatArgs: ["--flagfile", flagFile],
    },
  ), /controlled by one-verilog/);
  assert.equal(await readFile(sourceFile, "utf8"), sourceOnDisk);
});

test("Verible preserves a multiline string token when insertSpaces is false", {
  skip: unavailableReason,
}, async (t) => {
  const runner = new ToolRunner();
  t.after(() => runner.dispose());
  const source = [
    "module continued_string;",
    "  initial begin",
    '    string message = "hello\\',
    '    world";',
    "    // keep: -- text and string",
    "  end",
    "endmodule",
    "",
  ].join("\n");

  const formatted = await formatVerible(runner, executable, source, {
    fileName: join(root, "fixtures", "continued-string.sv"),
    tabSize: 4,
    insertSpaces: false,
    timeoutMs: 10_000,
  });

  assert.match(formatted, /"hello\\\n    world"/);
  assert.match(formatted, /\/\/ keep: -- text and string/);
  assert.equal(formatted.includes("\t"), false);
});

test("Verible rejects meta flags inside flagfiles without editing input", {
  skip: unavailableReason,
}, async (t) => {
  const runner = new ToolRunner();
  t.after(() => runner.dispose());
  const directory = await mkdtemp(join(tmpdir(), "verible-meta-flags-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const source = "module preserved;\nlogic a;\nendmodule\n";
  const sourceFile = join(directory, "input.sv");
  const flagFile = join(directory, "formatter.flags");
  await writeFile(sourceFile, source);
  const options = { fileName: sourceFile, tabSize: 2, insertSpaces: true,
    timeoutMs: 10_000, formatArgs: [`--flagfile=${flagFile}`] };
  for (const flag of ["--version", "--help"]) {
    await writeFile(flagFile, flag);
    await assert.rejects(formatVerible(runner, executable, source, options),
      /not an allowed formatter flag/);
    assert.equal(await readFile(sourceFile, "utf8"), source);
  }
  await writeFile(flagFile, "# safe rules\n--column_limit=120\n--wrap_spaces=6\n");
  const formatted = await formatVerible(runner, executable, source, options);
  assert.match(formatted, /\n  logic a;\n/);
  assert.equal(await readFile(sourceFile, "utf8"), source);

  const longSource = "module ports(input logic first_input, input logic second_input, input logic third_input); endmodule\n";
  await writeFile(flagFile, "--wrap_spaces=6\n");
  const narrow = await formatVerible(runner, executable, longSource, options);
  await writeFile(flagFile, "--wrap_spaces=2\n");
  const wide = await formatVerible(runner, executable, longSource, options);
  assert.notEqual(narrow, wide, "A safe rule file must affect real formatter output");

  for (const contents of ["--flagfile=formatter.flags", "--unknown_style_flag=true",
    "--column_limit 120", "--column_limit=120\n--version", " ".repeat(65537)]) {
    await writeFile(flagFile, contents);
    await assert.rejects(formatVerible(runner, executable, source, options));
    assert.equal(await readFile(sourceFile, "utf8"), source);
  }
});
