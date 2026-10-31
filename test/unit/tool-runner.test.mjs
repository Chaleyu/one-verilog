import assert from "node:assert/strict";
import { test } from "node:test";

import {
  ToolRunError,
  ToolRunner,
} from "../../dist/core/ToolRunner.js";

const runnerOptions = {
  timeoutMs: 2_000,
  maxOutputBytes: 1024 * 1024,
};

test("ToolRunner runs a real child asynchronously with argv and stdin", async (t) => {
  const runner = new ToolRunner();
  t.after(() => runner.dispose());
  const script = [
    "let input = '';",
    "process.stdin.setEncoding('utf8');",
    "process.stdin.on('data', chunk => input += chunk);",
    "process.stdin.on('end', () => {",
    "  process.stdout.write(JSON.stringify({ argv: process.argv.slice(1), input }));",
    "});",
  ].join("\n");

  const result = await runner.run({
    ...runnerOptions,
    executable: process.execPath,
    args: ["-e", script, "one argument", "& not-a-shell-command"],
    input: "payload with spaces",
  });

  assert.deepEqual(JSON.parse(result.stdout), {
    argv: ["one argument", "& not-a-shell-command"],
    input: "payload with spaces",
  });
  assert.equal(result.stderr, "");
  assert.equal(result.exitCode, 0);
});

test("ToolRunner rejects a non-zero child exit", async (t) => {
  const runner = new ToolRunner();
  t.after(() => runner.dispose());

  await assert.rejects(
    runner.run({
      ...runnerOptions,
      executable: process.execPath,
      args: ["-e", "process.stderr.write('failure'); process.exit(7);"],
    }),
    (error) => {
      assert.ok(error instanceof ToolRunError);
      assert.equal(error.code, "exit");
      assert.equal(error.details.exitCode, 7);
      assert.equal(error.details.stderr, "failure");
      return true;
    },
  );
});

test("ToolRunner cancels a real child process tree", async (t) => {
  const runner = new ToolRunner();
  t.after(() => runner.dispose());
  const controller = new AbortController();
  const script = [
    "const { spawn } = require('node:child_process');",
    "spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {",
    "  stdio: ['ignore', process.stdout, process.stderr],",
    "});",
    "setInterval(() => {}, 1000);",
  ].join("\n");

  const run = runner.run({
    ...runnerOptions,
    timeoutMs: 10_000,
    executable: process.execPath,
    args: ["-e", script],
    signal: controller.signal,
  });
  setTimeout(() => controller.abort(), 100);

  await assert.rejects(run, (error) => {
    assert.ok(error instanceof ToolRunError);
    assert.equal(error.code, "aborted");
    return true;
  });
});

test("ToolRunner terminates a child tree on timeout", async (t) => {
  const runner = new ToolRunner();
  t.after(() => runner.dispose());
  const script = [
    "const { spawn } = require('node:child_process');",
    "spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {",
    "  stdio: ['ignore', process.stdout, process.stderr],",
    "});",
    "setInterval(() => {}, 1000);",
  ].join("\n");

  const started = Date.now();
  await assert.rejects(
    runner.run({
      ...runnerOptions,
      timeoutMs: 250,
      executable: process.execPath,
      args: ["-e", script],
    }),
    (error) => {
      assert.ok(error instanceof ToolRunError);
      assert.equal(error.code, "timeout");
      return true;
    },
  );
  assert.ok(Date.now() - started < 5_000, "timed-out process tree did not close");
});

test("ToolRunner enforces its output limit", async (t) => {
  const runner = new ToolRunner();
  t.after(() => runner.dispose());

  await assert.rejects(
    runner.run({
      ...runnerOptions,
      maxOutputBytes: 16,
      executable: process.execPath,
      args: ["-e", "process.stdout.write('x'.repeat(1024));"],
    }),
    (error) => {
      assert.ok(error instanceof ToolRunError);
      assert.equal(error.code, "output-limit");
      return true;
    },
  );
});
