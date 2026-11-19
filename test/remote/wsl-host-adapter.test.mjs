import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  access,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { command } from "../../scripts/wsl-host/host-context.mjs";
import { parseArguments } from "../../scripts/wsl-host/cli.mjs";
import {
  extractVsixExtension,
  inspectVsix,
  sha256,
} from "../../scripts/wsl-host/artifacts.mjs";
import {
  acquireSshProfileLock,
  assertControlledSshConfigText,
  assertOwnedSshLabPath,
  assertSshInspectionStillCurrent,
  assertSshStagedStateCurrent,
  cleanupSshHostContext,
  finalizeSshHostContext,
  findSshProfileProcesses,
  inspectSshHostContext,
  inspectSshRecoveryRun,
  readVsCodeCliVersion,
  releaseSshProfileLock,
  recordSshActiveProfileProcessError,
  recordSshActiveProfileProcesses,
  resolveVsCodeCliPath,
  sshRunProcessesStopped,
  sshRunMetadataFile,
} from "../../scripts/wsl-host/ssh-context.mjs";
import {
  createOwnedRunDirectory,
  finalizeRunCleanup,
} from "../../scripts/wsl-host/ownership.mjs";
import { resolveAcceptedFixture } from "../host/accepted-vsix-fixture.mjs";

const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
);
const acceptedFixture = resolveAcceptedFixture();

test("generic result path is accepted for WSL while SSH still requires it", () => {
  const resultPath = path.join(repositoryRoot, ".research", "result.json");
  assert.equal(
    parseArguments(["--result", resultPath]).resultPath,
    resultPath,
  );
  assert.throws(
    () =>
      parseArguments([
        "--remote-mode=ssh-remote",
        "--ssh-profile-root",
        path.join(repositoryRoot, ".research", "profile"),
        "--ssh-host",
        "one-verilog-m6-local",
        "--ssh-port",
        "52222",
        "--ssh-workspace-root",
        "/tmp/one-verilog-m6-rootless-ssh-fixture",
      ]),
    /requires/u,
  );
  assert.equal(
    parseArguments(["--real-vhdl-ls"]).realVhdlLs,
    true,
  );
});

test("Windows profile argv matching normalizes separators and case", () => {
  const expected = String.raw`C:\Temp\one-verilog-ssh-profile\user-data`;
  const processInfo = {
    pid: 7,
    parentPid: 1,
    startedAt: "2026-11-01T00:00:00.000Z",
    executable: String.raw`C:\Program Files\Microsoft VS Code\Code.exe`,
    commandLine:
      String.raw`"C:\Program Files\Microsoft VS Code\Code.exe" "--user-data-dir=c:/temp/ONE-VERILOG-SSH-PROFILE/USER-DATA" --new-window`,
  };
  assert.deepEqual(findSshProfileProcesses([processInfo], expected), [
    processInfo,
  ]);
});

test("large stdin EPIPE is reported through the command promise without crashing", async () => {
  const child = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
        import { command } from "./scripts/wsl-host/host-context.mjs";
        try {
          await command(process.execPath, ["-e", "process.exit(7)"], {
            stdin: "x".repeat(16 * 1024 * 1024),
          });
          console.log("RESOLVED");
        } catch (error) {
          console.log("CAUGHT", error instanceof Error ? error.message : String(error));
        }
      `,
    ],
    {
      cwd: repositoryRoot,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => {
    stdout += chunk.toString("utf8");
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString("utf8");
  });
  const exit = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("stdin regression child timed out"));
    }, 20_000);
    child.once("error", reject);
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
  assert.deepEqual(exit, { code: 0, signal: null }, stderr);
  assert.match(stdout, /^CAUGHT /u);
});

test("normal stdin is delivered completely", async () => {
  const result = await command(
    process.execPath,
    ["-e", "process.stdin.pipe(process.stdout)"],
    { stdin: "normal-stdin\n" },
  );
  assert.equal(result.stdout, "normal-stdin\n");
  assert.equal(result.stderr, "");
});

test("VS Code version uses the installed Electron CLI entry", async (t) => {
  if (process.platform !== "win32") {
    t.skip("Windows VS Code CLI is unavailable on this platform.");
    return;
  }
  const codeExecutable = "D:\\Programs\\VS Code\\Code.exe";
  try {
    await access(codeExecutable);
  } catch {
    t.skip("Windows VS Code is unavailable.");
    return;
  }
  const version = await readVsCodeCliVersion(codeExecutable);
  assert.match(version.version, /^\d+\.\d+\.\d+$/u);
  assert.match(version.commit, /^[0-9a-f]{40}$/u);
  assert.ok(version.arch.length > 0);
  assert.match(
    version.cliPath.replaceAll("\\", "/"),
    /\/resources\/app\/out\/cli\.js$/u,
  );
});

test("VS Code CLI resolution supports standard root resources", async (t) => {
  const root = await mkdtemp(
    path.join(tmpdir(), "one-verilog-vscode-root-cli-"),
  );
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  const executable = path.join(root, "Code.exe");
  const cliPath = path.join(root, "resources", "app", "out", "cli.js");
  await mkdir(path.dirname(cliPath), { recursive: true });
  await Promise.all([
    writeFile(executable, ""),
    writeFile(cliPath, ""),
  ]);
  assert.equal(
    await resolveVsCodeCliPath(executable),
    await realpath(cliPath),
  );
});

test("VS Code CLI resolution reads a versioned entry from code.cmd", async (t) => {
  const root = await mkdtemp(
    path.join(tmpdir(), "one-verilog-vscode-versioned-cli-"),
  );
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  const executable = path.join(root, "Code.exe");
  const versionDirectory = "0123456789";
  const cliPath = path.join(
    root,
    versionDirectory,
    "resources",
    "app",
    "out",
    "cli.js",
  );
  const commandPath = path.join(root, "bin", "code.cmd");
  await Promise.all([
    mkdir(path.dirname(cliPath), { recursive: true }),
    mkdir(path.dirname(commandPath), { recursive: true }),
  ]);
  await Promise.all([
    writeFile(executable, ""),
    writeFile(cliPath, ""),
    writeFile(
      commandPath,
      [
        "@echo off",
        "set VSCODE_DEV=",
        "set ELECTRON_RUN_AS_NODE=1",
        `"%~dp0..\\Code.exe" "%~dp0..\\${versionDirectory}\\resources\\app\\out\\cli.js" %*`,
        "",
      ].join("\r\n"),
    ),
  ]);
  assert.equal(
    await resolveVsCodeCliPath(executable),
    await realpath(cliPath),
  );
});

test("product payload hash is derived from the inspected VSIX bytes", async (t) => {
  try {
    await access(acceptedFixture.path);
  } catch {
    t.skip("No fixed VSIX fixture is available.");
    return;
  }
  const inspection = await inspectVsix(
    acceptedFixture.path,
    acceptedFixture.version,
  );
  assert.equal(inspection.sha256, acceptedFixture.sha256);
  const root = await mkdtemp(
    path.join(tmpdir(), "one-verilog-product-payload-"),
  );
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  const destination = path.join(root, "extension");
  const extraction = await extractVsixExtension(
    inspection.bytes,
    destination,
    inspection.sha256,
  );
  assert.equal(extraction.sha256, acceptedFixture.sha256);
  const payload = await readFile(
    path.join(destination, "dist", "extension.js"),
  );
  assert.equal(inspection.extensionPayloadSha256, sha256(payload));
});

test("all Match directives are refused before ssh -G", () => {
  assert.throws(
    () =>
      assertControlledSshConfigText(
        'Host one-verilog-m6-local\n  Match host * exec "touch marker"\n  HostName 127.0.0.1\n',
      ),
    /Unsafe executable or included SSH configuration/u,
  );
  for (const unsafe of [
    "Include another-config\n",
    'LocalCommand "echo unsafe"\n',
    'KnownHostsCommand "echo unsafe"\n',
    'RemoteCommand "echo unsafe"\n',
    'ProxyCommand "echo unsafe"\n',
    "PKCS11Provider C:\\outside.dll\n",
    "SecurityKeyProvider C:\\outside.dll\n",
  ]) {
    assert.throws(
      () => assertControlledSshConfigText(unsafe),
      /Unsafe executable or included SSH configuration/u,
    );
  }
  assert.doesNotThrow(() =>
    assertControlledSshConfigText(
      "Host one-verilog-m6-local\n  HostName 127.0.0.1\n  Port 52222\n  PermitLocalCommand no\n",
    )
  );
});

test("Windows ssh -G accepts the controlled no-command overrides", async (t) => {
  if (process.platform !== "win32") {
    t.skip("Windows OpenSSH CLI is unavailable on this platform.");
    return;
  }
  const sshExecutable = "C:\\Windows\\System32\\OpenSSH\\ssh.exe";
  try {
    await access(sshExecutable);
  } catch {
    t.skip("Windows OpenSSH CLI is unavailable.");
    return;
  }
  const root = await mkdtemp(
    path.join(tmpdir(), "one-verilog-ssh-g-options-"),
  );
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  const keyPath = path.join(root, "identity");
  const knownHostsPath = path.join(root, "known_hosts");
  const configPath = path.join(root, "ssh_config");
  await Promise.all([
    writeFile(keyPath, ""),
    writeFile(knownHostsPath, ""),
  ]);
  await writeFile(
    configPath,
    [
      "Host one-verilog-m6-local",
      "  HostName 127.0.0.1",
      "  Port 52222",
      `  IdentityFile ${keyPath}`,
      `  UserKnownHostsFile ${knownHostsPath}`,
      "  BatchMode yes",
      "  StrictHostKeyChecking true",
      "",
    ].join("\n"),
  );
  const result = await command(sshExecutable, [
    "-o",
    "BatchMode=yes",
    "-o",
    "ClearAllForwardings=yes",
    "-o",
    "PermitLocalCommand=no",
    "-o",
    "ProxyCommand=none",
    "-o",
    "ProxyJump=none",
    "-o",
    "KnownHostsCommand=none",
    "-o",
    "RemoteCommand=none",
    "-F",
    configPath,
    "-G",
    "one-verilog-m6-local",
  ]);
  assert.equal(result.code, 0);
  assert.match(result.stdout, /^hostname 127\.0\.0\.1$/mu);
  assert.match(result.stdout, /^port 52222$/mu);
  assert.match(result.stdout, /^permitlocalcommand no$/mu);
  assert.match(result.stdout, /^stricthostkeychecking true$/mu);
});

test("stage snapshot refuses settings changed after inspection", async (t) => {
  const root = await mkdtemp(
    path.join(tmpdir(), "one-verilog-ssh-profile-snapshot-"),
  );
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  const profileRoot = path.join(root, "profile");
  await mkdir(profileRoot);
  const settingsPath = path.join(
    profileRoot,
    "user-data",
    "User",
    "settings.json",
  );
  const configPath = path.join(profileRoot, "ssh_config");
  const settingsBefore = Buffer.from('{"host":"one"}\n');
  const configText = "Host one\n  HostName 127.0.0.1\n";
  await mkdir(path.dirname(settingsPath), { recursive: true });
  await writeFile(settingsPath, settingsBefore);
  await writeFile(configPath, configText);
  const inspection = {
    profileRoot,
    profileSettingsPath: settingsPath,
    settingsBefore,
    configFileSha256: sha256(Buffer.from(configText)),
    connection: { configFile: configPath },
  };
  await assertSshInspectionStillCurrent(inspection);
  await writeFile(settingsPath, '{"host":"two"}\n');
  await assert.rejects(
    assertSshInspectionStillCurrent(inspection),
    /changed after inspection/u,
  );
  await writeFile(settingsPath, settingsBefore);
  await writeFile(configPath, "Host changed\n  HostName 127.0.0.1\n");
  await assert.rejects(
    assertSshInspectionStillCurrent(inspection),
    /changed after inspection/u,
  );
});

test("pre-launch recheck rejects staged settings or config changes", async (t) => {
  const root = await mkdtemp(
    path.join(tmpdir(), "one-verilog-ssh-prelaunch-"),
  );
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  const profileRoot = path.join(root, "profile");
  const runDirectory = path.join(root, "run");
  await Promise.all([
    mkdir(path.join(profileRoot, "user-data", "User"), { recursive: true }),
    mkdir(runDirectory),
  ]);
  const settingsPath = path.join(
    profileRoot,
    "user-data",
    "User",
    "settings.json",
  );
  const configPath = path.join(profileRoot, "ssh_config");
  const staged = Buffer.from('{"staged":true}\n');
  const safeConfig = [
    "Host one-verilog-m6-local",
    "  HostName 127.0.0.1",
    "  Port 52222",
    "",
  ].join("\n");
  await Promise.all([
    writeFile(settingsPath, staged),
    writeFile(configPath, safeConfig),
  ]);
  const lock = await acquireSshProfileLock(profileRoot, {
    runDirectory,
    runId: "prelaunch-run",
    runToken: "prelaunch-token",
  });
  const context = {
    runDirectory,
    runToken: "prelaunch-token",
    profileRoot,
    profileSettingsPath: settingsPath,
    settingsBackupPath: path.join(runDirectory, "backup.json"),
    settingsBefore: Buffer.from('{"before":true}\n'),
    settingsStagedSha256: sha256(staged),
    profileLockPath: lock.path,
    profileLockToken: lock.token,
    configFileSha256: sha256(Buffer.from(safeConfig)),
    connection: { configFile: configPath },
  };
  await assertSshStagedStateCurrent(context);
  await writeFile(configPath, "PKCS11Provider C:\\outside.dll\n");
  await assert.rejects(
    assertSshStagedStateCurrent(context),
    /Unsafe executable or included SSH configuration/u,
  );
  await writeFile(configPath, safeConfig);
  await writeFile(settingsPath, '{"staged":false}\n');
  await assert.rejects(
    assertSshStagedStateCurrent(context),
    /changed before launch/u,
  );
});

test("SSH restore waits for process stop and retains recovery material", async (t) => {
  const root = await mkdtemp(
    path.join(tmpdir(), "one-verilog-ssh-restore-order-"),
  );
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  const profileRoot = path.join(root, "profile");
  const runDirectory = path.join(root, "run");
  await Promise.all([
    mkdir(profileRoot),
    mkdir(runDirectory),
  ]);
  const settingsPath = path.join(
    profileRoot,
    "user-data",
    "User",
    "settings.json",
  );
  const settingsBackupPath = path.join(
    runDirectory,
    "ssh-profile-settings.before.json",
  );
  const before = Buffer.from('{"original":true}\n');
  const staged = Buffer.from('{"original":true,"staged":true}\n');
  await mkdir(path.dirname(settingsPath), { recursive: true });
  await writeFile(settingsPath, staged);
  await writeFile(settingsBackupPath, before);
  const runId = "run-order";
  const runToken = "run-token";
  const profileLock = await acquireSshProfileLock(profileRoot, {
    runDirectory,
    runId,
    runToken,
  });
  await assert.rejects(
    acquireSshProfileLock(profileRoot, {
      runDirectory,
      runId: "second-run",
      runToken: "second-token",
    }),
    /lock is already held/u,
  );
  const lockBytesBeforeWrongToken = await readFile(profileLock.path);
  const wrongTokenRelease = await releaseSshProfileLock({
    profileLockPath: profileLock.path,
    profileLockToken: "wrong-token",
  });
  assert.equal(wrongTokenRelease.released, false);
  assert.deepEqual(await readFile(profileLock.path), lockBytesBeforeWrongToken);
  const settingsStagedSha256 = sha256(staged);
  await writeFile(
    path.join(runDirectory, sshRunMetadataFile),
    `${JSON.stringify({
      protocolVersion: 1,
      mode: "ssh-remote",
      runId,
      runToken,
      profileRoot,
      profileSettingsPath: settingsPath,
      settingsBackupPath,
      settingsStagedSha256,
      profileLockPath: profileLock.path,
      profileLockToken: profileLock.token,
      workspace: null,
    }, null, 2)}\n`,
  );
  const context = {
    runDirectory,
    runToken,
    profileRoot,
    profileSettingsPath: settingsPath,
    settingsBackupPath,
    settingsBefore: before,
    settingsStagedSha256,
    profileLockPath: profileLock.path,
    profileLockToken: profileLock.token,
  };
  const result = {
    passed: true,
    cleanup: { passed: true, failures: [] },
    artifacts: {},
  };
  const options = {
    distribution: "unused",
    repositoryRoot: path.join(root, "repository"),
    runOwnership: {
      protocolVersion: 1,
      token: runToken,
      runId,
      ownerPid: process.pid,
      repositoryRoot: path.join(root, "repository"),
      createdAt: new Date().toISOString(),
    },
    keepRunDirectory: true,
    processesStopped: false,
  };
  await finalizeSshHostContext(context, options, result);
  assert.equal(result.profileSettingsRestored, false);
  assert.deepEqual(await readFile(settingsPath), staged);
  await access(profileLock.path);
  await access(settingsBackupPath);

  await finalizeSshHostContext(
    context,
    { ...options, processesStopped: true },
    result,
  );
  assert.equal(result.profileSettingsRestored, true);
  assert.equal(result.profileLockReleased, true);
  assert.deepEqual(await readFile(settingsPath), before);
  await assert.rejects(lstat(profileLock.path), { code: "ENOENT" });
  await access(settingsBackupPath);
  await access(runDirectory);
});

test("WSL recovery refuses an SSH run and preserves its metadata", async (t) => {
  const repositoryRoot = await mkdtemp(
    path.join(tmpdir(), "one-verilog-ssh-recovery-"),
  );
  t.after(async () => {
    await rm(repositoryRoot, { recursive: true, force: true });
  });
  const runId = "ssh-run";
  const runDirectory = path.join(
    repositoryRoot,
    ".research",
    "wsl-host-runs",
    runId,
  );
  await mkdir(runDirectory, { recursive: true });
  const metadataPath = path.join(runDirectory, sshRunMetadataFile);
  const profileRoot = path.join(repositoryRoot, ".research", "profile");
  const settingsPath = path.join(
    profileRoot,
    "user-data",
    "User",
    "settings.json",
  );
  const settingsBackupPath = path.join(
    runDirectory,
    "ssh-profile-settings.before.json",
  );
  await writeFile(
    metadataPath,
    `${JSON.stringify({
      protocolVersion: 1,
      mode: "ssh-remote",
      runToken: "token",
      profileRoot,
      profileSettingsPath: settingsPath,
      settingsBackupPath,
      workspace: {
        workspaceRunRoot: "/tmp/one-verilog-m6-rootless-ssh-fixture/run",
      },
    }, null, 2)}\n`,
  );
  const report = await inspectSshRecoveryRun(runId, repositoryRoot);
  assert.equal(report?.state, "unsupported");
  assert.equal(report?.passed, false);
  assert.equal(report?.runDirectory, runDirectory);
  await access(metadataPath);
});

test("SSH recovery rejects a linked run root", async (t) => {
  const repositoryRoot = await mkdtemp(
    path.join(tmpdir(), "one-verilog-ssh-linked-recovery-"),
  );
  t.after(async () => {
    await rm(repositoryRoot, { recursive: true, force: true });
  });
  const runRoot = path.join(
    repositoryRoot,
    ".research",
    "wsl-host-runs",
  );
  const outsideRun = path.join(repositoryRoot, "outside-run");
  await Promise.all([
    mkdir(runRoot, { recursive: true }),
    mkdir(outsideRun),
  ]);
  const linkedRun = path.join(runRoot, "linked-run");
  await symlink(
    outsideRun,
    linkedRun,
    process.platform === "win32" ? "junction" : "dir",
  );
  await assert.rejects(
    inspectSshRecoveryRun("linked-run", repositoryRoot),
    /canonical direct child/u,
  );
});

test("SSH profile inspection rejects a linked profile escaping .research", async (t) => {
  const repositoryRoot = await mkdtemp(
    path.join(tmpdir(), "one-verilog-ssh-linked-profile-"),
  );
  t.after(async () => {
    await rm(repositoryRoot, { recursive: true, force: true });
  });
  const researchRoot = path.join(repositoryRoot, ".research");
  const outsideProfile = path.join(repositoryRoot, "outside-profile");
  await Promise.all([
    mkdir(researchRoot),
    mkdir(outsideProfile),
  ]);
  const linkedProfile = path.join(researchRoot, "profile");
  await symlink(
    outsideProfile,
    linkedProfile,
    process.platform === "win32" ? "junction" : "dir",
  );
  await assert.rejects(
    inspectSshHostContext({
      profileRoot: linkedProfile,
      hostAlias: "one-verilog-m6-local",
      expectedPort: 52222,
      repositoryRoot,
      codeExecutable: process.execPath,
      distribution: "unused",
    }),
    /below repository \.research/u,
  );
});

test("configured SSH lab paths reject normalization escapes", () => {
  assert.equal(
    assertOwnedSshLabPath(
      "/tmp/one-verilog-m6-rootless-ssh-fixture",
      "server root",
    ),
    "/tmp/one-verilog-m6-rootless-ssh-fixture",
  );
  for (const unsafe of [
    "/tmp/one-verilog-m6-rootless-ssh-fixture/../escape",
    "/tmp/one-verilog-m6-rootless-ssh-fixture/",
    "/tmp/not-an-owned-lab",
  ]) {
    assert.throws(
      () => assertOwnedSshLabPath(unsafe, "server root"),
      /normalized owned SSH lab path/u,
    );
  }
});

test("SSH run directory is removed only after profile restoration", async (t) => {
  const repositoryRoot = await mkdtemp(
    path.join(tmpdir(), "one-verilog-ssh-run-removal-"),
  );
  t.after(async () => {
    await rm(repositoryRoot, { recursive: true, force: true });
  });
  const runRoot = path.join(
    repositoryRoot,
    ".research",
    "wsl-host-runs",
  );
  const runId = "run-removal";
  const { runDirectory, ownership } = await createOwnedRunDirectory(
    runRoot,
    runId,
    repositoryRoot,
  );
  const profileRoot = path.join(repositoryRoot, ".research", "profile");
  await mkdir(profileRoot);
  const settingsPath = path.join(
    profileRoot,
    "user-data",
    "User",
    "settings.json",
  );
  const backupPath = path.join(
    runDirectory,
    "ssh-profile-settings.before.json",
  );
  const before = Buffer.from('{"before":true}\n');
  const staged = Buffer.from('{"staged":true}\n');
  await mkdir(path.dirname(settingsPath), { recursive: true });
  await writeFile(settingsPath, staged);
  await writeFile(backupPath, before);
  const lock = await acquireSshProfileLock(profileRoot, {
    runDirectory,
    runId,
    runToken: ownership.token,
  });
  const stagedSha256 = sha256(staged);
  await writeFile(
    path.join(runDirectory, sshRunMetadataFile),
    `${JSON.stringify({
      protocolVersion: 1,
      mode: "ssh-remote",
      runId,
      runToken: ownership.token,
      profileRoot,
      profileSettingsPath: settingsPath,
      settingsBackupPath: backupPath,
      settingsStagedSha256: stagedSha256,
      profileLockPath: lock.path,
      profileLockToken: lock.token,
      workspace: null,
    }, null, 2)}\n`,
  );
  const result = {
    passed: true,
    cleanup: { passed: true, failures: [] },
    artifacts: {},
  };
  await finalizeSshHostContext({
    runDirectory,
    runToken: ownership.token,
    profileRoot,
    profileSettingsPath: settingsPath,
    settingsBackupPath: backupPath,
    settingsBefore: before,
    settingsStagedSha256: stagedSha256,
    profileLockPath: lock.path,
    profileLockToken: lock.token,
  }, {
    distribution: "unused",
    repositoryRoot,
    runOwnership: ownership,
    keepRunDirectory: false,
    processesStopped: true,
  }, result);
  assert.equal(result.profileSettingsRestored, true);
  assert.deepEqual(await readFile(settingsPath), before);
  await assert.rejects(lstat(runDirectory), { code: "ENOENT" });
});

test("SSH process-stop predicate requires complete terminal evidence", () => {
  const completeCleanup = {
    windowsTermination: { signals: [] },
    windowsNaturalOwned: [],
    windowsFinal: [],
    windowsResidualOwned: [],
    remotePostWindowsTermination: { signals: [] },
    remotePostWindowsFinal: { owned: [], relevant: [] },
    residualOwned: [],
    unclaimedOwned: [],
    residualUnknown: [],
    activeProfileProcesses: [],
  };
  const completeResult = {
    cleanup: { passed: true, failures: [] },
    processes: { cleanup: completeCleanup },
  };
  assert.equal(sshRunProcessesStopped(completeResult, true), true);
  assert.equal(sshRunProcessesStopped({}, false), false);
  assert.equal(
    sshRunProcessesStopped({
      processes: { cleanup: { activeProfileProcesses: [] } },
    }, false),
    true,
  );
  assert.equal(
    sshRunProcessesStopped({
      processes: {
        cleanup: {
          activeProfileProcesses: [
            { pid: 3, startedAt: "2026-11-01T00:00:00.000Z" },
          ],
        },
      },
    }, false),
    false,
  );
  assert.equal(
    sshRunProcessesStopped({
      cleanup: { passed: true, failures: [] },
      processes: { cleanup: {} },
    }, true),
    false,
  );
  assert.equal(
    sshRunProcessesStopped({
      cleanup: { passed: false, failures: ["remote collection failed"] },
      processes: { cleanup: completeCleanup },
    }, true),
    false,
  );
  assert.equal(
    sshRunProcessesStopped({
      cleanup: { passed: false, failures: ["unclaimed process"] },
      processes: {
        cleanup: {
          ...completeCleanup,
          unclaimedOwned: [{ pid: 9, startedAt: "2026-11-01T00:00:00.000Z" }],
        },
      },
    }, true),
    false,
  );
  const { unclaimedOwned: _unclaimedOwned, ...withoutUnclaimed } =
    completeCleanup;
  assert.equal(
    sshRunProcessesStopped({
      cleanup: { passed: true, failures: [] },
      processes: { cleanup: withoutUnclaimed },
    }, true),
    false,
  );
  assert.equal(
    sshRunProcessesStopped({
      cleanup: { passed: true, failures: [] },
      processes: {
        cleanup: {
          ...completeCleanup,
          activeProfileCheckError: "process query failed",
        },
      },
    }, true),
    false,
  );
});

test("no-launch finalization records the fresh profile query explicitly", async (t) => {
  const repositoryRoot = await mkdtemp(
    path.join(tmpdir(), "one-verilog-ssh-no-launch-"),
  );
  t.after(async () => {
    await rm(repositoryRoot, { recursive: true, force: true });
  });
  const runRoot = path.join(
    repositoryRoot,
    ".research",
    "wsl-host-runs",
  );
  const runId = "no-launch-run";
  const { runDirectory, ownership } = await createOwnedRunDirectory(
    runRoot,
    runId,
    repositoryRoot,
  );
  const profileRoot = path.join(repositoryRoot, ".research", "profile");
  const localUserDataDirectory = path.join(profileRoot, "user-data");
  await mkdir(path.join(localUserDataDirectory, "User"), {
    recursive: true,
  });
  const result = {
    passed: true,
    cleanup: { passed: true, failures: [] },
    artifacts: { runDirectory },
    processes: {
      before: { remoteRelevant: [], remoteOwned: [], windows: [] },
      after: undefined,
      cleanup: undefined,
    },
  };
  await finalizeRunCleanup({
    repositoryRoot,
    distribution: undefined,
    remoteExtensionsDir: undefined,
    globalExtensionsBefore: undefined,
    productDirectoriesBefore: [],
    harnessDirectoriesBefore: [],
    productId: "chale.one-verilog",
    harnessId: "chale.one-verilog-wsl-host",
    runDirectory,
    runDirectoryWsl: undefined,
    runOwnership: ownership,
    runToken: ownership.token,
    runCreatedAtMs: Date.parse(ownership.createdAt),
    extensionRootWsl: undefined,
    serverDataRootWsl: undefined,
    remoteProcessesBefore: undefined,
    windowsProcessesBefore: undefined,
    claimedRemoteProcesses: new Map(),
    launchAttempted: false,
    keepRunDirectory: true,
  }, result);
  assert.equal(sshRunProcessesStopped(result, false), false);
  recordSshActiveProfileProcesses(
    result,
    [],
    localUserDataDirectory,
  );
  assert.deepEqual(
    result.processes.cleanup.activeProfileProcesses,
    [],
  );
  assert.equal(sshRunProcessesStopped(result, false), true);
  recordSshActiveProfileProcesses(result, [{
    pid: 17,
    parentPid: 1,
    startedAt: "2026-11-01T00:00:00.000Z",
    executable: "C:\\Program Files\\Microsoft VS Code\\Code.exe",
    commandLine:
      `"C:\\Program Files\\Microsoft VS Code\\Code.exe" "--user-data-dir=${localUserDataDirectory}"`,
  }], localUserDataDirectory);
  assert.equal(sshRunProcessesStopped(result, false), false);
  recordSshActiveProfileProcessError(result, new Error("query not permitted"));
  assert.equal(result.processes.cleanup.activeProfileProcesses, undefined);
  assert.equal(sshRunProcessesStopped(result, false), false);
});

test("cleanup rejects a profile ancestor replaced by an owned junction", async (t) => {
  const root = await mkdtemp(
    path.join(tmpdir(), "one-verilog-ssh-cleanup-junction-"),
  );
  const profileRoot = path.join(root, "profile");
  const movedProfileRoot = path.join(root, "profile-original");
  const externalProfileRoot = path.join(root, "external-profile");
  const runDirectory = path.join(root, "run");
  t.after(async () => {
    try {
      await unlink(profileRoot);
    } catch {
      // The junction is present only after the fixture reaches its swap step.
    }
    await rm(root, { recursive: true, force: true });
  });
  await Promise.all([
    mkdir(profileRoot),
    mkdir(externalProfileRoot),
    mkdir(runDirectory),
  ]);
  const settingsPath = path.join(
    profileRoot,
    "user-data",
    "User",
    "settings.json",
  );
  const externalSettingsPath = path.join(
    externalProfileRoot,
    "user-data",
    "User",
    "settings.json",
  );
  const settingsBackupPath = path.join(
    runDirectory,
    "ssh-profile-settings.before.json",
  );
  const before = Buffer.from('{"original":true}\n');
  const staged = Buffer.from('{"original":true,"staged":true}\n');
  await Promise.all([
    mkdir(path.dirname(settingsPath), { recursive: true }),
    mkdir(path.dirname(externalSettingsPath), { recursive: true }),
  ]);
  await writeFile(settingsPath, staged);
  await writeFile(externalSettingsPath, staged);
  await writeFile(settingsBackupPath, before);
  const runId = "junction-run";
  const runToken = "junction-token";
  const profileLock = await acquireSshProfileLock(profileRoot, {
    runDirectory,
    runId,
    runToken,
  });
  const lockBytes = await readFile(profileLock.path);
  const externalLockPath = path.join(
    externalProfileRoot,
    path.basename(profileLock.path),
  );
  await writeFile(externalLockPath, lockBytes);
  const settingsStagedSha256 = sha256(staged);
  await writeFile(
    path.join(runDirectory, sshRunMetadataFile),
    `${JSON.stringify({
      protocolVersion: 1,
      mode: "ssh-remote",
      runId,
      runToken,
      profileRoot,
      profileSettingsPath: settingsPath,
      settingsBackupPath,
      settingsStagedSha256,
      profileLockPath: profileLock.path,
      profileLockToken: profileLock.token,
      workspace: null,
    }, null, 2)}\n`,
  );
  await rename(profileRoot, movedProfileRoot);
  await symlink(
    externalProfileRoot,
    profileRoot,
    process.platform === "win32" ? "junction" : "dir",
  );
  const cleanup = await cleanupSshHostContext({
    runDirectory,
    runToken,
    profileRoot,
    profileSettingsPath: settingsPath,
    settingsBackupPath,
    settingsBefore: before,
    settingsStagedSha256,
    profileLockPath: profileLock.path,
    profileLockToken: profileLock.token,
  }, { distribution: "unused" });
  assert.equal(cleanup.passed, false);
  assert.equal(cleanup.settingsRestored, false);
  assert.equal(cleanup.lockReleased, false);
  assert.deepEqual(await readFile(externalSettingsPath), staged);
  await access(externalLockPath);
});
