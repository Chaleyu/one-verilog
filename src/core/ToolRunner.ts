import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

export type ToolRunErrorCode =
  | "aborted"
  | "exit"
  | "output-limit"
  | "spawn"
  | "timeout";

export interface ToolRunOptions {
  readonly executable: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly input?: string | Uint8Array;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
  readonly signal?: AbortSignal;
}

export interface ToolRunResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

interface ToolRunErrorDetails {
  readonly stdout?: string;
  readonly stderr?: string;
  readonly exitCode?: number | null;
  readonly signal?: NodeJS.Signals | null;
}

export class ToolRunError extends Error {
  public readonly name = "ToolRunError";

  public constructor(
    public readonly code: ToolRunErrorCode,
    message: string,
    public readonly details: ToolRunErrorDetails = {},
  ) {
    super(message);
  }
}

interface PendingFailure {
  readonly code: ToolRunErrorCode;
  readonly message: string;
}

const WINDOWS_FAILURE_SETTLEMENT_MS = 1_000;

function validateRunOptions(options: ToolRunOptions): void {
  if (!options.executable.trim()) {
    throw new TypeError("Tool executable must not be empty.");
  }
  if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) {
    throw new RangeError("Tool timeout must be a positive finite number.");
  }
  if (
    !Number.isSafeInteger(options.maxOutputBytes)
    || options.maxOutputBytes <= 0
  ) {
    throw new RangeError("Tool output limit must be a positive safe integer.");
  }
  if (options.args?.some((argument) => typeof argument !== "string")) {
    throw new TypeError("Every tool argument must be a string.");
  }
}

export class ToolRunner {
  private readonly activeProcesses = new Set<ChildProcessWithoutNullStreams>();
  private readonly activeTerminators = new Map<
    ChildProcessWithoutNullStreams,
    (failure: PendingFailure) => void
  >();

  public async run(options: ToolRunOptions): Promise<ToolRunResult> {
    validateRunOptions(options);
    if (options.signal?.aborted) {
      throw new ToolRunError("aborted", "Tool execution was cancelled.");
    }

    return await new Promise<ToolRunResult>((resolve, reject) => {
      let child: ChildProcessWithoutNullStreams;
      try {
        child = spawn(options.executable, [...(options.args ?? [])], {
          cwd: options.cwd,
          env: options.env,
          shell: false,
          stdio: ["pipe", "pipe", "pipe"],
          detached: process.platform !== "win32",
          windowsHide: true,
        });
      } catch (error) {
        reject(
          new ToolRunError(
            "spawn",
            `Unable to start tool: ${error instanceof Error ? error.message : String(error)}`,
          ),
        );
        return;
      }

      this.activeProcesses.add(child);
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let outputBytes = 0;
      let pendingFailure: PendingFailure | undefined;
      let timeoutHandle: NodeJS.Timeout | undefined;
      let forceKillHandle: NodeJS.Timeout | undefined;
      let windowsFailureSettlementHandle: NodeJS.Timeout | undefined;
      let abortListener: (() => void) | undefined;
      let terminatorStarted = false;
      let launcherExited = false;
      let settled = false;
      let cleanedUp = false;
      let taskkillFallbackIssued = false;

      const killLauncherWithOwnedHandle = (): void => {
        if (
          settled
          || taskkillFallbackIssued
          || launcherExited
          || child.exitCode !== null
          || child.signalCode !== null
          || child.killed
        ) {
          return;
        }
        taskkillFallbackIssued = true;
        child.kill();
      };

      const destroyOwnedStreams = (): void => {
        child.stdin.destroy();
        child.stdout.destroy();
        child.stderr.destroy();
      };

      const cleanup = (): void => {
        if (cleanedUp) {
          return;
        }
        cleanedUp = true;
        if (timeoutHandle !== undefined) {
          clearTimeout(timeoutHandle);
        }
        if (forceKillHandle !== undefined) {
          clearTimeout(forceKillHandle);
        }
        if (windowsFailureSettlementHandle !== undefined) {
          clearTimeout(windowsFailureSettlementHandle);
        }
        if (abortListener !== undefined) {
          options.signal?.removeEventListener("abort", abortListener);
        }
        this.activeTerminators.delete(child);
        this.activeProcesses.delete(child);
      };

      const settleRun = (
        exitCode: number | null,
        signal: NodeJS.Signals | null,
      ): void => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();

        const stdout = Buffer.concat(stdoutChunks).toString("utf8");
        const stderr = Buffer.concat(stderrChunks).toString("utf8");
        const details = { stdout, stderr, exitCode, signal };
        if (pendingFailure !== undefined) {
          reject(
            new ToolRunError(
              pendingFailure.code,
              pendingFailure.message,
              details,
            ),
          );
          return;
        }
        if (exitCode !== 0) {
          reject(
            new ToolRunError(
              "exit",
              `Tool exited with code ${String(exitCode)}.`,
              details,
            ),
          );
          return;
        }
        resolve({ stdout, stderr, exitCode });
      };

      const terminateProcessTree = (): void => {
        if (terminatorStarted || child.pid === undefined) {
          return;
        }
        terminatorStarted = true;
        if (process.platform === "win32") {
          if (
            launcherExited
            || child.exitCode !== null
            || child.signalCode !== null
          ) {
            return;
          }
          try {
            const killer = spawn(
              "taskkill.exe",
              ["/PID", String(child.pid), "/T", "/F"],
              {
                shell: false,
                stdio: "ignore",
                windowsHide: true,
              },
            );
            killer.once("error", killLauncherWithOwnedHandle);
            killer.once("close", (exitCode) => {
              if (exitCode !== 0) {
                killLauncherWithOwnedHandle();
              }
            });
            killer.unref();
          } catch {
            killLauncherWithOwnedHandle();
          }
          return;
        }

        try {
          process.kill(-child.pid, "SIGTERM");
        } catch {
          child.kill();
        }
        forceKillHandle = setTimeout(() => {
          try {
            process.kill(-child.pid!, "SIGKILL");
          } catch {
            if (child.exitCode === null && child.signalCode === null) {
              child.kill("SIGKILL");
            }
          }
        }, 500);
        forceKillHandle.unref();
      };

      const settleFailure = (failure: PendingFailure): void => {
        if (settled) {
          return;
        }
        pendingFailure ??= failure;
        terminateProcessTree();

        if (
          process.platform === "win32"
          && windowsFailureSettlementHandle === undefined
        ) {
          windowsFailureSettlementHandle = setTimeout(() => {
            if (child.exitCode === null && child.signalCode === null) {
              killLauncherWithOwnedHandle();
              child.unref();
            }
            destroyOwnedStreams();
            settleRun(child.exitCode, child.signalCode);
          }, WINDOWS_FAILURE_SETTLEMENT_MS);
          windowsFailureSettlementHandle.unref();
        }
      };
      this.activeTerminators.set(child, settleFailure);

      const appendOutput = (target: Buffer[], chunk: Buffer | string): void => {
        if (pendingFailure !== undefined) {
          return;
        }
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (outputBytes + bytes.length > options.maxOutputBytes) {
          settleFailure({
            code: "output-limit",
            message: `Tool output exceeded ${String(options.maxOutputBytes)} bytes.`,
          });
          return;
        }
        outputBytes += bytes.length;
        target.push(bytes);
      };

      child.stdout.on("data", (chunk: Buffer | string) => {
        appendOutput(stdoutChunks, chunk);
      });
      child.stderr.on("data", (chunk: Buffer | string) => {
        appendOutput(stderrChunks, chunk);
      });
      child.stdout.on("error", (error: Error) => {
        settleFailure({
          code: "spawn",
          message: `Unable to read tool stdout: ${error.message}`,
        });
      });
      child.stderr.on("error", (error: Error) => {
        settleFailure({
          code: "spawn",
          message: `Unable to read tool stderr: ${error.message}`,
        });
      });
      child.stdin.on("error", (error: NodeJS.ErrnoException) => {
        if (error.code !== "EPIPE" && pendingFailure === undefined) {
          settleFailure({
            code: "spawn",
            message: `Unable to write tool stdin: ${error.message}`,
          });
        }
      });
      child.once("error", (error) => {
        settleFailure({
          code: "spawn",
          message: `Unable to run tool: ${error.message}`,
        });
      });
      child.once("exit", () => {
        launcherExited = true;
      });

      timeoutHandle = setTimeout(() => {
        settleFailure({
          code: "timeout",
          message: `Tool execution exceeded ${String(options.timeoutMs)} ms.`,
        });
      }, options.timeoutMs);
      timeoutHandle.unref();

      if (options.signal !== undefined) {
        abortListener = () => {
          settleFailure({
            code: "aborted",
            message: "Tool execution was cancelled.",
          });
        };
        options.signal.addEventListener("abort", abortListener, { once: true });
      }

      child.once("close", settleRun);

      child.stdin.end(options.input);
    });
  }

  public dispose(): void {
    for (const terminate of this.activeTerminators.values()) {
      terminate({
        code: "aborted",
        message: "Tool runner was disposed.",
      });
    }
  }
}
