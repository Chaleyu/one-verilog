import { promises as fs } from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";

export class ExistingFileError extends Error {
  public readonly code = "EEXIST";

  public constructor(public readonly fileName: string) {
    super(`${fileName} already exists; the existing file was not changed.`);
  }
}

export async function writeExclusiveFile(
  target: vscode.Uri,
  content: string | Uint8Array,
): Promise<void> {
  if (target.scheme !== "file" && target.scheme !== "vscode-remote") {
    throw new Error(
      "Files can be created only in a local or native remote file URI.",
    );
  }
  await fs.mkdir(path.dirname(target.fsPath), { recursive: true });
  let handle: Awaited<ReturnType<typeof fs.open>>;
  try {
    handle = await fs.open(target.fsPath, "wx");
  } catch (error) {
    if (isNodeError(error) && error.code === "EEXIST") {
      throw new ExistingFileError(path.basename(target.fsPath));
    }
    throw error;
  }
  try {
    await handle.writeFile(content);
  } finally {
    await handle.close();
  }
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}
