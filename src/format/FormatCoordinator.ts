import { stat } from "node:fs/promises";
import * as path from "node:path";
import * as vscode from "vscode";

import { ToolRunError, ToolRunner } from "../core/ToolRunner";
import {
  ToolResolver,
  type ToolResolutionProvider,
} from "../core/ToolResolver";
import {
  createMinimalReplacement,
  isolateSelectedLines,
  toInclusiveLineRange,
  type InclusiveLineRange,
} from "./TextEdits";
import { FormatTaskGate } from "./FormatTaskGate";
import { formatVerible } from "./VeribleFormatter";

const VERIBLE_FORMATTER = "verible-verilog-format";
const DEFAULT_TIMEOUT_MS = 10_000;
const FORMAT_FLAGS_FILE = ".rules.verible_format";

export interface VhdlFormattingOptions {
  readonly tabSize: number;
  readonly insertSpaces: boolean;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export type VhdlTextFormatter = (
  text: string,
  options: VhdlFormattingOptions,
) => Promise<string>;

export type FormattingErrorCode =
  | "cancelled"
  | "empty-output"
  | "invalid-configuration"
  | "invalid-selection"
  | "outside-selection"
  | "tool-failure"
  | "tool-missing"
  | "unsupported-scheme"
  | "untrusted-workspace"
  | "vhdl-formatter-missing";

export class FormattingError extends Error {
  public readonly name = "FormattingError";

  public constructor(
    public readonly code: FormattingErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export interface DoctorReport {
  readonly host: string;
  readonly workspaceTrusted: boolean;
  readonly verible: {
    readonly status: "available" | "blocked" | "missing" | "invalid";
    readonly executable?: string;
    readonly source?: string;
    readonly version?: string;
    readonly diagnostic?: string;
  };
  readonly vhdlFormatter: {
    readonly status: "available" | "missing";
  };
}

interface ActiveDocumentRequest {
  readonly id: number;
  readonly controller: AbortController;
}

interface FormatterConfiguration {
  readonly path: string;
  readonly formatArgs: readonly string[];
  readonly timeoutMs: number;
}

interface FormatRequestContext {
  readonly request: ActiveDocumentRequest;
  readonly signal: AbortSignal;
  readonly cancellationSubscription: vscode.Disposable;
}

export class FormatCoordinator implements vscode.Disposable {
  private readonly runner = new ToolRunner();
  private readonly resolver = new ToolResolver();
  private readonly resolveTool: ToolResolutionProvider | undefined;
  private readonly gate = new FormatTaskGate();
  private readonly activeRequests = new Map<string, ActiveDocumentRequest>();
  private nextRequestId = 1;
  private vhdlFormatterOverride: VhdlTextFormatter | undefined;
  private vhdlFormatterLoaded = false;

  public constructor(
    private readonly log: (message: string) => void,
    options: {
      readonly vhdlFormatter?: VhdlTextFormatter;
      readonly resolveTool?: ToolResolutionProvider;
    } = {},
  ) {
    this.vhdlFormatterOverride = options.vhdlFormatter;
    this.resolveTool = options.resolveTool;
  }

  public registerFormattingProviders(
    context: vscode.ExtensionContext,
  ): void {
    const veribleLanguages = ["verilog", "systemverilog"];
    const veribleSelector = veribleLanguages.flatMap((language) =>
      ["file", "untitled", "vscode-remote"].map((scheme) => ({
        language,
        scheme,
      }))
    );
    context.subscriptions.push(
      vscode.languages.registerDocumentFormattingEditProvider(
        veribleSelector,
        {
          provideDocumentFormattingEdits: (document, options, token) =>
            this.formatDocument(document, options, token),
        },
      ),
      vscode.languages.registerDocumentRangeFormattingEditProvider(
        veribleSelector,
        {
          provideDocumentRangeFormattingEdits: (
            document,
            range,
            options,
            token,
          ) => this.formatRange(document, range, options, token),
        },
      ),
      vscode.languages.registerDocumentFormattingEditProvider("vhdl", {
        provideDocumentFormattingEdits: (document, options, token) =>
          this.formatDocument(document, options, token),
      }),
    );
  }

  public async formatDocument(
    document: vscode.TextDocument,
    formattingOptions: vscode.FormattingOptions,
    token: vscode.CancellationToken,
  ): Promise<vscode.TextEdit[]> {
    const sourceText = document.getText();
    const sourceVersion = document.version;
    if (!this.hasFormattableContent(sourceText)) {
      return [];
    }

    const requestContext = this.beginRequest(document, token);
    try {
      const formatted = document.languageId === "vhdl"
        ? await this.formatVhdlText(
          sourceText,
          formattingOptions,
          requestContext.signal,
          document.uri,
        )
        : await this.formatVeribleText(
          document,
          sourceText,
          formattingOptions,
          requestContext.signal,
        );
      if (!this.isCurrentDocument(
        document,
        sourceVersion,
        sourceText,
        requestContext.signal,
      )) {
        return [];
      }
      return this.createFullDocumentEdits(document, formatted);
    } catch (error) {
      if (this.isCancellation(error, token, requestContext.signal)) {
        return [];
      }
      throw this.toUserError(error, document.languageId === "vhdl" ? "VHDL formatter" : "Verible");
    } finally {
      this.endRequest(document, requestContext);
    }
  }

  public async formatRange(
    document: vscode.TextDocument,
    range: vscode.Range,
    formattingOptions: vscode.FormattingOptions,
    token: vscode.CancellationToken,
  ): Promise<vscode.TextEdit[]> {
    const sourceText = document.getText();
    const sourceVersion = document.version;
    if (!this.hasFormattableContent(sourceText)) {
      return [];
    }
    if (!this.isValidPosition(document, range.start) || !this.isValidPosition(document, range.end)) {
      throw new FormattingError(
        "invalid-selection",
        "The selected range is outside the current document. The source was left unchanged.",
      );
    }
    if (
      range.end.line < range.start.line
      || (
        range.end.line === range.start.line
        && range.end.character < range.start.character
      )
    ) {
      throw new FormattingError(
        "invalid-selection",
        "The selected range is invalid. The source was left unchanged.",
      );
    }

    const lineRange = toInclusiveLineRange(
      range.start.line,
      range.start.character,
      range.end.line,
      range.end.character,
    );
    if (lineRange === undefined) {
      throw new FormattingError(
        "invalid-selection",
        "The selected range does not contain a complete line to format.",
      );
    }
    const selectedLines = isolateSelectedLines(sourceText, lineRange);
    if (selectedLines === undefined) {
      throw new FormattingError(
        "invalid-selection",
        "The selected range is outside the current document. The source was left unchanged.",
      );
    }

    const requestContext = this.beginRequest(document, token);
    try {
      const formatted = await this.formatVeribleText(
        document,
        sourceText,
        formattingOptions,
        requestContext.signal,
        lineRange,
      );
      if (!this.isCurrentDocument(
        document,
        sourceVersion,
        sourceText,
        requestContext.signal,
      )) {
        return [];
      }
      if (
        !formatted.startsWith(selectedLines.prefix)
        || !formatted.endsWith(selectedLines.suffix)
      ) {
        throw new FormattingError(
          "outside-selection",
          "Verible changed text outside the selection. The source was left unchanged; use Format Document instead.",
        );
      }

      const selectedEnd = sourceText.length - selectedLines.suffix.length;
      const replacement = formatted.slice(
        selectedLines.prefix.length,
        formatted.length - selectedLines.suffix.length,
      );
      if (replacement === selectedLines.selected) {
        return [];
      }
      return [
        vscode.TextEdit.replace(
          new vscode.Range(
            document.positionAt(selectedLines.prefix.length),
            document.positionAt(selectedEnd),
          ),
          replacement,
        ),
      ];
    } catch (error) {
      if (this.isCancellation(error, token, requestContext.signal)) {
        return [];
      }
      throw this.toUserError(error, "Verible");
    } finally {
      this.endRequest(document, requestContext);
    }
  }

  public async createDoctorReport(): Promise<DoctorReport> {
    const workspaceTrusted = vscode.workspace.isTrusted;
    const configuration = this.readConfiguration(
      vscode.window.activeTextEditor?.document.uri,
    );
    const resolution = await this.resolveVerible(configuration.path);

    let verible: DoctorReport["verible"];
    if (!workspaceTrusted) {
      verible = {
        status: "blocked",
        executable: resolution.executable,
        diagnostic:
          "Workspace restriction is active. Verible execution is disabled.",
      };
    } else if (resolution.executable === undefined) {
      verible = {
        status: "missing",
        diagnostic: resolution.diagnostic,
      };
    } else {
      try {
        const result = await this.runner.run({
          executable: resolution.executable,
          args: ["--version"],
          timeoutMs: Math.min(configuration.timeoutMs, 2_000),
          maxOutputBytes: 64 * 1024,
        });
        const versionLine = result.stdout
          .split(/\r\n|\r|\n/)
          .find((line) => line.startsWith("Version"));
        verible = {
          status: "available",
          executable: resolution.executable,
          source: resolution.source,
          version: versionLine?.replace(/^Version\s*/, "") ?? "unknown",
        };
      } catch (error) {
        verible = {
          status: "invalid",
          executable: resolution.executable,
          source: resolution.source,
          diagnostic:
            error instanceof Error ? error.message : String(error),
        };
      }
    }

    const report: DoctorReport = {
      host: `${process.platform}/${process.arch}`,
      workspaceTrusted,
      verible,
      vhdlFormatter: {
        status: this.getVhdlFormatter() === undefined ? "missing" : "available",
      },
    };
    this.logDoctorReport(report);
    return report;
  }

  public dispose(): void {
    for (const request of this.activeRequests.values()) {
      request.controller.abort();
    }
    this.activeRequests.clear();
    this.runner.dispose();
  }

  private async formatVeribleText(
    document: vscode.TextDocument,
    sourceText: string,
    formattingOptions: vscode.FormattingOptions,
    signal: AbortSignal,
    selectedLines?: InclusiveLineRange,
  ): Promise<string> {
    if (!isNativeVeribleScheme(document.uri.scheme)) {
      throw new FormattingError(
        "unsupported-scheme",
        `Verible formatting does not run for the ${document.uri.scheme} virtual document scheme. The source was left unchanged.`,
      );
    }
    if (!vscode.workspace.isTrusted) {
      throw new FormattingError(
        "untrusted-workspace",
        "Verible cannot run in a restricted workspace. The source was left unchanged.",
      );
    }

    const configuration = this.readConfiguration(document.uri);
    const resolution = await this.resolveVerible(configuration.path);
    if (resolution.executable === undefined) {
      throw new FormattingError(
        "tool-missing",
        `${resolution.diagnostic ?? "Verible was not found."} The source was left unchanged.`,
      );
    }

    const workingDirectory = this.workingDirectory(document);
    const projectFlagFile = await this.findFormatFlagsFile(document);
    const formatArgs = [...configuration.formatArgs];
    if (
      projectFlagFile !== undefined
      && !formatArgs.some((argument) => argument.startsWith("--flagfile"))
    ) {
      formatArgs.push(`--flagfile=${projectFlagFile}`);
    }

    return await this.gate.run(
      signal,
      configuration.timeoutMs,
      async (operationSignal) => formatVerible(
        this.runner,
        resolution.executable!,
        sourceText,
        {
          fileName: document.fileName,
          workingDirectory,
          tabSize: formattingOptions.tabSize,
          insertSpaces: formattingOptions.insertSpaces,
          timeoutMs: configuration.timeoutMs,
          formatArgs,
          selectedLines,
          signal: operationSignal,
        },
      ),
    );
  }

  private async formatVhdlText(
    sourceText: string,
    formattingOptions: vscode.FormattingOptions,
    signal: AbortSignal,
    resource: vscode.Uri,
  ): Promise<string> {
    const formatter = this.getVhdlFormatter();
    if (formatter === undefined) {
      throw new FormattingError(
        "vhdl-formatter-missing",
        "The VHDL formatter is not available in this build. The source was left unchanged.",
      );
    }
    const configuration = this.readConfiguration(resource);
    const formatted = await this.gate.run(
      signal,
      configuration.timeoutMs,
      async (operationSignal) => formatter(sourceText, {
        tabSize: formattingOptions.tabSize,
        insertSpaces: formattingOptions.insertSpaces,
        timeoutMs: configuration.timeoutMs,
        signal: operationSignal,
      }),
    );
    if (!formatted || formatted.trim().length === 0) {
      throw new FormattingError(
        "empty-output",
        "The VHDL formatter returned empty output. The source was left unchanged.",
      );
    }
    return formatted;
  }

  private createFullDocumentEdits(
    document: vscode.TextDocument,
    formatted: string,
  ): vscode.TextEdit[] {
    const replacement = createMinimalReplacement(document.getText(), formatted);
    if (replacement === undefined) {
      return [];
    }
    return [
      vscode.TextEdit.replace(
        new vscode.Range(
          document.positionAt(replacement.startOffset),
          document.positionAt(replacement.endOffset),
        ),
        replacement.newText,
      ),
    ];
  }

  private beginRequest(
    document: vscode.TextDocument,
    token: vscode.CancellationToken,
  ): FormatRequestContext {
    const key = document.uri.toString();
    this.activeRequests.get(key)?.controller.abort();
    const controller = new AbortController();
    const request: ActiveDocumentRequest = {
      id: this.nextRequestId,
      controller,
    };
    this.nextRequestId += 1;
    this.activeRequests.set(key, request);
    const cancellationSubscription = token.onCancellationRequested(() => {
      controller.abort();
    });
    if (token.isCancellationRequested) {
      controller.abort();
    }
    return {
      request,
      signal: controller.signal,
      cancellationSubscription,
    };
  }

  private endRequest(
    document: vscode.TextDocument,
    context: FormatRequestContext,
  ): void {
    context.cancellationSubscription.dispose();
    const key = document.uri.toString();
    if (this.activeRequests.get(key)?.id === context.request.id) {
      this.activeRequests.delete(key);
    }
  }

  private isCurrentDocument(
    document: vscode.TextDocument,
    sourceVersion: number,
    sourceText: string,
    signal: AbortSignal,
  ): boolean {
    return !signal.aborted
      && document.version === sourceVersion
      && document.getText() === sourceText;
  }

  private isValidPosition(
    document: vscode.TextDocument,
    position: vscode.Position,
  ): boolean {
    return (
      position.line >= 0
      && position.line < document.lineCount
      && position.character >= 0
      && position.character <= document.lineAt(position.line).text.length
    );
  }

  private hasFormattableContent(text: string): boolean {
    return text.replace(/^\uFEFF/, "").length > 0;
  }

  private readConfiguration(resource?: vscode.Uri): FormatterConfiguration {
    const configuration = vscode.workspace.getConfiguration(
      "hdlToolkit",
      resource,
    );
    const explicitPath = configuration.get<string>("verible.path", "");
    const rawFormatArgs: unknown = configuration.get<unknown>(
      "verible.formatArgs",
      [],
    );
    if (
      !Array.isArray(rawFormatArgs)
      || rawFormatArgs.some((argument) => typeof argument !== "string")
    ) {
      throw new FormattingError(
        "invalid-configuration",
        "hdlToolkit.verible.formatArgs must be an array of strings.",
      );
    }
    const timeoutMs = configuration.get<number>(
      "tools.timeoutMs",
      DEFAULT_TIMEOUT_MS,
    );
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
      throw new FormattingError(
        "invalid-configuration",
        "hdlToolkit.tools.timeoutMs must be a positive integer.",
      );
    }
    return {
      path: explicitPath.trim(),
      formatArgs: rawFormatArgs,
      timeoutMs,
    };
  }

  private workingDirectory(document: vscode.TextDocument): string | undefined {
    if (
      document.uri.scheme === "file"
      || document.uri.scheme === "vscode-remote"
    ) {
      return path.dirname(document.uri.fsPath);
    }
    const folder = vscode.workspace.getWorkspaceFolder(document.uri);
    return folder !== undefined && isNativeVeribleScheme(folder.uri.scheme)
      ? folder.uri.fsPath
      : undefined;
  }

  private async findFormatFlagsFile(
    document: vscode.TextDocument,
  ): Promise<string | undefined> {
    let directory = this.workingDirectory(document);
    if (directory === undefined) {
      return undefined;
    }
    const workspaceRoot =
      vscode.workspace.getWorkspaceFolder(document.uri)?.uri.fsPath;
    while (true) {
      const candidate = path.join(directory, FORMAT_FLAGS_FILE);
      try {
        if ((await stat(candidate)).isFile()) {
          return candidate;
        }
      } catch {
        // Continue upward until the workspace root is reached.
      }
      if (workspaceRoot !== undefined && directory === workspaceRoot) {
        return undefined;
      }
      const parent = path.dirname(directory);
      if (parent === directory) {
        return undefined;
      }
      directory = parent;
    }
  }

  private async resolveVerible(
    explicitDirectory: string,
  ): Promise<Awaited<ReturnType<ToolResolver["resolve"]>>> {
    return this.resolveTool
      ? await this.resolveTool(
        "verible",
        VERIBLE_FORMATTER,
        explicitDirectory,
      )
      : await this.resolver.resolve({
        name: VERIBLE_FORMATTER,
        explicitDirectory,
      });
  }

  private getVhdlFormatter(): VhdlTextFormatter | undefined {
    if (this.vhdlFormatterLoaded) {
      return this.vhdlFormatterOverride;
    }
    this.vhdlFormatterLoaded = true;
    try {
      const module: unknown = require("./VhdlFormatter");
      const candidate = module as { readonly formatVhdl?: unknown };
      if (typeof candidate.formatVhdl === "function") {
        this.vhdlFormatterOverride =
          candidate.formatVhdl as VhdlTextFormatter;
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "MODULE_NOT_FOUND") {
        this.log(
          `Unable to load the VHDL formatter: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    return this.vhdlFormatterOverride;
  }

  private isCancellation(
    error: unknown,
    token: vscode.CancellationToken,
    signal: AbortSignal,
  ): boolean {
    return (
      token.isCancellationRequested
      || signal.aborted
      || (error instanceof ToolRunError && error.code === "aborted")
    );
  }

  private toUserError(error: unknown, backend: string): Error {
    if (error instanceof FormattingError) {
      this.log(`Formatting refused [${error.code}]: ${error.message}`);
      return error;
    }
    if (error instanceof ToolRunError) {
      this.log(`${backend} failed [${error.code}]: ${error.message}`);
      if (error.details.stderr?.trim()) {
        this.log(`${backend} stderr: ${error.details.stderr.trim()}`);
      }
      return new FormattingError(
        "tool-failure",
        `${backend} could not format the document (${error.code}). `
        + "The source was left unchanged.",
      );
    }
    const message = error instanceof Error ? error.message : String(error);
    this.log(`Formatting failed: ${message}`);
    return new FormattingError(
      "tool-failure",
      `Formatting failed: ${message}. The source was left unchanged.`,
    );
  }

  private logDoctorReport(report: DoctorReport): void {
    this.log("Doctor report");
    this.log(`Host: ${report.host}`);
    this.log(
      `Workspace trust: ${report.workspaceTrusted ? "trusted" : "restricted"}`,
    );
    this.log(
      `Verible: ${report.verible.status}`
      + (report.verible.version ? ` ${report.verible.version}` : ""),
    );
    if (report.verible.executable) {
      this.log(`Verible path: ${report.verible.executable}`);
    }
    if (report.verible.source) {
      this.log(`Verible source: ${report.verible.source}`);
    }
    if (report.verible.diagnostic) {
      this.log(`Verible diagnostic: ${report.verible.diagnostic}`);
    }
    this.log(`VHDL formatter: ${report.vhdlFormatter.status}`);
  }
}

function isNativeVeribleScheme(scheme: string): boolean {
  return scheme === "file"
    || scheme === "untitled"
    || scheme === "vscode-remote";
}
