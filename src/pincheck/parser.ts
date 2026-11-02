import { readFileSync } from "node:fs";
import * as path from "node:path";

import {
  PinCheckInputError,
  type PinCheckColumnMapping,
  type PinCheckPin,
  type PinDirection,
  type PinKind,
  type PinPolarity,
} from "./types";

const PIN_FIELDS = [
  "port",
  "package_pin",
  "direction",
  "kind",
  "iostandard",
  "interface",
  "role",
  "pair",
  "polarity",
  "lane",
  "bank",
  "period_ns",
] as const;

type PinField = (typeof PIN_FIELDS)[number];

interface ParsedRow {
  readonly cells: readonly string[];
  readonly line: number;
}

export interface PinCheckInputCapabilities {
  readonly csv: "implemented";
  readonly tsv: "implemented";
  readonly xlsx: "adapter-required";
}

export interface PinCheckXlsxAdapter {
  load(
    filePath: string,
    columns: PinCheckColumnMapping,
    sheet?: string,
  ): readonly PinCheckPin[];
}

export interface PinCheckInputOptions {
  readonly xlsx?: PinCheckXlsxAdapter;
  readonly sheet?: string;
}

export const PIN_CHECK_INPUT_CAPABILITIES: PinCheckInputCapabilities = {
  csv: "implemented",
  tsv: "implemented",
  xlsx: "adapter-required",
};

export function parsePinTableText(
  text: string,
  columns: PinCheckColumnMapping = {},
): readonly PinCheckPin[] {
  const delimiter = text.includes("\t") ? "\t" : ",";
  return parsePinRows(parseDelimitedRows(text, delimiter), columns);
}

export function loadPinCheckPins(
  filePath: string,
  columns: PinCheckColumnMapping = {},
  options: PinCheckInputOptions = {},
): readonly PinCheckPin[] {
  const extension = path.extname(filePath).toLowerCase();
  if (extension === ".xlsx") {
    if (options.xlsx) {
      return options.xlsx.load(filePath, columns, options.sheet);
    }
    throw new PinCheckInputError(
      "XLSX_ADAPTER_REQUIRED",
      "XLSX input is retained as an optional feature but requires the future "
        + "workspace-safe spreadsheet adapter; export CSV or TSV for this core batch.",
    );
  }
  if (extension !== ".csv" && extension !== ".tsv") {
    throw new PinCheckInputError(
      "UNSUPPORTED_PIN_FILE",
      "Supported pin files are .csv, .tsv, and the future optional .xlsx adapter.",
    );
  }
  let text: string;
  try {
    text = readFileSync(filePath, "utf8").replace(/^\uFEFF/u, "");
  } catch (error) {
    throw new PinCheckInputError(
      "PIN_FILE_READ_FAILED",
      error instanceof Error ? error.message : String(error),
    );
  }
  return parsePinRows(
    parseDelimitedRows(text, extension === ".tsv" ? "\t" : ","),
    columns,
  );
}

function parsePinRows(
  rows: readonly ParsedRow[],
  columns: PinCheckColumnMapping,
): readonly PinCheckPin[] {
  for (const [name, target] of Object.entries(columns)) {
    if (!PIN_FIELDS.includes(name as PinField)) {
      throw new PinCheckInputError(
        "INVALID_COLUMN_MAPPING",
        `Unknown canonical column: ${name}`,
      );
    }
    if (typeof target !== "string" || !target.trim()) {
      throw new PinCheckInputError(
        "INVALID_COLUMN_MAPPING",
        `Column mapping ${name} must be a non-empty string`,
      );
    }
  }
  const first = rows[0];
  if (first === undefined) {
    throw new PinCheckInputError("EMPTY_PIN_TABLE", "Empty pin table");
  }
  const headers = first.cells.map((value) => value.trim());
  if (headers.some((header) => header === "")) {
    throw new PinCheckInputError(
      "INVALID_HEADER",
      `Empty column header on row ${String(first.line)}`,
    );
  }
  if (new Set(headers).size !== headers.length) {
    throw new PinCheckInputError("INVALID_HEADER", "Duplicate column header");
  }
  const mapping = Object.fromEntries(
    PIN_FIELDS.map((field) => [
      field,
      columns[field] ?? (headers.includes(field) ? field : undefined),
    ]),
  ) as Record<PinField, string | undefined>;
  const targets = Object.values(mapping).filter(
    (candidate): candidate is string => candidate !== undefined,
  );
  if (new Set(targets).size !== targets.length) {
    throw new PinCheckInputError(
      "INVALID_COLUMN_MAPPING",
      "Column mapping is not one-to-one",
    );
  }
  for (const required of ["port", "package_pin", "direction"] as const) {
    if (mapping[required] === undefined) {
      throw new PinCheckInputError(
        "MISSING_COLUMN",
        `Missing column: ${required}`,
      );
    }
  }
  const pins: PinCheckPin[] = [];
  for (const row of rows.slice(1)) {
    if (row.cells.every((value) => value.trim() === "")) continue;
    if (
      row.cells.length > headers.length
      && row.cells.slice(headers.length).some((value) => value.trim() !== "")
    ) {
      throw new PinCheckInputError(
        "TOO_MANY_CELLS",
        `Row ${String(row.line)} has too many cells`,
      );
    }
    const raw = Object.fromEntries(
      headers.map((header, index) => [header, row.cells[index] ?? ""]),
    );
    const read = (field: PinField): string => {
      const column = mapping[field];
      return column === undefined ? "" : (raw[column] ?? "").trim();
    };
    const port = read("port");
    if (!/^[A-Za-z_][A-Za-z0-9_]*(?:\[\d+\])?$/u.test(port)) {
      throw new PinCheckInputError(
        "INVALID_PORT",
        `Row ${String(row.line)}: invalid scalar/bit port name`,
      );
    }
    const packagePin = read("package_pin").toUpperCase();
    if (!/^[A-Z]+[0-9]+$/u.test(packagePin)) {
      throw new PinCheckInputError(
        "INVALID_PACKAGE_PIN",
        `Row ${String(row.line)}: invalid package ball`,
      );
    }
    const direction = read("direction").toLowerCase() as PinDirection;
    if (!["input", "output", "inout"].includes(direction)) {
      throw new PinCheckInputError(
        "INVALID_DIRECTION",
        `Row ${String(row.line)}: direction must be input/output/inout`,
      );
    }
    const kind = (read("kind").toLowerCase() || "io") as PinKind;
    if (!["io", "gt", "gt_refclk", "dedicated"].includes(kind)) {
      throw new PinCheckInputError(
        "INVALID_PIN_KIND",
        `Row ${String(row.line)}: unsupported pin kind`,
      );
    }
    const polarity = read("polarity").toLowerCase() as PinPolarity;
    if (!["", "p", "n"].includes(polarity)) {
      throw new PinCheckInputError(
        "INVALID_POLARITY",
        `Row ${String(row.line)}: polarity must be p/n`,
      );
    }
    const iostandard = read("iostandard").toUpperCase();
    if (iostandard && !/^[A-Z0-9_]+$/u.test(iostandard)) {
      throw new PinCheckInputError(
        "INVALID_IOSTANDARD",
        `Row ${String(row.line)}: invalid IOSTANDARD`,
      );
    }
    const periodNs = read("period_ns");
    if (periodNs) positiveNumber(periodNs, `Row ${String(row.line)} period_ns`);
    pins.push({
      port,
      packagePin,
      direction,
      kind,
      iostandard,
      interface: read("interface"),
      role: read("role").toLowerCase(),
      pair: read("pair"),
      polarity,
      lane: read("lane"),
      bank: read("bank"),
      periodNs,
      sourceLine: row.line,
      raw,
    });
  }
  if (pins.length === 0) {
    throw new PinCheckInputError(
      "EMPTY_PIN_TABLE",
      "No signal pins",
    );
  }
  return pins;
}

function parseDelimitedRows(text: string, delimiter: string): readonly ParsedRow[] {
  const rows: ParsedRow[] = [];
  let cells: string[] = [];
  let field = "";
  let quoted = false;
  let line = 1;
  let rowLine = 1;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index]!;
    if (quoted) {
      if (character === "\"") {
        if (text[index + 1] === "\"") {
          field += "\"";
          index += 1;
        } else {
          quoted = false;
        }
      } else {
        field += character;
        if (character === "\n") line += 1;
      }
      continue;
    }
    if (character === "\"") {
      if (field !== "") {
        throw new PinCheckInputError(
          "INVALID_DELIMITED_INPUT",
          `Unexpected quote on line ${String(line)}`,
        );
      }
      quoted = true;
      continue;
    }
    if (character === delimiter) {
      cells.push(field);
      field = "";
      continue;
    }
    if (character === "\n" || character === "\r") {
      if (character === "\r" && text[index + 1] === "\n") index += 1;
      cells.push(field);
      rows.push({ cells, line: rowLine });
      cells = [];
      field = "";
      line += 1;
      rowLine = line;
      continue;
    }
    field += character;
  }
  if (quoted) {
    throw new PinCheckInputError(
      "INVALID_DELIMITED_INPUT",
      "Unterminated quoted field",
    );
  }
  if (field !== "" || cells.length > 0) {
    cells.push(field);
    rows.push({ cells, line: rowLine });
  }
  return rows;
}

function positiveNumber(value: string, label: string): number {
  const converted = Number(value);
  if (!Number.isFinite(converted) || converted <= 0) {
    throw new PinCheckInputError(
      "INVALID_NUMBER",
      `${label}: expected a finite positive number`,
    );
  }
  return converted;
}
