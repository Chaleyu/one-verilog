/**
 * Bounded, pure TypeScript DEFLATE (RFC 1951) and zlib (RFC 1950) decoder.
 *
 * This file is an original implementation written from the public RFC
 * specifications. It is not derived from GPL GTKWave code. The FST parser
 * needs to decompress zlib-compressed geometry blocks, time tables, initial
 * value frames and (in files written by GTKWave) packed value-change records.
 *
 * The decoder is deliberately strict and bounded:
 *
 * - every call declares the exact number of bytes it expects;
 * - a hard `maxOutputBytes` cap prevents decompression bombs even when the
 *   expected length embedded in a malformed file is huge;
 * - malformed Huffman tables, invalid distances and truncated streams throw
 *   `FstInflateError` with a stable `code` so the caller can turn it into a
 *   structured FST diagnostic.
 *
 * `inflateRaw` returns both the decoded bytes and the number of input bytes
 * that belong to the DEFLATE stream (`consumed`). FST packed value-change
 * records are length-delimited but the zlib length prefix in the format is
 * not fully consistent across writers, so the parser advances by the number
 * of bytes the stream really consumed instead of trusting the record length.
 */

export type FstInflateErrorCode = "inflate-failure" | "inflate-limit" | "inflate-truncated";

export class FstInflateError extends Error {
  public readonly code: FstInflateErrorCode;
  /** Byte offset inside the input passed to the decoder. */
  public readonly offset: number;

  public constructor(code: FstInflateErrorCode, message: string, offset: number) {
    super(message);
    this.name = "FstInflateError";
    this.code = code;
    this.offset = offset;
  }
}

export interface FstInflateResult {
  readonly bytes: Uint8Array;
  /** Bytes of the input that belong to the compressed stream (incl. zlib header). */
  readonly consumed: number;
}

const LENGTH_BASE = [
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115,
  131, 163, 195, 227, 258,
] as const;

const LENGTH_EXTRA = [
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
] as const;

const DISTANCE_BASE = [
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537,
  2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
] as const;

const DISTANCE_EXTRA = [
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13,
  13,
] as const;

/** Order in which dynamic-block code-length code lengths are stored. */
const CODE_LENGTH_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15] as const;

const MAX_BITS = 15;

/** LSB-first bit reader over a byte slice. */
class BitReader {
  private readonly data: Uint8Array;
  private bytePosition = 0;
  private bitBuffer = 0;
  private bitCount = 0;

  public constructor(data: Uint8Array) {
    this.data = data;
  }

  public readBits(count: number): number {
    while (this.bitCount < count) {
      if (this.bytePosition >= this.data.length) {
        throw new FstInflateError(
          "inflate-truncated",
          "Unexpected end of compressed data.",
          this.bytePosition,
        );
      }
      this.bitBuffer |= this.data[this.bytePosition] << this.bitCount;
      this.bytePosition += 1;
      this.bitCount += 8;
    }
    const value = this.bitBuffer & ((1 << count) - 1);
    this.bitBuffer >>>= count;
    this.bitCount -= count;
    return value;
  }

  /** Discard bits until the next byte boundary. */
  public alignToByte(): void {
    const drop = this.bitCount & 7;
    this.bitBuffer >>>= drop;
    this.bitCount -= drop;
  }

  /** Number of input bytes that have been (at least partially) consumed. */
  public consumedBytes(): number {
    return this.bytePosition - (this.bitCount >> 3);
  }
}

interface HuffmanTable {
  readonly counts: Uint16Array;
  readonly symbols: Uint16Array;
  readonly maxBits: number;
}

/**
 * Build the canonical Huffman decoding table used by DEFLATE
 * (the "construct" algorithm from RFC 1951 section 3.2.2).
 */
function buildHuffmanTable(lengths: ArrayLike<number>, maxLength: number): HuffmanTable {
  const counts = new Uint16Array(maxLength + 1);
  for (let index = 0; index < lengths.length; index += 1) {
    const length = lengths[index];
    if (length < 0 || length > maxLength) {
      throw new FstInflateError("inflate-failure", `Invalid Huffman code length ${length}.`, 0);
    }
    counts[length] += 1;
  }
  counts[0] = 0;
  let maxBits = maxLength;
  while (maxBits > 0 && counts[maxBits] === 0) maxBits -= 1;
  if (maxBits === 0) {
    // A completely empty table: only an end-of-block is valid. Callers must
    // tolerate this for distance tables of blocks that never emit a match.
    return { counts, symbols: new Uint16Array(0), maxBits: 0 };
  }
  // Reject over-subscribed code sets. Incomplete sets are accepted because
  // single-symbol literal/distance tables are legal in the real world.
  let left = 1;
  for (let bits = 1; bits <= maxBits; bits += 1) {
    left <<= 1;
    left -= counts[bits];
    if (left < 0) {
      throw new FstInflateError("inflate-failure", "Over-subscribed Huffman code.", 0);
    }
  }
  const offsets = new Uint16Array(maxLength + 1);
  let total = 0;
  for (let bits = 1; bits <= maxBits; bits += 1) {
    offsets[bits] = total;
    total += counts[bits];
  }
  const symbols = new Uint16Array(total);
  for (let symbol = 0; symbol < lengths.length; symbol += 1) {
    const length = lengths[symbol];
    if (length !== 0) {
      symbols[offsets[length]] = symbol;
      offsets[length] += 1;
    }
  }
  return { counts, symbols, maxBits };
}

function decodeSymbol(reader: BitReader, table: HuffmanTable): number {
  if (table.maxBits === 0) {
    throw new FstInflateError("inflate-failure", "Huffman table is empty.", 0);
  }
  let code = 0;
  let first = 0;
  let index = 0;
  for (let length = 1; length <= table.maxBits; length += 1) {
    code |= reader.readBits(1);
    const count = table.counts[length];
    if (code - first < count) return table.symbols[index + (code - first)];
    index += count;
    first = (first + count) << 1;
    code <<= 1;
  }
  throw new FstInflateError("inflate-failure", "Invalid Huffman code.", 0);
}

function buildFixedTables(): { literal: HuffmanTable; distance: HuffmanTable } {
  const literalLengths = new Uint8Array(288);
  for (let symbol = 0; symbol < 288; symbol += 1) {
    if (symbol <= 143) literalLengths[symbol] = 8;
    else if (symbol <= 255) literalLengths[symbol] = 9;
    else if (symbol <= 279) literalLengths[symbol] = 7;
    else literalLengths[symbol] = 8;
  }
  const distanceLengths = new Uint8Array(32).fill(5);
  return {
    literal: buildHuffmanTable(literalLengths, MAX_BITS),
    distance: buildHuffmanTable(distanceLengths, MAX_BITS),
  };
}

let fixedTables: { literal: HuffmanTable; distance: HuffmanTable } | undefined;

function getFixedTables(): { literal: HuffmanTable; distance: HuffmanTable } {
  fixedTables ??= buildFixedTables();
  return fixedTables;
}

/** Growable bounded output buffer. */
class OutputBuffer {
  private readonly expectedLength: number;
  private readonly maxLength: number;
  private buffer: Uint8Array;
  private length = 0;

  public constructor(expectedLength: number, maxLength: number) {
    this.expectedLength = expectedLength;
    this.maxLength = maxLength;
    // Trust the expected length for the initial allocation but never above the
    // hard cap; a malicious 4 GiB length must not allocate 4 GiB.
    const initial = Math.min(Math.max(expectedLength, 1024), Math.min(maxLength, 1 << 20));
    this.buffer = new Uint8Array(initial);
  }

  public get size(): number {
    return this.length;
  }

  private ensure(extra: number): void {
    const needed = this.length + extra;
    if (needed > this.expectedLength) {
      throw new FstInflateError(
        "inflate-failure",
        `Compressed block expands beyond its declared length of ${String(this.expectedLength)} bytes.`,
        0,
      );
    }
    if (needed > this.maxLength) {
      throw new FstInflateError(
        "inflate-limit",
        `Decompressed data exceeds the configured cap of ${String(this.maxLength)} bytes.`,
        0,
      );
    }
    if (needed <= this.buffer.length) return;
    let capacity = this.buffer.length;
    while (capacity < needed) capacity = Math.min(capacity * 2, this.expectedLength);
    const next = new Uint8Array(capacity);
    next.set(this.buffer.subarray(0, this.length));
    this.buffer = next;
  }

  public pushByte(value: number): void {
    this.ensure(1);
    this.buffer[this.length] = value;
    this.length += 1;
  }

  public copyMatch(distance: number, length: number): void {
    if (distance <= 0 || distance > this.length) {
      throw new FstInflateError("inflate-failure", `Invalid DEFLATE distance ${String(distance)}.`, 0);
    }
    this.ensure(length);
    for (let index = 0; index < length; index += 1) {
      this.buffer[this.length] = this.buffer[this.length - distance];
      this.length += 1;
    }
  }

  public pushBytes(bytes: Uint8Array): void {
    this.ensure(bytes.length);
    this.buffer.set(bytes, this.length);
    this.length += bytes.length;
  }

  public finish(): Uint8Array {
    if (this.length !== this.expectedLength) {
      throw new FstInflateError(
        "inflate-failure",
        `Decompressed ${String(this.length)} bytes but ${String(this.expectedLength)} were expected.`,
        0,
      );
    }
    return this.buffer.subarray(0, this.length);
  }
}

function inflateCompressedBlock(
  reader: BitReader,
  output: OutputBuffer,
  literalTable: HuffmanTable,
  distanceTable: HuffmanTable,
): void {
  for (;;) {
    const symbol = decodeSymbol(reader, literalTable);
    if (symbol < 256) {
      output.pushByte(symbol);
      continue;
    }
    if (symbol === 256) return;
    const lengthIndex = symbol - 257;
    if (lengthIndex >= LENGTH_BASE.length) {
      throw new FstInflateError("inflate-failure", `Invalid length symbol ${String(symbol)}.`, 0);
    }
    const length = LENGTH_BASE[lengthIndex] + reader.readBits(LENGTH_EXTRA[lengthIndex]);
    const distanceSymbol = decodeSymbol(reader, distanceTable);
    if (distanceSymbol >= DISTANCE_BASE.length) {
      throw new FstInflateError(
        "inflate-failure",
        `Invalid distance symbol ${String(distanceSymbol)}.`,
        0,
      );
    }
    const distance = DISTANCE_BASE[distanceSymbol] + reader.readBits(DISTANCE_EXTRA[distanceSymbol]);
    output.copyMatch(distance, length);
  }
}

function readDynamicTables(reader: BitReader): { literal: HuffmanTable; distance: HuffmanTable } {
  const literalCount = reader.readBits(5) + 257;
  const distanceCount = reader.readBits(5) + 1;
  const codeLengthCount = reader.readBits(4) + 4;
  if (literalCount > 286 || distanceCount > 30) {
    throw new FstInflateError(
      "inflate-failure",
      `Dynamic block declares too many symbols (${String(literalCount)} literals, ${String(distanceCount)} distances).`,
      0,
    );
  }
  const codeLengthLengths = new Uint8Array(19);
  for (let index = 0; index < codeLengthCount; index += 1) {
    codeLengthLengths[CODE_LENGTH_ORDER[index]] = reader.readBits(3);
  }
  const codeLengthTable = buildHuffmanTable(codeLengthLengths, 7);
  const lengths = new Uint8Array(literalCount + distanceCount);
  let index = 0;
  while (index < lengths.length) {
    const symbol = decodeSymbol(reader, codeLengthTable);
    if (symbol <= 15) {
      lengths[index] = symbol;
      index += 1;
    } else if (symbol === 16) {
      if (index === 0) {
        throw new FstInflateError("inflate-failure", "Repeat code has no previous length.", 0);
      }
      const previous = lengths[index - 1];
      const repeat = reader.readBits(2) + 3;
      for (let count = 0; count < repeat; count += 1) {
        if (index >= lengths.length) {
          throw new FstInflateError("inflate-failure", "Code-length repeat overflows table.", 0);
        }
        lengths[index] = previous;
        index += 1;
      }
    } else if (symbol === 17 || symbol === 18) {
      const repeat = symbol === 17 ? reader.readBits(3) + 3 : reader.readBits(7) + 11;
      if (index + repeat > lengths.length) {
        throw new FstInflateError("inflate-failure", "Zero repeat overflows code-length table.", 0);
      }
      index += repeat;
    } else {
      throw new FstInflateError("inflate-failure", `Invalid code-length symbol ${String(symbol)}.`, 0);
    }
  }
  const literalLengths = lengths.subarray(0, literalCount);
  const distanceLengths = lengths.subarray(literalCount);
  const literal = buildHuffmanTable(literalLengths, MAX_BITS);
  const distance = buildHuffmanTable(distanceLengths, MAX_BITS);
  if (literalLengths[256] === 0) {
    throw new FstInflateError("inflate-failure", "Dynamic block has no end-of-block code.", 0);
  }
  return { literal, distance };
}

function inflateStream(data: Uint8Array, startOffset: number, expectedLength: number, maxOutputBytes: number): FstInflateResult {
  const reader = new BitReader(data.subarray(startOffset));
  const output = new OutputBuffer(expectedLength, maxOutputBytes);
  let final = false;
  while (!final) {
    final = reader.readBits(1) === 1;
    const blockType = reader.readBits(2);
    if (blockType === 0) {
      reader.alignToByte();
      const length = reader.readBits(16);
      const inverse = reader.readBits(16);
      if ((length ^ 0xffff) !== inverse) {
        throw new FstInflateError("inflate-failure", "Stored block length check failed.", 0);
      }
      for (let index = 0; index < length; index += 1) {
        output.pushByte(reader.readBits(8));
      }
    } else if (blockType === 1) {
      const tables = getFixedTables();
      inflateCompressedBlock(reader, output, tables.literal, tables.distance);
    } else if (blockType === 2) {
      const tables = readDynamicTables(reader);
      inflateCompressedBlock(reader, output, tables.literal, tables.distance);
    } else {
      throw new FstInflateError("inflate-failure", `Invalid DEFLATE block type ${String(blockType)}.`, 0);
    }
  }
  const bytes = output.finish();
  return { bytes, consumed: startOffset + reader.consumedBytes() };
}

/**
 * Decode a raw DEFLATE stream (no zlib or gzip wrapper).
 *
 * @param data compressed bytes, starting at the first DEFLATE block header
 * @param expectedLength exact uncompressed size declared by the file format
 * @param maxOutputBytes hard safety cap for the uncompressed size
 */
export function inflateRaw(
  data: Uint8Array,
  expectedLength: number,
  maxOutputBytes: number,
): FstInflateResult {
  if (expectedLength < 0 || expectedLength > maxOutputBytes) {
    throw new FstInflateError(
      "inflate-limit",
      `Declared uncompressed length ${String(expectedLength)} exceeds the configured cap of ${String(maxOutputBytes)} bytes.`,
      0,
    );
  }
  return inflateStream(data, 0, expectedLength, maxOutputBytes);
}

/**
 * Decode a zlib-wrapped DEFLATE stream (RFC 1950). The Adler-32 trailer is not
 * verified because FST already declares the exact uncompressed length; the
 * returned `consumed` count intentionally excludes the 4-byte trailer so the
 * caller can advance to the next record.
 */
export function inflateZlib(
  data: Uint8Array,
  expectedLength: number,
  maxOutputBytes: number,
): FstInflateResult {
  if (data.length < 2) {
    throw new FstInflateError("inflate-truncated", "zlib stream is missing its 2-byte header.", 0);
  }
  const cmf = data[0];
  const flg = data[1];
  if ((cmf & 0x0f) !== 8) {
    throw new FstInflateError("inflate-failure", "zlib stream does not use DEFLATE compression.", 0);
  }
  if ((cmf >> 4) > 7) {
    throw new FstInflateError("inflate-failure", "zlib window size is invalid.", 0);
  }
  if (((cmf << 8) | flg) % 31 !== 0) {
    throw new FstInflateError("inflate-failure", "zlib header check bits are invalid.", 0);
  }
  if ((flg & 0x20) !== 0) {
    throw new FstInflateError("inflate-failure", "zlib preset dictionaries are not supported.", 0);
  }
  const result = inflateStream(data, 2, expectedLength, maxOutputBytes);
  return result;
}
