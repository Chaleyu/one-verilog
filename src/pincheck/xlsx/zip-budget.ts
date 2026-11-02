import { fromBuffer, type Entry, type ZipFile } from "yauzl";

import { PinCheckInputError } from "../types";

export interface XlsxZipBudgetLimits {
  readonly maxEntries: number;
  readonly maxEntryUncompressedBytes: number;
  readonly maxTotalUncompressedBytes: number;
}

export interface XlsxZipBudgetEvidence {
  readonly entryCount: number;
  readonly totalUncompressedBytes: number;
  readonly largestEntryBytes: number;
}

export async function validateXlsxZipBudget(
  sourceBytes: Buffer,
  limits: XlsxZipBudgetLimits,
): Promise<XlsxZipBudgetEvidence> {
  return await new Promise<XlsxZipBudgetEvidence>((resolve, reject) => {
    fromBuffer(sourceBytes, { lazyEntries: true }, (error, zipFile) => {
      if (error !== null || zipFile === undefined) {
        reject(zipError(
          "XLSX_INVALID_ARCHIVE",
          error?.message ?? "Unable to read XLSX ZIP central directory.",
        ));
        return;
      }
      inspectEntries(zipFile, limits).then(resolve, reject);
    });
  });
}

async function inspectEntries(
  zipFile: ZipFile,
  limits: XlsxZipBudgetLimits,
): Promise<XlsxZipBudgetEvidence> {
  return await new Promise<XlsxZipBudgetEvidence>((resolve, reject) => {
    let entryCount = 0;
    let totalUncompressedBytes = 0;
    let largestEntryBytes = 0;
    let settled = false;
    const fail = (code: string, message: string): void => {
      if (settled) return;
      settled = true;
      zipFile.close();
      reject(zipError(code, message));
    };
    zipFile.once("error", (error: Error) => {
      fail("XLSX_INVALID_ARCHIVE", error.message);
    });
    zipFile.on("entry", (entry: Entry) => {
      if (settled) return;
      entryCount += 1;
      if (entryCount > limits.maxEntries) {
        fail(
          "XLSX_ENTRY_LIMIT",
          `XLSX contains more than ${String(limits.maxEntries)} ZIP entries.`,
        );
        return;
      }
      try {
        rejectUnsafeEntry(entry);
      } catch (error) {
        fail(errorCode(error), message(error));
        return;
      }
      if (entry.uncompressedSize > limits.maxEntryUncompressedBytes) {
        fail(
          "XLSX_ENTRY_UNCOMPRESSED_LIMIT",
          `${entry.fileName} exceeds the per-entry uncompressed byte limit.`,
        );
        return;
      }
      totalUncompressedBytes += entry.uncompressedSize;
      largestEntryBytes = Math.max(
        largestEntryBytes,
        entry.uncompressedSize,
      );
      if (totalUncompressedBytes > limits.maxTotalUncompressedBytes) {
        fail(
          "XLSX_TOTAL_UNCOMPRESSED_LIMIT",
          "XLSX exceeds the total uncompressed byte limit.",
        );
        return;
      }
      zipFile.readEntry();
    });
    zipFile.once("end", () => {
      if (settled) return;
      settled = true;
      zipFile.close();
      resolve({
        entryCount,
        totalUncompressedBytes,
        largestEntryBytes,
      });
    });
    zipFile.readEntry();
  });
}

function rejectUnsafeEntry(entry: Entry): void {
  const name = entry.fileName;
  const normalized = name.replaceAll("\\", "/");
  if (
    name.includes("\0")
    || name.includes("\\")
    || normalized.startsWith("/")
    || /^[A-Za-z]:\//u.test(normalized)
    || normalized.split("/").includes("..")
  ) {
    throw zipError(
      "XLSX_ENTRY_PATH_REJECTED",
      `External/absolute/escaping ZIP entry is not accepted: ${name}`,
    );
  }
  if ((entry.generalPurposeBitFlag & 0x0001) !== 0) {
    throw zipError(
      "XLSX_ENCRYPTED_ENTRY",
      `Encrypted ZIP entry is not accepted: ${name}`,
    );
  }
  const hostSystem = entry.versionMadeBy >>> 8;
  const unixMode = (entry.externalFileAttributes >>> 16) & 0xffff;
  if (hostSystem === 3 && (unixMode & 0o170000) === 0o120000) {
    throw zipError(
      "XLSX_SYMLINK_ENTRY",
      `Symbolic-link ZIP entry is not accepted: ${name}`,
    );
  }
  const lower = normalized.toLowerCase();
  if (
    lower.endsWith("/vbaproject.bin")
    || lower.endsWith("/vbaprojectsignature.bin")
    || lower.endsWith("/vbaprojectsignatureagile.bin")
    || lower.includes("/macrosheets/")
    || lower.startsWith("xl/macrosheets/")
    || lower.startsWith("xl/activex/")
  ) {
    throw zipError(
      "XLSX_MACRO_ENTRY",
      `Macro/active-content ZIP entry is not accepted: ${name}`,
    );
  }
  if (
    lower === "xl/externallinks"
    || lower.includes("xl/externallinks/")
  ) {
    throw zipError(
      "XLSX_EXTERNAL_LINK_ENTRY",
      `External-link ZIP entry is not accepted: ${name}`,
    );
  }
}

function zipError(code: string, value: string): PinCheckInputError {
  return new PinCheckInputError(code, value);
}

function errorCode(error: unknown): string {
  if (error instanceof PinCheckInputError) return error.code;
  return "XLSX_INVALID_ARCHIVE";
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
