import { mkdir, readFile, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { gunzipSync, inflateRawSync } from "node:zlib";

import type { ArchiveLimits, ToolArchiveFormat } from "./types";
import { ToolDistributionError } from "./types";

export const DEFAULT_ARCHIVE_LIMITS: ArchiveLimits = {
  maxArchiveBytes: 64 * 1024 * 1024,
  maxEntries: 8192,
  maxTotalUncompressedBytes: 256 * 1024 * 1024,
  maxFileBytes: 128 * 1024 * 1024,
  maxCompressionRatio: 250,
};

interface ArchiveEntry {
  readonly archivePath: string;
  readonly kind: "directory" | "file";
  readonly sizeBytes: number;
  readonly content: () => Buffer;
}

const WINDOWS_RESERVED_NAME =
  /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/iu;

function fail(message: string, cause?: unknown): never {
  throw new ToolDistributionError("archive", message, cause);
}

function checkedLimits(overrides?: Partial<ArchiveLimits>): ArchiveLimits {
  const limits = { ...DEFAULT_ARCHIVE_LIMITS, ...overrides };
  for (const [name, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new TypeError(`${name} must be a positive safe integer.`);
    }
  }
  return limits;
}

function normalizeArchivePath(raw: string): string {
  if (
    raw === ""
    || raw.includes("\u0000")
    || raw.includes("\\")
    || raw.startsWith("/")
    || /^[a-z]:/iu.test(raw)
    || /[\u0000-\u001f\u007f]/u.test(raw)
  ) {
    fail(`Unsafe archive path rejected: ${JSON.stringify(raw)}`);
  }
  const directory = raw.endsWith("/");
  const body = directory ? raw.slice(0, -1) : raw;
  if (body === "") {
    fail(`Unsafe archive path rejected: ${JSON.stringify(raw)}`);
  }
  const segments = body.split("/");
  if (segments.some((segment) => segment === "" || segment === ".." || segment === ".")) {
    fail(`Archive path traversal rejected: ${raw}`);
  }
  for (const segment of segments) {
    if (
      WINDOWS_RESERVED_NAME.test(segment)
      || segment.includes(":")
      || segment.endsWith(".")
      || segment.endsWith(" ")
    ) {
      fail(`Archive path is not portable: ${raw}`);
    }
  }
  return segments.join("/");
}

function decodeUtf8(bytes: Buffer, description: string): string {
  const text = bytes.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(bytes)) {
    fail(`${description} is not valid UTF-8.`);
  }
  return text;
}

function assertEntryLimits(
  entries: readonly ArchiveEntry[],
  archiveBytes: number,
  limits: ArchiveLimits,
): void {
  if (entries.length > limits.maxEntries) {
    fail(`Archive contains more than ${String(limits.maxEntries)} entries.`);
  }
  let totalBytes = 0;
  const seen = new Map<string, ArchiveEntry["kind"]>();
  for (const entry of entries) {
    if (entry.sizeBytes > limits.maxFileBytes) {
      fail(`Archive entry exceeds the per-file limit: ${entry.archivePath}`);
    }
    totalBytes += entry.sizeBytes;
    if (!Number.isSafeInteger(totalBytes) || totalBytes > limits.maxTotalUncompressedBytes) {
      fail(`Archive exceeds the expanded size limit of ${String(limits.maxTotalUncompressedBytes)} bytes.`);
    }
    const key = entry.archivePath.toLowerCase();
    const prior = seen.get(key);
    if (prior !== undefined && (prior !== "directory" || entry.kind !== "directory")) {
      fail(`Archive contains a duplicate or case-colliding path: ${entry.archivePath}`);
    }
    seen.set(key, entry.kind);
  }
  if (
    totalBytes > 0
    && totalBytes / Math.max(1, archiveBytes) > limits.maxCompressionRatio
  ) {
    fail(
      `Archive expansion ratio exceeds the limit of ${String(limits.maxCompressionRatio)}.`,
    );
  }
  const fileKeys = new Set(
    entries
      .filter((entry) => entry.kind === "file")
      .map((entry) => entry.archivePath.toLowerCase()),
  );
  for (const entry of entries) {
    const segments = entry.archivePath.split("/");
    for (let index = 1; index < segments.length; index += 1) {
      if (fileKeys.has(segments.slice(0, index).join("/").toLowerCase())) {
        fail(`Archive path uses a file as a parent directory: ${entry.archivePath}`);
      }
    }
  }
}

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ ((crc & 1) === 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

interface ZipCentralEntry {
  readonly index: number;
  readonly flags: number;
  readonly method: number;
  readonly crc: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly name: string;
  readonly nameBytes: Buffer;
  readonly externalAttributes: number;
  readonly localOffset: number;
}

function parseZipEntries(
  archive: Buffer,
  limits: ArchiveLimits,
): readonly ArchiveEntry[] {
  let eocdOffset = -1;
  const earliest = Math.max(0, archive.length - 65_557);
  for (let offset = archive.length - 22; offset >= earliest; offset -= 1) {
    if (archive.readUInt32LE(offset) === 0x06054b50) {
      const commentLength = archive.readUInt16LE(offset + 20);
      if (offset + 22 + commentLength === archive.length) {
        eocdOffset = offset;
        break;
      }
    }
  }
  if (eocdOffset < 0) {
    fail("ZIP end-of-central-directory record is missing.");
  }
  const disk = archive.readUInt16LE(eocdOffset + 4);
  const centralDisk = archive.readUInt16LE(eocdOffset + 6);
  const diskEntries = archive.readUInt16LE(eocdOffset + 8);
  const entryCount = archive.readUInt16LE(eocdOffset + 10);
  const centralSize = archive.readUInt32LE(eocdOffset + 12);
  const centralOffset = archive.readUInt32LE(eocdOffset + 16);
  if (
    disk !== 0
    || centralDisk !== 0
    || diskEntries !== entryCount
    || entryCount === 0xffff
    || centralSize === 0xffffffff
    || centralOffset === 0xffffffff
  ) {
    fail("Multi-disk and ZIP64 archives are not supported.");
  }
  if (entryCount > limits.maxEntries) {
    fail(`ZIP contains more than ${String(limits.maxEntries)} entries.`);
  }
  if (centralOffset + centralSize > eocdOffset) {
    fail("ZIP central directory is outside the archive.");
  }

  const centralEntries: ZipCentralEntry[] = [];
  let cursor = centralOffset;
  for (let index = 0; index < entryCount; index += 1) {
    if (cursor + 46 > eocdOffset || archive.readUInt32LE(cursor) !== 0x02014b50) {
      fail("ZIP central directory entry is malformed.");
    }
    const flags = archive.readUInt16LE(cursor + 8);
    const method = archive.readUInt16LE(cursor + 10);
    const crc = archive.readUInt32LE(cursor + 16);
    const compressedSize = archive.readUInt32LE(cursor + 20);
    const uncompressedSize = archive.readUInt32LE(cursor + 24);
    const nameLength = archive.readUInt16LE(cursor + 28);
    const extraLength = archive.readUInt16LE(cursor + 30);
    const commentLength = archive.readUInt16LE(cursor + 32);
    const externalAttributes = archive.readUInt32LE(cursor + 38);
    const localOffset = archive.readUInt32LE(cursor + 42);
    const end = cursor + 46 + nameLength + extraLength + commentLength;
    if (end > eocdOffset) {
      fail("ZIP central directory entry exceeds its bounds.");
    }
    if ((flags & 0x0001) !== 0) {
      fail("Encrypted ZIP entries are not supported.");
    }
    if (method !== 0 && method !== 8) {
      fail(`Unsupported ZIP compression method ${String(method)}.`);
    }
    const nameBytes = archive.subarray(cursor + 46, cursor + 46 + nameLength);
    if ((flags & 0x0800) === 0 && nameBytes.some((byte) => byte >= 0x80)) {
      fail("Non-UTF-8 ZIP entry names are not supported.");
    }
    centralEntries.push({
      index,
      flags,
      method,
      crc,
      compressedSize,
      uncompressedSize,
      name: (flags & 0x0800) === 0
        ? nameBytes.toString("ascii")
        : decodeUtf8(nameBytes, "ZIP entry name"),
      nameBytes,
      externalAttributes,
      localOffset,
    });
    cursor = end;
  }

  const entries: ArchiveEntry[] = [];
  for (const entry of centralEntries) {
    const normalized = normalizeArchivePath(entry.name);
    const directory = entry.name.endsWith("/");
    const unixMode = (entry.externalAttributes >>> 16) & 0xffff;
    const fileType = unixMode & 0xf000;
    if (fileType === 0xa000) {
      fail(`ZIP symbolic link rejected: ${entry.name}`);
    }
    if (fileType !== 0 && fileType !== 0x4000 && fileType !== 0x8000) {
      fail(`ZIP special file rejected: ${entry.name}`);
    }
    if (directory && entry.uncompressedSize !== 0) {
      fail(`ZIP directory has file content: ${entry.name}`);
    }
    const local = entry.localOffset;
    if (local + 30 > archive.length || archive.readUInt32LE(local) !== 0x04034b50) {
      fail(`ZIP local header is malformed: ${entry.name}`);
    }
    const localFlags = archive.readUInt16LE(local + 6);
    const localMethod = archive.readUInt16LE(local + 8);
    const localNameLength = archive.readUInt16LE(local + 26);
    const localExtraLength = archive.readUInt16LE(local + 28);
    const dataOffset = local + 30 + localNameLength + localExtraLength;
    if (
      (localFlags & 0x0001) !== 0
      || localFlags !== entry.flags
      || localMethod !== entry.method
      || dataOffset + entry.compressedSize > archive.length
    ) {
      fail(`ZIP local entry metadata is inconsistent: ${entry.name}`);
    }
    const localNameBytes = archive.subarray(
      local + 30,
      local + 30 + localNameLength,
    );
    if (!localNameBytes.equals(entry.nameBytes)) {
      fail(`ZIP local and central names differ: ${entry.name}`);
    }
    if (
      entry.compressedSize > 0
      && entry.uncompressedSize / entry.compressedSize > limits.maxCompressionRatio
    ) {
      fail(`ZIP entry expansion ratio is excessive: ${entry.name}`);
    }
    if (entry.method === 0 && entry.compressedSize !== entry.uncompressedSize) {
      fail(`Stored ZIP entry has inconsistent sizes: ${entry.name}`);
    }
    const compressed = archive.subarray(dataOffset, dataOffset + entry.compressedSize);
    entries.push({
      archivePath: normalized,
      kind: directory ? "directory" : "file",
      sizeBytes: entry.uncompressedSize,
      content: () => {
        let output: Buffer;
        try {
          output = entry.method === 0
            ? Buffer.from(compressed)
            : inflateRawSync(compressed, {
                maxOutputLength: Math.max(1, entry.uncompressedSize),
              });
        } catch (error) {
          fail(`Unable to decompress ZIP entry: ${entry.name}`, error);
        }
        if (output.length !== entry.uncompressedSize) {
          fail(`ZIP entry length differs from its declared size: ${entry.name}`);
        }
        if (crc32(output) !== entry.crc) {
          fail(`ZIP entry checksum failed: ${entry.name}`);
        }
        return output;
      },
    });
  }
  return entries;
}

function readTarString(header: Buffer, offset: number, length: number): string {
  const field = header.subarray(offset, offset + length);
  const nul = field.indexOf(0);
  return decodeUtf8(
    field.subarray(0, nul < 0 ? field.length : nul),
    "TAR header field",
  );
}

function readTarSize(header: Buffer, entryName: string): number {
  const raw = header
    .subarray(124, 136)
    .toString("ascii")
    .replace(/\u0000.*$/u, "")
    .trim();
  if (!/^[0-7]+$/u.test(raw)) {
    fail(`TAR entry has an invalid size: ${entryName}`);
  }
  const size = Number.parseInt(raw, 8);
  if (!Number.isSafeInteger(size) || size < 0) {
    fail(`TAR entry size is not a safe integer: ${entryName}`);
  }
  return size;
}

function validateTarChecksum(header: Buffer, entryName: string): void {
  const raw = readTarString(header, 148, 8).trim();
  if (!/^[0-7]+$/u.test(raw)) {
    fail(`TAR entry has an invalid checksum field: ${entryName}`);
  }
  const expected = Number.parseInt(raw, 8);
  let actual = 0;
  for (let index = 0; index < header.length; index += 1) {
    actual += index >= 148 && index < 156 ? 0x20 : header[index]!;
  }
  if (actual !== expected) {
    fail(`TAR entry checksum failed: ${entryName}`);
  }
}

function parseTarEntries(
  archive: Buffer,
  limits: ArchiveLimits,
  compressedBytes: number,
): readonly ArchiveEntry[] {
  const entries: ArchiveEntry[] = [];
  let cursor = 0;
  let foundEnd = false;
  while (cursor + 512 <= archive.length) {
    const header = archive.subarray(cursor, cursor + 512);
    if (header.every((byte) => byte === 0)) {
      foundEnd = true;
      cursor += 512;
      break;
    }
    const name = readTarString(header, 0, 100);
    const prefix = readTarString(header, 345, 155);
    const fullName = prefix === "" ? name : `${prefix}/${name}`;
    if (fullName === "") {
      fail("TAR entry has an empty path.");
    }
    validateTarChecksum(header, fullName);
    const sizeBytes = readTarSize(header, fullName);
    const type = String.fromCharCode(header[156]!);
    if (type === "1" || type === "2") {
      fail(`TAR ${type === "1" ? "hard link" : "symbolic link"} rejected: ${fullName}`);
    }
    if (type !== "\u0000" && type !== "0" && type !== "5") {
      fail(`TAR special entry type ${JSON.stringify(type)} rejected: ${fullName}`);
    }
    // GNU tar can include a root directory marker and a single "./" prefix.
    // Only strip that prefix. The remaining path must pass the usual checks.
    if (fullName === "./" && type === "5" && sizeBytes === 0) {
      cursor += 512;
      continue;
    }
    const normalized = normalizeArchivePath(fullName.replace(/^\.\//u, ""));
    const dataOffset = cursor + 512;
    if (dataOffset + sizeBytes > archive.length) {
      fail(`TAR entry exceeds archive bounds: ${fullName}`);
    }
    const kind = type === "5" ? "directory" : "file";
    if (kind === "directory" && sizeBytes !== 0) {
      fail(`TAR directory has file content: ${fullName}`);
    }
    const data = archive.subarray(dataOffset, dataOffset + sizeBytes);
    entries.push({
      archivePath: normalized,
      kind,
      sizeBytes,
      content: () => Buffer.from(data),
    });
    cursor = dataOffset + Math.ceil(sizeBytes / 512) * 512;
  }
  if (!foundEnd) {
    fail("TAR end-of-archive marker is missing.");
  }
  if (archive.subarray(cursor).some((byte) => byte !== 0)) {
    fail("TAR contains unexpected data after its end marker.");
  }
  assertEntryLimits(entries, compressedBytes, limits);
  return entries;
}

async function extractEntries(
  entries: readonly ArchiveEntry[],
  destination: string,
): Promise<void> {
  const root = path.resolve(destination);
  await mkdir(root, { recursive: true });
  for (const entry of entries) {
    const target = path.resolve(root, ...entry.archivePath.split("/"));
    if (target === root || !target.startsWith(`${root}${path.sep}`)) {
      fail(`Archive entry escapes the extraction root: ${entry.archivePath}`);
    }
    if (entry.kind === "directory") {
      await mkdir(target, { recursive: true });
      continue;
    }
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, entry.content(), {
      flag: "wx",
      mode: 0o644,
    });
  }
}

export async function extractArchiveSafely(
  archivePath: string,
  destination: string,
  format: ToolArchiveFormat,
  limitOverrides?: Partial<ArchiveLimits>,
): Promise<void> {
  const limits = checkedLimits(limitOverrides);
  let archive: Buffer;
  try {
    archive = await readFile(archivePath);
  } catch (error) {
    fail(`Unable to read archive: ${archivePath}`, error);
  }
  if (archive.length === 0 || archive.length > limits.maxArchiveBytes) {
    fail(`Archive size must be between 1 and ${String(limits.maxArchiveBytes)} bytes.`);
  }
  try {
    const entries = format === "zip"
      ? parseZipEntries(archive, limits)
      : parseTarEntries(
          format === "tar.gz"
            ? gunzipSync(archive, {
                maxOutputLength:
                  limits.maxTotalUncompressedBytes
                  + limits.maxEntries * 1024,
              })
            : fail(`Unsupported archive format: ${String(format)}`),
          limits,
          archive.length,
        );
    assertEntryLimits(entries, archive.length, limits);
    await extractEntries(entries, destination);
  } catch (error) {
    if (error instanceof ToolDistributionError) {
      throw error;
    }
    fail(`Unable to extract ${format} archive.`, error);
  }
}
