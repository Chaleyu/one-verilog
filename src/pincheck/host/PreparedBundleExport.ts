import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import * as path from "node:path";

import { PinCheckInputError } from "../types";
import { createOwnedPinCheckOutput } from "../ownership";
import { writePreparedPinCheckBundle } from "../prepare";
import { writePinCheckReports } from "../report";
import type {
  PinCheckSavePreparedRequest,
  PinCheckSavePreparedResult,
} from "./types";

export function savePreparedBundle(
  request: PinCheckSavePreparedRequest,
): PinCheckSavePreparedResult {
  if (request.outputParentDirectory === undefined) {
    return { state: "cancelled" };
  }
  if (request.prepared.result.bundle === undefined) {
    return {
      state: "failed",
      error: "No generated implementation bundle is available to save.",
    };
  }
  const freshness = verifyPreparedFreshness(request);
  if (!freshness.current) {
    return {
      state: "stale",
      error: freshness.message,
    };
  }

  const parent = path.resolve(request.outputParentDirectory);
  const token = request.token ?? randomUUID();
  const stamp = (request.now ?? new Date()).toISOString().replace(/[:.]/gu, "-");
  const outputDirectory = path.join(
    parent,
    request.outputName
      ?? `pincheck-prepared-${stamp}-${token.slice(0, 8)}`,
  );
  let owned: ReturnType<typeof createOwnedPinCheckOutput>;
  try {
    owned = createOwnedPinCheckOutput(
      outputDirectory,
      token as ReturnType<typeof randomUUID>,
    );
  } catch (error) {
    if (
      error instanceof PinCheckInputError
      && error.code === "OUTPUT_DIRECTORY_EXISTS"
    ) {
      return {
        state: "existing",
        outputDirectory,
        error: error.message,
      };
    }
    return {
      state: "failed",
      outputDirectory,
      error: errorMessage(error),
    };
  }

  try {
    writePreparedPinCheckBundle(
      path.join(owned.directory, "implementation"),
      request.prepared.result.bundle,
    );
    const reportFiles = writePinCheckReports(
      owned.directory,
      request.prepared.result.report,
    );
    return {
      state: "saved",
      outputDirectory: owned.directory,
      reportFiles,
    };
  } catch (error) {
    return {
      state: "failed",
      outputDirectory: owned.directory,
      error: errorMessage(error),
    };
  }
}

export function verifyPreparedFreshness(
  request: Pick<PinCheckSavePreparedRequest, "prepared">,
): { readonly current: true } | { readonly current: false; readonly message: string } {
  const bundle = request.prepared.result.bundle;
  if (bundle === undefined) {
    return { current: false, message: "Prepared bundle is missing." };
  }
  for (const [filePath, expected] of Object.entries(
    bundle.manifest.inputFiles,
  )) {
    if (!existsSync(filePath)) {
      return {
        current: false,
        message: `Prepared input disappeared after preview: ${filePath}`,
      };
    }
    let actual: string;
    try {
      actual = hash(readFileSync(filePath));
    } catch (error) {
      return {
        current: false,
        message: `Prepared input is no longer readable: ${filePath}; ${errorMessage(error)}`,
      };
    }
    if (actual !== expected) {
      return {
        current: false,
        message: `Prepared input changed after preview: ${filePath}`,
      };
    }
  }
  for (const [name, expected] of Object.entries(
    bundle.manifest.generatedFiles,
  )) {
    const content = bundle.files[name];
    if (content === undefined || hash(content) !== expected) {
      return {
        current: false,
        message: `Generated preview content is inconsistent: ${name}`,
      };
    }
  }
  return { current: true };
}

function hash(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
