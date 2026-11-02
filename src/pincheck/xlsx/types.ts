import type { PinTableRow } from "../parser";

export interface ExcelJsWorkerRequest {
  readonly sourceBytes: Buffer;
  readonly sheet?: string;
  readonly maxFileBytes: number;
  readonly maxRows: number;
  readonly maxColumns: number;
  readonly maxEntries: number;
  readonly maxEntryUncompressedBytes: number;
  readonly maxTotalUncompressedBytes: number;
}

export interface ExcelJsWorkerSuccess {
  readonly ok: true;
  readonly rows: readonly PinTableRow[];
  readonly sourceSha256: string;
}

export interface ExcelJsWorkerFailure {
  readonly ok: false;
  readonly code: string;
  readonly message: string;
}

export type ExcelJsWorkerReply =
  | ExcelJsWorkerSuccess
  | ExcelJsWorkerFailure;
