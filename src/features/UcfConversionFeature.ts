import * as path from "node:path";
import * as vscode from "vscode";

import type {
  ConstraintPreviewOutcome,
  ConstraintTopPort,
} from "../constraints";
import {
  classifyConstraintPortShape,
  constraintPortSignature,
} from "../constraints/portShape";
import type { StaticDeclaration } from "../project/ProjectTypes";
import {
  ConstraintConversionController,
  type ConstraintSaveContextValidation,
} from "./ConstraintConversionController";
import type { ProjectRootReport } from "./ProjectWorkspaceController";

export const UCF_CONVERSION_COMMAND_IDS = {
  convert: "hdlToolkit.convertUcfToXdc",
  save: "hdlToolkit.saveConvertedXdc",
} as const;

const PREVIEW_CONTEXT_KEY = "oneVerilog.ucfConversionPreviewAvailable";

export interface UcfProjectAccess {
  readonly reports: () => readonly ProjectRootReport[];
  readonly declarations: (
    resource?: vscode.Uri,
  ) => readonly StaticDeclaration[];
}

export interface UcfConversionFeatureHandlers {
  readonly convertUcfToXdc: ReturnType<
    ConstraintConversionController["commandHandlers"]
  >["hdlToolkit.convertUcfToXdc"];
  readonly savePreview: ConstraintConversionController["savePreview"];
}

type TopContextSnapshot =
  | { readonly kind: "none" }
  | {
    readonly kind: "unavailable";
    readonly message: string;
  }
  | {
    readonly kind: "trusted";
    readonly generation: number;
    readonly rootUri: string;
    readonly topDeclarationId: string;
    readonly sourcePath: string;
    readonly signature: string;
  };

export class UcfConversionFeature implements vscode.Disposable {
  private readonly controller: ConstraintConversionController;
  private readonly subscriptions: vscode.Disposable[] = [];
  private readonly previewUris = new Set<string>();
  private readonly topContextByInvocation =
    new Map<string, TopContextSnapshot>();
  private readonly topContextByPreview = new Map<string, TopContextSnapshot>();
  private nextPreviewInvocation = 0;
  private registered = false;
  private disposed = false;

  public constructor(
    private readonly projects: UcfProjectAccess,
    private readonly log: (message: string) => void,
  ) {
    this.controller = new ConstraintConversionController({
      topPorts: (sourceUri, previewId) =>
        this.resolveTopPorts(sourceUri, previewId),
      chooseSaveTarget: (sourceUri) => this.chooseSaveTarget(sourceUri),
      validateSaveContext: (previewUri) =>
        this.validatePreviewSaveContext(previewUri),
    });
  }

  public handlers(): UcfConversionFeatureHandlers {
    return {
      convertUcfToXdc: this.convertUcfToXdc,
      savePreview: this.savePreview,
    };
  }

  public registerCommands(): readonly vscode.Disposable[] {
    if (this.disposed) {
      throw new Error("UCF conversion feature has been disposed.");
    }
    if (this.registered) {
      throw new Error("UCF conversion commands are already registered.");
    }
    this.registered = true;
    this.subscriptions.push(
      vscode.commands.registerCommand(
        UCF_CONVERSION_COMMAND_IDS.convert,
        this.convertUcfToXdc,
      ),
      vscode.commands.registerCommand(
        UCF_CONVERSION_COMMAND_IDS.save,
        () => this.savePreview(),
      ),
      vscode.window.onDidChangeActiveTextEditor(() =>
        this.updatePreviewContext()),
      vscode.workspace.onDidCloseTextDocument((document) => {
        const key = document.uri.toString();
        this.topContextByPreview.delete(key);
        if (this.previewUris.delete(key)) {
          this.controller.discardPreview(document.uri);
          this.updatePreviewContext();
        }
      }),
    );
    this.updatePreviewContext();
    return [...this.subscriptions];
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.controller.dispose();
    for (const subscription of this.subscriptions.reverse()) {
      subscription.dispose();
    }
    this.subscriptions.length = 0;
    this.previewUris.clear();
    this.topContextByInvocation.clear();
    this.topContextByPreview.clear();
    void vscode.commands.executeCommand(
      "setContext",
      PREVIEW_CONTEXT_KEY,
      false,
    );
  }

  private readonly convertUcfToXdc = async (
    sourceUri?: vscode.Uri,
    token?: vscode.CancellationToken,
  ) => {
    const effectiveSource =
      sourceUri ?? vscode.window.activeTextEditor?.document.uri;
    const previewId = `ucf-preview-${++this.nextPreviewInvocation}`;
    let outcome: ConstraintPreviewOutcome;
    let context: TopContextSnapshot | undefined;
    try {
      outcome = await this.controller.preview(
        effectiveSource,
        token,
        previewId,
      );
    } finally {
      context = this.topContextByInvocation.get(previewId);
      this.topContextByInvocation.delete(previewId);
    }
    if (this.disposed) return outcome;
    if (outcome.state === "preview") {
      const key = outcome.preview.xdcDocumentUri;
      this.previewUris.add(key);
      if (context) this.topContextByPreview.set(key, context);
    }
    this.updatePreviewContext();
    return outcome;
  };

  private readonly savePreview = async (
    xdcDocumentUri?: vscode.Uri,
    targetUri?: vscode.Uri,
    token?: vscode.CancellationToken,
  ) => {
    const previewUri =
      xdcDocumentUri ?? vscode.window.activeTextEditor?.document.uri;
    const context = this.verifyTopContext(previewUri);
    if (context.kind === "unavailable") {
      this.warnTopContext(context.message);
      return {
        state: "stale" as const,
        message: context.message,
      };
    }
    const outcome = await this.controller.savePreview(
      previewUri,
      targetUri,
      token,
    );
    if (this.disposed) return outcome;
    if (outcome.state === "saved" && previewUri) {
      const key = previewUri.toString();
      this.previewUris.delete(key);
      this.topContextByPreview.delete(key);
    }
    this.updatePreviewContext();
    return outcome;
  };

  private resolveTopPorts(
    sourceUri: vscode.Uri,
    previewId?: string,
  ): readonly ConstraintTopPort[] | undefined {
    const folder = vscode.workspace.getWorkspaceFolder(sourceUri);
    if (!folder) {
      this.recordTopContext(previewId, { kind: "none" });
      return undefined;
    }
    const report = this.projects.reports().find((candidate) =>
      candidate.root === folder.uri.toString());
    if (!report?.topDeclarationId) {
      this.recordTopContext(previewId, { kind: "none" });
      return undefined;
    }
    if (report.status !== "ready" && report.status !== "missing-tool") {
      const message =
        `The selected top's project index is ${report.status}. Save the top source and refresh the static hierarchy before converting UCF.`;
      this.markUnavailable(previewId, message);
      return undefined;
    }
    const declaration = this.projects.declarations(folder.uri).find((candidate) =>
      candidate.id === report.topDeclarationId);
    if (!declaration) {
      this.markUnavailable(
        previewId,
        "The selected top declaration is absent from the current index. Refresh the static hierarchy before converting UCF.",
      );
      return undefined;
    }
    if (this.selectedTopSourceIsDirty(declaration)) {
      this.markUnavailable(
        previewId,
        "The selected top source has unsaved changes. Save it, wait for the project index to refresh, and convert UCF again; stale port directions were not used.",
      );
      return undefined;
    }
    const ports = topPorts(declaration);
    this.recordTopContext(previewId, {
      kind: "trusted",
      generation: report.generation,
      rootUri: folder.uri.toString(),
      topDeclarationId: declaration.id,
      sourcePath: declaration.filePath,
      signature: portSignature(declaration),
    });
    return ports;
  }

  private validatePreviewSaveContext(
    previewUri: vscode.Uri,
  ): ConstraintSaveContextValidation {
    const context = this.verifyTopContext(previewUri);
    if (context.kind !== "unavailable") return { valid: true };
    this.warnTopContext(context.message);
    return { valid: false, message: context.message };
  }

  private verifyTopContext(previewUri?: vscode.Uri): TopContextSnapshot {
    const snapshot = previewUri
      ? this.topContextByPreview.get(previewUri.toString())
      : undefined;
    if (!snapshot || snapshot.kind === "none") return { kind: "none" };
    if (snapshot.kind === "unavailable") return snapshot;
    const folder = vscode.workspace.workspaceFolders?.find((candidate) =>
      candidate.uri.toString() === snapshot.rootUri);
    const report = this.projects.reports().find((candidate) =>
      candidate.root === snapshot.rootUri);
    if (
      !folder
      || !report
      || (report.status !== "ready" && report.status !== "missing-tool")
      || report.topDeclarationId !== snapshot.topDeclarationId
    ) {
      return {
        kind: "unavailable",
        message:
          "The selected top changed or its project index is not ready. Save the top source, refresh the static hierarchy, and convert again before saving XDC output.",
      };
    }
    const declaration = this.projects.declarations(folder.uri).find((candidate) =>
      candidate.id === snapshot.topDeclarationId);
    if (!declaration) {
      return {
        kind: "unavailable",
        message:
          "The selected top declaration is no longer present in the current index. Refresh the static hierarchy and convert again.",
      };
    }
    if (this.selectedTopSourceIsDirty(declaration)) {
      return {
        kind: "unavailable",
        message:
          "The selected top source has unsaved changes. Save it, wait for the project index to refresh, and convert again before saving XDC output.",
      };
    }
    if (portSignature(declaration) !== snapshot.signature) {
      return {
        kind: "unavailable",
        message:
          "The selected top port directions, types, ranges, or dimensions changed after this preview was generated. Reconvert before saving XDC output.",
      };
    }
    return snapshot;
  }

  private selectedTopSourceIsDirty(
    declaration: StaticDeclaration,
  ): boolean {
    return vscode.workspace.textDocuments.some((document) =>
      document.isDirty
      && (document.uri.scheme === "file"
        || document.uri.scheme === "vscode-remote")
      && sameFsPath(document.uri.fsPath, declaration.filePath));
  }

  private async chooseSaveTarget(
    sourceUri: vscode.Uri,
  ): Promise<vscode.Uri | undefined> {
    const basename = path.basename(
      sourceUri.fsPath,
      path.extname(sourceUri.fsPath),
    );
    const target = await vscode.window.showSaveDialog({
      defaultUri: vscode.Uri.file(
        path.join(path.dirname(sourceUri.fsPath), `${basename}.xdc`),
      ),
      filters: { "XDC constraints": ["xdc"] },
      saveLabel: "Save converted XDC",
    });
    if (!target) return undefined;
    return target;
  }

  private recordTopContext(
    previewId: string | undefined,
    context: TopContextSnapshot,
  ): void {
    if (previewId) this.topContextByInvocation.set(previewId, context);
  }

  private markUnavailable(
    previewId: string | undefined,
    message: string,
  ): void {
    this.warnTopContext(message);
    this.recordTopContext(previewId, {
      kind: "unavailable",
      message,
    });
  }

  private warnTopContext(message: string): void {
    this.log(`UCF selected-top context unavailable: ${message}`);
    void vscode.window.showWarningMessage(message);
  }

  private updatePreviewContext(): void {
    if (this.disposed) return;
    const active = vscode.window.activeTextEditor?.document.uri.toString();
    void vscode.commands.executeCommand(
      "setContext",
      PREVIEW_CONTEXT_KEY,
      active !== undefined && this.previewUris.has(active),
    ).then(undefined, (error: unknown) => {
      this.log(`UCF preview context update failed: ${String(error)}`);
    });
  }
}

function topPorts(
  declaration: StaticDeclaration,
): readonly ConstraintTopPort[] {
  return declaration.ports.map((port) => {
    const packedDimensions = port.packedDimensions.map((dimension) => ({
      text: dimension.text,
      expressions: dimension.expressions.map((expression) => expression.text),
    }));
    const unpackedDimensions = port.unpackedDimensions.map((dimension) => ({
      text: dimension.text,
      expressions: dimension.expressions.map((expression) => expression.text),
    }));
    const typeText = port.typeText;
    return {
      name: port.name,
      direction: port.direction === "input"
        || port.direction === "output"
        || port.direction === "inout"
        ? port.direction
        : "unknown",
      shape: classifyConstraintPortShape(declaration.language, {
        ...(typeText === undefined ? {} : { typeText }),
        hasDeclaredDirection: port.direction !== undefined,
        packedDimensions,
        unpackedDimensions,
      }),
      ...(typeText === undefined ? {} : { typeText }),
      dimensions: [...packedDimensions, ...unpackedDimensions]
        .map((dimension) => dimension.text),
    };
  });
}

function portSignature(declaration: StaticDeclaration): string {
  return constraintPortSignature(topPorts(declaration));
}

function sameFsPath(left: string, right: string): boolean {
  const normalize = (value: string): string => {
    const resolved = path.normalize(path.resolve(value));
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  return normalize(left) === normalize(right);
}
