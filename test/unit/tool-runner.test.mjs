import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";

import {
  ToolRunError,
  ToolRunner,
} from "../../dist/core/ToolRunner.js";

const runnerOptions = {
  timeoutMs: 2_000,
  maxOutputBytes: 1024 * 1024,
};

test("Windows cancellation settles after the launcher exits with inherited pipes open", {
  skip: process.platform !== "win32",
  timeout: 9_000,
}, async (t) => {
  const runner = new ToolRunner();
  t.after(() => runner.dispose());
  const controller = new AbortController();
  const childProcess = createRequire(import.meta.url)("node:child_process");
  const spawn = childProcess.spawn;
  const terminationRequests = [];
  let abortTime;
  t.mock.method(childProcess, "spawn", (file, args, options) => {
    if (file === "taskkill.exe") {
      terminationRequests.push(args);
      // Never send a stale PID to taskkill, even when this regression fails.
      return spawn(process.execPath, ["-e", ""], options);
    }
    const child = spawn(file, args, options);
    if (args.includes("cancel-after-exit")) {
      child.once("exit", () => {
        abortTime = performance.now();
        controller.abort();
      });
    }
    return child;
  });
  const launchWithPipes = (script) => `
    const child = require("node:child_process").spawn(process.execPath,
      ["-e", ${JSON.stringify(script)}],
      { detached: true, windowsHide: true, stdio: ["ignore", "inherit", "inherit"] });
    child.unref();
  `;
  const common = { ...runnerOptions, executable: process.execPath, timeoutMs: 7_000 };
  const cancellation = assert.rejects(runner.run({
    ...common,
    args: ["-e", launchWithPipes("setTimeout(() => {}, 5000)"), "cancel-after-exit"],
    signal: controller.signal,
  }), (error) => {
    assert.equal(error.code, "aborted");
    assert.ok(performance.now() - abortTime < 3_000, "cancellation waited for inherited pipes");
    return true;
  });
  const healthy = runner.run({
    ...common,
    args: ["-e", "process.stdout.write('start|');" + launchWithPipes(
      "setTimeout(() => { process.stdout.write('tail'); process.stderr.write('stderr-tail'); }, 450)",
    )],
  });
  const [, result] = await Promise.all([cancellation, healthy]);
  assert.deepEqual(terminationRequests, []);
  assert.deepEqual(result, { stdout: "start|tail", stderr: "stderr-tail", exitCode: 0 });
});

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
