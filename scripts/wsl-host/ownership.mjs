import { randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";

import {
  command,
  changedSnapshotEntries,
  extensionEntriesForId,
  runWsl,
  snapshotRemoteExtensionDirectory,
} from "./host-context.mjs";

export const runOwnershipFile = ".one-verilog-wsl-run.json";

/**
 * @typedef {{
 *   pid: number,
 *   parentPid: number,
 *   startedAt: string,
 *   commandLine: string,
 *   ownership?: string,
 *   dedicatedRunServer?: boolean
 * }} RemoteProcess
 */

/**
 * @typedef {{
 *   pid: number,
 *   parentPid: number,
 *   startedAt: string,
 *   executable: string,
 *   commandLine: string,
 *   ownership?: string
 * }} WindowsProcess
 */

/**
 * @typedef {{
 *   protocolVersion: number,
 *   token: string,
 *   runId: string,
 *   ownerPid: number,
 *   repositoryRoot: string,
 *   createdAt: string
 * }} RunOwnership
 */

/**
 * @typedef {{
 *   repositoryRoot: string,
 *   distribution?: string,
 *   remoteExtensionsDir?: string,
 *   globalExtensionsBefore?: {exists: boolean, directory: string, entries: unknown[]},
 *   productDirectoriesBefore: string[],
 *   harnessDirectoriesBefore: string[],
 *   productId: string,
 *   harnessId: string,
 *   runDirectory?: string,
 *   runDirectoryWsl?: string,
 *   runOwnership?: RunOwnership,
 *   runToken?: string,
 *   runCreatedAtMs?: number,
 *   extensionRootWsl?: string,
 *   serverDataRootWsl?: string,
 *   remoteProcessesBefore?: {relevant: RemoteProcess[], owned: RemoteProcess[]},
 *   windowsProcessesBefore?: WindowsProcess[],
 *   claimedRemoteProcesses: Map<string, RemoteProcess>,
 *   launchAttempted: boolean,
 *   keepRunDirectory: boolean
 * }} CleanupContext
 */

/** @param {number} milliseconds */
export function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/** @param {{pid: number, startedAt: string}} left @param {{pid: number, startedAt: string}} right */
export function sameProcessIdentity(left, right) {
  return left.pid === right.pid
    && left.startedAt === right.startedAt;
}

/** @param {{pid: number, startedAt: string}} processInfo */
export function processIdentityKey(processInfo) {
  return `${String(processInfo.pid)}\0${processInfo.startedAt}`;
}

/** @param {Map<string, RemoteProcess>} claims @param {readonly RemoteProcess[]} processes */
export function recordProcessClaims(claims, processes) {
  for (const processInfo of processes) {
    claims.set(processIdentityKey(processInfo), processInfo);
  }
}

/**
 * @param {string} runRoot
 * @param {string} runId
 * @param {string} repositoryRoot
 */
export async function createOwnedRunDirectory(
  runRoot,
  runId,
  repositoryRoot,
) {
  await mkdir(runRoot, { recursive: true, mode: 0o755 });
  const runDirectory = path.join(runRoot, runId);
  await mkdir(runDirectory, { mode: 0o700 });
  /** @type {RunOwnership} */
  const ownership = {
    protocolVersion: 1,
    token: randomUUID(),
    runId,
    ownerPid: process.pid,
    repositoryRoot,
    createdAt: new Date().toISOString(),
  };
  await writeFile(
    path.join(runDirectory, runOwnershipFile),
    `${JSON.stringify(ownership, null, 2)}\n`,
    { encoding: "utf8", flag: "wx", mode: 0o600 },
  );
  return { runDirectory, ownership };
}

/**
 * @param {string} runRoot
 * @param {string} runDirectory
 * @param {RunOwnership} ownership
 * @param {string} repositoryRoot
 */
export async function verifyRunDirectoryOwnership(
  runRoot,
  runDirectory,
  ownership,
  repositoryRoot,
) {
  const resolvedRoot = await realpath(runRoot);
  const resolvedRun = await realpath(runDirectory);
  if (path.dirname(resolvedRun) !== resolvedRoot) return false;
  const directoryStats = await lstat(resolvedRun);
  if (!directoryStats.isDirectory() || directoryStats.isSymbolicLink()) {
    return false;
  }
  const markerPath = path.join(resolvedRun, runOwnershipFile);
  const markerStats = await lstat(markerPath);
  if (!markerStats.isFile() || markerStats.isSymbolicLink()) return false;
  const marker = JSON.parse(await readFile(markerPath, "utf8"));
  return marker.protocolVersion === 1
    && marker.token === ownership.token
    && marker.runId === ownership.runId
    && marker.ownerPid === ownership.ownerPid
    && path.resolve(marker.repositoryRoot) === path.resolve(repositoryRoot);
}

/** @param {string} commandLine */
function relevantRemoteProcess(commandLine) {
  return /wslServer\.sh|(?:^|\/)code-server(?:\s|$)|server-main\.js|bootstrap-fork.*--type=(?:extensionHost|agentHost)|verible-verilog-ls|vhdl_ls/.test(
    commandLine,
  );
}

/**
 * Tokenizes the already-captured process argv without invoking a shell.
 *
 * @param {string} commandLine
 */
function processArguments(commandLine) {
  /** @type {string[]} */
  const argumentsList = [];
  let current = "";
  let quote = "";
  let tokenStarted = false;
  for (let index = 0; index < commandLine.length; index += 1) {
    const character = commandLine[index];
    if (character === "\\" && quote !== "'") {
      const next = commandLine[index + 1];
      if (next !== undefined) {
        current += next;
        tokenStarted = true;
        index += 1;
      }
      continue;
    }
    if (
      (character === "'" || character === "\"")
      && (quote === "" || quote === character)
    ) {
      quote = quote === "" ? character : "";
      tokenStarted = true;
      continue;
    }
    if (character === " " && quote === "") {
      if (tokenStarted) {
        argumentsList.push(current);
        current = "";
        tokenStarted = false;
      }
      continue;
    }
    current += character;
    tokenStarted = true;
  }
  if (tokenStarted) argumentsList.push(current);
  return argumentsList;
}

/**
 * @param {RegExp} pattern
 * @param {string} value
 */
function matchesPath(pattern, value) {
  const match = pattern.exec(value);
  return match === null ? undefined : match;
}

/**
 * @param {readonly string[]} argumentsList
 * @param {string} option
 * @param {string} expectedValue
 */
function hasOnlyExactOptionValues(argumentsList, option, expectedValue) {
  let found = false;
  for (let index = 0; index < argumentsList.length; index += 1) {
    const argument = argumentsList[index];
    if (argument === option) {
      found = true;
      if (argumentsList[index + 1] !== expectedValue) return false;
      index += 1;
      continue;
    }
    const prefix = `${option}=`;
    if (argument.startsWith(prefix)) {
      found = true;
      if (argument.slice(prefix.length) !== expectedValue) return false;
    }
  }
  return found;
}

/**
 * Allows either the original explicit WSL server-data/extension pair or the
 * Remote-SSH default where extensions live at serverDataRoot/extensions.
 *
 * @param {string} commandLine
 * @param {string | undefined} serverDataRoot
 * @param {string | undefined} extensionRoot
 */
export function isDedicatedRunServer(
  commandLine,
  serverDataRoot,
  extensionRoot,
) {
  if (
    serverDataRoot === undefined
    || extensionRoot === undefined
    || !/server-main\.js|(?:^|\/)code-server(?:\s|$)/.test(commandLine)
  ) {
    return false;
  }
  const serverData = path.posix.normalize(serverDataRoot);
  const extensions = path.posix.normalize(extensionRoot);
  const defaultSshExtensions = path.posix.join(serverData, "extensions");
  if (extensions !== defaultSshExtensions) {
    if (
      commandLine.includes(serverData)
      && commandLine.includes(extensions)
    ) {
      return true;
    }
    return false;
  }
  const argumentsList = processArguments(commandLine);
  if (
    !argumentsList.includes("--start-server")
    || !hasOnlyExactOptionValues(
      argumentsList,
      "--server-data-dir",
      serverData,
    )
  ) {
    return false;
  }
  for (let index = 0; index < argumentsList.length; index += 1) {
    if (argumentsList[index] === "--extensions-dir") {
      if (argumentsList[index + 1] !== extensions) return false;
      index += 1;
    } else if (argumentsList[index].startsWith("--extensions-dir=")) {
      if (
        argumentsList[index].slice("--extensions-dir=".length)
        !== extensions
      ) {
        return false;
      }
    }
  }
  const escapedRoot = serverData.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const codeServerPattern = new RegExp(
    `^(?:/bin/)?sh ${escapedRoot}/bin/[0-9a-f]{40}/bin/code-server$`,
    "u",
  );
  if (
    matchesPath(
      codeServerPattern,
      `${argumentsList[0]} ${argumentsList[1]}`,
    ) !== undefined
  ) {
    return true;
  }
  const nodeMatch = matchesPath(
    new RegExp(`^${escapedRoot}/bin/([0-9a-f]{40})/node$`, "u"),
    argumentsList[0] ?? "",
  );
  const serverMatch = matchesPath(
    new RegExp(
      `^${escapedRoot}/bin/([0-9a-f]{40})/out/server-main\\.js$`,
      "u",
    ),
    argumentsList[1] ?? "",
  );
  return nodeMatch !== undefined
    && serverMatch !== undefined
    && nodeMatch[1] === serverMatch[1];
}

/** @param {string} distribution */
async function readRemoteProcessTable(distribution) {
  const result = await runWsl(distribution, [
    "ps",
    "-ww",
    "-e",
    "-o",
    "pid=,ppid=,lstart=,args=",
  ], { timeoutMs: 30_000 });
  return result.stdout
    .split(/\r?\n/)
    .map((line) => {
      const match =
        /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(\d+)\s+(\S+)\s+(\d+)\s+(.*)$/.exec(
          line,
        );
      if (!match) return undefined;
      return {
        pid: Number(match[1]),
        parentPid: Number(match[2]),
        startedAt: `${match[3]} ${match[4]} ${match[5]} ${match[6]} ${match[7]}`,
        commandLine: match[8],
      };
    })
    .filter((entry) => entry !== undefined);
}

/** @param {string} distribution @param {string} runToken */
async function readRemoteRunTokenPids(distribution, runToken) {
  const script = [
    "needle=\"ONE_VERILOG_WSL_RUN_TOKEN=$ONE_VERILOG_OWNERSHIP_PROBE_TOKEN\"",
    "for env_path in /proc/[0-9]*/environ; do",
    "  [ -r \"$env_path\" ] || continue",
    "  if tr '\\0' '\\n' < \"$env_path\" 2>/dev/null | grep -Fqx \"$needle\"; then",
    "    pid=${env_path#/proc/}",
    "    printf '%s\\n' \"${pid%/environ}\"",
    "  fi",
    "done",
  ].join("\n");
  const result = await runWsl(distribution, ["sh", "-c", script], {
    allowFailure: true,
    env: {
      ...process.env,
      ONE_VERILOG_OWNERSHIP_PROBE_TOKEN: runToken,
      WSLENV: [
        (process.env.WSLENV ?? "").split(":")
          .filter(Boolean)
          .filter((entry) =>
            !entry.toUpperCase().startsWith(
              "ONE_VERILOG_OWNERSHIP_PROBE_TOKEN/",
            ))
          .join(":"),
        "ONE_VERILOG_OWNERSHIP_PROBE_TOKEN/u",
      ].filter(Boolean).join(":"),
    },
    timeoutMs: 30_000,
  });
  if (result.code !== 0) {
    throw new Error(
      `Unable to inspect WSL process ownership: ${result.stderr.trim()}`,
    );
  }
  return new Set(
    result.stdout
      .split(/\r?\n/)
      .map((value) => Number(value.trim()))
      .filter((pid) => Number.isSafeInteger(pid) && pid > 0),
  );
}

/**
 * @param {string} distribution
 * @param {string} runToken
 * @param {string} runDirectoryWsl
 * @param {string} [serverDataRootWsl]
 * @param {string} [extensionRootWsl]
 */
export async function snapshotRemoteRunProcesses(
  distribution,
  runToken,
  runDirectoryWsl,
  serverDataRootWsl,
  extensionRootWsl,
) {
  const [table, tokenPids] = await Promise.all([
    readRemoteProcessTable(distribution),
    readRemoteRunTokenPids(distribution, runToken),
  ]);
  const byPid = new Map(table.map((entry) => [entry.pid, entry]));
  const ownedPids = new Set(tokenPids);
  for (const entry of table) {
    if (entry.commandLine.includes(runDirectoryWsl)) {
      ownedPids.add(entry.pid);
    }
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const entry of table) {
      if (
        !ownedPids.has(entry.pid)
        && ownedPids.has(entry.parentPid)
        && byPid.has(entry.parentPid)
      ) {
        ownedPids.add(entry.pid);
        changed = true;
      }
    }
  }
  const annotate = (/** @type {RemoteProcess} */ entry) => ({
    ...entry,
    ownership: ownedPids.has(entry.pid)
      ? "run-token-or-path"
      : "unknown",
    dedicatedRunServer: isDedicatedRunServer(
      entry.commandLine,
      serverDataRootWsl,
      extensionRootWsl,
    ),
  });
  return {
    relevant: table
      .filter((entry) =>
        relevantRemoteProcess(entry.commandLine)
        || ownedPids.has(entry.pid))
      .map(annotate),
    owned: table.filter((entry) => ownedPids.has(entry.pid)).map(annotate),
  };
}

const windowsProcessQuery = [
  "$ErrorActionPreference = 'Stop'",
  "$items = Get-CimInstance Win32_Process | Where-Object { $_.Name -match '(?i)^(code|wsl|windowsterminal)(\\.exe)?$' } | ForEach-Object { $startedAt = if ($null -ne $_.CreationDate) { $_.CreationDate.ToUniversalTime().ToString('o') } else { '' }; [pscustomobject]@{ pid = [int]$_.ProcessId; parentPid = [int]$_.ParentProcessId; startedAt = $startedAt; executable = $_.ExecutablePath; commandLine = $_.CommandLine } }",
  "@($items) | ConvertTo-Json -Compress",
].join("; ");

export async function readWindowsProcesses() {
  const result = await command(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", windowsProcessQuery],
    { timeoutMs: 30_000 },
  );
  const text = result.stdout.trim();
  if (!text) return [];
  const parsed = JSON.parse(text);
  return (Array.isArray(parsed) ? parsed : [parsed])
    .filter((entry) =>
      Number.isSafeInteger(entry?.pid)
      && Number.isSafeInteger(entry?.parentPid)
      && typeof entry?.startedAt === "string")
    .map((entry) => ({
      pid: entry.pid,
      parentPid: entry.parentPid,
      startedAt: entry.startedAt,
      executable: entry.executable ?? "",
      commandLine: entry.commandLine ?? "",
    }));
}

/**
 * @param {readonly WindowsProcess[]} processes
 * @param {string} runDirectory
 * @param {number} runCreatedAtMs
 */
export function classifyWindowsRunProcesses(
  processes,
  runDirectory,
  runCreatedAtMs,
) {
  const normalizedRunDirectory = runDirectory.toLowerCase();
  const byPid = new Map(processes.map((entry) => [entry.pid, entry]));
  const ownedPids = new Set();
  for (const entry of processes) {
    const created = Date.parse(entry.startedAt);
    if (
      Number.isFinite(created)
      && created >= runCreatedAtMs - 2_000
      && entry.commandLine.toLowerCase().includes(normalizedRunDirectory)
    ) {
      ownedPids.add(entry.pid);
    }
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const entry of processes) {
      if (
        !ownedPids.has(entry.pid)
        && ownedPids.has(entry.parentPid)
        && byPid.has(entry.parentPid)
      ) {
        ownedPids.add(entry.pid);
        changed = true;
      }
    }
  }
  return processes
    .filter((entry) => ownedPids.has(entry.pid))
    .map((entry) => ({
      ...entry,
      ownership: "unique-run-path-or-descendant",
    }));
}

/** @param {RemoteProcess} processInfo @param {Map<string, RemoteProcess>} claims @param {RemoteProcess[]} baseline */
function remoteTargetIsEligible(processInfo, claims, baseline) {
  return processInfo.ownership === "run-token-or-path"
    && claims.has(processIdentityKey(processInfo))
    && !baseline.some((entry) => sameProcessIdentity(entry, processInfo));
}

/**
 * Plans signals from one fresh process snapshot. Callers must invoke this
 * again immediately before TERM and again before KILL.
 *
 * @param {{owned: RemoteProcess[]}} snapshot
 * @param {Map<string, RemoteProcess>} claims
 * @param {RemoteProcess[]} baseline
 * @param {readonly RemoteProcess[]} [requestedTargets]
 */
export function planRemoteSignalTargets(
  snapshot,
  claims,
  baseline,
  requestedTargets = snapshot.owned,
) {
  const rejectedSharedServers = snapshot.owned.filter((entry) =>
    /server-main\.js|(?:^|\/)code-server(?:\s|$)/.test(entry.commandLine)
    && entry.dedicatedRunServer !== true);
  const unclaimedOwned = snapshot.owned.filter((entry) =>
    !claims.has(processIdentityKey(entry)));
  const baselineConflicts = snapshot.owned.filter((entry) =>
    baseline.some((baselineProcess) =>
      sameProcessIdentity(baselineProcess, entry)));
  const requestedKeys = new Set(
    requestedTargets.map((entry) => processIdentityKey(entry)),
  );
  const targets = snapshot.owned.filter((entry) =>
    requestedKeys.has(processIdentityKey(entry))
    && remoteTargetIsEligible(entry, claims, baseline));
  const allowed =
    rejectedSharedServers.length === 0
    && unclaimedOwned.length === 0
    && baselineConflicts.length === 0;
  return {
    allowed,
    targets: allowed ? targets : [],
    rejectedSharedServers,
    unclaimedOwned,
    baselineConflicts,
  };
}

/**
 * @param {string} distribution
 * @param {string} runToken
 * @param {string} runDirectoryWsl
 * @param {string} serverDataRootWsl
 * @param {string} extensionRootWsl
 * @param {Set<string>} targetKeys
 * @param {number} timeoutMs
 */
async function waitForRemoteTargetsToExit(
  distribution,
  runToken,
  runDirectoryWsl,
  serverDataRootWsl,
  extensionRootWsl,
  targetKeys,
  timeoutMs,
) {
  const deadline = Date.now() + timeoutMs;
  let snapshot = await snapshotRemoteRunProcesses(
    distribution,
    runToken,
    runDirectoryWsl,
    serverDataRootWsl,
    extensionRootWsl,
  );
  const targetStillPresent = () => snapshot.relevant.some((entry) =>
    targetKeys.has(processIdentityKey(entry)));
  while (targetStillPresent() && Date.now() < deadline) {
    await delay(200);
    snapshot = await snapshotRemoteRunProcesses(
      distribution,
      runToken,
      runDirectoryWsl,
      serverDataRootWsl,
      extensionRootWsl,
    );
  }
  return snapshot;
}

/**
 * @param {string} distribution
 * @param {string} runToken
 * @param {string} runDirectoryWsl
 * @param {string} serverDataRootWsl
 * @param {string} extensionRootWsl
 * @param {Map<string, RemoteProcess>} claims
 * @param {RemoteProcess[]} baseline
 * @param {number} timeoutMs
 */
export async function terminateRemoteRunProcesses(
  distribution,
  runToken,
  runDirectoryWsl,
  serverDataRootWsl,
  extensionRootWsl,
  claims,
  baseline,
  timeoutMs,
) {
  const before = await snapshotRemoteRunProcesses(
    distribution,
    runToken,
    runDirectoryWsl,
    serverDataRootWsl,
    extensionRootWsl,
  );
  const initialPlan = planRemoteSignalTargets(before, claims, baseline);
  if (!initialPlan.allowed) {
    return {
      before,
      after: before,
      signals: [],
      rejectedSharedServerCandidates: initialPlan.rejectedSharedServers,
      rejectedUnclaimedProcesses: initialPlan.unclaimedOwned,
      rejectedBaselineProcesses: initialPlan.baselineConflicts,
    };
  }
  const signals = [];
  const initialTargets = initialPlan.targets;
  const initialTargetKeys = new Set(
    initialTargets.map((entry) => processIdentityKey(entry)),
  );
  if (initialTargets.length > 0) {
    const immediate = await snapshotRemoteRunProcesses(
      distribution,
      runToken,
      runDirectoryWsl,
      serverDataRootWsl,
      extensionRootWsl,
    );
    const immediatePlan = planRemoteSignalTargets(
      immediate,
      claims,
      baseline,
      initialTargets,
    );
    if (!immediatePlan.allowed) {
      return {
        before,
        after: immediate,
        signals: [],
        rejectedSharedServerCandidates:
          immediatePlan.rejectedSharedServers,
        rejectedUnclaimedProcesses: immediatePlan.unclaimedOwned,
        rejectedBaselineProcesses: immediatePlan.baselineConflicts,
      };
    }
    const verifiedTargets = immediatePlan.targets;
    if (verifiedTargets.length > 0) {
      const term = await runWsl(
        distribution,
        ["kill", "-TERM", ...verifiedTargets.map((entry) => String(entry.pid))],
        { allowFailure: true, timeoutMs: 10_000 },
      );
      signals.push({
        signal: "SIGTERM",
        targets: verifiedTargets,
        code: term.code,
        stderr: term.stderr.trim(),
      });
    }
  }
  const afterTerm = await waitForRemoteTargetsToExit(
    distribution,
    runToken,
    runDirectoryWsl,
    serverDataRootWsl,
    extensionRootWsl,
    initialTargetKeys,
    Math.min(timeoutMs, 5_000),
  );
  const afterTermTargets = afterTerm.relevant.filter((entry) =>
    initialTargetKeys.has(processIdentityKey(entry))
    && remoteTargetIsEligible(entry, claims, baseline));
  if (afterTermTargets.length > 0) {
    const immediate = await snapshotRemoteRunProcesses(
      distribution,
      runToken,
      runDirectoryWsl,
      serverDataRootWsl,
      extensionRootWsl,
    );
    const immediatePlan = planRemoteSignalTargets(
      immediate,
      claims,
      baseline,
      afterTermTargets,
    );
    if (!immediatePlan.allowed) {
      return {
        before,
        after: immediate,
        signals,
        rejectedSharedServerCandidates:
          immediatePlan.rejectedSharedServers,
        rejectedUnclaimedProcesses: immediatePlan.unclaimedOwned,
        rejectedBaselineProcesses: immediatePlan.baselineConflicts,
      };
    }
    const verifiedTargets = immediatePlan.targets;
    if (verifiedTargets.length > 0) {
      const kill = await runWsl(
        distribution,
        ["kill", "-KILL", ...verifiedTargets.map((entry) => String(entry.pid))],
        { allowFailure: true, timeoutMs: 10_000 },
      );
      signals.push({
        signal: "SIGKILL",
        targets: verifiedTargets,
        code: kill.code,
        stderr: kill.stderr.trim(),
      });
    }
  }
  const after = afterTermTargets.length > 0
    ? await waitForRemoteTargetsToExit(
      distribution,
      runToken,
      runDirectoryWsl,
      serverDataRootWsl,
      extensionRootWsl,
      initialTargetKeys,
      Math.min(timeoutMs, 5_000),
    )
    : afterTerm;
  return { before, after, signals };
}

/**
 * @param {string} runDirectory
 * @param {number} runCreatedAtMs
 * @param {number} timeoutMs
 */
async function waitForWindowsRunProcessesToExit(
  runDirectory,
  runCreatedAtMs,
  timeoutMs,
) {
  const deadline = Date.now() + timeoutMs;
  let processes = await readWindowsProcesses();
  let owned = classifyWindowsRunProcesses(
    processes,
    runDirectory,
    runCreatedAtMs,
  );
  while (owned.length > 0 && Date.now() < deadline) {
    await delay(200);
    processes = await readWindowsProcesses();
    owned = classifyWindowsRunProcesses(
      processes,
      runDirectory,
      runCreatedAtMs,
    );
  }
  return { processes, owned };
}

/**
 * @param {string} runDirectory
 * @param {number} runCreatedAtMs
 * @param {number} timeoutMs
 */
export async function terminateWindowsRunProcesses(
  runDirectory,
  runCreatedAtMs,
  timeoutMs,
) {
  const before = await readWindowsProcesses();
  const initialOwned = classifyWindowsRunProcesses(
    before,
    runDirectory,
    runCreatedAtMs,
  );
  const signals = [];
  const deadline = Date.now() + Math.min(timeoutMs, 10_000);
  while (Date.now() < deadline) {
    const current = await readWindowsProcesses();
    const owned = classifyWindowsRunProcesses(
      current,
      runDirectory,
      runCreatedAtMs,
    );
    if (owned.length === 0) break;
    for (const target of owned) {
      const verified = await readWindowsProcesses();
      const verifiedTarget = classifyWindowsRunProcesses(
        verified,
        runDirectory,
        runCreatedAtMs,
      ).find((candidate) =>
        candidate.pid === target.pid
        && candidate.startedAt === target.startedAt);
      if (!verifiedTarget) continue;
      const result = await command(
        "taskkill.exe",
        ["/F", "/PID", String(verifiedTarget.pid)],
        { allowFailure: true, timeoutMs: 10_000 },
      );
      signals.push({
        signal: "taskkill-force",
        target: verifiedTarget,
        code: result.code,
        stdout: result.stdout.trim(),
        stderr: result.stderr.trim(),
      });
    }
    await delay(250);
  }
  const after = await waitForWindowsRunProcessesToExit(
    runDirectory,
    runCreatedAtMs,
    Math.min(timeoutMs, 5_000),
  );
  return { before, initialOwned, after, signals };
}

/** @param {RemoteProcess[]} current @param {RemoteProcess[]} baseline */
export function newProcesses(current, baseline) {
  return current.filter((entry) =>
    !baseline.some((existing) => sameProcessIdentity(entry, existing)));
}

/** @param {RemoteProcess[]} baseline @param {RemoteProcess[]} current */
export function disappearedProcesses(baseline, current) {
  return baseline.filter((entry) =>
    !current.some((existing) => sameProcessIdentity(entry, existing)));
}

/**
 * Mutates the supplied result with unified cleanup evidence.
 *
 * @param {CleanupContext} context
 * @param {Record<string, any>} result
 */
export async function finalizeRunCleanup(context, result) {
  const cleanupFailures = [];
  const addCleanupFailure = (message) => {
    cleanupFailures.push(message);
  };
  result.cleanup = {
    attempted: context.runDirectory !== undefined,
    passed: false,
    status: context.runDirectory === undefined ? "not-required" : "running",
    failures: cleanupFailures,
    startedAt: new Date().toISOString(),
  };

  if (context.runDirectory) {
    result.processes = {
      ...result.processes,
      claimedRemoteAtLaunch: [...context.claimedRemoteProcesses.values()],
    };
    try {
      await writeFile(
        path.join(context.runDirectory, "process-claims.json"),
        `${JSON.stringify({
          protocolVersion: 1,
          runDirectory: context.runDirectory,
          runToken: context.runToken,
          claims: [...context.claimedRemoteProcesses.values()],
        }, null, 2)}\n`,
        "utf8",
      );
    } catch (error) {
      addCleanupFailure(
        `Unable to persist the frozen process claims: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (
      context.distribution
      && context.remoteExtensionsDir
      && context.globalExtensionsBefore
    ) {
      try {
        const globalExtensionsAfter = await snapshotRemoteExtensionDirectory(
          context.distribution,
          context.remoteExtensionsDir,
        );
        const productDirectoriesAfter = extensionEntriesForId(
          globalExtensionsAfter,
          context.productId,
        );
        const harnessDirectoriesAfter = extensionEntriesForId(
          globalExtensionsAfter,
          context.harnessId,
        );
        const unchangedByRunner =
          JSON.stringify(context.productDirectoriesBefore)
            === JSON.stringify(productDirectoriesAfter)
          && JSON.stringify(context.harnessDirectoriesBefore)
            === JSON.stringify(harnessDirectoriesAfter);
        result.globalExtensionRegistry = {
          ...result.globalExtensionRegistry,
          after: globalExtensionsAfter,
          productDirectoriesAfter,
          harnessDirectoriesAfter,
          unchangedByRunner,
          changedByOtherProcesses: changedSnapshotEntries(
            context.globalExtensionsBefore,
            globalExtensionsAfter,
          ),
        };
        if (!unchangedByRunner) {
          addCleanupFailure(
            "The global Remote-WSL product/harness extension entries changed during the isolated run.",
          );
        }
      } catch (error) {
        addCleanupFailure(
          `Unable to collect the post-run global extension snapshot: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    } else {
      addCleanupFailure("The post-run global extension snapshot is unavailable.");
    }

    if (
      context.launchAttempted
      && context.distribution
      && context.runToken
      && context.runDirectoryWsl
    ) {
      try {
        const natural = await snapshotRemoteRunProcesses(
          context.distribution,
          context.runToken,
          context.runDirectoryWsl,
          context.serverDataRootWsl,
          context.extensionRootWsl,
        );
        const naturalNew = newProcesses(
          natural.relevant,
          context.remoteProcessesBefore?.relevant ?? [],
        );
        const termination = await terminateRemoteRunProcesses(
          context.distribution,
          context.runToken,
          context.runDirectoryWsl,
          /** @type {string} */ (context.serverDataRootWsl),
          /** @type {string} */ (context.extensionRootWsl),
          context.claimedRemoteProcesses,
          context.remoteProcessesBefore?.relevant ?? [],
          10_000,
        );
        const final = await snapshotRemoteRunProcesses(
          context.distribution,
          context.runToken,
          context.runDirectoryWsl,
          context.serverDataRootWsl,
          context.extensionRootWsl,
        );
        result.processes = {
          ...result.processes,
          after: {
            remoteNatural: natural.relevant,
            remoteNew: naturalNew,
          },
          cleanup: {
            remoteNatural: natural,
            remoteTermination: termination,
            remoteFinal: final,
          },
        };
      } catch (error) {
        addCleanupFailure(
          `Unable to collect or terminate WSL run-owned processes: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    if (context.launchAttempted && context.runCreatedAtMs !== undefined) {
      try {
        const naturalProcesses = await readWindowsProcesses();
        const naturalOwned = classifyWindowsRunProcesses(
          naturalProcesses,
          context.runDirectory,
          context.runCreatedAtMs,
        );
        const termination = await terminateWindowsRunProcesses(
          context.runDirectory,
          context.runCreatedAtMs,
          10_000,
        );
        const finalProcesses = await readWindowsProcesses();
        const residualOwned = classifyWindowsRunProcesses(
          finalProcesses,
          context.runDirectory,
          context.runCreatedAtMs,
        );
        const baseline = context.windowsProcessesBefore ?? [];
        const newUnrelated = newProcesses(finalProcesses, baseline)
          .filter((entry) =>
            !residualOwned.some((owned) =>
              sameProcessIdentity(owned, entry)));
        const disappeared = disappearedProcesses(baseline, finalProcesses);
        const signalTargets = termination.signals.flatMap((signal) =>
          signal.target === undefined ? [] : [signal.target]);
        const signaledBaseline = baseline.filter((existing) =>
          signalTargets.some((target) =>
            sameProcessIdentity(existing, target)));
        result.processes = {
          ...result.processes,
          cleanup: {
            ...(result.processes?.cleanup ?? {}),
            windowsNaturalOwned: naturalOwned,
            windowsTermination: termination,
            windowsFinal: finalProcesses,
            windowsResidualOwned: residualOwned,
            windowsNewUnrelated: newUnrelated,
            windowsDisappearedBaseline: disappeared,
            windowsSignaledBaseline: signaledBaseline,
          },
        };
        if (residualOwned.length > 0) {
          addCleanupFailure(
            `Run-owned Windows Code/wsl processes remain after bounded termination: ${JSON.stringify(residualOwned)}.`,
          );
        }
        if (signaledBaseline.length > 0) {
          addCleanupFailure(
            `The runner signaled pre-existing Windows Code/wsl processes: ${JSON.stringify(signaledBaseline)}.`,
          );
        }
      } catch (error) {
        addCleanupFailure(
          `Unable to collect or terminate run-owned Windows processes: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    if (
      context.launchAttempted
      && context.distribution
      && context.runToken
      && context.runDirectoryWsl
    ) {
      try {
        const postWindowsTermination = await terminateRemoteRunProcesses(
          context.distribution,
          context.runToken,
          context.runDirectoryWsl,
          /** @type {string} */ (context.serverDataRootWsl),
          /** @type {string} */ (context.extensionRootWsl),
          context.claimedRemoteProcesses,
          context.remoteProcessesBefore?.relevant ?? [],
          10_000,
        );
        const final = await snapshotRemoteRunProcesses(
          context.distribution,
          context.runToken,
          context.runDirectoryWsl,
          context.serverDataRootWsl,
          context.extensionRootWsl,
        );
        const finalNew = newProcesses(
          final.relevant,
          context.remoteProcessesBefore?.relevant ?? [],
        );
        const residualOwned = final.owned.filter((entry) =>
          context.claimedRemoteProcesses.has(processIdentityKey(entry)));
        const unclaimedOwned = final.owned.filter((entry) =>
          !context.claimedRemoteProcesses.has(processIdentityKey(entry)));
        const residualUnknown = finalNew.filter((entry) =>
          entry.ownership !== "run-token-or-path");
        const disappeared = disappearedProcesses(
          context.remoteProcessesBefore?.relevant ?? [],
          final.relevant,
        );
        const signalTargets = [
          ...(result.processes?.cleanup?.remoteTermination?.signals ?? []),
          ...(postWindowsTermination.signals ?? []),
        ].flatMap((signal) => signal.targets ?? []);
        const signaledBaseline = (context.remoteProcessesBefore?.relevant ?? [])
          .filter((baselineProcess) => signalTargets.some((target) =>
            sameProcessIdentity(baselineProcess, target)));
        result.processes = {
          ...result.processes,
          cleanup: {
            ...(result.processes?.cleanup ?? {}),
            remotePostWindowsTermination: postWindowsTermination,
            remotePostWindowsFinal: final,
            residualOwned,
            unclaimedOwned,
            residualUnknown,
            disappeared,
            signaledBaseline,
          },
        };
        if (residualOwned.length > 0) {
          addCleanupFailure(
            `Run-owned WSL processes remain after all run-owned Windows launchers were terminated: ${JSON.stringify(residualOwned)}.`,
          );
        }
        if (unclaimedOwned.length > 0) {
          addCleanupFailure(
            `Run-token descendant processes were not present in the frozen launch claim set and were not killed: ${JSON.stringify(unclaimedOwned)}.`,
          );
        }
        if (residualUnknown.length > 0) {
          addCleanupFailure(
            `New WSL validation/server-like processes have unknown ownership and were not killed: ${JSON.stringify(residualUnknown)}.`,
          );
        }
        if (signaledBaseline.length > 0) {
          addCleanupFailure(
            `The runner signaled pre-existing WSL validation/server processes: ${JSON.stringify(signaledBaseline)}.`,
          );
        }
      } catch (error) {
        addCleanupFailure(
          `Unable to verify final WSL process state: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  let ownershipValid = false;
  if (context.runDirectory) {
    const cleanupRunRoot = path.resolve(
      context.repositoryRoot,
      ".research",
      "wsl-host-runs",
    );
    const resolvedRunDirectory = path.resolve(context.runDirectory);
    try {
      ownershipValid = context.runOwnership !== undefined
        && await verifyRunDirectoryOwnership(
          cleanupRunRoot,
          resolvedRunDirectory,
          context.runOwnership,
          context.repositoryRoot,
        );
    } catch (error) {
      addCleanupFailure(
        `Unable to verify run-directory ownership: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (!ownershipValid) {
      addCleanupFailure(
        `Refusing to clean run directory ${resolvedRunDirectory}: ownership marker or path did not match.`,
      );
    }
  }

  const cleanupPassed = cleanupFailures.length === 0;
  if (!cleanupPassed) result.passed = false;
  result.cleanup = {
    ...result.cleanup,
    passed: cleanupPassed,
    status: context.runDirectory === undefined
      ? "not-required"
      : cleanupPassed
        ? "verified"
        : "failed",
    failures: cleanupFailures,
    completedAt: new Date().toISOString(),
  };

  if (context.runDirectory) {
    const resolvedRunDirectory = path.resolve(context.runDirectory);
    const removeRun = cleanupPassed
      && ownershipValid
      && !context.keepRunDirectory
      && result.passed;
    result.artifacts = {
      ...result.artifacts,
      runDirectory: context.runDirectory,
      runDirectoryRetained: !removeRun,
    };
    if (removeRun) {
      try {
        await rm(resolvedRunDirectory, {
          recursive: true,
          force: false,
          maxRetries: 40,
          retryDelay: 500,
        });
        result.artifacts.runDirectoryRetained = false;
      } catch (error) {
        result.passed = false;
        result.cleanup = {
          ...result.cleanup,
          passed: false,
          status: "failed",
          failures: [
            ...result.cleanup.failures,
            `Run directory cleanup failed: ${error instanceof Error ? error.message : String(error)}`,
          ],
        };
        result.artifacts.runDirectoryRetained = true;
      }
    }
  }
}
