import * as vscode from "vscode";

/** Read-only in-memory reports, including metadata needed by Markdown previews. */
export class PinCheckPreviewFileSystem implements vscode.FileSystemProvider, vscode.Disposable {
  private readonly files = new Map<string, { content: Uint8Array; created: number }>();
  private readonly changes = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
  public readonly onDidChangeFile = this.changes.event;

  public add(uri: vscode.Uri, content: string): void {
    this.files.set(uri.path, { content: Buffer.from(content, "utf8"), created: Date.now() });
  }

  public discard(uri: vscode.Uri): void {
    this.files.delete(uri.path);
  }

  public stat(uri: vscode.Uri): vscode.FileStat {
    if (uri.path === "/") return { type: vscode.FileType.Directory, ctime: 0, mtime: 0, size: 0 };
    const file = this.file(uri);
    return { type: vscode.FileType.File, ctime: file.created, mtime: file.created,
      size: file.content.byteLength, permissions: vscode.FilePermission.Readonly };
  }

  public readFile(uri: vscode.Uri): Uint8Array {
    return this.file(uri).content.slice();
  }

  public readDirectory(uri: vscode.Uri): [string, vscode.FileType][] {
    if (uri.path !== "/") throw vscode.FileSystemError.FileNotADirectory(uri);
    return [...this.files.keys()].map((key) => [key.slice(1), vscode.FileType.File]);
  }

  public watch(): vscode.Disposable { return new vscode.Disposable(() => {}); }
  public writeFile(): never { throw vscode.FileSystemError.NoPermissions("Pin-check previews are read-only."); }
  public delete(): never { throw vscode.FileSystemError.NoPermissions("Pin-check previews are read-only."); }
  public rename(): never { throw vscode.FileSystemError.NoPermissions("Pin-check previews are read-only."); }
  public createDirectory(): never { throw vscode.FileSystemError.NoPermissions("Pin-check previews are read-only."); }

  public dispose(): void {
    this.files.clear();
    this.changes.dispose();
  }

  private file(uri: vscode.Uri): { content: Uint8Array; created: number } {
    const file = this.files.get(uri.path);
    if (!file) throw vscode.FileSystemError.FileNotFound(uri);
    return file;
  }
}
