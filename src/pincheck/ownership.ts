import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  rmdirSync,
  writeFileSync,
} from "node:fs";
import * as path from "node:path";

import { PinCheckInputError } from "./types";

export const PINCHECK_OWNER_FILE = ".one-verilog-pincheck-owner";

export interface OwnedPinCheckOutput {
  readonly directory: string;
  readonly token: string;
  readonly claimPath: string;
}

export function createOwnedPinCheckOutput(
  outputDirectory: string,
  token = randomUUID(),
): OwnedPinCheckOutput {
  const directory = path.resolve(outputDirectory);
  if (!/^[0-9a-f-]{36}$/u.test(token)) {
    throw new PinCheckInputError(
      "INVALID_OUTPUT_TOKEN",
      "Pin-check output token must be a UUID.",
    );
  }
  mkdirSync(path.dirname(directory), { recursive: true });
  try {
    mkdirSync(directory, { recursive: false });
  } catch (error) {
    throw new PinCheckInputError(
      "OUTPUT_DIRECTORY_EXISTS",
      `Pin-check output must be a new directory: ${directory}; ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  const claimPath = path.join(directory, PINCHECK_OWNER_FILE);
  try {
    writeFileSync(claimPath, `${token}\n`, {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
    });
  } catch (error) {
    try {
      rmdirSync(directory);
    } catch {
      // Preserve the original claim failure.
    }
    throw new PinCheckInputError(
      "OUTPUT_OWNERSHIP_FAILED",
      `Unable to establish ownership for ${directory}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  return { directory, token, claimPath };
}
