import { readFile, writeFile } from "node:fs/promises";
import * as fs from "node:fs";
import path from "node:path";

import { WslHostError } from "./cli.mjs";
import { toWslPath } from "./host-context.mjs";
import {
  classifyWindowsRunProcesses,
  processIdentityKey,
  readWindowsProcesses,
  recordProcessClaims,
  runOwnershipFile,
  sameProcessIdentity,
  snapshotRemoteRunProcesses,
  terminateRemoteRunProcesses,
  verifyRunDirectoryOwnership,
} from "./ownership.mjs";

/**
 * @param {string} value
 * @param {string} repositoryRoot
 */
function recoveryRunDirectory(value, repositoryRoot) {
  const runRoot = path.resolve(repositoryRoot, ".research", "wsl-host-runs");
  const relativeCandidate =
    value.includes("/") || value.includes("\\")
      ? path.resolve(repositoryRoot, value)
      : path.join(runRoot, value);
  const resolved = path.resolve(
    path.isAbsolute(value) ? value : relativeCandidate,
  );
  if (path.dirname(resolved) !== runRoot) {
    throw new WslHostError(
      `Recovery path must be an immediate child of ${runRoot}: ${resolved}`,
    );
  }
  return { runRoot, runDirectory: resolved };
}

/**
 * @param {string} runDirectory
 * @param {string} resultPath
 */
async function readSavedClaims(runDirectory, resultPath) {
  const claimsPath = path.join(runDirectory, "process-claims.json");
  if (fs.existsSync(claimsPath)) {
    const saved = JSON.parse(await readFile(claimsPath, "utf8"));
    return {
      claims: Array.isArray(saved) ? saved : saved.claims ?? [],
      source: "run-local",
    };
  }
  if (!fs.existsSync(resultPath)) {
    return { claims: [], source: "unavailable" };
  }
  const saved = JSON.parse(await readFile(resultPath, "utf8"));
  if (
    saved.artifacts?.runDirectory === undefined
    || path.resolve(saved.artifacts.runDirectory) !== path.resolve(runDirectory)
  ) {
    return { claims: [], source: "unavailable-global-result-mismatch" };
  }
  return {
    claims: saved.processes?.claimedRemoteAtLaunch ?? [],
    source: "global-result",
  };
}

/**
 * @param {{
 *   recoverRun: string,
 *   executeRecovery: boolean
 * }} options
 * @param {{ repositoryRoot: string, resultPath: string }} context
 */
export async function recoverAbandonedRun(options, context) {
  const { runRoot, runDirectory } = recoveryRunDirectory(
    options.recoverRun,
    context.repositoryRoot,
  );
  const markerPath = path.join(runDirectory, runOwnershipFile);
  const marker = JSON.parse(await readFile(markerPath, "utf8"));
  if (!await verifyRunDirectoryOwnership(
    runRoot,
    runDirectory,
    marker,
    context.repositoryRoot,
  )) {
    throw new WslHostError(
      `Run ownership verification failed for ${runDirectory}.`,
    );
  }
  const distribution = process.env.WSL_DISTRO ?? "FedoraLinux-44";
  const serverDataRootWindows = path.join(runDirectory, "server-data");
  const extensionRootWindows = path.join(runDirectory, "extensions");
  const [serverDataRootWsl, extensionRootWsl] = await Promise.all([
    toWslPath(distribution, serverDataRootWindows),
    toWslPath(distribution, extensionRootWindows),
  ]);
  const savedClaimState = await readSavedClaims(
    runDirectory,
    context.resultPath,
  );
  const claims = new Map();
  recordProcessClaims(claims, savedClaimState.claims);
  const savedResult = JSON.parse(await readFile(context.resultPath, "utf8"));
  const baseline = savedResult.artifacts?.runDirectory !== undefined
    && path.resolve(savedResult.artifacts.runDirectory)
      === path.resolve(runDirectory)
    ? savedResult.processes?.before?.remoteRelevant ?? []
    : [];
  const runDirectoryWsl = await toWslPath(distribution, runDirectory);
  const current = await snapshotRemoteRunProcesses(
    distribution,
    marker.token,
    runDirectoryWsl,
    serverDataRootWsl,
    extensionRootWsl,
  );
  const claimedLive = current.owned.filter((entry) =>
    claims.has(processIdentityKey(entry)));
  const unclaimedOwned = current.owned.filter((entry) =>
    !claims.has(processIdentityKey(entry)));
  const baselineOwned = current.owned.filter((entry) =>
    baseline.some((baselineProcess) =>
      sameProcessIdentity(baselineProcess, entry)));
  const unsafeServers = current.owned.filter((entry) =>
    /server-main\.js|(?:^|\/)code-server(?:\s|$)/.test(entry.commandLine)
    && entry.dedicatedRunServer !== true);
  const safeToSignal =
    unclaimedOwned.length === 0
    && baselineOwned.length === 0
    && unsafeServers.length === 0;
  let termination;
  let final = current;
  if (options.executeRecovery && safeToSignal && claimedLive.length > 0) {
    termination = await terminateRemoteRunProcesses(
      distribution,
      marker.token,
      runDirectoryWsl,
      serverDataRootWsl,
      extensionRootWsl,
      claims,
      baseline,
      10_000,
    );
    final = await snapshotRemoteRunProcesses(
      distribution,
      marker.token,
      runDirectoryWsl,
      serverDataRootWsl,
      extensionRootWsl,
    );
  }
  const residualOwned = final.owned.filter((entry) =>
    claims.has(processIdentityKey(entry)));
  const residualUnclaimed = final.owned.filter((entry) =>
    !claims.has(processIdentityKey(entry)));
  const windowsOwned = classifyWindowsRunProcesses(
    await readWindowsProcesses(),
    runDirectory,
    Date.parse(marker.createdAt),
  );
  const passed = safeToSignal
    && residualOwned.length === 0
    && residualUnclaimed.length === 0
    && windowsOwned.length === 0;
  const recovery = {
    protocolVersion: 1,
    mode: options.executeRecovery ? "execute" : "dry-run",
    runDirectory,
    runToken: marker.token,
    serverDataRootWsl,
    extensionRootWsl,
    frozenClaimCount: claims.size,
    frozenClaimSource: savedClaimState.source,
    currentClaimedLive: claimedLive,
    unclaimedOwned,
    baselineOwned,
    unsafeServers,
    safeToSignal,
    termination,
    finalClaimedResidual: residualOwned,
    finalUnclaimedResidual: residualUnclaimed,
    windowsOwnedNotSignaled: windowsOwned,
    runDirectoryRetained: true,
    passed,
  };
  await writeFile(
    path.join(runDirectory, "recovery-result.json"),
    `${JSON.stringify(recovery, null, 2)}\n`,
    "utf8",
  );
  process.stdout.write(`${JSON.stringify(recovery, null, 2)}\n`);
  return recovery;
}
