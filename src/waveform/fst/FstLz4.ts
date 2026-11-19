/**
 * Bounded, pure TypeScript decoder for the LZ4 block format
 * (https://github.com/lz4/lz4/blob/dev/doc/lz4_Block_format.md).
 *
 * FST writers compress the hierarchy block and packed value-change records
 * with this raw block format (there is no LZ4 frame header, length prefix or
 * checksum). This is an original implementation written from the public block
 * format description, not derived from GPL GTKWave code. The BSD-licensed
 * `fst-reader` crate was used only as a reference for how FST invokes the
 * codec.
 */

export type FstLz4ErrorCode = "lz4-failure" | "lz4-limit" | "lz4-truncated";

export class FstLz4Error extends Error {
  public readonly code: FstLz4ErrorCode;
  public readonly offset: number;

  public constructor(code: FstLz4ErrorCode, message: string, offset: number) {
    super(message);
    this.name = "FstLz4Error";
    this.code = code;
    this.offset = offset;
  }
}

/**
 * Decompress one raw LZ4 block.
 *
 * @param data compressed block bytes
 * @param expectedLength exact uncompressed size declared by the FST block
 * @param maxOutputBytes hard safety cap; also used to reject absurd declared sizes
 */
export function decompressLz4Block(
  data: Uint8Array,
  expectedLength: number,
  maxOutputBytes: number,
): Uint8Array {
  if (expectedLength < 0 || expectedLength > maxOutputBytes) {
    throw new FstLz4Error(
      "lz4-limit",
      `Declared LZ4 output length ${String(expectedLength)} exceeds the configured cap of ${String(maxOutputBytes)} bytes.`,
      0,
    );
  }
  const output = new Uint8Array(expectedLength);
  let outPosition = 0;
  let position = 0;

  const fail = (message: string): never => {
    throw new FstLz4Error("lz4-failure", message, position);
  };
  const readByte = (): number => {
    if (position >= data.length) {
      throw new FstLz4Error("lz4-truncated", "Unexpected end of LZ4 block.", position);
    }
    const value = data[position];
    position += 1;
    return value;
  };
  const readLength = (base: number): number => {
    let length = base;
    if (base !== 15) return length;
    for (;;) {
      const value = readByte();
      length += value;
      if (value !== 255) return length;
    }
  };
  const copyLiterals = (length: number): void => {
    if (position + length > data.length) {
      fail(`LZ4 block ends inside ${String(length)} literal bytes.`);
    }
    if (outPosition + length > expectedLength) {
      fail("LZ4 literal run overflows the declared output length.");
    }
    output.set(data.subarray(position, position + length), outPosition);
    position += length;
    outPosition += length;
  };
  const copyMatch = (offset: number, length: number): void => {
    if (offset <= 0 || offset > outPosition) {
      fail(`Invalid LZ4 match offset ${String(offset)}.`);
    }
    if (outPosition + length > expectedLength) {
      fail("LZ4 match overflows the declared output length.");
    }
    for (let index = 0; index < length; index += 1) {
      output[outPosition] = output[outPosition - offset];
      outPosition += 1;
    }
  };

  while (position < data.length) {
    const token = readByte();
    const literalLength = readLength(token >> 4);
    copyLiterals(literalLength);
    // The last sequence of a block may contain literals only.
    if (position >= data.length) break;
    const offset = readByte() | (readByte() << 8);
    const matchLength = readLength(token & 0x0f) + 4;
    copyMatch(offset, matchLength);
  }

  if (outPosition !== expectedLength) {
    fail(`LZ4 block produced ${String(outPosition)} bytes but ${String(expectedLength)} were expected.`);
  }
  return output;
}
