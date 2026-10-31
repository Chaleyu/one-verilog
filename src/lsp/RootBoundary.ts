import type { WorkspaceEdit } from "vscode-languageclient/node";

export const FILE_OPERATION_METHODS = new Set([
  "workspace/willCreateFiles", "workspace/didCreateFiles",
  "workspace/willDeleteFiles", "workspace/didDeleteFiles",
  "workspace/willRenameFiles", "workspace/didRenameFiles",
]);

interface FileOperation { uri?: string; oldUri?: string; newUri?: string }

/** Preserve cross-boundary moves for both affected roots, but never send an
 * entirely foreign operation to a server with a globally registered glob. */
export function filterWorkspaceFiles<P>(method: string, params: P, owns: (uri: string) => boolean): P | undefined {
  if (FILE_OPERATION_METHODS.has(method)) {
    const value = params as { files: readonly FileOperation[] };
    const files = value.files.filter((file) => method.endsWith("RenameFiles")
      ? (file.oldUri !== undefined && owns(file.oldUri)) || (file.newUri !== undefined && owns(file.newUri))
      : file.uri !== undefined && owns(file.uri));
    return files.length ? { ...params, files } : undefined;
  }
  if (method === "workspace/didChangeWatchedFiles") {
    const value = params as { changes: readonly { uri: string; type: number }[] };
    const changes = value.changes.filter((change) => owns(change.uri));
    return changes.length ? { ...params, changes } : undefined;
  }
  return params;
}

export function fileOperationUris(params: unknown): readonly string[] {
  const value = params as { files?: readonly FileOperation[] };
  return value.files?.flatMap((file) => [file.uri, file.oldUri, file.newUri].filter((uri): uri is string => uri !== undefined)) ?? [];
}

/** A server can legitimately resolve libraries outside this root. Navigation
 * remains available; rename must be an atomic, root-local text operation. */
export function checkRenameBoundary(edit: WorkspaceEdit | null | undefined, owns: (uri: string) => boolean): {
  readonly allowed: boolean;
  readonly targets: readonly string[];
  readonly resourceOperations: boolean;
} {
  const targets = Object.keys(edit?.changes ?? {});
  let resourceOperations = false;
  for (const change of edit?.documentChanges ?? []) {
    if ("textDocument" in change) targets.push(change.textDocument.uri);
    else {
      resourceOperations = true;
      if ("uri" in change) targets.push(change.uri);
      else targets.push(change.oldUri, change.newUri);
    }
  }
  return { allowed: !resourceOperations && targets.every(owns), targets: [...new Set(targets)], resourceOperations };
}
