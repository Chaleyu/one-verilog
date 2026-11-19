import { readFile, stat } from "node:fs/promises";
import * as path from "node:path";
import { performance } from "node:perf_hooks";
import {
  ToolResolver,
  type ToolResolutionProvider,
} from "../core/ToolResolver";
import { ToolRunError, ToolRunner } from "../core/ToolRunner";
import { declarationsFromModules } from "./StaticProjectIndex";
import {
  linkVhdlArchitectures,
  parseVhdlDesignFile,
} from "./VhdlProjectModel";
import type {
  ParsedDesignFile,
  ProjectDiagnostic,
  ProjectSourceFile,
} from "./ProjectTypes";
import {
  parseVeribleCst,
  type VeribleCstExport,
} from "./VeribleCst";
import {
  DeclarationCache,
  type DeclarationFileStamp,
} from "./DeclarationCache";

export const VERIBLE_INDEX_BATCH_SIZE = 8;
export const VERIBLE_INDEX_MAX_CONCURRENT_BATCHES = 3;
export const VERIBLE_INDEX_MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

export interface StaticIndexContext {
  readonly root: string;
  readonly explicitVeribleDirectory: string;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  readonly nativeToolsAllowed: boolean;
  readonly onPhase?: (observation: StaticIndexPhaseObservation) => void;
}

export type StaticIndexPhase =
  | "verible-command"
  | "json-decode"
  | "file-read"
  | "cst-extract"
  | "vhdl-parse";

export interface StaticIndexPhaseObservation {
  readonly phase: StaticIndexPhase;
  readonly durationMs: number;
  readonly batchIndex?: number;
  readonly fileCount: number;
  readonly filePath?: string;
  readonly succeeded: boolean;
  readonly stdoutBytes?: number;
  readonly stderrBytes?: number;
}

export interface StaticIndexResult {
  readonly files: readonly ParsedDesignFile[];
  readonly diagnostics: readonly ProjectDiagnostic[];
  readonly unavailable?: boolean;
  readonly truncated: boolean;
}

export interface StaticProjectIndexer {
  indexFiles(
    files: readonly ProjectSourceFile[],
    context: StaticIndexContext,
  ): Promise<StaticIndexResult>;
  dispose(): void;
}

interface VerilogIndexEntry {
  readonly file: ProjectSourceFile;
  readonly inputIndex: number;
}

interface VerilogIndexBatch {
  readonly batchIndex: number;
  readonly entries: readonly VerilogIndexEntry[];
}

interface VerilogBatchOutcome {
  readonly diagnostics: readonly ProjectDiagnostic[];
  readonly truncated: boolean;
}

function cancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new Error("Project indexing was cancelled.");
}

function diagnostic(
  code: ProjectDiagnostic["code"],
  message: string,
  filePath?: string,
): ProjectDiagnostic {
  return { code, severity: code === "missing-tool" ? "warning" : "error", message, filePath };
}

function observe(
  context: StaticIndexContext,
  observation: StaticIndexPhaseObservation,
): void {
  context.onPhase?.(observation);
}

function observeAndCheck(
  context: StaticIndexContext,
  observation: StaticIndexPhaseObservation,
  signal: AbortSignal | undefined,
): void {
  observe(context, observation);
  cancelled(signal);
}

function elapsedMilliseconds(startedAt: number): number {
  return Math.round((performance.now() - startedAt) * 1_000) / 1_000;
}

export class VeribleStaticIndexer implements StaticProjectIndexer {
  private readonly resolver = new ToolResolver();
  private readonly runner = new ToolRunner();

  public constructor(
    private readonly resolveTool?: ToolResolutionProvider,
    private readonly cache?: DeclarationCache<ParsedDesignFile>,
  ) {}

  public async indexFiles(
    files: readonly ProjectSourceFile[],
    context: StaticIndexContext,
  ): Promise<StaticIndexResult> {
    cancelled(context.signal);
    const parsedFilesByInputIndex: Array<ParsedDesignFile | undefined> =
      new Array(files.length);
    const stampsByInputIndex = new Map<number, DeclarationFileStamp>();
    const verilogFiles: VerilogIndexEntry[] = [];
    for (const [inputIndex, file] of files.entries()) {
      if (file.language !== "verilog" && file.language !== "systemverilog") continue;
      if (this.cache !== undefined) {
        try {
          const metadata = await stat(file.path);
          const stamp: DeclarationFileStamp = {
            mtimeMs: metadata.mtimeMs,
            size: metadata.size,
          };
          const cached = this.cache.get(file.path, stamp);
          if (cached !== undefined) {
            parsedFilesByInputIndex[inputIndex] = cached;
            continue;
          }
          stampsByInputIndex.set(inputIndex, stamp);
        } catch {
          // A missing or unreadable file is reported by the normal index path.
        }
      }
      verilogFiles.push({ file, inputIndex });
    }
    const orderedParsedFiles = (): ParsedDesignFile[] =>
      parsedFilesByInputIndex.filter(
        (file): file is ParsedDesignFile => file !== undefined,
      );
    const diagnostics: ProjectDiagnostic[] = [];
    for (const [inputIndex, file] of files.entries()) {
      if (file.language !== "vhdl") continue;
      cancelled(context.signal);
      const readStartedAt = performance.now();
      let source = "";
      let readError: unknown;
      let readFailed = false;
      try {
        source = await readFile(file.path, "utf8");
      } catch (error) {
        readError = error;
        readFailed = true;
      }
      observeAndCheck(context, {
        phase: "file-read",
        durationMs: elapsedMilliseconds(readStartedAt),
        fileCount: 1,
        filePath: file.path,
        succeeded: !readFailed,
      }, context.signal);
      if (readFailed) {
        diagnostics.push(diagnostic(
          "parse-error",
          `${file.path}: ${readError instanceof Error ? readError.message : String(readError)}`,
          file.path,
        ));
        continue;
      }
      const parseStartedAt = performance.now();
      let parsedFile: ParsedDesignFile | undefined;
      let parseError: unknown;
      let parseFailed = false;
      try {
        const parsed = parseVhdlDesignFile(source, file.path);
        parsedFile = {
          ...parsed,
          libraryNames: file.libraryNames ?? [],
        };
      } catch (error) {
        parseError = error;
        parseFailed = true;
      }
      observeAndCheck(context, {
        phase: "vhdl-parse",
        durationMs: elapsedMilliseconds(parseStartedAt),
        fileCount: 1,
        filePath: file.path,
        succeeded: !parseFailed,
      }, context.signal);
      if (parseFailed) {
        diagnostics.push(diagnostic(
          "parse-error",
          `${file.path}: ${parseError instanceof Error ? parseError.message : String(parseError)}`,
          file.path,
        ));
        continue;
      }
      parsedFilesByInputIndex[inputIndex] = parsedFile;
    }
    if (verilogFiles.length === 0) {
      cancelled(context.signal);
      return {
        files: linkVhdlArchitectures(orderedParsedFiles()),
        diagnostics,
        truncated: false,
      };
    }
    if (!context.nativeToolsAllowed) {
      return {
        files: linkVhdlArchitectures(orderedParsedFiles()),
        diagnostics: [
          ...diagnostics,
          diagnostic(
            "missing-tool",
            "Verilog and SystemVerilog static indexing is unavailable in a restricted workspace because it requires verible-verilog-syntax. Editing, formatting and bundled VHDL features remain available.",
          ),
        ],
        unavailable: true,
        truncated: false,
      };
    }
    const resolution = this.resolveTool
      ? await this.resolveTool(
        "verible",
        "verible-verilog-syntax",
        context.explicitVeribleDirectory,
      )
      : await this.resolver.resolve({
        name: "verible-verilog-syntax",
        explicitDirectory: context.explicitVeribleDirectory,
      });
    const executable = resolution.executable;
    if (!executable) {
      return {
        files: linkVhdlArchitectures(orderedParsedFiles()),
        diagnostics: [
          ...diagnostics,
          diagnostic(
            "missing-tool",
            `${resolution.diagnostic ?? "verible-verilog-syntax is unavailable."} Symbol indexing for Verilog and SystemVerilog is disabled; editing and bundled VHDL features remain available.`,
          ),
        ],
        unavailable: true,
        truncated: false,
      };
    }

    const batchCount = Math.ceil(
      verilogFiles.length / VERIBLE_INDEX_BATCH_SIZE,
    );
    const batches: VerilogIndexBatch[] = Array.from(
      { length: batchCount },
      (_, batchIndex) => ({
        batchIndex,
        entries: verilogFiles.slice(
          batchIndex * VERIBLE_INDEX_BATCH_SIZE,
          (batchIndex + 1) * VERIBLE_INDEX_BATCH_SIZE,
        ),
      }),
    );
    const outcomes: Array<VerilogBatchOutcome | undefined> =
      new Array(batches.length);
    const processingController = new AbortController();
    const relayExternalAbort = (): void => {
      processingController.abort(context.signal?.reason);
    };
    if (context.signal?.aborted) {
      relayExternalAbort();
    } else {
      context.signal?.addEventListener("abort", relayExternalAbort, {
        once: true,
      });
    }
    let nextBatchIndex = 0;
    let firstFailure: unknown;
    let hasFirstFailure = false;
    const processQueuedBatches = async (): Promise<void> => {
      for (;;) {
        const queuedIndex = nextBatchIndex;
        nextBatchIndex += 1;
        const queued = batches[queuedIndex];
        if (queued === undefined) return;
        try {
          outcomes[queued.batchIndex] = await this.indexVerilogBatch(
            queued,
            parsedFilesByInputIndex,
            context,
            executable,
            processingController.signal,
          );
        } catch (error) {
          if (!hasFirstFailure) {
            hasFirstFailure = true;
            firstFailure = error;
          }
          processingController.abort(error);
          throw error;
        }
      }
    };
    try {
      const workers = Array.from(
        {
          length: Math.min(
            VERIBLE_INDEX_MAX_CONCURRENT_BATCHES,
            batches.length,
          ),
        },
        () => processQueuedBatches(),
      );
      // Promise.all rejects as soon as one worker fails, which can return to
      // callers while a sibling is still awaiting a child process or file read.
      // Settle every worker so no callback or process can outlive indexFiles().
      await Promise.allSettled(workers);
    } finally {
      context.signal?.removeEventListener("abort", relayExternalAbort);
    }
    if (hasFirstFailure) {
      throw firstFailure;
    }
    cancelled(processingController.signal);
    let truncated = false;
    for (const outcome of outcomes) {
      if (outcome === undefined) {
        throw new Error("A Verible index batch completed without a result.");
      }
      truncated ||= outcome.truncated;
      diagnostics.push(...outcome.diagnostics);
    }
    if (this.cache !== undefined) {
      for (const [inputIndex, stamp] of stampsByInputIndex) {
        const parsed = parsedFilesByInputIndex[inputIndex];
        if (parsed !== undefined) this.cache.put(parsed.filePath, stamp, parsed);
      }
    }
    return {
      files: linkVhdlArchitectures(orderedParsedFiles()),
      diagnostics,
      truncated,
    };
  }

  private async indexVerilogBatch(
    batch: VerilogIndexBatch,
    parsedFilesByInputIndex: Array<ParsedDesignFile | undefined>,
    context: StaticIndexContext,
    executable: string,
    signal: AbortSignal,
  ): Promise<VerilogBatchOutcome> {
    cancelled(signal);
    const diagnostics: ProjectDiagnostic[] = [];
    let stdout = "";
    let stderr = "";
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let nativeSucceeded = false;
    let nativeFailure: unknown;
    let nativeFailed = false;
    const nativeStartedAt = performance.now();
    try {
      const result = await this.runner.run({
        executable,
        args: [
          "--export_json",
          "--printtree",
          ...batch.entries.map(({ file }) => file.path),
        ],
        cwd: context.root,
        timeoutMs: Math.max(context.timeoutMs, 1_000),
        maxOutputBytes: VERIBLE_INDEX_MAX_OUTPUT_BYTES,
        signal,
      });
      stdout = result.stdout;
      stderr = result.stderr;
      stdoutBytes = Buffer.byteLength(stdout, "utf8");
      stderrBytes = Buffer.byteLength(stderr, "utf8");
      nativeSucceeded = true;
    } catch (error) {
      nativeFailure = error;
      nativeFailed = true;
      stdoutBytes = Buffer.byteLength(
        error instanceof ToolRunError ? error.details.stdout ?? "" : "",
        "utf8",
      );
      stderrBytes = Buffer.byteLength(
        error instanceof ToolRunError ? error.details.stderr ?? "" : "",
        "utf8",
      );
      if (
        error instanceof ToolRunError
        && error.code === "exit"
        && error.details.stdout?.trim()
      ) {
        stdout = error.details.stdout;
        stderr = error.details.stderr ?? "";
      }
    }
    observeAndCheck(context, {
      phase: "verible-command",
      durationMs: elapsedMilliseconds(nativeStartedAt),
      batchIndex: batch.batchIndex,
      fileCount: batch.entries.length,
      succeeded: nativeSucceeded,
      stdoutBytes,
      stderrBytes,
    }, signal);
    if (
      nativeFailed
      && nativeFailure instanceof ToolRunError
      && nativeFailure.code === "exit"
      && nativeFailure.details.stdout?.trim()
    ) {
      diagnostics.push(diagnostic(
        "parse-error",
        `Verible reported syntax errors while exporting CST JSON. Available source positions are retained.${stderr ? ` ${stderr.trim()}` : ""}`,
      ));
    } else if (
      nativeFailed
      && nativeFailure instanceof ToolRunError
      && nativeFailure.code === "output-limit"
    ) {
      diagnostics.push(diagnostic(
        "limit",
        "Verible CST output exceeded 64 MiB for this batch; remaining declarations in the batch were not indexed.",
      ));
      return { diagnostics, truncated: true };
    } else if (nativeFailed) {
      throw nativeFailure;
    }
    if (!stdout.trim()) {
      diagnostics.push(diagnostic(
        "parse-error",
        "Verible returned empty CST JSON.",
      ));
      return { diagnostics, truncated: false };
    }

    let exported!: VeribleCstExport;
    let jsonError: unknown;
    let jsonFailed = false;
    const jsonStartedAt = performance.now();
    try {
      exported = JSON.parse(stdout) as VeribleCstExport;
    } catch (error) {
      jsonError = error;
      jsonFailed = true;
    }
    observeAndCheck(context, {
      phase: "json-decode",
      durationMs: elapsedMilliseconds(jsonStartedAt),
      batchIndex: batch.batchIndex,
      fileCount: batch.entries.length,
      succeeded: !jsonFailed,
      stdoutBytes,
    }, signal);
    if (jsonFailed) {
      diagnostics.push(diagnostic(
        "parse-error",
        `Verible CST JSON could not be decoded: ${jsonError instanceof Error ? jsonError.message : String(jsonError)}`,
      ));
      return { diagnostics, truncated: false };
    }

    for (const { file, inputIndex } of batch.entries) {
      cancelled(signal);
      const readStartedAt = performance.now();
      let source = "";
      let readError: unknown;
      let readFailed = false;
      try {
        source = await readFile(file.path, "utf8");
      } catch (error) {
        readError = error;
        readFailed = true;
      }
      observeAndCheck(context, {
        phase: "file-read",
        durationMs: elapsedMilliseconds(readStartedAt),
        batchIndex: batch.batchIndex,
        fileCount: 1,
        filePath: file.path,
        succeeded: !readFailed,
      }, signal);
      if (readFailed) {
        diagnostics.push(diagnostic(
          "parse-error",
          `${file.path}: ${readError instanceof Error ? readError.message : String(readError)}`,
          file.path,
        ));
        continue;
      }
      const extractStartedAt = performance.now();
      let parsedFile: ParsedDesignFile | undefined;
      let extractError: unknown;
      let extractFailed = false;
      try {
        const parsed = parseVeribleCst(exported, source, file.path);
        parsedFile = {
          filePath: file.path,
          language: file.language,
          declarations: [
            ...declarationsFromModules(
              parsed.modules,
              file.path,
              file.language === "verilog" ? "verilog" : "systemverilog",
            ),
            ...declarationsFromModules(
              parsed.interfaces,
              file.path,
              file.language === "verilog" ? "verilog" : "systemverilog",
              "interface",
            ),
          ],
          diagnostics: parsed.unresolved.map((item) => ({
            code: item.code.startsWith("macro")
              ? "macro-unresolved"
              : item.code === "generate"
                  || item.code === "conditional-generate"
                ? "generate"
                : "parse-error",
            severity: "warning",
            message: `${path.basename(file.path)}: ${item.message}`,
            filePath: item.span ? file.path : undefined,
            span: item.span,
          })),
        };
      } catch (error) {
        extractError = error;
        extractFailed = true;
      }
      observeAndCheck(context, {
        phase: "cst-extract",
        durationMs: elapsedMilliseconds(extractStartedAt),
        batchIndex: batch.batchIndex,
        fileCount: 1,
        filePath: file.path,
        succeeded: !extractFailed,
      }, signal);
      if (extractFailed) {
        diagnostics.push(diagnostic(
          "parse-error",
          `${file.path}: ${extractError instanceof Error ? extractError.message : String(extractError)}`,
          file.path,
        ));
        continue;
      }
      parsedFilesByInputIndex[inputIndex] = parsedFile;
    }
    return { diagnostics, truncated: false };
  }

  public dispose(): void {
    this.runner.dispose();
  }
}
