/**
 * Bounded, pure TypeScript decoder for the FastLZ block format
 * (https://github.com/ariya/FastLZ, MIT licensed). Only decompression is
 * implemented, which is all the FST reader needs.
 *
 * This is an original TypeScript implementation of the published FastLZ
 * algorithm; the BSD-licensed `fst-reader` crate was used only to confirm how
 * FST stores the block (a one-byte level header followed by level-1/2 op
 * codes). No GPL GTKWave code was consulted or copied.
 */

export type FstFastLzErrorCode = "fastlz-failure" | "fastlz-limit" | "fastlz-truncated";

export class FstFastLzError extends Error {
  public readonly code: FstFastLzErrorCode;
  public readonly offset: number;

  public constructor(code: FstFastLzErrorCode, message: string, offset: number) {
    super(message);
    this.name = "FstFastLzError";
    this.code = code;
    this.offset = offset;
  }
}

const MAX_LEVEL2_DISTANCE = 8191;

/**
 * Decompress one FastLZ block.
 *
 * @param data compressed block bytes (including the level header byte)
 * @param expectedLength exact uncompressed size declared by the FST block
 * @param maxOutputBytes hard safety cap
 */
export function decompressFastLzBlock(
  data: Uint8Array,
  expectedLength: number,
  maxOutputBytes: number,
): Uint8Array {
  if (expectedLength < 0 || expectedLength > maxOutputBytes) {
    throw new FstFastLzError(
      "fastlz-limit",
      `Declared FastLZ output length ${String(expectedLength)} exceeds the configured cap of ${String(maxOutputBytes)} bytes.`,
      0,
    );
  }
  if (data.length === 0) {
    throw new FstFastLzError("fastlz-truncated", "FastLZ block is empty.", 0);
  }
  const output = new Uint8Array(expectedLength);
  let outPosition = 0;
  let position = 0;

  const readByte = (): number => {
    if (position >= data.length) {
      throw new FstFastLzError("fastlz-truncated", "Unexpected end of FastLZ block.", position);
    }
    const value = data[position];
    position += 1;
    return value;
  };
  const fail = (message: string): never => {
    throw new FstFastLzError("fastlz-failure", message, position);
  };
  const copyMatch = (start: number, length: number): void => {
    if (start < 0 || start >= outPosition) {
      fail(`Invalid FastLZ match start ${String(start)}.`);
    }
    if (outPosition + length > expectedLength) {
      fail("FastLZ match overflows the declared output length.");
    }
    const distance = outPosition - start;
    for (let index = 0; index < length; index += 1) {
      output[outPosition] = output[outPosition - distance];
      outPosition += 1;
    }
  };
  const copyLiterals = (length: number): void => {
    if (position + length > data.length) {
      fail(`FastLZ block ends inside ${String(length)} literal bytes.`);
    }
    if (outPosition + length > expectedLength) {
      fail("FastLZ literal run overflows the declared output length.");
    }
    output.set(data.subarray(position, position + length), outPosition);
    position += length;
    outPosition += length;
  };

  // The first byte doubles as the level header and the first op code.
  const header = data[0];
  const level = (header >> 5) + 1;
  if (level === 1) {
    let readCount = 0;
    while (readCount < data.length) {
      const byte0 = readByte();
      readCount += 1;
      if (byte0 >= 32) {
        let length = (byte0 >> 5) + 2;
        const offset = 256 * (byte0 & 0x1f);
        let start = outPosition - offset - 1;
        if (length === 7 + 2) {
          length += readByte();
          readCount += 1;
        }
        start -= readByte();
        readCount += 1;
        copyMatch(start, length);
      } else {
        const runLength = 1 + byte0;
        copyLiterals(runLength);
        readCount += runLength;
        if (readCount > data.length) {
          fail("FastLZ literal run overruns the compressed block.");
        }
      }
    }
  } else if (level === 2) {
    // The level header is also the first op code; the level-2 loop re-reads it
    // masked, so consume it once here.
    position = 1;
    let readCount = 1;
    let byte0 = header & 0x1f;
    for (;;) {
      if (byte0 >= 32) {
        let length = (byte0 >> 5) + 2;
        const offset = 256 * (byte0 & 0x1f);
        let start = outPosition - offset - 1;
        if (length === 7 + 2) {
          for (;;) {
            const code = readByte();
            readCount += 1;
            length += code;
            if (code !== 255) break;
          }
        }
        const offsetCode = readByte();
        readCount += 1;
        start -= offsetCode;
        if (offsetCode === 255 && (byte0 & 0x1f) === 31) {
          const high = readByte() << 8;
          const low = readByte();
          readCount += 2;
          start = outPosition - (high + low) - MAX_LEVEL2_DISTANCE - 1;
        }
        copyMatch(start, length);
      } else {
        const runLength = 1 + byte0;
        copyLiterals(runLength);
        readCount += runLength;
        if (readCount > data.length) {
          fail("FastLZ literal run overruns the compressed block.");
        }
      }
      if (readCount >= data.length) break;
      byte0 = readByte();
      readCount += 1;
    }
  } else {
    fail(`Unsupported FastLZ level ${String(level)}.`);
  }

  if (outPosition !== expectedLength) {
    fail(
      `FastLZ block produced ${String(outPosition)} bytes but ${String(expectedLength)} were expected.`,
    );
  }
  return output;
}
