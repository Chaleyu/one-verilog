import assert from "node:assert/strict";
import {
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  parseArguments,
  WslHostError,
} from "../../scripts/wsl-host/cli.mjs";
import {
  classifyWindowsRunProcesses,
  createOwnedRunDirectory,
  disappearedProcesses,
  finalizeRunCleanup,
  isDedicatedRunServer,
  newProcesses,
  planRemoteSignalTargets,
  processIdentityKey,
  recordProcessClaims,
  sameProcessIdentity,
  verifyRunDirectoryOwnership,
} from "../../scripts/wsl-host/ownership.mjs";

async function temporaryRoot(t, label) {
  const root = await mkdtemp(path.join(tmpdir(), `one-verilog-${label}-`));
  t.after(async () => {
    const resolved = path.resolve(root);
    const temp = path.resolve(tmpdir());
    const relative = path.relative(temp, resolved);
    assert.ok(
      relative !== ""
        && relative !== ".."
        && !relative.startsWith(`..${path.sep}`)
        && !path.isAbsolute(relative),
      `Refusing to clean ${resolved} outside ${temp}.`,
    );
    await rm(resolved, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    });
  });
  return root;
}

test("CLI parsing preserves the supported flags and rejects invalid combinations", () => {
  assert.deepEqual(
    parseArguments([
      "--keep",
      "--vsix",
      "candidate.vsix",
      "--timeout-ms=45000",
      "--cleanup-test",
      "host-result-hang",
    ]),
    {
      cleanupTest: "host-result-hang",
      executeRecovery: false,
      keep: true,
      recoverRun: undefined,
      vsix: "candidate.vsix",
      timeoutMs: 45_000,
    },
  );
  assert.throws(
    () => parseArguments(["--cleanup-test=unknown"]),
    /deadline, host-result-hang, or failure/,
  );
  assert.throws(
    () => parseArguments(["--execute-recovery"]),
    /requires --recover-run/,
  );
  assert.throws(
    () => parseArguments(["--timeout-ms=9999"]),
    /at least 10000/,
  );
  assert.equal(new WslHostError("failure", { phase: "test" }).details.phase, "test");
});

test("owned run directories are exclusive and marker verification is exact", async (t) => {
  const root = await temporaryRoot(t, "wsl-owner");
  const runRoot = path.join(root, "runs");
  const created = await createOwnedRunDirectory(runRoot, "run-one", root);
  assert.equal(
    await verifyRunDirectoryOwnership(
      runRoot,
      created.runDirectory,
      created.ownership,
      root,
    ),
    true,
  );

  await assert.rejects(
    () => createOwnedRunDirectory(runRoot, "run-one", root),
    (error) => error?.code === "EEXIST",
  );
  const markerPath = path.join(
    created.runDirectory,
    ".one-verilog-wsl-run.json",
  );
  const marker = JSON.parse(await readFile(markerPath, "utf8"));
  assert.equal(marker.token, created.ownership.token);

  await writeFile(
    markerPath,
    `${JSON.stringify({ ...marker, token: "tampered" }, null, 2)}\n`,
    "utf8",
  );
  assert.equal(
    await verifyRunDirectoryOwnership(
      runRoot,
      created.runDirectory,
      created.ownership,
      root,
    ),
    false,
  );
});

test("frozen claims require both PID and start identity", () => {
  const first = {
    pid: 120,
    parentPid: 1,
    startedAt: "Sun Nov 1 01:00:00 2026",
    commandLine: "server",
  };
  const reusedPid = {
    ...first,
    startedAt: "Sun Nov 1 01:05:00 2026",
  };
  const second = {
    pid: 121,
    parentPid: 120,
    startedAt: "Sun Nov 1 01:00:01 2026",
    commandLine: "language-server",
  };
  const claims = new Map();
  recordProcessClaims(claims, [first, first, second]);
  assert.equal(claims.size, 2);
  assert.equal(claims.has(processIdentityKey(first)), true);
  assert.equal(sameProcessIdentity(first, reusedPid), false);
  assert.deepEqual(newProcesses([first, reusedPid], [first]), [reusedPid]);
  assert.deepEqual(disappearedProcesses([first], [reusedPid]), [first]);
});

test("Windows ownership requires the unique run path and creation window, then includes descendants", () => {
  const runDirectory = "C:\\repo\\.research\\wsl-host-runs\\run-one";
  const createdAt = Date.parse("2026-11-01T01:00:00.000Z");
  const processes = [
    {
      pid: 10,
      parentPid: 1,
      startedAt: "2026-11-01T00:59:59.000Z",
      executable: "Code.exe",
      commandLine: `"Code.exe" --user-data-dir=${runDirectory}\\local-user-data`,
    },
    {
      pid: 11,
      parentPid: 10,
      startedAt: "2026-11-01T01:00:01.000Z",
      executable: "Code.exe",
      commandLine: "crashpad",
    },
    {
      pid: 12,
      parentPid: 1,
      startedAt: "2026-11-01T00:58:00.000Z",
      executable: "Code.exe",
      commandLine: `"Code.exe" --user-data-dir=${runDirectory}\\old`,
    },
  ];
  assert.deepEqual(
    classifyWindowsRunProcesses(processes, runDirectory, createdAt)
      .map((entry) => entry.pid),
    [10, 11],
  );
});

test("fresh signal plans reject mixed server, unclaimed, and baseline candidates as one batch", () => {
  const dedicated = {
    pid: 200,
    parentPid: 1,
    startedAt: "Sun Nov 1 01:00:00 2026",
    commandLine: "code-server --server-data-dir run/server-data",
    ownership: "run-token-or-path",
    dedicatedRunServer: true,
  };
  const claimed = {
    pid: 201,
    parentPid: 200,
    startedAt: "Sun Nov 1 01:00:01 2026",
    commandLine: "language-server",
    ownership: "run-token-or-path",
  };
  const claims = new Map();
  recordProcessClaims(claims, [dedicated, claimed]);
  const valid = planRemoteSignalTargets(
    { owned: [dedicated, claimed] },
    claims,
    [],
  );
  assert.equal(valid.allowed, true);
  assert.deepEqual(valid.targets.map((entry) => entry.pid), [200, 201]);

  const shared = {
    pid: 202,
    parentPid: 1,
    startedAt: "Sun Nov 1 01:00:02 2026",
    commandLine: "code-server --server-data-dir global",
    ownership: "run-token-or-path",
    dedicatedRunServer: false,
  };
  recordProcessClaims(claims, [shared]);
  const mixed = planRemoteSignalTargets(
    { owned: [dedicated, claimed, shared] },
    claims,
    [],
  );
  assert.equal(mixed.allowed, false);
  assert.deepEqual(
    mixed.rejectedSharedServers.map((entry) => entry.pid),
    [202],
  );
  assert.deepEqual(mixed.targets, []);

  const unclaimed = {
    pid: 203,
    parentPid: 200,
    startedAt: "Sun Nov 1 01:00:03 2026",
    commandLine: "new-language-server",
    ownership: "run-token-or-path",
  };
  const withUnclaimed = planRemoteSignalTargets(
    { owned: [dedicated, claimed, unclaimed] },
    claims,
    [],
  );
  assert.equal(withUnclaimed.allowed, false);
  assert.deepEqual(
    withUnclaimed.unclaimedOwned.map((entry) => entry.pid),
    [203],
  );

  const withBaseline = planRemoteSignalTargets(
    { owned: [dedicated, claimed] },
    claims,
    [{ ...claimed }],
  );
  assert.equal(withBaseline.allowed, false);
  assert.deepEqual(
    withBaseline.baselineConflicts.map((entry) => entry.pid),
    [201],
  );
});

test("SSH default server-data layout is recognized without weakening WSL ownership", () => {
  const runRoot =
    "/mnt/c/workspace/one-verilog/.research/wsl-host-runs/2000-01-01T00-00-00-000Z-1000-12345678";
  const serverDataRoot = `${runRoot}/remote-server-install/.vscode-server`;
  const extensionRoot = `${serverDataRoot}/extensions`;
  const commitRoot = `${serverDataRoot}/bin/2c33b50b16c472efe58357d1d2a8a5414bc23fbf`;
  const codeServer =
    `sh ${commitRoot}/bin/code-server --start-server ` +
    `--server-data-dir ${serverDataRoot} --host=127.0.0.1 ` +
    "--accept-server-license-terms --enable-remote-auto-shutdown " +
    "--port=52400-52499 --telemetry-level off " +
    `--connection-token-file ${serverDataRoot}/.2c33b50b16c472efe58357d1d2a8a5414bc23fbf.token`;
  const serverMain =
    `${commitRoot}/node ${commitRoot}/out/server-main.js --start-server ` +
    `--server-data-dir ${serverDataRoot} --host=127.0.0.1 ` +
    "--accept-server-license-terms --enable-remote-auto-shutdown " +
    "--port=52400-52499 --telemetry-level off " +
    `--connection-token-file ${serverDataRoot}/.2c33b50b16c472efe58357d1d2a8a5414bc23fbf.token`;
  assert.equal(
    isDedicatedRunServer(codeServer, serverDataRoot, extensionRoot),
    true,
  );
  assert.equal(
    isDedicatedRunServer(serverMain, serverDataRoot, extensionRoot),
    true,
  );
  assert.equal(
    isDedicatedRunServer(
      codeServer.replace(
        `--server-data-dir ${serverDataRoot}`,
        "--server-data-dir /tmp/shared-server-data",
      ) + ` --logsPath ${extensionRoot}`,
      serverDataRoot,
      extensionRoot,
    ),
    false,
  );
  assert.equal(
    isDedicatedRunServer(
      `${codeServer} --extensions-dir /tmp/shared-extensions`,
      serverDataRoot,
      extensionRoot,
    ),
    false,
  );
  assert.equal(
    isDedicatedRunServer(
      `${codeServer} --server-data-dir /tmp/shared-server-data`,
      serverDataRoot,
      extensionRoot,
    ),
    false,
  );
  assert.equal(
    isDedicatedRunServer(
      codeServer.replace(commitRoot, `${commitRoot}-sibling`),
      serverDataRoot,
      extensionRoot,
    ),
    false,
  );
  assert.equal(
    isDedicatedRunServer(
      "/usr/bin/code-server --start-server --server-data-dir /tmp/global",
      serverDataRoot,
      extensionRoot,
    ),
    false,
  );

  const wslExtensionRoot = `${runRoot}/extensions`;
  const wslServerDataRoot = `${runRoot}/server-data`;
  assert.equal(
    isDedicatedRunServer(
      `code-server --server-data-dir ${wslServerDataRoot} --extensions-dir ${wslExtensionRoot}`,
      wslServerDataRoot,
      wslExtensionRoot,
    ),
    true,
  );
});

test("cleanup context reports no work required when no run directory was created", async () => {
  const result = {
    passed: true,
    cleanup: {},
    artifacts: {},
    processes: {},
  };
  await finalizeRunCleanup({
    repositoryRoot: "C:\\repo",
    productDirectoriesBefore: [],
    harnessDirectoriesBefore: [],
    productId: "local.one-verilog",
    harnessId: "local.one-verilog-wsl-host",
    claimedRemoteProcesses: new Map(),
    launchAttempted: false,
    keepRunDirectory: false,
  }, result);
  assert.equal(result.passed, true);
  assert.equal(result.cleanup.attempted, false);
  assert.equal(result.cleanup.passed, true);
  assert.equal(result.cleanup.status, "not-required");
  assert.deepEqual(result.cleanup.failures, []);
});
