/** @typedef {"deadline" | "host-result-hang" | "failure"} CleanupTest */

/**
 * @typedef {{
 *   cleanupTest: CleanupTest | undefined,
 *   executeRecovery: boolean,
 *   keep: boolean,
 *   recoverRun: string | undefined,
 *   vsix: string | undefined,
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
  return options;
}
