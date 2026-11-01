/** @typedef {"deadline" | "host-result-hang" | "failure"} CleanupTest */
/** @typedef {"wsl" | "ssh-remote"} RemoteMode */

/**
 * @typedef {{
 *   cleanupTest?: CleanupTest,
 *   executeRecovery: boolean,
 *   keep: boolean,
 *   remoteMode?: RemoteMode,
 *   realVhdlLs?: boolean,
 *   recoverRun?: string,
 *   resultPath?: string,
 *   sshHost?: string,
 *   sshPort?: number,
 *   sshProfileRoot?: string,
 *   sshWorkspaceRoot?: string,
 *   vsix?: string,
 *   timeoutMs: number
 * }} CliOptions
 */

export class WslHostError extends Error {
  /**
   * @param {string} message
   * @param {unknown} [details]
   */
  constructor(message, details) {
    super(message);
    this.name = "WslHostError";
    this.details = details;
  }
}

const cleanupTests = new Set(["deadline", "host-result-hang", "failure"]);
const remoteModes = new Set(["wsl", "ssh-remote"]);

/**
 * @param {readonly string[]} argv
 * @returns {CliOptions}
 */
export function parseArguments(argv) {
  /** @type {CliOptions} */
  const options = {
    cleanupTest: undefined,
    executeRecovery: false,
    keep: false,
    recoverRun: undefined,
    vsix: undefined,
    timeoutMs: 180_000,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--keep") {
      options.keep = true;
    } else if (argument === "--real-vhdl-ls") {
      options.realVhdlLs = true;
    } else if (argument.startsWith("--remote-mode=")) {
      options.remoteMode =
        /** @type {RemoteMode} */ (argument.slice("--remote-mode=".length));
    } else if (argument === "--remote-mode") {
      const value = argv[index + 1];
      if (!value) throw new Error("--remote-mode requires a following value.");
      options.remoteMode = /** @type {RemoteMode} */ (value);
      index += 1;
    } else if (argument.startsWith("--ssh-profile-root=")) {
      options.sshProfileRoot =
        argument.slice("--ssh-profile-root=".length);
    } else if (argument === "--ssh-profile-root") {
      options.sshProfileRoot = argv[index + 1];
      if (!options.sshProfileRoot) {
        throw new Error("--ssh-profile-root requires a following path.");
      }
      index += 1;
    } else if (argument.startsWith("--ssh-host=")) {
      options.sshHost = argument.slice("--ssh-host=".length);
    } else if (argument === "--ssh-host") {
      options.sshHost = argv[index + 1];
      if (!options.sshHost) {
        throw new Error("--ssh-host requires a following value.");
      }
      index += 1;
    } else if (argument.startsWith("--ssh-port=")) {
      options.sshPort = Number(argument.slice("--ssh-port=".length));
    } else if (argument === "--ssh-port") {
      options.sshPort = Number(argv[index + 1]);
      index += 1;
    } else if (argument.startsWith("--ssh-workspace-root=")) {
      options.sshWorkspaceRoot =
        argument.slice("--ssh-workspace-root=".length);
    } else if (argument === "--ssh-workspace-root") {
      options.sshWorkspaceRoot = argv[index + 1];
      if (!options.sshWorkspaceRoot) {
        throw new Error("--ssh-workspace-root requires a following path.");
      }
      index += 1;
    } else if (argument.startsWith("--result=")) {
      options.resultPath = argument.slice("--result=".length);
    } else if (argument === "--result") {
      options.resultPath = argv[index + 1];
      if (!options.resultPath) {
        throw new Error("--result requires a following path.");
      }
      index += 1;
    } else if (argument.startsWith("--vsix=")) {
      options.vsix = argument.slice("--vsix=".length);
    } else if (argument === "--vsix") {
      const value = argv[index + 1];
      if (!value) throw new Error("--vsix requires a following path.");
      options.vsix = value;
      index += 1;
    } else if (argument.startsWith("--timeout-ms=")) {
      options.timeoutMs = Number(argument.slice("--timeout-ms=".length));
    } else if (argument === "--timeout-ms") {
      options.timeoutMs = Number(argv[index + 1]);
      index += 1;
    } else if (argument.startsWith("--cleanup-test=")) {
      options.cleanupTest =
        /** @type {CleanupTest} */ (argument.slice("--cleanup-test=".length));
    } else if (argument === "--cleanup-test") {
      const value = argv[index + 1];
      if (!value) {
        throw new Error("--cleanup-test requires a following value.");
      }
      options.cleanupTest = /** @type {CleanupTest} */ (value);
      index += 1;
    } else if (argument.startsWith("--recover-run=")) {
      options.recoverRun = argument.slice("--recover-run=".length);
    } else if (argument === "--recover-run") {
      options.recoverRun = argv[index + 1];
      if (!options.recoverRun) {
        throw new Error("--recover-run requires a following path or run ID.");
      }
      index += 1;
    } else if (argument === "--execute-recovery") {
      options.executeRecovery = true;
    } else {
      throw new Error(`Unknown argument: ${argument}`);
    }
  }
  if (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 10_000) {
    throw new Error("--timeout-ms must be an integer of at least 10000.");
  }
  if (
    options.cleanupTest !== undefined
    && !cleanupTests.has(options.cleanupTest)
  ) {
    throw new Error(
      "--cleanup-test must be deadline, host-result-hang, or failure.",
    );
  }
  if (options.executeRecovery && options.recoverRun === undefined) {
    throw new Error("--execute-recovery requires --recover-run.");
  }
  const remoteMode = options.remoteMode ?? "wsl";
  if (!remoteModes.has(remoteMode)) {
    throw new Error("--remote-mode must be wsl or ssh-remote.");
  }
  const sshOptions = [
    options.sshProfileRoot,
    options.sshHost,
    options.sshPort,
    options.sshWorkspaceRoot,
  ];
  if (remoteMode === "ssh-remote") {
    if (
      sshOptions.some((value) => value === undefined)
      || options.resultPath === undefined
    ) {
      throw new Error(
        "--remote-mode=ssh-remote requires --ssh-profile-root, --ssh-host, --ssh-port, --ssh-workspace-root, and --result.",
      );
    }
    if (!options.sshProfileRoot || !options.sshHost
      || options.sshPort === undefined
      || !options.sshWorkspaceRoot || !options.resultPath) {
      throw new Error("SSH mode arguments must not be empty.");
    }
    if (
      !/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(options.sshHost)
      || options.sshHost.startsWith("-")
    ) {
      throw new Error("--ssh-host must be a controlled non-option alias.");
    }
    if (
      !Number.isSafeInteger(options.sshPort)
      || options.sshPort < 1024
      || options.sshPort > 65535
    ) {
      throw new Error("--ssh-port must be an integer from 1024 to 65535.");
    }
  } else if (sshOptions.some((value) => value !== undefined)) {
    throw new Error(
      "--ssh-profile-root, --ssh-host, --ssh-port, and --ssh-workspace-root are only valid with --remote-mode=ssh-remote.",
    );
  }
  return options;
}
