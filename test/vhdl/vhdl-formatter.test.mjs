import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const testDirectory = dirname(fileURLToPath(import.meta.url));
const workspaceRoot = join(testDirectory, "..", "..");
const require = createRequire(import.meta.url);
const {
  formatVhdl,
  VhdlFormatError,
} = require(join(
  workspaceRoot,
  "dist",
  "format",
  "VhdlFormatter.js",
));

const baseOptions = {
  tabSize: 4,
  insertSpaces: true,
  timeoutMs: 10_000,
};

test("formats the acceptance fixture without changing protected text", async () => {
  const input = await readFile(
    join(workspaceRoot, "test", "fixtures", "acceptance", "sample.vhd"),
    "utf8",
  );
  const output = await formatVhdl(input, baseOptions);

  assert.match(output, /entity acceptance_register is/);
  assert.match(output, /architecture rtl of acceptance_register is/);
  assert.match(
    output,
    /report "acceptance reset: -- remains string text" severity note;/,
  );
  assert.match(
    output,
    /-- The comment marker below occurs inside a string, not a comment\./,
  );
  assert.match(output, /data_out <= RESET_VECTOR;/);
  assert.equal(String.prototype.reverse, undefined);
});

test("preserves comments, assertions, case, extended identifiers, and literals", async () => {
  const input = [
    "library ieee;",
    "entity \\Odd Entity--Name\\ is",
    "  port (",
    "    KeepCase : in bit",
    "  );",
    "end entity \\Odd Entity--Name\\;",
    "architecture RTL of \\Odd Entity--Name\\ is",
    "begin",
    "  Checker : process",
    "  begin",
    "    if KeepCase = '1' then",
    "      assert False report \"keep -- : ; \"\"quoted\"\"\" severity Failure;",
    "      /* block comment: -- ; */",
    "      KeepCase <= '''' ; -- keep this exact comment",
    "    case KeepCase is",
    "      when '1' =>",
    "        null;",
    "      when others =>",
    "        null;",
    "    end case;",
    "    end if;",
    "  end process;",
    "end architecture RTL;",
  ].join("\n");

  const output = await formatVhdl(input, baseOptions);
  assert.match(output, /\\Odd Entity--Name\\/);
  assert.match(output, /\bassert False report "keep -- : ; ""quoted""" severity Failure;/);
  assert.match(output, /\/\* block comment: -- ; \*\//);
  assert.match(output, /KeepCase <= ''''; -- keep this exact comment/);
  assert.match(output, /\bif KeepCase = '1' then/);
  assert.match(output, /\bcase KeepCase is/);
  assert.match(output, /\bwhen '1' =>/);
  assert.match(output, /\bend case;/);

  const secondPass = await formatVhdl(output, baseOptions);
  assert.equal(secondPass, output);
});

test("preserves line comments across the first placeholder-width boundary", async () => {
  const comments = Array.from(
    { length: 37 },
    (_, index) => `-- boundary comment ${index}: VHDLFMTUSERLITERAL1`,
  );
  const input = [
    "entity comment_boundary is",
    ...comments,
    "end entity;",
  ].join("\n");

  const output = await formatVhdl(input, baseOptions);
  assert.deepEqual(
    Array.from(
      output.matchAll(/-- boundary comment (\d+): VHDLFMTUSERLITERAL1/gu),
      (match) => Number(match[1]),
    ),
    Array.from({ length: 37 }, (_, index) => index),
  );
});

test("restores every protected token kind after numeric suffix collisions", async () => {
  const lineComments = Array.from(
    { length: 40 },
    (_, index) => `-- line kind ${index}`,
  );
  const blockComments = Array.from(
    { length: 40 },
    (_, index) => `/* block kind ${index} */`,
  );
  const extendedIdentifiers = Array.from(
    { length: 40 },
    (_, index) => `signal \\Extended Kind ${index}\\ : bit;`,
  );
  const literals = Array.from(
    { length: 40 },
    (_, index) => {
      const value = index % 2 === 0 ? "0" : "1";
      return `assert '${value}' = '${value}' report "string kind ${index}" severity note;`;
    },
  );
  const input = [
    "library ieee;",
    "entity protected_kinds is",
    "end entity;",
    "architecture rtl of protected_kinds is",
    ...lineComments,
    ...blockComments,
    ...extendedIdentifiers,
    "begin",
    ...literals,
    "-- user literal: --VHDLFMT0123456789ABCDEFL1",
    "/* user literal: VHDLFMT0123456789ABCDEFB1 */",
    `assert "VHDLFMT0123456789ABCDEFS1" = "VHDLFMT0123456789ABCDEFS1" report "literal collision" severity note;`,
    "end architecture rtl;",
  ].join("\n");

  const output = await formatVhdl(input, baseOptions);
  for (let index = 0; index < 40; index += 1) {
    assert.match(output, new RegExp(`-- line kind ${index}(?:\\n|$)`, "u"));
    assert.match(output, new RegExp(`/\\* block kind ${index} \\*/`, "u"));
    assert.match(
      output,
      new RegExp(`\\\\Extended Kind ${index}\\\\`, "u"),
    );
    assert.match(
      output,
      new RegExp(`"string kind ${index}"`, "u"),
    );
  }
  assert.match(output, /-- user literal: --VHDLFMT0123456789ABCDEFL1/u);
  assert.match(
    output,
    /\/\* user literal: VHDLFMT0123456789ABCDEFB1 \*\//u,
  );
  assert.equal(
    output.match(/"VHDLFMT0123456789ABCDEFS1"/gu)?.length,
    2,
  );
});

test("formats 20000 line comments within the worker deadline", async () => {
  const commentCount = 20_000;
  const lineCount = commentCount + 2;
  const input = [
    "entity large_comment_block is",
    ...Array.from(
      { length: commentCount },
      (_, index) => `-- preserved comment ${index}: VHDLFMTUSERLITERAL1`,
    ),
    "end entity;",
  ].join("\n");
  const startedAt = performance.now();

  const output = await formatVhdl(input, baseOptions);
  const elapsedMs = performance.now() - startedAt;
  assert.equal(output.split("\n").length, lineCount);
  assert.deepEqual(
    Array.from(
      output.matchAll(/-- preserved comment (\d+): VHDLFMTUSERLITERAL1/gu),
      (match) => Number(match[1]),
    ),
    Array.from({ length: commentCount }, (_, index) => index),
  );
  assert.ok(
    elapsedMs < baseOptions.timeoutMs,
    `20,000-comment regression took ${Math.round(elapsedMs)} ms`,
  );
});

test("preserves CRLF, BOM, and trailing line breaks", async () => {
  const source = await readFile(
    join(workspaceRoot, "test", "fixtures", "acceptance", "sample.vhd"),
    "utf8",
  );
  const body = source
    .replace(/\r\n|\r|\n/g, "\r\n")
    .replace(/(?:\r\n)+$/, "");
  const inputWithTrailingBreak = `\uFEFF${body}\r\n\r\n`;
  const outputWithTrailingBreak = await formatVhdl(
    inputWithTrailingBreak,
    baseOptions,
  );

  assert.ok(outputWithTrailingBreak.startsWith("\uFEFF"));
  assert.ok(outputWithTrailingBreak.endsWith("\r\n\r\n"));
  assert.equal(/(?<!\r)\n/u.test(outputWithTrailingBreak), false);

  const inputWithoutTrailingBreak = `\uFEFF${body}`;
  const outputWithoutTrailingBreak = await formatVhdl(
    inputWithoutTrailingBreak,
    baseOptions,
  );
  assert.ok(outputWithoutTrailingBreak.startsWith("\uFEFF"));
  assert.equal(/[\r\n]$/u.test(outputWithoutTrailingBreak), false);
  assert.equal(/(?<!\r)\n/u.test(outputWithoutTrailingBreak), false);
});

test("uses the requested indentation", async () => {
  const input = [
    "entity tabs is",
    "port (",
    "a : in bit",
    ");",
    "end entity;",
    "architecture rtl of tabs is",
    "begin",
    "p : process",
    "begin",
    "if a = '1' then",
    "a <= '0';",
    "end if;",
    "end process;",
    "end architecture;",
  ].join("\n");

  const spaces = await formatVhdl(input, {
    ...baseOptions,
    tabSize: 2,
  });
  assert.match(spaces, /\n  p : process/);
  assert.match(spaces, /\n    if a = '1' then/);

  const tabs = await formatVhdl(input, {
    ...baseOptions,
    insertSpaces: false,
  });
  assert.match(tabs, /\n\tp : process/);
  assert.match(tabs, /\n\t\tif a = '1' then/);
});

test("rejects a pre-cancelled request", async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    formatVhdl("entity cancelled is end entity;", {
      ...baseOptions,
      signal: controller.signal,
    }),
    (error) =>
      error instanceof VhdlFormatError
      && error.code === "cancelled",
  );
});

test("cancels an in-flight worker and remains usable", async () => {
  const controller = new AbortController();
  const input = Array.from(
    { length: 30_000 },
    (_, index) => `signal slow${index} : bit;`,
  ).join("\n");
  const pending = formatVhdl(input, {
    ...baseOptions,
    signal: controller.signal,
  });
  setTimeout(() => controller.abort(), 1);

  await assert.rejects(
    pending,
    (error) =>
      error instanceof VhdlFormatError
      && error.code === "cancelled",
  );
  assert.match(
    await formatVhdl("entity after_cancel is end entity;", baseOptions),
    /entity after_cancel is/,
  );
});

test("queues concurrent requests without exposing worker state", async () => {
  const input = [
    "entity queued is",
    "end entity;",
    "architecture rtl of queued is",
    "begin",
    "p : process begin assert True; wait; end process;",
    "end architecture;",
  ].join("\n");

  const results = await Promise.all(
    Array.from(
      { length: 6 },
      () => formatVhdl(input, baseOptions),
    ),
  );
  assert.equal(new Set(results).size, 1);
  assert.match(results[0], /\bassert True;/);
  assert.equal(String.prototype.reverse, undefined);
});

test("formats 10000 lines while preserving case and protected text", async () => {
  const lineCount = 10_000;
  const signalCount = lineCount - 16;
  const input = [
    "library ieee;",
    "use ieee.std_logic_1164.all;",
    "entity stress_10k is",
    "port (",
    "clk : in std_logic;",
    "done : out std_logic",
    ");",
    "end entity stress_10k;",
    "architecture RTL of stress_10k is",
    "-- KeepCommentCase --",
    "/* KeepBlockCommentCase */",
    "  -- AnotherCommentCase",
    ...Array.from(
      { length: signalCount },
      (_, index) => `signal SignalName_${String(index)} : integer;`,
    ),
    "begin",
    "assert Ready = '1' report \"keep -- text\" severity Failure;",
    "done<=clk;",
    "end architecture RTL;",
  ].join("\n") + "\n";

  assert.equal(input.split("\n").length - 1, lineCount);
  const output = await formatVhdl(input, {
    ...baseOptions,
    timeoutMs: 10_000,
  });

  assert.equal(output.split("\n").length - 1, lineCount);
  assert.match(output, /-- KeepCommentCase --/);
  assert.match(output, /\/\* KeepBlockCommentCase \*\//);
  assert.match(output, /-- AnotherCommentCase/);
  assert.match(
    output,
    /assert Ready = '1' report "keep -- text" severity Failure;/,
  );
  assert.match(output, /\bsignal SignalName_0\b/);
  assert.match(output, /\bsignal SignalName_9983\b/);
  assert.match(output, /\bend architecture RTL;/);
});

test("terminates an over-budget worker", async () => {
  const input = Array.from(
    { length: 50_000 },
    (_, index) => `signal s${index} : bit;`,
  ).join("\n");
  await assert.rejects(
    formatVhdl(input, {
      ...baseOptions,
      timeoutMs: 1,
    }),
    (error) =>
      error instanceof VhdlFormatError
      && error.code === "timeout",
  );
  assert.equal(String.prototype.reverse, undefined);
});

test("compiles the worker beside the public formatter", () => {
  assert.equal(
    existsSync(join(workspaceRoot, "dist", "format", "vhdlWorker.js")),
    true,
  );
});
