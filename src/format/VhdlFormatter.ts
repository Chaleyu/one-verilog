import { join } from "node:path";
import { Worker } from "node:worker_threads";

export interface VhdlFormatOptions {
  readonly tabSize: number;
  readonly insertSpaces: boolean;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export type VhdlFormatErrorCode =
  | "invalid-options"
  | "cancelled"
  | "timeout"
  | "worker"
  | "format"
  | "safety"
  | "output-too-large";

export class VhdlFormatError extends Error {
  public constructor(
    public readonly code: VhdlFormatErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "VhdlFormatError";
  }
}

interface WorkerRequest {
  readonly text: string;
  readonly tabSize: number;
  readonly insertSpaces: boolean;
}

type WorkerResponse =
  | { readonly type: "result"; readonly text: string }
  | {
      readonly type: "error";
      readonly code: "format" | "safety" | "output-too-large";
      readonly message: string;
    };

interface QueueEntry {
  readonly resolve: () => void;
  readonly reject: (error: VhdlFormatError) => void;
  readonly signal: AbortSignal | undefined;
  readonly onAbort: () => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_CONCURRENT_WORKERS = 2;
const MAX_OUTPUT_BYTES = 32 * 1024 * 1024;
const WORKER_FILE = join(__dirname, "vhdlWorker.js");

let activeWorkers = 0;
const waiting: QueueEntry[] = [];

/**
 * Formats one complete VHDL document in a fresh worker.
 *
 * Each call gets a new worker because the fixed upstream formatter mutates
 * String/Array prototypes and keeps parser mode in module-global state.
 */
export async function formatVhdl(
  text: string,
  options: VhdlFormatOptions,
): Promise<string> {
  validateArguments(text, options);
  if (text.length === 0) {
    return "";
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  const signal = options.signal;
  throwIfAborted(signal);

  const envelope = splitDocumentEnvelope(text);
  if (envelope.body.trim().length === 0) {
    return text;
  }

  await acquireWorkerSlot(signal, deadline);
  try {
    throwIfAborted(signal);
    throwIfTimedOut(deadline);

    const timeoutRemaining = deadline - Date.now();
    const workerRequest: WorkerRequest = {
      text: envelope.body.replace(/\r\n|\r/g, "\n"),
      tabSize: options.tabSize,
      insertSpaces: options.insertSpaces,
    };
    const formatted = await runWorker(
      workerRequest,
      timeoutRemaining,
      signal,
    );
    if (workerRequest.text.length > 0 && !formatted.trim()) {
      throw new VhdlFormatError(
        "format",
        "The VHDL formatter returned an empty result for non-empty input.",
      );
    }

    const formattedBody = stripTrailingLineBreaks(formatted);
    const restored = envelope.bom
      + formattedBody.replace(/\n/g, envelope.eol)
      + envelope.trailingLineBreaks;
    return restored;
  } finally {
    releaseWorkerSlot();
  }
}

function validateArguments(text: string, options: VhdlFormatOptions): void {
  if (typeof text !== "string") {
    throw new VhdlFormatError(
      "invalid-options",
      "formatVhdl expects the VHDL document to be a string.",
    );
  }
  if (options === null || typeof options !== "object") {
    throw new VhdlFormatError(
      "invalid-options",
      "formatVhdl options are required.",
    );
  }
  if (
    !Number.isSafeInteger(options.tabSize)
    || options.tabSize < 1
  ) {
    throw new VhdlFormatError(
      "invalid-options",
      "tabSize must be a positive safe integer.",
    );
  }
  if (typeof options.insertSpaces !== "boolean") {
    throw new VhdlFormatError(
      "invalid-options",
      "insertSpaces must be a boolean.",
    );
  }
  if (
    options.timeoutMs !== undefined
    && (
      !Number.isFinite(options.timeoutMs)
      || options.timeoutMs <= 0
    )
  ) {
    throw new VhdlFormatError(
      "invalid-options",
      "timeoutMs must be a positive finite number.",
    );
  }
  if (
    options.signal !== undefined
    && !isAbortSignalLike(options.signal)
  ) {
    throw new VhdlFormatError(
      "invalid-options",
      "signal must be an AbortSignal.",
    );
  }
}

function isAbortSignalLike(value: unknown): value is AbortSignal {
  return value instanceof AbortSignal
    || (
      typeof value === "object"
      && value !== null
      && "aborted" in value
      && typeof (value as AbortSignal).addEventListener === "function"
      && typeof (value as AbortSignal).removeEventListener === "function"
    );
}

interface DocumentEnvelope {
  readonly bom: string;
  readonly eol: "\n" | "\r\n" | "\r";
  readonly body: string;
  readonly trailingLineBreaks: string;
}

function splitDocumentEnvelope(text: string): DocumentEnvelope {
  const bom = text.startsWith("\uFEFF") ? "\uFEFF" : "";
  const withoutBom = bom ? text.slice(1) : text;
  const firstLineBreak = /\r\n|\n|\r/.exec(withoutBom)?.[0];
  const eol = firstLineBreak === "\r\n" || firstLineBreak === "\n"
    ? firstLineBreak
    : firstLineBreak === "\r"
      ? "\r"
      : "\n";
  const trailingLineBreaks = /(?:\r\n|\n|\r)+$/.exec(withoutBom)?.[0] ?? "";
  return { bom, eol, body: withoutBom, trailingLineBreaks };
}

function stripTrailingLineBreaks(text: string): string {
  return text.replace(/(?:\r\n|\n|\r)+$/, "");
}

function acquireWorkerSlot(
  signal: AbortSignal | undefined,
  deadline: number,
): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(createCancelledError());
  }
  if (activeWorkers < MAX_CONCURRENT_WORKERS) {
    activeWorkers += 1;
    return Promise.resolve();
  }

  const remaining = deadline - Date.now();
  if (remaining <= 0) {
    return Promise.reject(createTimeoutError());
  }

  return new Promise<void>((resolve, reject) => {
    let entry: QueueEntry;
    const removeFromQueue = (): void => {
      const index = waiting.indexOf(entry);
      if (index >= 0) {
        waiting.splice(index, 1);
      }
    };
    const cleanup = (): void => {
      clearTimeout(entry.timer);
      signal?.removeEventListener("abort", entry.onAbort);
    };
    const fail = (error: VhdlFormatError): void => {
      removeFromQueue();
      cleanup();
      reject(error);
    };
    const onAbort = (): void => fail(createCancelledError());
    const timer = setTimeout(
      () => fail(createTimeoutError()),
      remaining,
    );
    entry = { resolve, reject, signal, onAbort, timer };
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) {
      onAbort();
      return;
    }
    waiting.push(entry);
  });
}

function releaseWorkerSlot(): void {
  activeWorkers -= 1;
  drainWorkerQueue();
}

function drainWorkerQueue(): void {
  while (
    activeWorkers < MAX_CONCURRENT_WORKERS
    && waiting.length > 0
  ) {
    const entry = waiting.shift();
    if (entry === undefined) {
      return;
    }
    clearTimeout(entry.timer);
    entry.signal?.removeEventListener("abort", entry.onAbort);
    if (entry.signal?.aborted) {
      entry.reject(createCancelledError());
      continue;
    }
    activeWorkers += 1;
    entry.resolve();
  }
}

function runWorker(
  workerRequest: WorkerRequest,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<string> {
  if (signal?.aborted) {
    return Promise.reject(createCancelledError());
  }
  if (timeoutMs <= 0) {
    return Promise.reject(createTimeoutError());
  }

  return new Promise<string>((resolve, reject) => {
    let settled = false;
    let worker: Worker;
    try {
      worker = new Worker(WORKER_FILE, {
        workerData: workerRequest,
        resourceLimits: {
          maxOldGenerationSizeMb: 256,
          stackSizeMb: 4,
        },
      });
    } catch (error) {
      reject(
        new VhdlFormatError(
          "worker",
          "Unable to start the VHDL formatter worker.",
          { cause: error },
        ),
      );
      return;
    }

    const onAbort = (): void => {
      finish(
        createCancelledError(),
      );
    };
    const finish = (
      error?: VhdlFormatError,
      result?: string,
    ): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeout);
      signal?.removeEventListener("abort", onAbort);
      worker.removeAllListeners();
      const complete = (): void => {
        if (error !== undefined) {
          reject(error);
        } else {
          resolve(result ?? "");
        }
      };
      void worker.terminate().then(complete, complete);
    };
    const timeout = setTimeout(
      () => finish(createTimeoutError()),
      timeoutMs,
    );

    worker.once("message", (message: unknown) => {
      try {
        const response = parseWorkerResponse(message);
        if (response.type === "result") {
          if (Buffer.byteLength(response.text, "utf8") > MAX_OUTPUT_BYTES) {
            finish(
              new VhdlFormatError(
                "output-too-large",
                "The VHDL formatter output exceeded the 32 MiB limit.",
              ),
            );
            return;
          }
          finish(undefined, response.text);
          return;
        }
        finish(
          new VhdlFormatError(
            response.code,
            response.message,
          ),
        );
      } catch (error) {
        finish(
          error instanceof VhdlFormatError
            ? error
            : new VhdlFormatError(
              "worker",
              "The VHDL formatter worker returned an invalid message.",
              { cause: error },
            ),
        );
      }
    });
    worker.once("error", (error: Error) => {
      finish(
        new VhdlFormatError(
          "worker",
          "The VHDL formatter worker failed.",
          { cause: error },
        ),
      );
    });
    worker.once("exit", (code: number) => {
      if (!settled) {
        finish(
          new VhdlFormatError(
            "worker",
            `The VHDL formatter worker exited before returning a result (code ${code}).`,
          ),
        );
      }
    });
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) {
      onAbort();
    }
  });
}

function parseWorkerResponse(value: unknown): WorkerResponse {
  if (typeof value !== "object" || value === null) {
    throw new VhdlFormatError(
      "worker",
      "The VHDL formatter worker returned an invalid message.",
    );
  }
  const response = value as Partial<WorkerResponse>;
  if (
    response.type === "result"
    && typeof response.text === "string"
  ) {
    return { type: "result", text: response.text };
  }
  if (
    response.type === "error"
    && (
      response.code === "format"
      || response.code === "safety"
      || response.code === "output-too-large"
    )
    && typeof response.message === "string"
  ) {
    return {
      type: "error",
      code: response.code,
      message: response.message,
    };
  }
  throw new VhdlFormatError(
    "worker",
    "The VHDL formatter worker returned an invalid message.",
  );
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw createCancelledError();
  }
}

function throwIfTimedOut(deadline: number): void {
  if (Date.now() >= deadline) {
    throw createTimeoutError();
  }
}

function createCancelledError(): VhdlFormatError {
  return new VhdlFormatError(
    "cancelled",
    "The VHDL formatting request was cancelled.",
  );
}

function createTimeoutError(): VhdlFormatError {
  return new VhdlFormatError(
    "timeout",
    "The VHDL formatting request timed out.",
  );
}
