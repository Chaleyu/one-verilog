import { createHash } from "node:crypto";
import { parentPort, workerData } from "node:worker_threads";

import type { PinTableRow } from "../parser";
import {
  type ExcelJsWorkerReply,
  type ExcelJsWorkerRequest,
} from "./types";
import { validateXlsxZipBudget } from "./zip-budget";

interface ExcelJsCell {
  readonly type?: number;
  readonly formula?: unknown;
  readonly sharedFormula?: unknown;
  readonly value?: unknown;
}

interface ExcelJsRow {
  readonly cellCount?: number;
  getCell(column: number): ExcelJsCell;
}

interface ExcelJsWorksheet {
  readonly actualRowCount?: number;
  readonly actualColumnCount?: number;
  readonly rowCount?: number;
  readonly columnCount?: number;
  getRow(row: number): ExcelJsRow;
}

interface ExcelJsWorkbookView {
  readonly activeTab?: unknown;
}

interface ExcelJsWorkbook {
  readonly worksheets: readonly ExcelJsWorksheet[];
  readonly views?: readonly ExcelJsWorkbookView[];
  getWorksheet?(name: string): ExcelJsWorksheet | undefined;
  readonly xlsx: {
    load(source: Buffer): Promise<unknown>;
  };
}

interface ExcelJsModule {
  readonly Workbook: new () => ExcelJsWorkbook;
  readonly ValueType?: {
    readonly Formula?: number;
    readonly Error?: number;
  };
}

const request = workerData as ExcelJsWorkerRequest;

void readWorkbook(request).then(
  (result) => post({ ok: true, ...result }),
  (error: unknown) => post({
    ok: false,
    code: errorCode(error),
    message: error instanceof Error ? error.message : String(error),
  }),
);

async function readWorkbook(
  input: ExcelJsWorkerRequest,
): Promise<{
  readonly rows: readonly PinTableRow[];
  readonly sourceSha256: string;
}> {
  const bytes = Buffer.from(input.sourceBytes);
  if (bytes.length > input.maxFileBytes) {
    throw workerError(
      "XLSX_FILE_TOO_LARGE",
      `XLSX file exceeds ${String(input.maxFileBytes)} bytes.`,
    );
  }
  const sourceSha256 = createHash("sha256").update(bytes).digest("hex");
  await validateXlsxZipBudget(bytes, {
    maxEntries: input.maxEntries,
    maxEntryUncompressedBytes: input.maxEntryUncompressedBytes,
    maxTotalUncompressedBytes: input.maxTotalUncompressedBytes,
  });

  let imported: unknown;
  try {
    imported = await import("exceljs");
  } catch {
    throw workerError(
      "XLSX_EXCELJS_UNAVAILABLE",
      "ExcelJS is not installed. Install the pinned dependency before loading .xlsx files.",
    );
  }
  const record = asRecord(imported);
  const defaultExport = record?.default;
  const module = (defaultExport ?? imported) as ExcelJsModule;
  if (typeof module.Workbook !== "function") {
    throw workerError(
      "XLSX_EXCELJS_UNAVAILABLE",
      "The installed exceljs module has no Workbook constructor.",
    );
  }

  const workbook = new module.Workbook();
  await workbook.xlsx.load(bytes);
  const worksheet = input.sheet === undefined
    ? activeWorksheet(workbook)
    : workbook.getWorksheet?.(input.sheet);
  if (worksheet === undefined) {
    throw workerError(
      "XLSX_SHEET_MISSING",
      input.sheet === undefined
        ? "The workbook has no worksheet."
        : `Worksheet does not exist: ${input.sheet}`,
    );
  }
  const rows = worksheet.rowCount ?? worksheet.actualRowCount ?? 0;
  const columns = worksheet.columnCount ?? worksheet.actualColumnCount ?? 0;
  if (rows > input.maxRows) {
    throw workerError(
      "XLSX_ROW_LIMIT",
      `Worksheet has ${String(rows)} rows; limit is ${String(input.maxRows)}.`,
    );
  }
  if (columns > input.maxColumns) {
    throw workerError(
      "XLSX_COLUMN_LIMIT",
      `Worksheet has ${String(columns)} columns; limit is ${String(input.maxColumns)}.`,
    );
  }
  if (rows === 0 || columns === 0) {
    return { rows: [], sourceSha256 };
  }

  const result: PinTableRow[] = [];
  for (let rowNumber = 1; rowNumber <= rows; rowNumber += 1) {
    const row = worksheet.getRow(rowNumber);
    const cells: string[] = [];
    for (let column = 1; column <= columns; column += 1) {
      cells.push(cellText(row.getCell(column), module.ValueType, rowNumber, column));
    }
    if (cells.some((value) => value.trim() !== "")) {
      result.push({ cells, line: rowNumber });
    }
  }
  return { rows: result, sourceSha256 };
}

function activeWorksheet(
  workbook: ExcelJsWorkbook,
): ExcelJsWorksheet | undefined {
  const activeTab = workbook.views
    ?.find((view) => view.activeTab !== undefined && view.activeTab !== null)
    ?.activeTab;
  if (activeTab === undefined) return workbook.worksheets[0];
  if (typeof activeTab !== "number" || !Number.isInteger(activeTab)) {
    throw workerError(
      "XLSX_ACTIVE_SHEET_INVALID",
      "Workbook activeTab must be an integer.",
    );
  }
  const index = activeTab < 0
    ? workbook.worksheets.length + activeTab
    : activeTab;
  const worksheet = workbook.worksheets[index];
  if (worksheet === undefined) {
    throw workerError(
      "XLSX_ACTIVE_SHEET_INVALID",
      `Workbook activeTab ${String(activeTab)} does not identify a worksheet.`,
    );
  }
  return worksheet;
}

function cellText(
  cell: ExcelJsCell,
  valueType: ExcelJsModule["ValueType"],
  row: number,
  column: number,
): string {
  const value = cell.value;
  const valueRecord = asRecord(value);
  if (
    cell.formula !== undefined
    || cell.sharedFormula !== undefined
    || valueRecord?.formula !== undefined
    || valueRecord?.sharedFormula !== undefined
    || (
      valueType?.Formula !== undefined
      && cell.type === valueType.Formula
    )
  ) {
    throw workerError(
      "XLSX_FORMULA_REJECTED",
      `Formula cell is not accepted at row ${String(row)}, column ${String(column)}.`,
    );
  }
  if (
    value instanceof Error
    || valueRecord?.error !== undefined
    || (
      valueType?.Error !== undefined
      && cell.type === valueType.Error
    )
  ) {
    throw workerError(
      "XLSX_ERROR_CELL",
      `Error cell is not accepted at row ${String(row)}, column ${String(column)}.`,
    );
  }
  if (value === null || value === undefined) return "";
  if (typeof value === "string" || typeof value === "number"
    || typeof value === "boolean" || typeof value === "bigint") {
    return String(value);
  }
  if (value instanceof Date) return value.toISOString();
  if (valueRecord?.richText !== undefined && Array.isArray(valueRecord.richText)) {
    return valueRecord.richText.map((part) => {
      const text = asRecord(part)?.text;
      return typeof text === "string" ? text : "";
    }).join("");
  }
  if (typeof valueRecord?.text === "string") return valueRecord.text;
  throw workerError(
    "XLSX_CELL_TYPE_UNSUPPORTED",
    `Unsupported cell value at row ${String(row)}, column ${String(column)}.`,
  );
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object"
    ? value as Record<string, unknown>
    : undefined;
}

function workerError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

function errorCode(error: unknown): string {
  const code = asRecord(error)?.code;
  return typeof code === "string" ? code : "XLSX_WORKER_FAILED";
}

function post(reply: ExcelJsWorkerReply): void {
  parentPort?.postMessage(reply);
}
