declare module "yauzl" {
  import type { EventEmitter } from "node:events";

  export interface Entry {
    readonly fileName: string;
    readonly generalPurposeBitFlag: number;
    readonly compressedSize: number;
    readonly uncompressedSize: number;
    readonly externalFileAttributes: number;
    readonly versionMadeBy: number;
  }

  export interface ZipFile extends EventEmitter {
    readEntry(): void;
    close(): void;
  }

  export function fromBuffer(
    buffer: Buffer,
    options: { readonly lazyEntries: true },
    callback: (error: Error | null, zipFile?: ZipFile) => void,
  ): void;
}
