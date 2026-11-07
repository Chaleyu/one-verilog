import { randomUUID } from "node:crypto";
import {
  cpSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  readSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";

import { PINCHECK_OWNER_FILE } from "../ownership";

export const PINCHECK_RUNTIME_OWNER_FILE =
  ".one-verilog-pincheck-runtime-owner";

const WINDOWS_LEGACY_PATH_BYTES = 260;
const WINDOWS_VIVADO_TAIL_BUDGET_BYTES = 166;
const RUNTIME_PREFIX = "ovp-";
const OWNER_FILES = new Set([
  PINCHECK_OWNER_FILE,
  PINCHECK_RUNTIME_OWNER_FILE,
]);

export interface CreatePinCheckRuntimeWorkspaceOptions {
  readonly platform?: NodeJS.Platform;
  readonly parentDirectory?: string;
  readonly token?: string;
}

export interface PinCheckRuntimeWorkspace {
  readonly rootDirectory: string;
  readonly parentDirectory: string;
  readonly token: string;
}

export interface PinCheckRuntimeEvidenceTransfer {
  readonly sourceDirectory: string;
  readonly destinationDirectory: string;
}

export interface PinCheckRuntimeProvenanceInput {
  readonly workspace: PinCheckRuntimeWorkspace;
  readonly provenanceDirectory: string;
  readonly fileName: string;
  readonly evidenceTransferCompleted: boolean;
  readonly cleanupCompleted: boolean;
  readonly error?: string;
  readonly generatedAt: Date;
}

export interface DisposePinCheckRuntimeWorkspaceOptions {
  readonly removeDirectory?: (directory: string) => void;
}

export class PinCheckRuntimeWorkspaceError extends Error {
  public override readonly name = "PinCheckRuntimeWorkspaceError";

  public constructor(
    public readonly code:
      | "RUNTIME_PATH_TOO_LONG"
      | "RUNTIME_OWNERSHIP_INVALID"
      | "RUNTIME_TRANSFER_FAILED"
      | "RUNTIME_CLEANUP_FAILED"
      | "RUNTIME_PROVENANCE_FAILED",
    message: string,
    public override readonly cause?: unknown,
  ) {
    super(message);
  }
}

export function createPinCheckRuntimeWorkspace(
  options: CreatePinCheckRuntimeWorkspaceOptions = {},
): PinCheckRuntimeWorkspace | undefined {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") return undefined;

  const token = options.token ?? randomUUID();
  if (!/^[0-9a-f-]{36}$/u.test(token)) {
    throw new PinCheckRuntimeWorkspaceError(
      "RUNTIME_OWNERSHIP_INVALID",
      "Pin-check runtime token must be a UUID.",
    );
  }
  const parentDirectory = path.resolve(
    options.parentDirectory ?? tmpdir(),
  );
  mkdirSync(parentDirectory, { recursive: true });
  const rootDirectory = path.resolve(
    mkdtempSync(path.join(parentDirectory, RUNTIME_PREFIX)),
  );
  const workspace = { rootDirectory, parentDirectory, token };
  try {
    assertRuntimePathBudget(rootDirectory);
    writeFileSync(
      getRuntimeOwnerPath(rootDirectory),
      `${token}\n`,
      { encoding: "utf8", flag: "wx", mode: 0o600 },
    );
    return workspace;
  } catch (error) {
    try {
      rmSync(rootDirectory, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 100,
      });
    } catch (cleanupError) {
      throw new PinCheckRuntimeWorkspaceError(
        "RUNTIME_CLEANUP_FAILED",
        `Unable to create the short pin-check runtime and cleanup also failed: ${
          errorMessage(error)
        }; ${errorMessage(cleanupError)}`,
        cleanupError,
      );
    }
    throw error;
  }
}

export function transferPinCheckRuntimeEvidence(
  workspace: PinCheckRuntimeWorkspace,
  transfer: PinCheckRuntimeEvidenceTransfer,
): void {
  assertOwnedRuntimeWorkspace(workspace);
  const sourceDirectory = path.resolve(transfer.sourceDirectory);
  assertChildPath(workspace.rootDirectory, sourceDirectory);
  const destinationDirectory = path.resolve(transfer.destinationDirectory);
  mkdirSync(destinationDirectory, { recursive: true });

  try {
    for (const entry of readdirSync(sourceDirectory, {
      withFileTypes: true,
    })) {
      if (OWNER_FILES.has(entry.name)) continue;
      const source = path.join(sourceDirectory, entry.name);
      const destination = path.join(destinationDirectory, entry.name);
      copyMissingOrIdentical(source, destination);
    }
    verifyCopiedTree(sourceDirectory, destinationDirectory);
  } catch (error) {
    throw new PinCheckRuntimeWorkspaceError(
      "RUNTIME_TRANSFER_FAILED",
      `Unable to preserve pin-check runtime evidence in ${destinationDirectory}: ${
        errorMessage(error)
      }`,
      error,
    );
  }
}

function copyMissingOrIdentical(source: string, destination: string): void {
  if (!existsSync(destination)) {
    cpSync(source, destination, {
      recursive: true,
      force: false,
      errorOnExist: true,
      preserveTimestamps: true,
    });
    return;
  }
  const sourceStat = lstatSync(source);
  const destinationStat = lstatSync(destination);
  if (sourceStat.isFile() && isSameFile(source, destination)) return;
  if (sourceStat.isDirectory() && destinationStat.isDirectory()) {
    for (const entry of readdirSync(source, { withFileTypes: true })) {
      if (OWNER_FILES.has(entry.name)) continue;
      copyMissingOrIdentical(
        path.join(source, entry.name),
        path.join(destination, entry.name),
      );
    }
    return;
  }
  throw new Error(
    `Destination already exists with different content or type: ${
      destination
    }`,
  );
}

export function disposePinCheckRuntimeWorkspace(
  workspace: PinCheckRuntimeWorkspace,
  options: DisposePinCheckRuntimeWorkspaceOptions = {},
): void {
  assertOwnedRuntimeWorkspace(workspace);
  try {
    const removeDirectory = options.removeDirectory ?? ((directory: string) => {
      rmSync(directory, {
        recursive: true,
        force: false,
        maxRetries: 10,
        retryDelay: 100,
      });
    });
    removeDirectory(workspace.rootDirectory);
  } catch (error) {
    throw new PinCheckRuntimeWorkspaceError(
      "RUNTIME_CLEANUP_FAILED",
      `Unable to remove owned pin-check runtime ${
        workspace.rootDirectory
      }: ${errorMessage(error)}`,
      error,
    );
  }
}

export function writePinCheckRuntimeProvenance(
  input: PinCheckRuntimeProvenanceInput,
): string {
  const directory = path.resolve(input.provenanceDirectory);
  mkdirSync(directory, { recursive: true });
  if (!/^[a-z0-9][a-z0-9.-]*\.json$/u.test(input.fileName)) {
    throw new PinCheckRuntimeWorkspaceError(
      "RUNTIME_PROVENANCE_FAILED",
      `Invalid pin-check runtime provenance file name: ${input.fileName}`,
    );
  }
  const target = path.join(directory, input.fileName);
  try {
    writeFileSync(
      target,
      `${JSON.stringify({
        schema_version: 1,
        mode: "windows-short-runtime",
        reason:
          "Vivado windows legacy 260-byte internal path limit",
        generated_utc: input.generatedAt.toISOString(),
        runtime_root: input.workspace.rootDirectory,
        user_evidence_directory: directory,
        evidence_transfer_completed: input.evidenceTransferCompleted,
        cleanup_completed: input.cleanupCompleted,
        ...(input.error === undefined ? {} : { error: input.error }),
      }, null, 2)}\n`,
      { encoding: "utf8", flag: "wx" },
    );
    return target;
  } catch (error) {
    throw new PinCheckRuntimeWorkspaceError(
      "RUNTIME_PROVENANCE_FAILED",
      `Unable to write pin-check runtime provenance ${target}: ${
        errorMessage(error)
      }`,
      error,
    );
  }
}

function assertRuntimePathBudget(rootDirectory: string): void {
  const implementationDirectory = path.join(rootDirectory, "i");
  const projectedBytes =
    Buffer.byteLength(implementationDirectory, "utf8")
    + WINDOWS_VIVADO_TAIL_BUDGET_BYTES;
  if (projectedBytes >= WINDOWS_LEGACY_PATH_BYTES) {
    throw new PinCheckRuntimeWorkspaceError(
      "RUNTIME_PATH_TOO_LONG",
      `Short runtime root ${rootDirectory} cannot safely hold Vivado's internal `
        + `project path (${String(projectedBytes)} projected UTF-8 bytes).`,
    );
  }
}

function assertOwnedRuntimeWorkspace(
  workspace: PinCheckRuntimeWorkspace,
): void {
  const rootDirectory = path.resolve(workspace.rootDirectory);
  const parentDirectory = path.resolve(workspace.parentDirectory);
  if (
    path.dirname(rootDirectory) !== parentDirectory
    || !path.basename(rootDirectory).startsWith(RUNTIME_PREFIX)
  ) {
    throw new PinCheckRuntimeWorkspaceError(
      "RUNTIME_OWNERSHIP_INVALID",
      `Refusing pin-check runtime access outside its owned temp root: ${
        rootDirectory
      }`,
    );
  }
  let actualToken: string;
  try {
    actualToken = readFileSync(
      getRuntimeOwnerPath(rootDirectory),
      "utf8",
    ).trim();
  } catch (error) {
    throw new PinCheckRuntimeWorkspaceError(
      "RUNTIME_OWNERSHIP_INVALID",
      `Pin-check runtime ownership marker is missing or unreadable: ${
        rootDirectory
      }`,
      error,
    );
  }
  if (actualToken !== workspace.token) {
    throw new PinCheckRuntimeWorkspaceError(
      "RUNTIME_OWNERSHIP_INVALID",
      `Pin-check runtime ownership token changed: ${rootDirectory}`,
    );
  }
}

function assertChildPath(rootDirectory: string, candidatePath: string): void {
  const relative = path.relative(
    path.resolve(rootDirectory),
    path.resolve(candidatePath),
  );
  if (
    relative.length === 0
    || relative === ".."
    || relative.startsWith(`..${path.sep}`)
    || path.isAbsolute(relative)
  ) {
    throw new PinCheckRuntimeWorkspaceError(
      "RUNTIME_OWNERSHIP_INVALID",
      `Pin-check runtime evidence path is outside its owned root: ${
        candidatePath
      }`,
    );
  }
}

function isSameFile(source: string, destination: string): boolean {
  const sourceStat = lstatSync(source);
  const destinationStat = lstatSync(destination);
  return sourceStat.isFile()
    && destinationStat.isFile()
    && sourceStat.size === destinationStat.size
    && filesEqual(source, destination);
}

function filesEqual(source: string, destination: string): boolean {
  const chunkBytes = 64 * 1024;
  const sourceBuffer = Buffer.allocUnsafe(chunkBytes);
  const destinationBuffer = Buffer.allocUnsafe(chunkBytes);
  const sourceDescriptor = openSync(source, "r");
  let destinationDescriptor: number | undefined;
  try {
    destinationDescriptor = openSync(destination, "r");
    let offset = 0;
    while (true) {
      const sourceBytes = readSync(
        sourceDescriptor,
        sourceBuffer,
        0,
        chunkBytes,
        offset,
      );
      const destinationBytes = readSync(
        destinationDescriptor,
        destinationBuffer,
        0,
        chunkBytes,
        offset,
      );
      if (sourceBytes !== destinationBytes) return false;
      if (sourceBytes === 0) return true;
      if (
        !sourceBuffer.subarray(0, sourceBytes).equals(
          destinationBuffer.subarray(0, destinationBytes),
        )
      ) {
        return false;
      }
      offset += sourceBytes;
    }
  } finally {
    closeSync(sourceDescriptor);
    if (destinationDescriptor !== undefined) {
      closeSync(destinationDescriptor);
    }
  }
}

function verifyCopiedTree(
  sourceDirectory: string,
  destinationDirectory: string,
): void {
  for (const entry of readdirSync(sourceDirectory, {
    withFileTypes: true,
  })) {
    if (OWNER_FILES.has(entry.name)) continue;
    const source = path.join(sourceDirectory, entry.name);
    const destination = path.join(destinationDirectory, entry.name);
    const sourceStat = lstatSync(source);
    const destinationStat = lstatSync(destination);
    if (sourceStat.isSymbolicLink()) {
      if (
        !destinationStat.isSymbolicLink()
        || readlinkSync(source) !== readlinkSync(destination)
      ) {
        throw new Error(`symbolic link differs: ${destination}`);
      }
      continue;
    }
    if (sourceStat.isDirectory()) {
      if (!destinationStat.isDirectory()) {
        throw new Error(`directory differs: ${destination}`);
      }
      verifyCopiedTree(source, destination);
      continue;
    }
    if (
      sourceStat.isFile()
      && (
        !destinationStat.isFile()
        || sourceStat.size !== destinationStat.size
        || !filesEqual(source, destination)
      )
    ) {
      throw new Error(`file differs: ${destination}`);
    }
  }
}

function getRuntimeOwnerPath(rootDirectory: string): string {
  return path.join(rootDirectory, PINCHECK_RUNTIME_OWNER_FILE);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
