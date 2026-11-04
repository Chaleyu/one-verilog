import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import * as path from "node:path";
import { Worker } from "node:worker_threads";

import {
  parsePinRows,
  type PinCheckXlsxAdapter,
} from "../parser";
import {
  PinCheckInputError,
  type PinCheckColumnMapping,
  type PinCheckPin,
} from "../types";
import type {
  ExcelJsWorkerFailure,
  ExcelJsWorkerRequest,
  ExcelJsWorkerSuccess,
} from "./types";

export type {
  XlsxZipBudgetEvidence,
  XlsxZipBudgetLimits,
} from "./zip-budget";

export const EXCELJS_XLSX_LIMITS = {
  maxFileBytes: 16 * 1024 * 1024,
  maxRows: 20_000,
  maxColumns: 128,
  maxEntries: 10_000,
  maxEntryUncompressedBytes: 64 * 1024 * 1024,
  maxTotalUncompressedBytes: 64 * 1024 * 1024,
  maxWorkerMemoryMb: 128,
  maxWorkerTimeMs: 30_000,
} as const;

export interface LoadPinCheckXlsxAdapterOptions {
  readonly sheet?: string;
  readonly columns?: PinCheckColumnMapping;
  readonly signal?: AbortSignal;
  readonly maxFileBytes?: number;
  readonly maxRows?: number;
  readonly maxColumns?: number;
  readonly maxEntries?: number;
  readonly maxEntryUncompressedBytes?: number;
  readonly maxTotalUncompressedBytes?: number;
  readonly maxWorkerMemoryMb?: number;
  readonly maxWorkerTimeMs?: number;
}

export async function loadPinCheckXlsxAdapter(
  filePath: string,
  options: LoadPinCheckXlsxAdapterOptions = {},
): Promise<PinCheckXlsxAdapter> {
  const absolutePath = path.resolve(filePath);
  if (path.extname(absolutePath).toLowerCase() !== ".xlsx") {
    throw new PinCheckInputError(
      "XLSX_EXTENSION_REQUIRED",
      `ExcelJS adapter accepts .xlsx files only: ${absolutePath}`,
    );
  }
  const maxFileBytes = positiveLimit(
    options.maxFileBytes,
    EXCELJS_XLSX_LIMITS.maxFileBytes,
    "maxFileBytes",
  );
  const maxRows = positiveLimit(
    options.maxRows,
    EXCELJS_XLSX_LIMITS.maxRows,
    "maxRows",
  );
  const maxColumns = positiveLimit(
    options.maxColumns,
    EXCELJS_XLSX_LIMITS.maxColumns,
    "maxColumns",
  );
  const maxWorkerMemoryMb = positiveLimit(
    options.maxWorkerMemoryMb,
    EXCELJS_XLSX_LIMITS.maxWorkerMemoryMb,
    "maxWorkerMemoryMb",
  );
  const maxWorkerTimeMs = positiveLimit(
    options.maxWorkerTimeMs,
    EXCELJS_XLSX_LIMITS.maxWorkerTimeMs,
    "maxWorkerTimeMs",
  );
  const maxEntries = positiveLimit(
    options.maxEntries,
    EXCELJS_XLSX_LIMITS.maxEntries,
    "maxEntries",
  );
  const maxEntryUncompressedBytes = positiveLimit(
    options.maxEntryUncompressedBytes,
    EXCELJS_XLSX_LIMITS.maxEntryUncompressedBytes,
    "maxEntryUncompressedBytes",
  );
  const maxTotalUncompressedBytes = positiveLimit(
    options.maxTotalUncompressedBytes,
    EXCELJS_XLSX_LIMITS.maxTotalUncompressedBytes,
    "maxTotalUncompressedBytes",
  );
  if (options.signal?.aborted) {
    throw new PinCheckInputError(
      "XLSX_CANCELLED",
      "XLSX loading was cancelled.",
    );
  }
  let sourceBytes: Buffer;
  try {
    sourceBytes = readWorkbookBytes(absolutePath, maxFileBytes);
  } catch (error) {
    if (error instanceof PinCheckInputError) throw error;
    throw new PinCheckInputError(
      "XLSX_INVALID_FILE",
      error instanceof Error ? error.message : String(error),
    );
  }

  const parsed = await readRowsInWorker({
    sourceBytes,
    ...(options.sheet === undefined ? {} : { sheet: options.sheet }),
    maxFileBytes,
    maxRows,
    maxColumns,
    maxEntries,
    maxEntryUncompressedBytes,
    maxTotalUncompressedBytes,
  }, maxWorkerMemoryMb, maxWorkerTimeMs, options.signal);
  if (parsed.rows.length === 0) {
    throw new PinCheckInputError(
      "XLSX_EMPTY_SHEET",
      `Worksheet is empty: ${options.sheet ?? "first worksheet"}`,
    );
  }

  const columns = options.columns ?? {};
  const pins = parsePinRows(parsed.rows, columns);
  const expectedFile = normalizedPath(absolutePath);
  const expectedSheet = options.sheet;
  const expectedColumns = canonicalColumns(columns);
  return {
    load(
      requestedFile: string,
      requestedColumns: PinCheckColumnMapping,
      requestedSheet?: string,
    ): readonly PinCheckPin[] {
      if (
        normalizedPath(requestedFile) !== expectedFile
        || requestedSheet !== expectedSheet
        || canonicalColumns(requestedColumns) !== expectedColumns
      ) {
        throw new PinCheckInputError(
          "XLSX_ADAPTER_REQUEST_MISMATCH",
          "Buffered XLSX pins can only be used for the exact preloaded "
            + "file, column mapping, and sheet.",
        );
      }
      if (sha256File(requestedFile, maxFileBytes) !== parsed.sourceSha256) {
        throw new PinCheckInputError(
          "XLSX_STALE_INPUT",
          "The XLSX file changed after its pins were buffered.",
        );
      }
      return pins;
    },
  };
}

async function readRowsInWorker(
  request: ExcelJsWorkerRequest,
  maxWorkerMemoryMb: number,
  maxWorkerTimeMs: number,
  signal: AbortSignal | undefined,
): Promise<ExcelJsWorkerSuccess> {
  return await new Promise<ExcelJsWorkerSuccess>((resolve, reject) => {
    let worker: Worker;
    try {
      worker = new Worker(path.join(__dirname, "exceljs-worker.js"), {
        workerData: request,
        resourceLimits: {
          maxOldGenerationSizeMb: maxWorkerMemoryMb,
          maxYoungGenerationSizeMb: Math.min(32, maxWorkerMemoryMb),
          codeRangeSizeMb: 16,
          stackSizeMb: 4,
        },
      });
    } catch (error) {
      reject(new PinCheckInputError(
        "XLSX_WORKER_FAILED",
        error instanceof Error ? error.message : String(error),
      ));
      return;
    }
    let settled = false;
    let timeout: NodeJS.Timeout | undefined;
    const settle = (
      callback: () => void,
    ): void => {
      if (settled) return;
      settled = true;
      if (timeout !== undefined) clearTimeout(timeout);
      signal?.removeEventListener("abort", abort);
      callback();
      void worker.terminate();
    };
    const abort = (): void => {
      settle(() => reject(new PinCheckInputError(
        "XLSX_CANCELLED",
        "XLSX loading was cancelled.",
      )));
    };
    timeout = setTimeout(() => {
      settle(() => reject(new PinCheckInputError(
        "XLSX_WORKER_TIMEOUT",
        `XLSX loading exceeded ${String(maxWorkerTimeMs)} ms.`,
      )));
    }, maxWorkerTimeMs);
    worker.once("message", (message: unknown) => {
      if (isWorkerSuccess(message)) {
        settle(() => resolve(message));
      } else if (isWorkerFailure(message)) {
        settle(() => reject(new PinCheckInputError(
          message.code,
          message.message,
        )));
      } else {
        settle(() => reject(new PinCheckInputError(
          "XLSX_WORKER_PROTOCOL",
          "ExcelJS worker returned an invalid response.",
        )));
      }
    });
    worker.once("error", (error) => {
      settle(() => reject(new PinCheckInputError(
        "XLSX_WORKER_FAILED",
        error.message,
      )));
    });
    worker.once("exit", (code) => {
      if (!settled) {
        settle(() => reject(new PinCheckInputError(
          code === 0 ? "XLSX_WORKER_PROTOCOL" : "XLSX_WORKER_FAILED",
          `ExcelJS worker exited without a valid response (code ${String(code)}).`,
        )));
      }
    });
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
  });
}

function sha256File(filePath: string, maxFileBytes: number): string {
  try {
    return createHash("sha256").update(readWorkbookBytes(filePath, maxFileBytes)).digest("hex");
  } catch {
    throw new PinCheckInputError(
      "XLSX_STALE_INPUT",
      "The XLSX file is no longer readable after its pins were buffered.",
    );
  }
}

function readWorkbookBytes(filePath: string, maxFileBytes: number): Buffer {
  const descriptor = openSync(filePath, "r");
  const tooLarge = (): never => {
    throw new PinCheckInputError("XLSX_FILE_TOO_LARGE", `XLSX file exceeds ${String(maxFileBytes)} bytes.`);
  };
  try {
    const metadata = fstatSync(descriptor);
    if (!metadata.isFile()) throw new PinCheckInputError("XLSX_INVALID_FILE", "XLSX input must be a regular file.");
    if (metadata.size > maxFileBytes) tooLarge();
    const chunks: Buffer[] = [];
    let total = 0;
    // Read at most the budget plus a sentinel byte even if the file grows after stat.
    while (total <= maxFileBytes) {
      const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, maxFileBytes - total + 1));
      const count = readSync(descriptor, chunk, 0, chunk.length, total);
      if (count === 0) return Buffer.concat(chunks, total);
      total += count;
      if (total > maxFileBytes) tooLarge();
      chunks.push(chunk.subarray(0, count));
    }
    return tooLarge();
  } finally {
    closeSync(descriptor);
  }
}

function isWorkerSuccess(value: unknown): value is ExcelJsWorkerSuccess {
  const record = asRecord(value);
  return record?.ok === true
    && Array.isArray(record.rows)
    && typeof record.sourceSha256 === "string"
    && /^[0-9a-f]{64}$/u.test(record.sourceSha256);
}

function isWorkerFailure(value: unknown): value is ExcelJsWorkerFailure {
  const record = asRecord(value);
  return record?.ok === false
    && typeof record.code === "string"
    && typeof record.message === "string";
}

function canonicalColumns(columns: PinCheckColumnMapping): string {
  return JSON.stringify(
    Object.fromEntries(
      Object.entries(columns).sort(([left], [right]) =>
        left.localeCompare(right)),
    ),
  );
}

function normalizedPath(filePath: string): string {
  const resolved = path.resolve(filePath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function positiveLimit(
  value: number | undefined,
  fallback: number,
  label: string,
): number {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result <= 0) {
    throw new PinCheckInputError(
      "INVALID_XLSX_LIMIT",
      `${label} must be a positive safe integer.`,
    );
  }
  return result;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object"
    ? value as Record<string, unknown>
    : undefined;
}
