import * as path from "node:path";
import * as vscode from "vscode";

import {
  convertUcfToXdc,
  parseUcf,
  type ConstraintPreview,
  type ConstraintPreviewOutcome,
  type ConstraintSaveOutcome,
  type ConstraintTopPort,
} from "../constraints";
import {
  ExistingFileError,
  writeExclusiveFile,
} from "./ExclusiveFileWriter";

export type ConstraintSaveContextValidation =
  | { readonly valid: true }
  | { readonly valid: false; readonly message: string };

export interface ConstraintConversionControllerOptions {
  readonly topPorts?: (
    sourceUri: vscode.Uri,
    previewId?: string,
  ) =>
    | Promise<readonly ConstraintTopPort[] | undefined>
    | readonly ConstraintTopPort[]
    | undefined;
  readonly chooseSaveTarget?: (
    sourceUri: vscode.Uri,
  ) => Promise<vscode.Uri | undefined>;
  readonly openPreviewDocument?: (
    content: string,
    language: string,
  ) => Promise<vscode.TextDocument>;
  readonly showDocument?: (document: vscode.TextDocument) => Promise<unknown>;
  readonly validateSaveContext?: (
    previewUri: vscode.Uri,
  ) => ConstraintSaveContextValidation;
  readonly notify?: (
    level: "information" | "warning" | "error",
    message: string,
  ) => void;
}

interface PreviewSession {
  readonly preview: ConstraintPreview;
  readonly sourceUri: vscode.Uri;
  readonly sourceText: string;
  readonly xdcUri: string;
  readonly reportUri: string;
}

function cancelled(token?: vscode.CancellationToken): boolean {
  return token?.isCancellationRequested === true;
}

function isUcf(uri: vscode.Uri): boolean {
  return path.extname(uri.path).toLowerCase() === ".ucf";
}

function defaultSaveTarget(sourceUri: vscode.Uri): vscode.Uri | undefined {
  if (sourceUri.scheme !== "file" && sourceUri.scheme !== "vscode-remote") {
    return undefined;
  }
  const basename = path.basename(sourceUri.fsPath, path.extname(sourceUri.fsPath));
  return vscode.Uri.file(path.join(path.dirname(sourceUri.fsPath), `${basename}.xdc`));
}

export class ConstraintConversionController implements vscode.Disposable {
  private readonly sessions = new Map<string, PreviewSession>();
  private disposed = false;

  public constructor(
    private readonly options: ConstraintConversionControllerOptions = {},
  ) {}

  public commandHandlers(): {
    readonly "OneVerilog.convertUcfToXdc": (
      sourceUri?: vscode.Uri,
      token?: vscode.CancellationToken,
    ) => Promise<ConstraintPreviewOutcome>;
  } {
    return {
      "OneVerilog.convertUcfToXdc": (sourceUri, token) =>
        this.preview(sourceUri ?? vscode.window.activeTextEditor?.document.uri, token),
    };
  }

  public async preview(
    sourceUri?: vscode.Uri,
    token?: vscode.CancellationToken,
    previewId?: string,
  ): Promise<ConstraintPreviewOutcome> {
    this.assertActive();
    if (!sourceUri || !isUcf(sourceUri)) {
      return {
        state: "invalid-source",
        message: "Open or select a .ucf file before converting to XDC.",
      };
    }
    if (cancelled(token)) {
      return { state: "cancelled", message: "UCF conversion was cancelled." };
    }
    const source = await vscode.workspace.openTextDocument(sourceUri);
    if (this.disposed) return this.disposedPreviewOutcome();
    const sourceVersion = source.version;
    const sourceText = source.getText();
    const knownTopPorts = await this.options.topPorts?.(sourceUri, previewId);
    if (this.disposed) return this.disposedPreviewOutcome();
    if (cancelled(token)) {
      return { state: "cancelled", message: "UCF conversion was cancelled." };
    }
    if (source.version !== sourceVersion || source.getText() !== sourceText) {
      return {
        state: "stale",
        message: "The UCF source changed while conversion was starting; no preview was produced.",
      };
    }

    const conversion = convertUcfToXdc(
      parseUcf(sourceText, sourceUri.toString()),
      {
        knownTopPorts,
        convertSimpleIoDelay: true,
      },
    );
    if (cancelled(token)) {
      return { state: "cancelled", message: "UCF conversion was cancelled." };
    }

    const xdcDocument = await this.openPreviewDocument(
      conversion.xdc,
      "xdc",
    );
    if (!xdcDocument) return this.disposedPreviewOutcome();
    const reportDocument = await this.openPreviewDocument(
      conversion.reportMarkdown,
      "markdown",
    );
    if (!reportDocument) return this.disposedPreviewOutcome();
    if (cancelled(token)) {
      return { state: "cancelled", message: "UCF conversion was cancelled." };
    }
    if (source.version !== sourceVersion || source.getText() !== sourceText) {
      return {
        state: "stale",
        message: "The UCF source changed before the preview was published.",
      };
    }
    const preview: ConstraintPreview = {
      conversion,
      sourceVersion,
      xdcDocumentUri: xdcDocument.uri.toString(),
      xdcDocumentVersion: xdcDocument.version,
      reportDocumentUri: reportDocument.uri.toString(),
      reportDocumentVersion: reportDocument.version,
    };
    await this.showDocument(xdcDocument);
    if (this.disposed) return this.disposedPreviewOutcome();
    this.sessions.set(preview.xdcDocumentUri, {
      preview,
      sourceUri,
      sourceText,
      xdcUri: preview.xdcDocumentUri,
      reportUri: preview.reportDocumentUri,
    });
    return { state: "preview", preview };
  }

  public async savePreview(
    xdcDocumentUri?: vscode.Uri,
    targetUri?: vscode.Uri,
    token?: vscode.CancellationToken,
  ): Promise<ConstraintSaveOutcome> {
    this.assertActive();
    const selectedUri = xdcDocumentUri ?? vscode.window.activeTextEditor?.document.uri;
    const session = selectedUri
      ? this.sessions.get(selectedUri.toString())
      : undefined;
    if (!session) {
      return {
        state: "stale",
        message: "No current XDC preview matches the requested document.",
      };
    }
    if (cancelled(token)) {
      return { state: "cancelled", message: "Saving the XDC preview was cancelled." };
    }
    const source = await vscode.workspace.openTextDocument(session.sourceUri);
    if (this.disposed) return this.disposedSaveOutcome();
    if (
      source.version !== session.preview.sourceVersion
      || source.getText() !== session.sourceText
    ) {
      return {
        state: "stale",
        message: "The UCF source changed after preview; reconvert before saving.",
      };
    }
    let previewDocument: vscode.TextDocument;
    try {
      previewDocument = await vscode.workspace.openTextDocument(
        vscode.Uri.parse(session.xdcUri),
      );
    } catch {
      return {
        state: "stale",
        message: "The XDC preview is no longer open; reconvert before saving.",
      };
    }
    if (this.disposed) return this.disposedSaveOutcome();
    if (
      previewDocument.version !== session.preview.xdcDocumentVersion
      || previewDocument.getText() !== session.preview.conversion.xdc
    ) {
      return {
        state: "stale",
        message: "The XDC preview changed after conversion; reconvert before saving.",
      };
    }
    let reportDocument: vscode.TextDocument;
    try {
      reportDocument = await vscode.workspace.openTextDocument(
        vscode.Uri.parse(session.reportUri),
      );
    } catch {
      return {
        state: "stale",
        message: "The conversion report is no longer open; reconvert before saving.",
      };
    }
    if (this.disposed) return this.disposedSaveOutcome();
    if (
      reportDocument.version !== session.preview.reportDocumentVersion
      || reportDocument.getText() !== session.preview.conversion.reportMarkdown
    ) {
      return {
        state: "stale",
        message: "The conversion report changed after conversion; reconvert before saving.",
      };
    }

    const target = targetUri ?? await this.chooseSaveTarget(session.sourceUri);
    if (!target) {
      return {
        state: "cancelled",
        message: "No save target was selected; no file was written.",
      };
    }
    if (this.disposed) return this.disposedSaveOutcome();
    if (this.sessions.get(session.xdcUri) !== session) {
      return {
        state: "stale",
        message:
          "The XDC preview was closed or released while choosing a save target; no file was written.",
      };
    }
    if (
      (target.scheme !== "file" && target.scheme !== "vscode-remote")
      || path.extname(target.path).toLowerCase() !== ".xdc"
    ) {
      return {
        state: "invalid-target",
        message: "The save target must be a native .xdc file URI.",
      };
    }
    const sourceAfterChoice = await vscode.workspace.openTextDocument(
      session.sourceUri,
    );
    const xdcAfterChoice = await vscode.workspace.openTextDocument(
      vscode.Uri.parse(session.xdcUri),
    );
    let reportAfterChoice: vscode.TextDocument;
    try {
      reportAfterChoice = await vscode.workspace.openTextDocument(
        vscode.Uri.parse(session.reportUri),
      );
    } catch {
      return {
        state: "stale",
        message:
          "The conversion report is no longer open; no file was written.",
      };
    }
    if (this.disposed) return this.disposedSaveOutcome();
    if (
      sourceAfterChoice.version !== session.preview.sourceVersion
      || sourceAfterChoice.getText() !== session.sourceText
      || xdcAfterChoice.version !== session.preview.xdcDocumentVersion
      || xdcAfterChoice.getText() !== session.preview.conversion.xdc
    ) {
      return {
        state: "stale",
        message: "The conversion inputs changed while choosing a save target; no file was written.",
      };
    }
    if (
      reportAfterChoice.version !== session.preview.reportDocumentVersion
      || reportAfterChoice.getText()
        !== session.preview.conversion.reportMarkdown
    ) {
      return {
        state: "stale",
        message:
          "The conversion report changed while choosing a save target; no file was written.",
      };
    }
    if (this.disposed) return this.disposedSaveOutcome();
    const saveContext = this.options.validateSaveContext?.(
      vscode.Uri.parse(session.xdcUri),
    );
    if (saveContext?.valid === false) {
      return {
        state: "stale",
        message: saveContext.message,
      };
    }
    if (cancelled(token)) {
      return { state: "cancelled", message: "Saving the XDC preview was cancelled." };
    }
    if (this.disposed) return this.disposedSaveOutcome();
    if (this.sessions.get(session.xdcUri) !== session) {
      return {
        state: "stale",
        message:
          "The XDC preview was closed or released before saving; no file was written.",
      };
    }
    try {
      await writeExclusiveFile(target, session.preview.conversion.xdc);
    } catch (error) {
      if (error instanceof ExistingFileError) {
        this.notify("warning", error.message);
        return { state: "existing", message: error.message };
      }
      throw error;
    }
    const stillCurrent = this.sessions.get(session.xdcUri) === session;
    if (stillCurrent) this.sessions.delete(session.xdcUri);
    const savedOutcome = this.savedSaveOutcome(session, target);
    if (this.disposed || !stillCurrent) return savedOutcome;
    const saved = await vscode.workspace.openTextDocument(target);
    if (this.disposed) return savedOutcome;
    await this.showDocument(saved);
    if (this.disposed) return savedOutcome;
    this.notify("information", `Saved converted constraints: ${target.fsPath}`);
    return savedOutcome;
  }

  public discardPreview(xdcDocumentUri: vscode.Uri): boolean {
    if (this.disposed) return false;
    return this.sessions.delete(xdcDocumentUri.toString());
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.sessions.clear();
  }

  private async openPreviewDocument(
    content: string,
    language: string,
  ): Promise<vscode.TextDocument | undefined> {
    const document = this.options.openPreviewDocument
      ? await this.options.openPreviewDocument(content, language)
      : await vscode.workspace.openTextDocument({ content, language });
    if (this.disposed) return undefined;
    await this.showDocument(document);
    if (this.disposed) return undefined;
    return document;
  }

  private async chooseSaveTarget(sourceUri: vscode.Uri): Promise<vscode.Uri | undefined> {
    if (this.options.chooseSaveTarget) {
      return await this.options.chooseSaveTarget(sourceUri);
    }
    return await vscode.window.showSaveDialog({
      defaultUri: defaultSaveTarget(sourceUri),
      filters: { "XDC constraints": ["xdc"] },
      saveLabel: "Save converted XDC",
    });
  }

  private async showDocument(document: vscode.TextDocument): Promise<void> {
    if (this.options.showDocument) {
      await this.options.showDocument(document);
      return;
    }
    await vscode.window.showTextDocument(document, { preview: false });
  }

  private notify(
    level: "information" | "warning" | "error",
    message: string,
  ): void {
    if (this.disposed) return;
    if (this.options.notify) {
      this.options.notify(level, message);
      return;
    }
    if (level === "information") {
      void vscode.window.showInformationMessage(message);
    } else if (level === "warning") {
      void vscode.window.showWarningMessage(message);
    } else {
      void vscode.window.showErrorMessage(message);
    }
  }

  private assertActive(): void {
    if (this.disposed) {
      throw new Error("ConstraintConversionController has been disposed.");
    }
  }

  private disposedPreviewOutcome(): ConstraintPreviewOutcome {
    return {
      state: "cancelled",
      message: "UCF conversion stopped because its feature was disposed.",
    };
  }

  private disposedSaveOutcome(): ConstraintSaveOutcome {
    return {
      state: "cancelled",
      message: "Saving the XDC preview stopped because its feature was disposed.",
    };
  }

  private savedSaveOutcome(
    session: PreviewSession,
    target: vscode.Uri,
  ): ConstraintSaveOutcome {
    return {
      state: "saved",
      targetUri: target.toString(),
      conversion: session.preview.conversion,
    };
  }
}
