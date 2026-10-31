import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  mkdir,
  mkdtemp,
  rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { Writable } from "node:stream";
import { pipeline } from "node:stream/promises";

export async function createValidationWorkDirectory(): Promise<string> {
  const directory = await mkdtemp(
    path.join(tmpdir(), "one-verilog-validation-"),
  );
  await mkdir(path.join(directory, "work"), { recursive: true });
  return directory;
}

export async function removeValidationWorkDirectory(
  directory: string,
): Promise<boolean> {
  try {
    await rm(directory, {
      recursive: true,
      force: true,
      maxRetries: process.platform === "win32" ? 10 : 0,
      retryDelay: 50,
    });
    return true;
  } catch {
    return false;
  }
}

export async function sha256File(
  filePath: string,
  signal?: AbortSignal,
): Promise<string> {
  const hash = createHash("sha256");
  const sink = new Writable({
    write(chunk, _encoding, callback) {
      try {
        hash.update(chunk);
        callback();
      } catch (error) {
        callback(error instanceof Error ? error : new Error(String(error)));
      }
    },
  });
  await pipeline(
    createReadStream(filePath),
    sink,
    signal === undefined ? {} : { signal },
  );
  return hash.digest("hex");
}

export async function ensureDirectories(
  directories: readonly string[],
): Promise<void> {
  await Promise.all(
    [...new Set(directories)].map((directory) =>
      mkdir(directory, { recursive: true })),
  );
}
