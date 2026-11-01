import { createHash, randomUUID } from "node:crypto";
import {
  access,
  cp,
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";

import { WslHostError } from "./cli.mjs";
import {
  command,
  remoteUri,
  runWsl,
  toWslPath,
} from "./host-context.mjs";
import {
  readWindowsProcesses,
  runOwnershipFile,
  verifyRunDirectoryOwnership,
} from "./ownership.mjs";

const ownedSshHomePrefix = "/tmp/one-verilog-m6-rootless-ssh-";
export const sshProfileLockFile = ".one-verilog-m6-ssh-run.lock";
export const sshRunMetadataFile = ".one-verilog-ssh-context.json";
export const sshWorkspaceMarkerFile = ".one-verilog-m6-ssh-workspace.json";

/**
 * @typedef {{
 *   profileRoot: string,
 *   profileSettingsPath: string,
 *   settingsBefore: Buffer,
 *   configFileSha256: string,
 *   connection: {configFile: string}
 * }} SshInspectionSnapshot
 */

/**
 * @typedef {{
 *   runDirectory: string,
 *   runToken: string,
 *   profileRoot: string,
 *   profileSettingsPath: string,
 *   settingsBackupPath: string,
 *   settingsBefore: Buffer,
 *   settingsStagedSha256: string,
 *   profileLockPath: string,
 *   profileLockToken: string
 * }} SshCleanupContext
 */

/**
 * @param {string} root
 * @param {string} candidate
 */
function isWithin(root, candidate) {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return relative !== ""
    && relative !== ".."
    && !relative.startsWith(`..${path.sep}`)
    && !path.isAbsolute(relative);
}

/**
 * @param {string} root
 * @param {string} label
 */
function requireOwnedLinuxRoot(root, label) {
  const normalized = path.posix.resolve(root);
  if (
    root !== normalized
    || !normalized.startsWith(ownedSshHomePrefix)
    || normalized === ownedSshHomePrefix.slice(0, -1)
  ) {
    throw new WslHostError(`${label} must be a normalized owned SSH lab path.`);
  }
  return normalized;
}

/**
 * @param {string} root
 * @param {string} label
 */
export function assertOwnedSshLabPath(root, label = "SSH lab path") {
  return requireOwnedLinuxRoot(root, label);
}

/**
 * Resolves the CLI entrypoint from the installed Windows launcher instead of
 * asking the Electron GUI executable for a version.
 *
 * @param {string} codeExecutable
 */
export async function resolveVsCodeCliPath(codeExecutable) {
  const executable = path.resolve(codeExecutable);
  const root = path.dirname(executable);
  if (path.basename(executable).toLowerCase() !== "code.exe") {
    throw new WslHostError(
      `Controlled VS Code executable must be Code.exe: ${executable}`,
    );
  }
  const standardCliCandidate = path.join(
    root,
    "resources",
    "app",
    "out",
    "cli.js",
  );
  let cliCandidate;
  try {
    await access(standardCliCandidate);
    cliCandidate = standardCliCandidate;
  } catch (error) {
    if (
      !(error instanceof Error)
      || !("code" in error)
      || error.code !== "ENOENT"
    ) {
      throw error;
    }
    const commandPath = path.join(root, "bin", "code.cmd");
    let commandText;
    try {
      commandText = await readFile(commandPath, "utf8");
    } catch (commandError) {
      throw new WslHostError(
        `Unable to resolve the Electron CLI entry for ${executable}: ${commandError instanceof Error ? commandError.message : String(commandError)}`,
      );
    }
    const match =
      /"%~dp0\.\.\\Code\.exe"\s+"%~dp0\.\.\\([^"\r\n]*\\resources\\app\\out\\cli\.js)"\s+%\*/iu
        .exec(commandText);
    if (!match) {
      throw new WslHostError(
        `Unable to resolve the Electron CLI entry from ${commandPath}.`,
      );
    }
    cliCandidate = path.resolve(
      root,
      match[1].replaceAll("\\", path.sep),
    );
  }
  if (!isWithin(root, cliCandidate)) {
    throw new WslHostError(
      `VS Code CLI entry escapes the controlled installation: ${cliCandidate}`,
    );
  }
  const [canonicalRoot, canonicalExecutable, canonicalCli] =
    await Promise.all([
      realpath(root),
      realpath(executable),
      realpath(cliCandidate),
    ]);
  if (
    canonicalExecutable !== path.join(canonicalRoot, "Code.exe")
    && canonicalExecutable.toLowerCase()
      !== path.join(canonicalRoot, "Code.exe").toLowerCase()
  ) {
    throw new WslHostError(
      `Controlled VS Code executable does not belong to ${canonicalRoot}.`,
    );
  }
  if (!isWithin(canonicalRoot, canonicalCli)) {
    throw new WslHostError(
      `VS Code CLI resolves outside the controlled installation: ${canonicalCli}`,
    );
  }
  return canonicalCli;
}

/**
 * @param {string} codeExecutable
 * @param {{timeoutMs?: number}} [options]
 */
export async function readVsCodeCliVersion(codeExecutable, options = {}) {
  const cliPath = await resolveVsCodeCliPath(codeExecutable);
  const result = await command(codeExecutable, [cliPath, "--version"], {
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: "1",
      VSCODE_DEV: "",
    },
    timeoutMs: options.timeoutMs ?? 15_000,
  });
  const [version, commit, arch] = result.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (
    !version
    || !/^[0-9a-f]{40}$/u.test(commit ?? "")
    || !arch
  ) {
    throw new WslHostError(
      `Unable to parse the VS Code Electron CLI version: ${result.stdout}`,
    );
  }
  return { version, commit, arch, cliPath, stdout: result.stdout };
}

/**
 * @param {string} root
 * @param {string} candidate
 * @param {string} label
 */
async function requireCanonicalChild(root, candidate, label) {
  const canonicalRoot = await realpath(root);
  const canonicalCandidate = await realpath(candidate);
  if (!isWithin(canonicalRoot, canonicalCandidate)) {
    throw new WslHostError(
      `${label} resolves outside its owned canonical root: ${canonicalCandidate}`,
    );
  }
  return canonicalCandidate;
}

/**
 * @param {string} distribution
 * @param {string} ownedRoot
 * @param {string} candidate
 * @param {string} label
 */
async function requireCanonicalRemoteChild(
  distribution,
  ownedRoot,
  candidate,
  label,
) {
  const normalizedRoot = requireOwnedLinuxRoot(ownedRoot, `${label} root`);
  const normalizedCandidate = requireOwnedLinuxRoot(candidate, label);
  const [rootResult, candidateResult] = await Promise.all([
    runWsl(distribution, ["realpath", "-e", "--", normalizedRoot], {
      timeoutMs: 10_000,
    }),
    runWsl(distribution, ["realpath", "-e", "--", normalizedCandidate], {
      timeoutMs: 10_000,
    }),
  ]);
  const canonicalRoot = rootResult.stdout.trim();
  const canonicalCandidate = candidateResult.stdout.trim();
  if (
    canonicalRoot !== normalizedRoot
    || canonicalCandidate !== normalizedCandidate
    || !isWithin(normalizedRoot, normalizedCandidate)
  ) {
    throw new WslHostError(
      `${label} must resolve to its exact normalized owned SSH-lab path.`,
    );
  }
  return canonicalCandidate;
}

/**
 * @param {string} distribution
 * @param {string} candidate
 * @param {string} label
 */
async function requireCanonicalRemotePath(distribution, candidate, label) {
  const normalized = requireOwnedLinuxRoot(candidate, label);
  const result = await runWsl(
    distribution,
    ["realpath", "-e", "--", normalized],
    { timeoutMs: 10_000 },
  );
  const canonical = result.stdout.trim();
  if (canonical !== normalized) {
    throw new WslHostError(
      `${label} must not traverse a symbolic link or junction: ${canonical}`,
    );
  }
  return canonical;
}

/**
 * @param {string} text
 */
export function assertControlledSshConfigText(text) {
  const forbiddenCommands = new Set([
    "localcommand",
    "knownhostscommand",
    "proxycommand",
    "remotecommand",
  ]);
  const forbiddenForwarding = new Set([
    "dynamicforward",
    "localforward",
    "remoteforward",
  ]);
  const forbiddenProviderDirectives = new Set([
    "pkcs11provider",
    "securitykeyprovider",
  ]);
  for (const [index, rawLine] of text.split(/\r?\n/u).entries()) {
    const line = rawLine.replace(/\s+#.*$/u, "").trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^([A-Za-z][A-Za-z0-9]*)(?:\s+|=)(.*)$/u.exec(line);
    if (!match) continue;
    const directive = match[1].toLowerCase();
    const value = match[2].trim();
    if (
      directive === "include"
      || directive === "match"
      || forbiddenForwarding.has(directive)
      || forbiddenProviderDirectives.has(directive)
      || (forbiddenCommands.has(directive)
        && value.toLowerCase() !== "none")
      || (directive === "permitlocalcommand"
        && value.toLowerCase() !== "no")
    ) {
      throw new WslHostError(
        `Unsafe executable or included SSH configuration at line ${String(index + 1)}: ${rawLine}`,
      );
    }
  }
}

/**
 * @param {string} hostAlias
 */
function requireControlledHostAlias(hostAlias) {
  if (
    hostAlias.startsWith("-")
    || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(hostAlias)
  ) {
    throw new WslHostError("Remote-SSH host alias is not safely scoped.");
  }
}

function sshSafetyArguments() {
  return [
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
  ];
}

/**
 * Applies the Windows command-line quoting rules needed to identify an exact
 * option/value pair without treating text inside another quoted argument as
 * an option.
 *
 * @param {string} commandLine
 */
function windowsCommandLineArguments(commandLine) {
  /** @type {string[]} */
  const argumentsList = [];
  let current = "";
  let inQuotes = false;
  let tokenStarted = false;
  const flush = () => {
    if (!tokenStarted) return;
    argumentsList.push(current);
    current = "";
    tokenStarted = false;
  };
  for (let index = 0; index < commandLine.length; index += 1) {
    const character = commandLine[index];
    if (character === "\\") {
      let end = index;
      while (commandLine[end] === "\\") end += 1;
      const slashCount = end - index;
      if (commandLine[end] !== '"') {
        current += "\\".repeat(slashCount);
        tokenStarted = true;
        index = end - 1;
        continue;
      }
      current += "\\".repeat(Math.floor(slashCount / 2));
      tokenStarted = true;
      if (slashCount % 2 === 1) {
        current += '"';
        index = end;
      } else if (inQuotes && commandLine[end + 1] === '"') {
        current += '"';
        index = end + 1;
      } else {
        inQuotes = !inQuotes;
        index = end;
      }
      continue;
    }
    if (character === '"') {
      if (inQuotes && commandLine[index + 1] === '"') {
        current += '"';
        index += 1;
      } else {
        inQuotes = !inQuotes;
      }
      tokenStarted = true;
      continue;
    }
    if (!inQuotes && /\s/u.test(character)) {
      flush();
      continue;
    }
    current += character;
    tokenStarted = true;
  }
  flush();
  return argumentsList;
}

/**
 * @param {import("./ownership.mjs").WindowsProcess[]} processes
 * @param {string} localUserDataDirectory
 */
export function findSshProfileProcesses(processes, localUserDataDirectory) {
  const normalizeWindowsPath = (value) => path.win32
    .resolve(value.replaceAll("/", "\\"))
    .replace(/\\+$/u, "")
    .toLowerCase();
  const expected = normalizeWindowsPath(localUserDataDirectory);
  return processes.filter((entry) => {
    const argumentsList = windowsCommandLineArguments(entry.commandLine);
    return argumentsList.some((argument, index) => {
      const normalized = argument.toLowerCase();
      if (normalized === "--user-data-dir") {
        const value = argumentsList[index + 1];
        return value !== undefined
          && normalizeWindowsPath(value) === expected;
      }
      const prefix = "--user-data-dir=";
      return normalized.startsWith(prefix)
        && normalizeWindowsPath(argument.slice(prefix.length)) === expected;
    });
  });
}

/**
 * Requires a complete, successful post-termination process inventory before an
 * SSH profile may be restored. Missing evidence is never interpreted as an
 * empty process list.
 *
 * @param {Record<string, any>} result
 * @param {boolean} launchAttempted
 */
export function sshRunProcessesStopped(result, launchAttempted) {
  const cleanup = result.processes?.cleanup;
  if (cleanup === null || typeof cleanup !== "object") return false;
  if (
    cleanup.activeProfileCheckError !== undefined
    || !Array.isArray(cleanup.activeProfileProcesses)
    || cleanup.activeProfileProcesses.length !== 0
  ) {
    return false;
  }
  if (!launchAttempted) return true;
  if (result.cleanup?.passed !== true) return false;
  const requiredArrays = [
    "windowsNaturalOwned",
    "windowsFinal",
    "windowsResidualOwned",
    "residualOwned",
    "unclaimedOwned",
    "residualUnknown",
  ];
  if (requiredArrays.some((key) => !Array.isArray(cleanup[key]))) {
    return false;
  }
  const windowsTermination = cleanup.windowsTermination;
  const remoteTermination = cleanup.remotePostWindowsTermination;
  const remoteFinal = cleanup.remotePostWindowsFinal;
  if (
    windowsTermination === null
    || typeof windowsTermination !== "object"
    || !Array.isArray(windowsTermination.signals)
    || remoteTermination === null
    || typeof remoteTermination !== "object"
    || !Array.isArray(remoteTermination.signals)
    || remoteFinal === null
    || typeof remoteFinal !== "object"
    || !Array.isArray(remoteFinal.owned)
    || !Array.isArray(remoteFinal.relevant)
  ) {
    return false;
  }
  return cleanup.windowsResidualOwned.length === 0
    && cleanup.residualOwned.length === 0
    && cleanup.unclaimedOwned.length === 0
    && cleanup.residualUnknown.length === 0
    && remoteFinal.owned.length === 0;
}

/**
 * Records the latest fresh profile-process query. Empty results are persisted
 * explicitly so missing evidence cannot be mistaken for a clean result.
 *
 * @param {Record<string, any>} result
 * @param {import("./ownership.mjs").WindowsProcess[]} processes
 * @param {string} localUserDataDirectory
 */
export function recordSshActiveProfileProcesses(
  result,
  processes,
  localUserDataDirectory,
) {
  const {
    activeProfileCheckError: _previousError,
    ...previousCleanup
  } = result.processes?.cleanup ?? {};
  const activeProfileProcesses = findSshProfileProcesses(
    processes,
    localUserDataDirectory,
  );
  result.processes = {
    ...result.processes,
    cleanup: {
      ...previousCleanup,
      activeProfileProcesses,
    },
  };
  return activeProfileProcesses;
}

/**
 * @param {Record<string, any>} result
 * @param {unknown} error
 */
export function recordSshActiveProfileProcessError(result, error) {
  const {
    activeProfileProcesses: _previousProcesses,
    activeProfileCheckError: _previousError,
    ...previousCleanup
  } = result.processes?.cleanup ?? {};
  result.processes = {
    ...result.processes,
    cleanup: {
      ...previousCleanup,
      activeProfileCheckError: error instanceof Error
        ? error.message
        : String(error),
    },
  };
}

/** @param {string} runDirectory */
export function sshRunMetadataPath(runDirectory) {
  return path.join(runDirectory, sshRunMetadataFile);
}

/**
 * @param {string} destination
 * @param {Record<string, unknown>} value
 */
async function writeJsonAtomic(destination, value) {
  const temporary =
    `${destination}.${String(process.pid)}.${randomUUID()}.tmp`;
  try {
    await writeFile(
      temporary,
      `${JSON.stringify(value, null, 2)}\n`,
      { encoding: "utf8", mode: 0o600 },
    );
    await rename(temporary, destination);
  } finally {
    await rm(temporary, { force: true });
  }
}

/**
 * @param {string} runDirectory
 */
export async function readSshRunMetadata(runDirectory) {
  try {
    return JSON.parse(
      await readFile(sshRunMetadataPath(runDirectory), "utf8"),
    );
  } catch (error) {
    if (
      error instanceof Error
      && "code" in error
      && error.code === "ENOENT"
    ) {
      return undefined;
    }
    throw error;
  }
}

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
  return resolved;
}

/**
 * Returns a refusal report for SSH runs so the existing WSL recovery path is
 * never applied to a staged Remote-SSH profile.
 *
 * @param {string} recoverRun
 * @param {string} repositoryRoot
 */
export async function inspectSshRecoveryRun(recoverRun, repositoryRoot) {
  const runDirectory = recoveryRunDirectory(recoverRun, repositoryRoot);
  const runRoot = path.dirname(runDirectory);
  const [canonicalRunRoot, canonicalRunDirectory] = await Promise.all([
    realpath(runRoot),
    realpath(runDirectory),
  ]);
  if (
    canonicalRunRoot !== runRoot
    || canonicalRunDirectory !== runDirectory
    || path.dirname(canonicalRunDirectory) !== canonicalRunRoot
    || (await lstat(runDirectory)).isSymbolicLink()
  ) {
    throw new WslHostError(
      `SSH recovery run directory must be a canonical direct child: ${runDirectory}`,
    );
  }
  const metadataPath = sshRunMetadataPath(canonicalRunDirectory);
  let metadata;
  try {
    metadata = JSON.parse(await readFile(metadataPath, "utf8"));
  } catch (error) {
    if (
      error instanceof Error
      && "code" in error
      && error.code === "ENOENT"
    ) {
      return undefined;
    }
    throw new WslHostError(
      `Persistent run metadata exists but cannot be read safely: ${metadataPath}`,
    );
  }
  if (
    metadata.protocolVersion !== 1
    || metadata.mode !== "ssh-remote"
    || typeof metadata.runToken !== "string"
    || typeof metadata.profileRoot !== "string"
    || typeof metadata.profileSettingsPath !== "string"
    || typeof metadata.settingsBackupPath !== "string"
  ) {
    throw new WslHostError(
      `SSH run recovery metadata is incomplete: ${metadataPath}`,
    );
  }
  return {
    protocolVersion: 1,
    mode: "ssh-remote",
    operation: "recovery",
    state: "unsupported",
    passed: false,
    runDirectory: canonicalRunDirectory,
    runToken: metadata.runToken,
    metadataPath,
    profileRoot: metadata.profileRoot,
    profileSettingsPath: metadata.profileSettingsPath,
    settingsBackupPath: metadata.settingsBackupPath,
    settingsBeforeSha256: metadata.settingsBeforeSha256,
    settingsStagedSha256: metadata.settingsStagedSha256,
    configFile: metadata.configFile,
    configFileSha256: metadata.configFileSha256,
    profileLockPath: metadata.profileLockPath,
    workspace: metadata.workspace,
    message:
      "General WSL recovery is disabled for staged Remote-SSH runs. Profile, lock, workspace, and process recovery require the dedicated SSH recovery implementation.",
    requiredRecoverySteps: [
      "verify no run-owned Windows or remote Code processes remain",
      "restore the isolated SSH profile settings from the preserved byte backup",
      "verify and remove only the identity-marked run workspace",
      "release the matching owned profile lock",
      "remove the owned run directory only after all checks pass",
    ],
  };
}

/**
 * @param {string} runDirectory
 * @param {(current: Record<string, any>) => Record<string, any>} update
 */
async function updateSshRunMetadata(runDirectory, update) {
  const current = await readSshRunMetadata(runDirectory);
  if (
    current === undefined
    || current.protocolVersion !== 1
    || current.mode !== "ssh-remote"
  ) {
    throw new WslHostError(
      `Persistent SSH run metadata is unavailable or invalid in ${runDirectory}.`,
    );
  }
  const next = update(current);
  await writeJsonAtomic(sshRunMetadataPath(runDirectory), next);
  return next;
}

/**
 * @param {string} profileRoot
 * @param {{runDirectory: string, runId: string, runToken: string}}
 *   ownership
 */
export async function acquireSshProfileLock(profileRoot, ownership) {
  const canonicalProfileRoot = await realpath(profileRoot);
  if (canonicalProfileRoot !== path.resolve(profileRoot)) {
    throw new WslHostError(
      `The SSH profile lock root must be canonical: ${canonicalProfileRoot}`,
    );
  }
  const lockPath = path.join(profileRoot, sshProfileLockFile);
  const token = randomUUID();
  try {
    await writeFile(
      lockPath,
      `${JSON.stringify({
        protocolVersion: 1,
        token,
        profileRoot,
        runDirectory: ownership.runDirectory,
        runId: ownership.runId,
        runToken: ownership.runToken,
        ownerPid: process.pid,
        createdAt: new Date().toISOString(),
      }, null, 2)}\n`,
      { encoding: "utf8", flag: "wx", mode: 0o600 },
    );
  } catch (error) {
    if (
      error instanceof Error
      && "code" in error
      && error.code === "EEXIST"
    ) {
      throw new WslHostError(
        `The isolated SSH profile lock is already held: ${lockPath}`,
      );
    }
    throw error;
  }
  return { path: lockPath, token };
}

/**
 * @param {{
 *   profileLockPath: string,
 *   profileLockToken: string,
 *   profileRoot?: string
 * }} context
 */
export async function releaseSshProfileLock(context) {
  const stats = await lstat(context.profileLockPath);
  if (!stats.isFile() || stats.isSymbolicLink()) {
    return {
      released: false,
      reason: "The SSH profile lock is no longer a regular owned file.",
    };
  }
  const resolvedLockPath = path.resolve(context.profileLockPath);
  const canonicalLockPath = await realpath(context.profileLockPath);
  if (canonicalLockPath !== resolvedLockPath) {
    return {
      released: false,
      reason:
        "The SSH profile lock path changed through a symbolic link or junction.",
    };
  }
  const marker = JSON.parse(await readFile(context.profileLockPath, "utf8"));
  if (typeof marker.profileRoot !== "string") {
    return {
      released: false,
      reason: "The SSH profile lock has no original canonical profile root.",
    };
  }
  const canonicalProfileRoot = await realpath(marker.profileRoot);
  if (
    marker.protocolVersion !== 1
    || marker.token !== context.profileLockToken
    || marker.ownerPid !== process.pid
    || canonicalProfileRoot !== path.resolve(marker.profileRoot)
    || path.dirname(resolvedLockPath) !== path.resolve(marker.profileRoot)
    || (context.profileRoot !== undefined
      && path.resolve(context.profileRoot) !== path.resolve(marker.profileRoot))
  ) {
    return {
      released: false,
      reason: "The SSH profile lock identity does not match this run.",
    };
  }
  await rm(context.profileLockPath, { force: false });
  try {
    await lstat(context.profileLockPath);
    return { released: false, reason: "The SSH profile lock still exists." };
  } catch (error) {
    if (
      error instanceof Error
      && "code" in error
      && error.code === "ENOENT"
    ) {
      return { released: true };
    }
    throw error;
  }
}

/**
 * @param {string} output
 */
function parseSshConfiguration(output) {
  /** @type {Map<string, string[]>} */
  const configuration = new Map();
  for (const line of output.split(/\r?\n/)) {
    const match = /^([^\s]+)\s+(.*)$/u.exec(line);
    if (!match) continue;
    const key = match[1].toLowerCase();
    const values = configuration.get(key) ?? [];
    values.push(match[2].trim());
    configuration.set(key, values);
  }
  return configuration;
}

/**
 * @param {{
 *   sshExecutable: string,
 *   configFile: string,
 *   hostAlias: string
 * }} connection
 * @param {string} script
 * @param {{ timeoutMs?: number }} [options]
 */
export async function runSshScript(connection, script, options = {}) {
  requireControlledHostAlias(connection.hostAlias);
  return await command(connection.sshExecutable, [
    ...sshSafetyArguments(),
    "-F",
    connection.configFile,
    connection.hostAlias,
    "bash",
    "-s",
  ], {
    stdin: script,
    timeoutMs: options.timeoutMs ?? 30_000,
  });
}

/**
 * @param {string} extensionRoot
 */
export async function findLocalRemoteSshExtensions(extensionRoot) {
  if (!path.isAbsolute(extensionRoot)) {
    throw new WslHostError(
      `Remote-SSH extension root must be absolute: ${extensionRoot}`,
    );
  }
  const canonicalRoot = await realpath(extensionRoot);
  const candidates = [];
  for (const name of await readdir(canonicalRoot)) {
    if (!name.startsWith("ms-vscode-remote.remote-ssh")) continue;
    const directory = path.join(canonicalRoot, name);
    try {
      const canonicalDirectory = await realpath(directory);
      if (!isWithin(canonicalRoot, canonicalDirectory)) {
        throw new WslHostError(
          `Remote-SSH extension resolves outside the isolated profile: ${directory}`,
        );
      }
      const packageJson = JSON.parse(
        await readFile(path.join(canonicalDirectory, "package.json"), "utf8"),
      );
      if (
        packageJson.publisher === "ms-vscode-remote"
        && (packageJson.name === "remote-ssh"
          || packageJson.name === "remote-ssh-edit")
        && Array.isArray(packageJson.extensionKind)
        && packageJson.extensionKind.includes("ui")
      ) {
        candidates.push({
          directory: canonicalDirectory,
          name,
          id: `ms-vscode-remote.${String(packageJson.name)}`,
          version: String(packageJson.version),
        });
      }
    } catch (error) {
      if (error instanceof WslHostError) throw error;
      // Ignore incomplete extension directories, but reject an incomplete set.
    }
  }
  const remote = candidates.find((entry) =>
    entry.id === "ms-vscode-remote.remote-ssh");
  const edit = candidates.find((entry) =>
    entry.id === "ms-vscode-remote.remote-ssh-edit");
  if (!remote || !edit) {
    throw new WslHostError(
      `Unable to find the Remote-SSH UI extensions in isolated profile ${extensionRoot}.`,
    );
  }
  return [remote, edit].sort((left, right) =>
    left.name.localeCompare(right.name));
}

/**
 * @param {{
 *   profileRoot: string,
 *   hostAlias: string,
 *   expectedPort: number,
 *   repositoryRoot: string,
 *   codeExecutable: string,
 *   distribution: string
 * }} options
 */
export async function inspectSshHostContext(options) {
  if (!path.isAbsolute(options.profileRoot)) {
    throw new Error("--ssh-profile-root must be absolute.");
  }
  const researchRoot = path.resolve(options.repositoryRoot, ".research");
  const canonicalResearchRoot = await realpath(researchRoot);
  const profileRoot = await realpath(path.resolve(options.profileRoot));
  if (!isWithin(canonicalResearchRoot, profileRoot)) {
    throw new Error("--ssh-profile-root must be below repository .research.");
  }
  const profileSettingsCandidate = path.join(
    profileRoot,
    "user-data",
    "User",
    "settings.json",
  );
  const profileSettingsStats = await lstat(profileSettingsCandidate);
  if (profileSettingsStats.isSymbolicLink()) {
    throw new WslHostError(
      "The isolated SSH profile settings file must not be a symbolic link.",
    );
  }
  const profileSettingsPath = await requireCanonicalChild(
    profileRoot,
    profileSettingsCandidate,
    "Remote-SSH profile settings",
  );
  const settingsBefore = await readFile(profileSettingsPath);
  const settings = JSON.parse(settingsBefore.toString("utf8"));
  const sshExecutable = settings["remote.SSH.path"];
  const configuredServerPathCandidate =
    settings["remote.SSH.serverInstallPath"]?.[options.hostAlias];
  const configFileCandidate = settings["remote.SSH.configFile"];
  if (
    settings["remote.SSH.useLocalServer"] !== true
    || settings["remote.SSH.useExecServer"] !== false
    || settings["remote.SSH.localServerDownload"] !== "off"
    || typeof sshExecutable !== "string"
    || !path.isAbsolute(sshExecutable)
    || typeof configFileCandidate !== "string"
    || !path.isAbsolute(configFileCandidate)
    || typeof configuredServerPathCandidate !== "string"
  ) {
    throw new WslHostError(
      "The isolated Remote-SSH profile does not contain the controlled owned-lab settings.",
    );
  }
  const officialSshExecutable = path.join(
    process.env.SystemRoot ?? "C:\\Windows",
    "System32",
    "OpenSSH",
    "ssh.exe",
  );
  const [canonicalSshExecutable, canonicalOfficialSshExecutable] =
    await Promise.all([
      realpath(sshExecutable),
      realpath(officialSshExecutable),
    ]);
  if (
    canonicalSshExecutable.toLowerCase()
      !== canonicalOfficialSshExecutable.toLowerCase()
  ) {
    throw new WslHostError(
      `remote.SSH.path must resolve to the system OpenSSH client: ${canonicalSshExecutable}`,
    );
  }
  requireControlledHostAlias(options.hostAlias);
  const configFile = await requireCanonicalChild(
    profileRoot,
    configFileCandidate,
    "Remote-SSH config",
  );
  const configuredServerPath = requireOwnedLinuxRoot(
    configuredServerPathCandidate,
    "remote.SSH.serverInstallPath",
  );
  const configText = await readFile(configFile, "utf8");
  assertControlledSshConfigText(configText);
  const effectiveResult = await command(
    sshExecutable,
    [
      ...sshSafetyArguments(),
      "-F",
      configFile,
      "-G",
      options.hostAlias,
    ],
    { timeoutMs: 15_000 },
  );
  const effective = parseSshConfiguration(effectiveResult.stdout);
  const hostname = effective.get("hostname")?.[0];
  const port = Number(effective.get("port")?.[0]);
  const proxyCommand = effective.get("proxycommand")?.[0] ?? "none";
  const proxyJump = effective.get("proxyjump")?.[0] ?? "none";
  const executableCommandValues = [
    "localcommand",
    "knownhostscommand",
    "remotecommand",
  ].flatMap((key) => effective.get(key) ?? [])
    .filter((value) => value.toLowerCase() !== "none");
  if (
    !new Set(["127.0.0.1", "::1"]).has(hostname ?? "")
    || port !== options.expectedPort
    || options.expectedPort < 1024
    || options.expectedPort > 65535
    || proxyCommand !== "none"
    || proxyJump !== "none"
    || effective.get("batchmode")?.[0] !== "yes"
    || effective.get("stricthostkeychecking")?.[0] !== "true"
    || effective.get("permitlocalcommand")?.[0] !== "no"
    || executableCommandValues.length > 0
  ) {
    throw new WslHostError(
      `Remote-SSH effective connection is not the controlled loopback target: hostname=${String(hostname)} port=${String(port)}`,
    );
  }
  for (const key of ["identityfile", "userknownhostsfile"]) {
    const values = effective.get(key) ?? [];
    if (values.length === 0) {
      throw new WslHostError(
        `Remote-SSH ${key} must remain inside the owned profile.`,
      );
    }
    let concreteFiles = 0;
    for (const value of values) {
      if (value === "NUL") continue;
      concreteFiles += 1;
      await requireCanonicalChild(
        profileRoot,
        value,
        `Remote-SSH ${key}`,
      );
    }
    if (key === "identityfile" && concreteFiles === 0) {
      throw new WslHostError(
        "Remote-SSH identityfile must remain inside the owned profile.",
      );
    }
  }

  const connection = {
    sshExecutable: canonicalSshExecutable,
    configFile,
    hostAlias: options.hostAlias,
  };
  const homeResult = await runSshScript(
    connection,
    "printf '%s\\n' \"$HOME\"\n",
    { timeoutMs: 15_000 },
  );
  const sshHome = homeResult.stdout.trim();
  if (sshHome.includes("\n")) {
    throw new WslHostError(`Unexpected owned SSH HOME: ${sshHome}`);
  }
  requireOwnedLinuxRoot(sshHome, "Remote-SSH HOME");

  const desktopVersion = await readVsCodeCliVersion(options.codeExecutable);
  const {
    version: desktopVersionText,
    commit: desktopCommit,
    arch: desktopArch,
    cliPath: desktopCliPath,
  } = desktopVersion;

  const canonicalServerInstallPath = await requireCanonicalRemotePath(
    options.distribution,
    configuredServerPath,
    "remote.SSH.serverInstallPath",
  );
  const sourceAgentRoot = path.posix.join(
    canonicalServerInstallPath,
    ".vscode-server",
  );
  await requireCanonicalRemoteChild(
    options.distribution,
    canonicalServerInstallPath,
    sourceAgentRoot,
    "Owned Remote-SSH agent root",
  );
  const sourceExtensionsDir = path.posix.join(
    sourceAgentRoot,
    "extensions",
  );
  await requireCanonicalRemoteChild(
    options.distribution,
    sourceAgentRoot,
    sourceExtensionsDir,
    "Owned Remote-SSH extensions directory",
  );
  const sourceCommitRoot = path.posix.join(
    sourceAgentRoot,
    "bin",
    desktopCommit,
  );
  const sourceCodeServer = path.posix.join(
    sourceCommitRoot,
    "bin",
    "code-server",
  );
  await Promise.all([
    requireCanonicalRemoteChild(
      options.distribution,
      sourceAgentRoot,
      sourceCommitRoot,
      "Owned Remote-SSH server commit root",
    ),
    requireCanonicalRemoteChild(
      options.distribution,
      sourceCommitRoot,
      sourceCodeServer,
      "Owned Remote-SSH code-server",
    ),
    runWsl(options.distribution, ["test", "-x", sourceCodeServer]),
  ]);
  const serverVersionResult = await runWsl(
    options.distribution,
    [sourceCodeServer, "--version"],
  );
  const [serverVersion, serverCommit, serverArch] = serverVersionResult.stdout
    .split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (
    serverVersion !== desktopVersionText
    || serverCommit !== desktopCommit
    || serverArch !== desktopArch
  ) {
    throw new WslHostError(
      `Windows Code and owned server metadata do not match: ${serverVersionResult.stdout}`,
    );
  }
  const activeSourceServer = await runWsl(
    options.distribution,
    ["pgrep", "-af", sourceAgentRoot],
    { allowFailure: true, timeoutMs: 10_000 },
  );
  const activeServerLines = activeSourceServer.stdout
    .split(/\r?\n/)
    .filter((line) =>
      /server-main\.js|(?:^|\/)code-server(?:\s|$)/u.test(line));
  if (activeServerLines.length > 0) {
    throw new WslHostError(
      "An owned code-server is already running. Stop it before the run so run-local server data and cleanup ownership are unambiguous.",
      { activeServerLines },
    );
  }

  return {
    connection,
    effective: Object.fromEntries(effective),
    desktopVersion: desktopVersionText,
    desktopCommit,
    desktopArch,
    desktopCliPath,
    serverVersion,
    serverCommit,
    serverArch,
    sshHome,
    settings,
    settingsBefore,
    settingsBeforeSha256: createHash("sha256")
      .update(settingsBefore)
      .digest("hex"),
    profileRoot,
    profileSettingsPath,
    configFileSha256: createHash("sha256")
      .update(configText)
      .digest("hex"),
    sourceServerInstallPath: canonicalServerInstallPath,
    sourceAgentRoot,
    sourceExtensionsDir,
    sourceCommitRoot,
    sourceCodeServer,
  };
}

/**
 * @param {SshInspectionSnapshot} inspection
 */
export async function assertSshInspectionStillCurrent(inspection) {
  const [currentProfileRoot, currentSettingsPath, currentSettings, currentConfig] =
    await Promise.all([
      realpath(inspection.profileRoot),
      realpath(inspection.profileSettingsPath),
      readFile(inspection.profileSettingsPath),
      readFile(inspection.connection.configFile),
    ]);
  if (
    currentProfileRoot !== inspection.profileRoot
    || currentSettingsPath !== inspection.profileSettingsPath
    || !currentSettings.equals(inspection.settingsBefore)
    || createHash("sha256").update(currentConfig).digest("hex")
      !== inspection.configFileSha256
  ) {
    throw new WslHostError(
      "The isolated SSH profile, settings, or config changed after inspection; refusing to overwrite it.",
    );
  }
}

/**
 * @param {Awaited<ReturnType<typeof inspectSshHostContext>>} inspection
 * @param {{
 *   runDirectory: string,
 *   runDirectoryWsl: string,
 *   distribution: string,
 *   hostAlias: string,
 *   runId: string,
 *   runToken: string,
 *   repositoryRoot: string
 * }} options
 * @param {{path: string, token: string}} profileLock
 * @param {{mutationAttempted: boolean}} stageState
 */
async function stageSshHostContextLocked(
  inspection,
  options,
  profileLock,
  stageState,
) {
  const canonicalRunDirectoryWindows = await realpath(options.runDirectory);
  if (canonicalRunDirectoryWindows !== path.resolve(options.runDirectory)) {
    throw new WslHostError(
      `Run directory must be canonical: ${canonicalRunDirectoryWindows}`,
    );
  }
  const normalizedRunDirectoryWsl = path.posix.normalize(
    options.runDirectoryWsl,
  );
  const runDirectorySymlink = await runWsl(
    options.distribution,
    ["test", "-L", normalizedRunDirectoryWsl],
    { allowFailure: true, timeoutMs: 10_000 },
  );
  if (runDirectorySymlink.code === 0) {
    throw new WslHostError(
      `Refusing a symbolic-link run directory: ${normalizedRunDirectoryWsl}`,
    );
  }
  if (runDirectorySymlink.code !== 1) {
    throw new WslHostError(
      `Unable to verify the remote run-directory root: ${runDirectorySymlink.stderr.trim()}`,
    );
  }
  const canonicalRunDirectoryResult = await runWsl(
    options.distribution,
    ["realpath", "-e", "--", normalizedRunDirectoryWsl],
    { timeoutMs: 10_000 },
  );
  const runDirectoryWsl = canonicalRunDirectoryResult.stdout.trim();
  if (
    runDirectoryWsl !== normalizedRunDirectoryWsl
    || path.posix.basename(runDirectoryWsl) !== options.runId
  ) {
    throw new WslHostError(
      `Remote run directory must be canonical and run-scoped: ${runDirectoryWsl}`,
    );
  }
  const runMarkerResult = await runWsl(
    options.distribution,
    ["cat", path.posix.join(runDirectoryWsl, runOwnershipFile)],
    { timeoutMs: 10_000 },
  );
  const runMarker = JSON.parse(runMarkerResult.stdout);
  if (
    runMarker.protocolVersion !== 1
    || runMarker.runId !== options.runId
    || runMarker.token !== options.runToken
    || path.resolve(runMarker.repositoryRoot)
      !== path.resolve(options.repositoryRoot)
  ) {
    throw new WslHostError(
      "The remote run directory ownership marker does not match this run.",
    );
  }
  await assertSshInspectionStillCurrent(inspection);
  const remoteServerInstallPath = path.posix.join(
    runDirectoryWsl,
    "remote-server-install",
  );
  const availableServerInstallPath = await runWsl(
    options.distribution,
    ["test", "!", "-e", remoteServerInstallPath],
    { allowFailure: true, timeoutMs: 10_000 },
  );
  if (availableServerInstallPath.code !== 0) {
    throw new WslHostError(
      `Refusing to reuse remote server install path: ${remoteServerInstallPath}`,
    );
  }
  const localUserDataDirectory = path.join(
    inspection.profileRoot,
    "user-data",
  );
  const windowsProcessesBefore = await readWindowsProcesses();
  const profileProcessesBefore = findSshProfileProcesses(
    windowsProcessesBefore,
    localUserDataDirectory,
  );
  if (profileProcessesBefore.length > 0) {
    throw new WslHostError(
      "The isolated Remote-SSH profile is already in use by a Windows Code process.",
      { activeProfileProcesses: profileProcessesBefore },
    );
  }
  const settingsBackupPath = path.join(
    options.runDirectory,
    "ssh-profile-settings.before.json",
  );
  const updatedSettings = {
    ...inspection.settings,
    "remote.SSH.configFile": inspection.connection.configFile,
    "remote.SSH.serverInstallPath": {
      ...(inspection.settings["remote.SSH.serverInstallPath"] ?? {}),
      [options.hostAlias]: remoteServerInstallPath,
    },
  };
  const stagedSettings =
    Buffer.from(`${JSON.stringify(updatedSettings, null, 2)}\n`, "utf8");
  const settingsStagedSha256 = createHash("sha256")
    .update(stagedSettings)
    .digest("hex");
  const metadataPath = sshRunMetadataPath(options.runDirectory);
  await writeFile(settingsBackupPath, inspection.settingsBefore, {
    flag: "wx",
    mode: 0o600,
  });
  await writeJsonAtomic(metadataPath, {
    protocolVersion: 1,
    mode: "ssh-remote",
    status: "staging",
    repositoryRoot: options.repositoryRoot,
    runId: options.runId,
    runToken: options.runToken,
    runDirectory: options.runDirectory,
    runDirectoryWsl,
    profileRoot: inspection.profileRoot,
    profileSettingsPath: inspection.profileSettingsPath,
    settingsBackupPath,
    settingsBeforeSha256: inspection.settingsBeforeSha256,
    settingsStagedSha256,
    configFile: inspection.connection.configFile,
    configFileSha256: inspection.configFileSha256,
    profileLockPath: profileLock.path,
    profileLockToken: profileLock.token,
    remoteServerInstallPath,
    sourceServerInstallPath: inspection.sourceServerInstallPath,
    sourceAgentRoot: inspection.sourceAgentRoot,
    sourceCommitRoot: inspection.sourceCommitRoot,
    sourceCodeServer: inspection.sourceCodeServer,
    workspace: null,
  });
  const [currentSourceServerRoot, currentSourceAgentRoot] = await Promise.all([
    requireCanonicalRemotePath(
      options.distribution,
      inspection.sourceServerInstallPath,
      "remote.SSH.serverInstallPath",
    ),
    requireCanonicalRemotePath(
      options.distribution,
      inspection.sourceAgentRoot,
      "Owned Remote-SSH agent root",
    ),
  ]);
  await Promise.all([
    requireCanonicalRemotePath(
      options.distribution,
      inspection.sourceCommitRoot,
      "Owned Remote-SSH server commit root",
    ),
    requireCanonicalRemotePath(
      options.distribution,
      inspection.sourceCodeServer,
      "Owned Remote-SSH code-server",
    ),
  ]);
  if (
    currentSourceServerRoot !== inspection.sourceServerInstallPath
    || currentSourceAgentRoot !== inspection.sourceAgentRoot
  ) {
    throw new WslHostError(
      "The owned Remote-SSH server paths changed after inspection.",
    );
  }
  const runAgentRoot = path.posix.join(
    remoteServerInstallPath,
    ".vscode-server",
  );
  const runCommitRoot = path.posix.join(
    runAgentRoot,
    "bin",
    inspection.serverCommit,
  );
  await runWsl(options.distribution, [
    "mkdir",
    "-p",
    path.posix.dirname(runCommitRoot),
  ]);
  await runWsl(options.distribution, [
    "cp",
    "-a",
    "--reflink=auto",
    inspection.sourceCommitRoot,
    path.posix.dirname(runCommitRoot),
  ], { timeoutMs: 120_000 });
  await runWsl(
    options.distribution,
    ["diff", "-qr", inspection.sourceCommitRoot, runCommitRoot],
    { timeoutMs: 120_000 },
  );
  const stagedCodeServer = path.posix.join(
    runCommitRoot,
    "bin",
    "code-server",
  );
  const stagedServerNode = path.posix.join(runCommitRoot, "node");
  await runWsl(options.distribution, ["test", "-x", stagedCodeServer]);
  await runWsl(options.distribution, ["test", "-x", stagedServerNode]);

  const toolConfigHome = path.posix.join(
    runDirectoryWsl,
    "remote-tool-home",
    ".config",
  );
  const toolCacheHome = path.posix.join(
    runDirectoryWsl,
    "remote-tool-home",
    ".cache",
  );
  const toolDataHome = path.posix.join(
    runDirectoryWsl,
    "remote-tool-home",
    ".local",
    "share",
  );
  await runWsl(options.distribution, [
    "mkdir",
    "-p",
    toolConfigHome,
    toolCacheHome,
    toolDataHome,
  ]);

  const localExtensionsDirectory = path.join(
    options.runDirectory,
    "local-extensions",
  );
  await mkdir(localExtensionsDirectory, { mode: 0o700 });
  const profileExtensionsRoot = await requireCanonicalChild(
    inspection.profileRoot,
    path.join(inspection.profileRoot, "extensions"),
    "Remote-SSH profile extensions",
  );
  const remoteSshExtensions = await findLocalRemoteSshExtensions(
    profileExtensionsRoot,
  );
  for (const extension of remoteSshExtensions) {
    await cp(
      extension.directory,
      path.join(localExtensionsDirectory, extension.name),
      { recursive: true, dereference: true, errorOnExist: true },
    );
  }
  const temporarySettings =
    `${inspection.profileSettingsPath}.${String(process.pid)}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporarySettings, stagedSettings);
    await assertSshInspectionStillCurrent(inspection);
    stageState.mutationAttempted = true;
    await rename(temporarySettings, inspection.profileSettingsPath);
  } finally {
    await rm(temporarySettings, { force: true });
  }

  return {
    ...inspection,
    runDirectory: options.runDirectory,
    runDirectoryWsl,
    runId: options.runId,
    runToken: options.runToken,
    repositoryRoot: options.repositoryRoot,
    remoteServerInstallPath,
    agentRoot: runAgentRoot,
    serverDataRootWindows: path.join(
      options.runDirectory,
      "remote-server-install",
    ),
    serverNode: stagedServerNode,
    codeServer: stagedCodeServer,
    remoteExtensionsDir: path.posix.join(runAgentRoot, "extensions"),
    remoteLogsRoot: path.posix.join(runAgentRoot, "data", "logs"),
    remoteToolEnvironment: [
      `XDG_CONFIG_HOME=${toolConfigHome}`,
      `XDG_CACHE_HOME=${toolCacheHome}`,
      `XDG_DATA_HOME=${toolDataHome}`,
    ],
    localUserDataDirectory,
    localExtensionsDirectory,
    remoteSshExtensions,
    windowsProcessesBefore,
    profileProcessesBefore,
    settingsBackupPath,
    metadataPath,
    profileLockPath: profileLock.path,
    profileLockToken: profileLock.token,
    settingsStagedSha256,
    profileSettingsEvidence: {
      path: inspection.profileSettingsPath,
      beforeSha256: inspection.settingsBeforeSha256,
      stagedSha256: settingsStagedSha256,
      restored: false,
    },
    extensionLoadEvidence: {
      mode: "ownedRemoteExtensions",
      localUserDataDirectory,
      localExtensionsDirectory,
      remoteServerInstallPath: runAgentRoot,
      remoteExtensionsDir: path.posix.join(runAgentRoot, "extensions"),
      remoteLogsRoot: path.posix.join(runAgentRoot, "data", "logs"),
      remoteToolEnvironment: Object.fromEntries(
        [
          `XDG_CONFIG_HOME=${toolConfigHome}`,
          `XDG_CACHE_HOME=${toolCacheHome}`,
          `XDG_DATA_HOME=${toolDataHome}`,
        ].map((entry) => {
          const separator = entry.indexOf("=");
          return [entry.slice(0, separator), entry.slice(separator + 1)];
        }),
      ),
      remoteSshExtensions,
    },
  };
}

/**
 * @param {Awaited<ReturnType<typeof inspectSshHostContext>>} inspection
 * @param {{
 *   runDirectory: string,
 *   runDirectoryWsl: string,
 *   distribution: string,
 *   hostAlias: string,
 *   runId: string,
 *   runToken: string,
 *   repositoryRoot: string
 * }} options
 */
export async function stageSshHostContext(inspection, options) {
  const profileLock = await acquireSshProfileLock(
    inspection.profileRoot,
    options,
  );
  const stageState = { mutationAttempted: false };
  try {
    return await stageSshHostContextLocked(
      inspection,
      options,
      profileLock,
      stageState,
    );
  } catch (error) {
    if (stageState.mutationAttempted) {
      throw new WslHostError(
        `${error instanceof Error ? error.message : String(error)}; the SSH settings mutation outcome is uncertain, so the owned profile lock, byte backup, and persistent run metadata were retained for recovery.`,
        {
          phase: "ssh-profile-mutation",
          runDirectory: options.runDirectory,
          metadataPath: sshRunMetadataPath(options.runDirectory),
          profileLockPath: profileLock.path,
        },
      );
    }
    let releaseFailure;
    try {
      const release = await releaseSshProfileLock({
        profileLockPath: profileLock.path,
        profileLockToken: profileLock.token,
      });
      if (!release.released) releaseFailure = release.reason;
    } catch (releaseError) {
      releaseFailure = releaseError instanceof Error
        ? releaseError.message
        : String(releaseError);
    }
    if (releaseFailure !== undefined) {
      throw new WslHostError(
        `${error instanceof Error ? error.message : String(error)}; additionally, the SSH profile lock was retained: ${releaseFailure}`,
      );
    }
    throw error;
  }
}

/**
 * @param {Awaited<ReturnType<typeof stageSshHostContext>>} context
 * @param {{
 *   distribution: string,
 *   productId: string,
 *   productVersion: string,
 *   productVsix: string,
 *   productPayloadSha256: string,
 *   harnessId: string,
 *   harnessVersion: string,
 *   harnessVsix: string
 * }} options
 */
export async function installSshRemoteExtensions(context, options) {
  const productVsix = await toWslPath(
    options.distribution,
    options.productVsix,
  );
  const harnessVsix = await toWslPath(
    options.distribution,
    options.harnessVsix,
  );
  for (const extensionVsix of [productVsix, harnessVsix]) {
    await runWsl(options.distribution, [
      "env",
      ...context.remoteToolEnvironment,
      context.codeServer,
      "--server-data-dir",
      context.agentRoot,
      "--extensions-dir",
      context.remoteExtensionsDir,
      "--user-data-dir",
      path.posix.join(context.agentRoot, "data"),
      "--install-extension",
      extensionVsix,
      "--force",
    ], { timeoutMs: 120_000 });
  }
  const productExtensionPath = path.posix.join(
    context.remoteExtensionsDir,
    `${options.productId}-${options.productVersion}`,
  );
  const harnessExtensionPath = path.posix.join(
    context.remoteExtensionsDir,
    `${options.harnessId}-${options.harnessVersion}`,
  );
  await Promise.all([
    runWsl(options.distribution, [
      "test",
      "-f",
      path.posix.join(productExtensionPath, "package.json"),
    ]),
    runWsl(options.distribution, [
      "test",
      "-f",
      path.posix.join(harnessExtensionPath, "package.json"),
    ]),
  ]);
  const payloadResult = await runWsl(options.distribution, [
    "sha256sum",
    path.posix.join(productExtensionPath, "dist", "extension.js"),
  ]);
  const payloadSha256 = payloadResult.stdout.trim().split(/\s+/u)[0];
  if (payloadSha256 !== options.productPayloadSha256) {
    throw new WslHostError(
      `Installed product payload SHA-256 mismatch: ${String(payloadSha256)}`,
    );
  }
  return {
    productExtensionPath,
    harnessExtensionPath,
    productPayloadSha256: payloadSha256,
  };
}

/**
 * @param {string} distribution
 * @param {string} root
 * @param {string} label
 */
async function inspectOwnedWorkspaceRoot(distribution, root, label) {
  const normalized = requireOwnedLinuxRoot(root, label);
  const symlink = await runWsl(
    distribution,
    ["test", "-L", normalized],
    { allowFailure: true, timeoutMs: 10_000 },
  );
  if (symlink.code === 0) {
    throw new WslHostError(`${label} must not be a symbolic link.`);
  }
  if (symlink.code !== 1) {
    throw new WslHostError(
      `Unable to verify ${label}: ${symlink.stderr.trim()}`,
    );
  }
  return await requireCanonicalRemotePath(distribution, normalized, label);
}

/**
 * @param {string} distribution
 * @param {string} candidate
 */
async function remotePathExists(distribution, candidate) {
  const result = await runWsl(
    distribution,
    ["test", "-e", candidate],
    { allowFailure: true, timeoutMs: 10_000 },
  );
  if (result.code === 0) return true;
  if (result.code === 1) return false;
  throw new WslHostError(
    `Unable to inspect remote path ${candidate}: ${result.stderr.trim()}`,
  );
}

/**
 * @param {{
 *   distribution: string,
 *   workspaceRoot: string,
 *   workspaceRunRoot: string,
 *   workspaceRunId: string,
 *   workspaceIdentityToken: string
 * }} options
 */
async function removeOwnedRemoteWorkspace(options) {
  const workspaceRoot = await inspectOwnedWorkspaceRoot(
    options.distribution,
    options.workspaceRoot,
    "SSH workspace root",
  );
  const expectedRunRoot = path.posix.join(
    workspaceRoot,
    `verilog-toolkit-m6-${options.workspaceRunId}`,
  );
  if (
    options.workspaceRunRoot !== expectedRunRoot
    || path.posix.basename(expectedRunRoot)
      !== `verilog-toolkit-m6-${options.workspaceRunId}`
  ) {
    throw new WslHostError(
      `Refusing to remove an unexpected SSH workspace path: ${options.workspaceRunRoot}`,
    );
  }
  if (!await remotePathExists(options.distribution, expectedRunRoot)) {
    return { removed: true, mode: "already-absent" };
  }
  const runRootSymlink = await runWsl(
    options.distribution,
    ["test", "-L", expectedRunRoot],
    { allowFailure: true, timeoutMs: 10_000 },
  );
  if (runRootSymlink.code === 0) {
    throw new WslHostError(
      `Refusing to remove a symbolic-link SSH workspace: ${expectedRunRoot}`,
    );
  }
  if (runRootSymlink.code !== 1) {
    throw new WslHostError(
      `Unable to verify the SSH workspace root: ${runRootSymlink.stderr.trim()}`,
    );
  }
  const canonicalRunRoot = await requireCanonicalRemotePath(
    options.distribution,
    expectedRunRoot,
    "SSH workspace run root",
  );
  if (
    canonicalRunRoot !== expectedRunRoot
    || path.posix.dirname(canonicalRunRoot) !== workspaceRoot
  ) {
    throw new WslHostError(
      `SSH workspace run root escaped its canonical parent: ${canonicalRunRoot}`,
    );
  }
  const markerPath = path.posix.join(
    canonicalRunRoot,
    sshWorkspaceMarkerFile,
  );
  const markerType = await Promise.all([
    runWsl(options.distribution, ["test", "-f", markerPath], {
      allowFailure: true,
      timeoutMs: 10_000,
    }),
    runWsl(options.distribution, ["test", "-L", markerPath], {
      allowFailure: true,
      timeoutMs: 10_000,
    }),
  ]);
  if (
    markerType[1].code === 0
    || (markerType[0].code !== 0 && markerType[0].code !== 1)
    || (markerType[1].code !== 0 && markerType[1].code !== 1)
  ) {
    throw new WslHostError(
      `SSH workspace identity marker must be a regular, non-link file: ${markerPath}`,
    );
  }
  const markerRead = await runWsl(
    options.distribution,
    ["cat", markerPath],
    { allowFailure: true, timeoutMs: 10_000 },
  );
  if (markerRead.code !== 0) {
    const entries = await runWsl(
      options.distribution,
      [
        "find",
        canonicalRunRoot,
        "-mindepth",
        "1",
        "-maxdepth",
        "1",
        "-print",
        "-quit",
      ],
      { timeoutMs: 10_000 },
    );
    if (entries.stdout.trim() !== "") {
      throw new WslHostError(
        `Refusing to remove a non-empty SSH workspace without an identity marker: ${canonicalRunRoot}`,
      );
    }
    await runWsl(
      options.distribution,
      ["rmdir", "--", canonicalRunRoot],
      { timeoutMs: 10_000 },
    );
    return { removed: true, mode: "empty-root-after-failed-creation" };
  }
  const marker = JSON.parse(markerRead.stdout);
  if (
    marker.protocolVersion !== 1
    || marker.mode !== "ssh-remote"
    || marker.workspaceRoot !== workspaceRoot
    || marker.workspaceRunRoot !== canonicalRunRoot
    || marker.workspaceRunId !== options.workspaceRunId
    || marker.workspaceIdentityToken !== options.workspaceIdentityToken
  ) {
    throw new WslHostError(
      `SSH workspace identity marker mismatch: ${markerPath}`,
    );
  }
  await runWsl(
    options.distribution,
    ["rm", "-rf", "--", canonicalRunRoot],
    { timeoutMs: 30_000 },
  );
  if (await remotePathExists(options.distribution, canonicalRunRoot)) {
    throw new WslHostError(
      `SSH workspace remains after cleanup: ${canonicalRunRoot}`,
    );
  }
  return { removed: true, mode: "identity-verified" };
}

/**
 * @param {{
 *   distribution: string,
 *   hostAlias: string,
 *   workspaceRoot: string,
 *   rootOneName: string,
 *   rootTwoName: string,
 *   fixtureOneWindows: string,
 *   fixtureTwoWindows: string,
 *   workspaceFileWindows: string,
 *   runDirectory: string,
 *   runId: string,
 *   settings: Record<string, unknown>
 * }} options
 */
export async function createSshWorkspace(options) {
  const workspaceRoot = await inspectOwnedWorkspaceRoot(
    options.distribution,
    options.workspaceRoot,
    "SSH workspace root",
  );
  const workspaceRunRoot = path.posix.join(
    workspaceRoot,
    `verilog-toolkit-m6-${options.runId}`,
  );
  if (await remotePathExists(options.distribution, workspaceRunRoot)) {
    throw new WslHostError(
      `Refusing to reuse remote workspace path: ${workspaceRunRoot}`,
    );
  }
  const workspaceIdentityToken = randomUUID();
  const rootOneWsl = path.posix.join(workspaceRunRoot, options.rootOneName);
  const rootTwoWsl = path.posix.join(workspaceRunRoot, options.rootTwoName);
  const workspaceMarkerWindowsPath = path.join(
    options.runDirectory,
    "ssh-workspace-marker.json",
  );
  const workspaceMarkerPath = path.posix.join(
    workspaceRunRoot,
    sshWorkspaceMarkerFile,
  );
  const workspaceMetadata = {
    status: "planned",
    workspaceRoot,
    workspaceRunRoot,
    workspaceRunId: options.runId,
    workspaceIdentityToken,
    workspaceMarkerPath,
    workspaceMarkerWindowsPath,
  };
  await updateSshRunMetadata(options.runDirectory, (current) => ({
    ...current,
    workspace: workspaceMetadata,
  }));
  let workspaceCreated = false;
  try {
    await runWsl(options.distribution, ["mkdir", workspaceRunRoot]);
    workspaceCreated = true;
    await writeJsonAtomic(workspaceMarkerWindowsPath, {
      protocolVersion: 1,
      mode: "ssh-remote",
      ...workspaceMetadata,
    });
    await runWsl(options.distribution, [
      "cp",
      await toWslPath(options.distribution, workspaceMarkerWindowsPath),
      workspaceMarkerPath,
    ]);
    await updateSshRunMetadata(options.runDirectory, (current) => ({
      ...current,
      workspace: {
        ...workspaceMetadata,
        status: "created",
      },
    }));
    await runWsl(options.distribution, [
      "cp",
      "-a",
      await toWslPath(options.distribution, options.fixtureOneWindows),
      rootOneWsl,
    ]);
    await runWsl(options.distribution, [
      "cp",
      "-a",
      await toWslPath(options.distribution, options.fixtureTwoWindows),
      rootTwoWsl,
    ]);
    const authority = `ssh-remote+${options.hostAlias}`;
    const rootOneUri = remoteUri(authority, rootOneWsl);
    const rootTwoUri = remoteUri(authority, rootTwoWsl);
    const workspaceWsl = path.posix.join(
      workspaceRunRoot,
      "workspace.code-workspace",
    );
    await writeFile(options.workspaceFileWindows, `${JSON.stringify({
      folders: [
        { name: options.rootOneName, uri: rootOneUri },
        { name: options.rootTwoName, uri: rootTwoUri },
      ],
      settings: options.settings,
    }, null, 2)}\n`, "utf8");
    await runWsl(options.distribution, [
      "cp",
      await toWslPath(options.distribution, options.workspaceFileWindows),
      workspaceWsl,
    ]);
    return {
      authority,
      workspaceRoot,
      workspaceRunRoot,
      workspaceRunId: options.runId,
      workspaceIdentityToken,
      workspaceMarkerPath,
      workspaceWsl,
      rootOneWsl,
      rootTwoWsl,
      rootOneUri,
      rootTwoUri,
    };
  } catch (error) {
    let cleanupError;
    try {
      if (workspaceCreated) {
        await removeOwnedRemoteWorkspace({
          distribution: options.distribution,
          workspaceRoot,
          workspaceRunRoot,
          workspaceRunId: options.runId,
          workspaceIdentityToken,
        });
      }
      await updateSshRunMetadata(options.runDirectory, (current) => ({
        ...current,
        workspace: {
          ...workspaceMetadata,
          status: workspaceCreated
            ? "cleaned-after-creation-error"
            : "rejected-existing-path",
          lastError: error instanceof Error ? error.message : String(error),
        },
      }));
    } catch (failure) {
      cleanupError = failure;
      try {
        await updateSshRunMetadata(options.runDirectory, (current) => ({
          ...current,
          workspace: {
            ...workspaceMetadata,
            status: "cleanup-failed",
            lastError: failure instanceof Error
              ? failure.message
              : String(failure),
          },
        }));
      } catch {
        // The original creation error remains authoritative.
      }
    }
    if (cleanupError !== undefined) {
      throw new WslHostError(
        `${error instanceof Error ? error.message : String(error)}; workspace cleanup also failed: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
      );
    }
    throw error;
  }
}

/**
 * Revalidates the canonical profile, settings, and lock paths captured before
 * mutation. This is intentionally re-run after writing the restore candidate
 * and immediately before lock release.
 *
 * @param {SshCleanupContext} context
 */
export async function assertSshCleanupIdentity(context) {
  const expectedProfileRoot = path.resolve(context.profileRoot);
  const expectedSettingsPath = path.resolve(context.profileSettingsPath);
  const expectedLockPath = path.resolve(context.profileLockPath);
  const [canonicalProfileRoot, settingsStats, lockStats] = await Promise.all([
    realpath(context.profileRoot),
    lstat(context.profileSettingsPath),
    lstat(context.profileLockPath),
  ]);
  const [canonicalSettingsPath, canonicalLockPath] = await Promise.all([
    realpath(context.profileSettingsPath),
    realpath(context.profileLockPath),
  ]);
  const lockMarker = JSON.parse(
    await readFile(context.profileLockPath, "utf8"),
  );
  if (
    canonicalProfileRoot !== expectedProfileRoot
    || canonicalSettingsPath !== expectedSettingsPath
    || canonicalLockPath !== expectedLockPath
    || !settingsStats.isFile()
    || settingsStats.isSymbolicLink()
    || !lockStats.isFile()
    || lockStats.isSymbolicLink()
    || path.dirname(expectedSettingsPath) !==
      path.join(expectedProfileRoot, "user-data", "User")
    || path.dirname(expectedLockPath) !== expectedProfileRoot
    || lockMarker.protocolVersion !== 1
    || lockMarker.profileRoot !== expectedProfileRoot
    || lockMarker.token !== context.profileLockToken
    || lockMarker.ownerPid !== process.pid
  ) {
    throw new WslHostError(
      "SSH cleanup identity no longer matches the canonical profile snapshot.",
    );
  }
}

/**
 * @param {SshCleanupContext & {
 *   configFileSha256: string,
 *   connection: {configFile: string}
 * }} context
 */
export async function assertSshStagedStateCurrent(context) {
  await assertSshCleanupIdentity(context);
  const [settings, configText] = await Promise.all([
    readFile(context.profileSettingsPath),
    readFile(context.connection.configFile, "utf8"),
  ]);
  assertControlledSshConfigText(configText);
  if (
    createHash("sha256").update(settings).digest("hex")
      !== context.settingsStagedSha256
    || createHash("sha256").update(configText).digest("hex")
      !== context.configFileSha256
  ) {
    throw new WslHostError(
      "The staged SSH settings or original config changed before launch.",
    );
  }
}

/**
 * @param {SshCleanupContext} context
 * @param {{
 *   distribution: string
 * }} options
 */
export async function cleanupSshHostContext(context, options) {
  const failures = [];
  let settingsRestored = false;
  let workspaceRemoved;
  let lockReleased = false;
  let temporarySettings;
  try {
    const metadata = await readSshRunMetadata(context.runDirectory);
    if (
      metadata === undefined
      || metadata.mode !== "ssh-remote"
      || metadata.runToken !== context.runToken
      || metadata.profileSettingsPath !== context.profileSettingsPath
      || metadata.settingsBackupPath !== context.settingsBackupPath
    ) {
      throw new Error(
        "Persistent SSH run metadata does not match the active context.",
      );
    }
    await assertSshCleanupIdentity(context);
    temporarySettings =
      `${context.profileSettingsPath}.${String(process.pid)}.${randomUUID()}.restore.tmp`;
    const current = await readFile(context.profileSettingsPath);
    if (!current.equals(context.settingsBefore)) {
      const currentSha256 = createHash("sha256").update(current).digest("hex");
      if (currentSha256 !== context.settingsStagedSha256) {
        throw new Error(
          "The isolated SSH profile settings changed outside the owned run.",
        );
      }
      await writeFile(temporarySettings, context.settingsBefore);
      await assertSshCleanupIdentity(context);
      await rename(temporarySettings, context.profileSettingsPath);
      const restored = await readFile(context.profileSettingsPath);
      if (!restored.equals(context.settingsBefore)) {
        throw new Error("Restored settings bytes do not match the original.");
      }
    }
    settingsRestored = true;
  } catch (error) {
    failures.push(
      `Unable to restore the isolated SSH profile settings: ${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    if (temporarySettings !== undefined) {
      try {
        await rm(temporarySettings, { force: true });
      } catch (error) {
        failures.push(
          `Unable to remove the temporary SSH settings file: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  if (settingsRestored) {
    try {
      const metadata = await readSshRunMetadata(context.runDirectory);
      if (
        metadata?.workspace !== null
        && metadata?.workspace !== undefined
        && metadata.workspace.status !== "rejected-existing-path"
      ) {
        await removeOwnedRemoteWorkspace({
          distribution: options.distribution,
          workspaceRoot: metadata.workspace.workspaceRoot,
          workspaceRunRoot: metadata.workspace.workspaceRunRoot,
          workspaceRunId: metadata.workspace.workspaceRunId,
          workspaceIdentityToken:
            metadata.workspace.workspaceIdentityToken,
        });
        workspaceRemoved = true;
      } else {
        workspaceRemoved = metadata?.workspace?.status ===
            "rejected-existing-path"
          ? undefined
          : true;
      }
    } catch (error) {
      workspaceRemoved = false;
      failures.push(
        `Unable to remove the owned SSH workspace: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    try {
      const release = await releaseSshProfileLock(context);
      lockReleased = release.released;
      if (!release.released) {
        failures.push(
          `Unable to release the owned SSH profile lock: ${release.reason}`,
        );
      }
    } catch (error) {
      failures.push(
        `Unable to release the owned SSH profile lock: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    try {
      await updateSshRunMetadata(context.runDirectory, (current) => ({
        ...current,
        status: failures.length === 0
          ? "profile-restored"
          : "profile-restored-with-errors",
        restoredAt: new Date().toISOString(),
        settingsRestored,
        lockReleased,
        workspace: current.workspace === null
          || current.workspace === undefined
          ? current.workspace
          : current.workspace.status === "rejected-existing-path"
            ? {
                ...current.workspace,
                cleanup: "not-owned",
              }
          : {
              ...current.workspace,
              status: workspaceRemoved === true
                ? "cleaned"
                : "cleanup-failed",
            },
      }));
    } catch (error) {
      failures.push(
        `Unable to persist the SSH cleanup outcome: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  return {
    passed: failures.length === 0,
    failures,
    settingsRestored,
    workspaceRemoved,
    lockReleased,
  };
}

/**
 * Restores the isolated SSH profile only after run-owned processes have
 * stopped, removes the run-owned workspace, and deletes the run directory only
 * after recovery material is no longer needed.
 *
 * @param {SshCleanupContext} context
 * @param {{
 *   distribution: string,
 *   repositoryRoot: string,
 *   runOwnership: import("./ownership.mjs").RunOwnership,
 *   keepRunDirectory: boolean,
 *   processesStopped: boolean
 * }} options
 * @param {Record<string, any>} result
 */
export async function finalizeSshHostContext(context, options, result) {
  let cleanup;
  if (!options.processesStopped) {
    cleanup = {
      passed: false,
      failures: [
        "Refusing to restore the SSH profile while run-owned processes may still be alive.",
      ],
      settingsRestored: false,
      workspaceRemoved: false,
      lockReleased: false,
    };
  } else {
    try {
      cleanup = await cleanupSshHostContext(context, options);
    } catch (error) {
      cleanup = {
        passed: false,
        failures: [
          `Unable to clean the owned SSH context: ${error instanceof Error ? error.message : String(error)}`,
        ],
        settingsRestored: false,
        workspaceRemoved: false,
        lockReleased: false,
      };
    }
  }
  result.profileSettingsRestored = cleanup.settingsRestored;
  let workspaceRunRoot = null;
  try {
    workspaceRunRoot = (
      await readSshRunMetadata(context.runDirectory)
    )?.workspace?.workspaceRunRoot ?? null;
  } catch {
    // Cleanup failure already remains visible through the retained metadata.
  }
  result.remoteWorkspaceCleanup = {
    path: workspaceRunRoot,
    removed: cleanup.workspaceRemoved,
  };
  result.profileLockReleased = cleanup.lockReleased;
  if (result.profileSettings !== undefined) {
    result.profileSettings.restored = cleanup.settingsRestored;
    if (cleanup.settingsRestored) {
      try {
        const restored = await readFile(context.profileSettingsPath);
        const restoredSha256 = createHash("sha256")
          .update(restored)
          .digest("hex");
        result.profileSettings.restoredSha256 = restoredSha256;
        if (
          result.profileSettings.beforeSha256 !== undefined
          && restoredSha256 !== result.profileSettings.beforeSha256
        ) {
          cleanup.passed = false;
          cleanup.failures.push(
            "Restored SSH settings hash does not match the pre-run hash.",
          );
        }
      } catch (error) {
        cleanup.passed = false;
        cleanup.failures.push(
          `Unable to hash the restored SSH settings: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }
  if (!cleanup.passed) {
    result.passed = false;
    result.cleanup = {
      ...result.cleanup,
      passed: false,
      status: "failed",
      failures: [
        ...(result.cleanup?.failures ?? []),
        ...cleanup.failures,
      ],
    };
  }
  const runRoot = path.join(
    options.repositoryRoot,
    ".research",
    "wsl-host-runs",
  );
  const removeRunDirectory = !options.keepRunDirectory
    && result.passed === true
    && cleanup.passed
    && cleanup.settingsRestored
    && cleanup.lockReleased;
  if (removeRunDirectory) {
    try {
      const [canonicalRunRoot, canonicalRunDirectory] = await Promise.all([
        realpath(runRoot),
        realpath(context.runDirectory),
      ]);
      if (
        canonicalRunRoot !== path.resolve(runRoot)
        || canonicalRunDirectory !== path.resolve(context.runDirectory)
      ) {
        throw new Error(
          "SSH run root or directory traverses a symbolic link or junction.",
        );
      }
      const verified = await verifyRunDirectoryOwnership(
        runRoot,
        context.runDirectory,
        options.runOwnership,
        options.repositoryRoot,
      );
      if (!verified) {
        throw new Error("Run-directory ownership verification failed.");
      }
      await rm(context.runDirectory, {
        recursive: true,
        force: false,
        maxRetries: 40,
        retryDelay: 500,
      });
      result.artifacts = {
        ...result.artifacts,
        runDirectoryRetained: false,
      };
    } catch (error) {
      result.passed = false;
      result.cleanup = {
        ...result.cleanup,
        passed: false,
        status: "failed",
        failures: [
          ...(result.cleanup?.failures ?? []),
          `SSH run-directory cleanup failed: ${error instanceof Error ? error.message : String(error)}`,
        ],
      };
    }
  } else {
    result.artifacts = {
      ...result.artifacts,
      runDirectoryRetained: true,
    };
  }
  return cleanup;
}
