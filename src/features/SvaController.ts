import * as path from "node:path";
import * as vscode from "vscode";

import {
  ExistingFileError,
  writeExclusiveFile,
} from "./ExclusiveFileWriter";
import {
  generateHostSva,
  flexibleBoundsSuggestion,
  previewMessage,
  renderSvaPreview,
} from "../sva-host/core";
import { createSpiWaveformExample } from "../sva-host/spi";
import type {
  SvaControllerCommandHandlers,
  SvaExportInvocation,
  SvaExportResult,
  SvaGenerationInvocation,
  SvaPreview,
  SvaSettings,
  SvaSettingsReader,
} from "../sva-host/types";
import {
  getOperatorSupport,
  type SvaDiagnostic,
  type SvaFlexibleDelay,
  type SvaLatencyTemplate,
  type SvaReset,
  type SvaSignalDeclaration,
} from "../sva";
import type { SvaSampling } from "../sva/types";
import {
  isJwaveFileName,
  parseJwave,
  toSvaWaveInput,
  type JwaveDiagnostic,
  type JsonValue,
  type SvaWaveHandoff,
} from "../waveform/model";
import type {
  WaveformAnalysis,
} from "../waveform/host/WaveformDiagnostics";
import type {
  WaveformSvaHandler,
  WaveformSvaRequestContext,
  WaveformSvaResult,
} from "../waveform/host/WaveformPanel";

export const SVA_COMMAND_IDS = {
  generate: "OneVerilog.generateSvaFromWaveform",
  export: "OneVerilog.exportSvaFromWaveform",
  spiTemplate: "OneVerilog.createSpiWaveTemplate",
} as const;

export interface SvaControllerOptions {
  readonly log: (message: string) => void;
  readonly settings?: SvaSettingsReader;
}

interface PreparedGeneration {
  readonly preview: SvaPreview;
  readonly document: vscode.TextDocument;
  readonly result: Awaited<ReturnType<typeof generateHostSva>>["result"];
}

interface ResolvedGenerationOptions {
  readonly sampling: SvaSampling;
  readonly reset?: SvaReset | null;
  readonly flexibleBounds?: SvaFlexibleDelay;
  readonly protocolTemplates: readonly SvaLatencyTemplate[];
  readonly moduleName: string;
  readonly wrapInModule: boolean;
  readonly signalDeclarations?: readonly SvaSignalDeclaration[];
  readonly notes: readonly string[];
  readonly omitAdoptedClockResetMetadata: boolean;
}

interface MetadataResolution {
  readonly clockSignal?: string;
  readonly clockEdge?: "posedge" | "negedge";
  readonly reset?: SvaReset;
  readonly diagnostics: readonly SvaDiagnostic[];
  readonly omitClockReset: boolean;
}

export class SvaController implements vscode.Disposable {
  private readonly settingsReader: SvaSettingsReader;
  private disposed = false;

  public constructor(private readonly options: SvaControllerOptions) {
    this.settingsReader = options.settings ?? ((resource) =>
      readVsCodeSettings(resource));
  }

  public createWaveformSvaHandler(): WaveformSvaHandler {
    return async (
      document: vscode.TextDocument,
      analysis: WaveformAnalysis,
      request: WaveformSvaRequestContext,
    ): Promise<WaveformSvaResult> => {
      const result = await this.handleWaveformSva(document, analysis, request);
      return {
        ok: result.ok,
        message: result.message,
        ...(result.preview === undefined ? {} : { preview: result.preview }),
      };
    };
  }

  public async generateSvaPreview(
    invocation: SvaGenerationInvocation,
  ): Promise<SvaPreview> {
    this.assertActive();
    const document = await this.resolveSourceDocument(invocation.resource);
    if (!document) return sourceRequired();
    return (await this.generate(
      document,
      undefined,
      invocation,
      false,
      true,
    )).preview;
  }

  public async exportSva(
    invocation: SvaExportInvocation,
  ): Promise<SvaExportResult> {
    this.assertActive();
    const document = await this.resolveSourceDocument(invocation.resource);
    if (!document) {
      return {
        ok: false,
        cancelled: true,
        message: "Open a .jwave document before exporting SVA.",
      };
    }
    return await this.exportPrepared(document, undefined, invocation, false);
  }

  public async generateSvaInteractive(
    resource?: vscode.Uri,
  ): Promise<SvaPreview | undefined> {
    this.assertActive();
    const document = await this.resolveSourceDocument(resource);
    if (!document) {
      void vscode.window.showWarningMessage(
        "Generate SVA requires an active .jwave document.",
      );
      return undefined;
    }
    const prepared = await this.generate(
      document,
      undefined,
      { resource: document.uri },
      true,
      true,
      true,
    );
    this.reportInteractiveGenerationFailure(prepared.preview);
    return prepared.preview;
  }

  public async exportSvaInteractive(
    resource?: vscode.Uri,
  ): Promise<SvaExportResult | undefined> {
    this.assertActive();
    const document = await this.resolveSourceDocument(resource);
    if (!document) {
      void vscode.window.showWarningMessage(
        "Export SVA requires an active .jwave document.",
      );
      return undefined;
    }
    const result = await this.exportPrepared(
      document,
      undefined,
      { resource: document.uri },
      true,
    );
    if (result.preview !== undefined) {
      this.reportInteractiveGenerationFailure(result.preview);
    }
    return result;
  }

  public async exportPreview(
    preview: SvaPreview,
    destination?: vscode.Uri,
  ): Promise<SvaExportResult> {
    if (!preview.ok || !preview.preview || !preview.sourceUri) {
      return {
        ok: false,
        cancelled: preview.cancelled ?? false,
        message: preview.message,
        preview,
      };
    }
    const source = vscode.workspace.textDocuments.find((document) =>
      document.uri.toString() === preview.sourceUri?.toString());
    if (!source || source.version !== preview.sourceVersion) {
      return {
        ok: false,
        cancelled: false,
        message:
          "The .jwave source changed after preview generation. Generate a new preview before saving.",
        preview,
      };
    }
    const target = destination ?? await this.chooseDestination(source);
    if (!target) {
      return {
        ok: false,
        cancelled: true,
        message: "SVA export cancelled. No file was created.",
        preview,
      };
    }
    return await this.writeResult(source, preview, target);
  }

  public async createSpiWaveformPreview(): Promise<vscode.TextDocument> {
    this.assertActive();
    const content = createSpiWaveformExample();
    const document = await vscode.workspace.openTextDocument({
      content,
      language: "json",
    });
    await vscode.window.showTextDocument(document, {
      preview: true,
      preserveFocus: false,
    });
    void vscode.window.showInformationMessage(
      "Created an unsaved SPI JWave example. It demonstrates rendering and editable SVA input; it is not a complete protocol checker.",
    );
    return document;
  }

  public commandHandlers(): SvaControllerCommandHandlers {
    return {
      generateSva: (resource) => this.generateSvaInteractive(resource),
      exportSva: (resource) => this.exportSvaInteractive(resource),
      createSpiWaveTemplate: () => this.createSpiWaveformPreview(),
    };
  }

  public dispose(): void {
    this.disposed = true;
  }

  private async handleWaveformSva(
    document: vscode.TextDocument,
    analysis: WaveformAnalysis,
    request: WaveformSvaRequestContext,
  ): Promise<SvaPreview> {
    this.assertActive();
    if (
      request.signal.aborted
      || request.uri.toString() !== document.uri.toString()
      || request.version !== document.version
    ) {
      return failure(
        "SVA generation was cancelled because its source is no longer current.",
        analysis.result.diagnostics,
        document,
        true,
      );
    }
    if (
      document.uri.toString() !== analysis.uri.toString()
      || analysis.version !== document.version
    ) {
      return failure(
        "The waveform analysis is stale. Refresh the preview and try again.",
        analysis.result.diagnostics,
        document,
      );
    }
    if (!isJwaveDocument(document)) {
      return failure("SVA generation is available only for .jwave documents.");
    }
    return (await this.generate(
      document,
      analysis,
      { resource: document.uri, signal: request.signal },
      true,
      true,
      false,
    )).preview;
  }

  private async exportPrepared(
    document: vscode.TextDocument,
    analysis: WaveformAnalysis | undefined,
    invocation: SvaExportInvocation,
    interactive: boolean,
  ): Promise<SvaExportResult> {
    const prepared = await this.generate(
      document,
      analysis,
      invocation,
      interactive,
      false,
      false,
    );
    if (!prepared.preview.ok) {
      return {
        ok: false,
        cancelled: prepared.preview.cancelled ?? false,
        message: prepared.preview.message,
        preview: prepared.preview,
      };
    }
    const target = invocation.destination
      ?? (invocation.showSaveDialog === false
        ? undefined
        : await this.chooseDestination(document));
    if (!target) {
      return {
        ok: false,
        cancelled: true,
        message: "SVA export cancelled. No file was created.",
        preview: prepared.preview,
      };
    }
    await invocation.beforeWrite?.();
    if (invocation.signal?.aborted) {
      return {
        ok: false,
        cancelled: true,
        message: "SVA export was cancelled before writing.",
        preview: prepared.preview,
      };
    }
    if (document.version !== prepared.preview.sourceVersion) {
      return {
        ok: false,
        cancelled: false,
        message:
          "The .jwave source changed during generation. No SVA file was written.",
        preview: prepared.preview,
      };
    }
    return await this.writeResult(document, prepared.preview, target);
  }

  private async generate(
    document: vscode.TextDocument,
    analysis: WaveformAnalysis | undefined,
    invocation: SvaGenerationInvocation,
    interactive: boolean,
    openPreview: boolean,
    offerProtocolTemplate = false,
  ): Promise<PreparedGeneration> {
    if (!isJwaveDocument(document)) {
      return preparedFailure(
        document,
        failure("SVA generation is available only for .jwave documents."),
      );
    }
    if (invocation.signal?.aborted) {
      return preparedFailure(
        document,
        failure("SVA generation was cancelled.", [], document, true),
      );
    }
    const parsed = analysis?.version === document.version
      ? analysis.result
      : parseJwave(document.getText());
    if (!parsed.ok || parsed.document.kind !== "timing") {
      const diagnostics = parsed.ok
        ? [modelDiagnostic(
            "",
            'SVA generation requires a WaveDrom "signal" root.',
          )]
        : parsed.diagnostics;
      return preparedFailure(document, failure(
        formatDiagnostics(diagnostics),
        diagnostics,
        document,
      ));
    }
    const handoff = toSvaWaveInput(parsed.document);
    if (!handoff.supported) {
      return preparedFailure(document, failure(
        formatDiagnostics(handoff.diagnostics),
        handoff.diagnostics,
        document,
      ));
    }
    const resolved = await this.resolveOptions(
      document,
      handoff.handoff,
      invocation,
      interactive,
      offerProtocolTemplate,
    );
    if (invocation.signal?.aborted) {
      return preparedFailure(
        document,
        failure(
          "SVA generation was cancelled because its waveform preview is no longer current.",
          [],
          document,
          true,
        ),
      );
    }
    if (typeof resolved === "string") {
      return preparedFailure(document, failure(
        resolved,
        [],
        document,
        resolved === "SVA generation cancelled.",
      ));
    }
    if (resolved.diagnostics.some((entry) => entry.severity === "error")) {
      return preparedFailure(document, failure(
        formatDiagnostics(resolved.diagnostics),
        resolved.diagnostics,
        document,
      ));
    }
    if (!resolved.options) {
      return preparedFailure(
        document,
        failure("SVA sampling options are unavailable.", [], document),
      );
    }
    const generated = generateHostSva({
      handoff: handoff.handoff,
      sampling: resolved.options.sampling,
      ...(resolved.options.reset === undefined
        ? {}
        : { reset: resolved.options.reset }),
      ...(resolved.options.flexibleBounds
        ? { flexibleBounds: resolved.options.flexibleBounds }
        : {}),
      protocolTemplates: resolved.options.protocolTemplates,
      ...(resolved.options.moduleName
        ? { moduleName: resolved.options.moduleName }
        : {}),
      wrapInModule: resolved.options.wrapInModule,
      ...(resolved.options.signalDeclarations
        ? { signalDeclarations: resolved.options.signalDeclarations }
        : {}),
      omitAdoptedClockResetMetadata:
        resolved.options.omitAdoptedClockResetMetadata,
    });
    if (!generated.result.ok) {
      return preparedFailure(document, failure(
        formatDiagnostics(generated.result.diagnostics),
        generated.result.diagnostics,
        document,
      ));
    }
    const previewText = renderSvaPreview(
      generated.result.artifact,
      resolved.options.notes,
    );
    let previewDocument: vscode.TextDocument | undefined;
    if (openPreview) {
      if (invocation.signal?.aborted) {
        return preparedFailure(
          document,
          failure(
            "SVA generation was cancelled before its preview was published.",
            [],
            document,
            true,
          ),
        );
      }
      previewDocument = await vscode.workspace.openTextDocument({
        content: previewText,
        language: "systemverilog",
      });
      if (invocation.signal?.aborted) {
        return preparedFailure(
          document,
          failure(
            "SVA generation was cancelled before its preview was shown.",
            [],
            document,
            true,
          ),
        );
      }
      await vscode.window.showTextDocument(previewDocument, {
        preview: true,
        preserveFocus: false,
      });
    }
    const message = previewMessage(generated.result.artifact);
    const result: SvaPreview = {
      ok: true,
      message,
      preview: previewText,
      sourceUri: document.uri,
      sourceVersion: document.version,
      ...(previewDocument ? { document: previewDocument } : {}),
      artifact: generated.result.artifact,
      diagnostics: generated.result.diagnostics,
      statistics: generated.result.artifact.statistics,
      sourceMappings: generated.result.artifact.sourceMappings,
      protocolSuggestions: generated.result.artifact.protocolSuggestions,
      ...(generated.metadata ? { metadata: generated.metadata } : {}),
    };
    if (openPreview) {
      void vscode.window.showInformationMessage(
        `${message} The generated preview is unsaved; existing files are never overwritten.`,
        "Export SVA",
      ).then(async (action) => {
        if (action === "Export SVA") await this.exportPreview(result);
      });
    }
    return {
      preview: result,
      document,
      result: generated.result,
    };
  }

  private async resolveOptions(
    document: vscode.TextDocument,
    handoff: SvaWaveHandoff,
    invocation: SvaGenerationInvocation,
    interactive: boolean,
    offerProtocolTemplate: boolean,
  ): Promise<
    | {
      readonly options: ResolvedGenerationOptions;
      readonly diagnostics: readonly [];
    }
    | {
      readonly options?: undefined;
      readonly diagnostics: readonly SvaDiagnostic[];
    }
    | string
  > {
    const settings = this.settingsReader(document.uri);
    if (settings.problems?.length) {
      return settings.problems.join(" ");
    }
    const metadata = resolveMetadata(
      handoff,
      invocation.useMetadata !== false,
    );
    if (metadata.diagnostics.some((entry) => entry.severity === "error")) {
      return { diagnostics: metadata.diagnostics };
    }
    let sampling: SvaSampling | undefined = invocation.sampling;
    const usesClockMetadata = sampling === undefined
      && (metadata.clockSignal !== undefined || metadata.clockEdge !== undefined);
    if (!sampling) {
      let clockSignal = metadata.clockSignal ?? settings.clock;
      let clockEdge = metadata.clockEdge ?? settings.edge;
      let period = settings.period;
      let phase = settings.phase;
      if (interactive && !clockSignal) {
        clockSignal = await vscode.window.showInputBox({
          title: "SVA sampling clock",
          prompt: "Enter the explicit SystemVerilog clock signal name.",
          ignoreFocusOut: true,
          validateInput: (value) =>
            /^[A-Za-z_][A-Za-z0-9_$]*$/u.test(value.trim())
              ? undefined
              : "Enter a valid SystemVerilog identifier.",
        });
        if (!clockSignal) return "SVA generation cancelled.";
      }
      if (interactive && !clockEdge) {
        clockEdge = await pickClockEdge();
        if (!clockEdge) return "SVA generation cancelled.";
      }
      if (interactive && period === undefined) {
        const input = await vscode.window.showInputBox({
          title: "SVA sampling period",
          prompt: "Positive integer visual ticks per selected clock.",
          value: "1",
          ignoreFocusOut: true,
          validateInput: boundedPositiveInteger,
        });
        if (input === undefined) return "SVA generation cancelled.";
        period = Number(input);
      }
      if (interactive && phase === undefined) {
        const input = await vscode.window.showInputBox({
          title: "SVA sampling phase",
          prompt: "Integer visual tick offset; this is an explicit sampling choice.",
          value: "0",
          ignoreFocusOut: true,
          validateInput: boundedInteger,
        });
        if (input === undefined) return "SVA generation cancelled.";
        phase = Number(input);
      }
      if (
        !clockSignal
        || !clockEdge
        || period === undefined
        || phase === undefined
      ) {
        return {
          diagnostics: [svaDiagnostic(
            "invalid-sampling",
            "Clock, edge, period, and phase must be explicit. Configure OneVerilog.sva settings or pass sampling options.",
          )],
        };
      }
      sampling = {
        clockSignal: clockSignal.trim(),
        clockEdge,
        period,
        phase,
      };
    }

    let reset: SvaReset | null | undefined = invocation.reset;
    let adoptedReset = false;
    if (reset === undefined && metadata.reset) {
      reset = metadata.reset;
      adoptedReset = true;
    }
    if (reset === undefined && settings.resetEnabled) {
      if (!settings.resetSignal || !settings.resetActive) {
        return {
          diagnostics: [svaDiagnostic(
            "invalid-reset",
            "OneVerilog.sva.reset.enabled is true, but reset signal and active polarity are missing.",
          )],
        };
      }
      reset = {
        signal: settings.resetSignal,
        active: settings.resetActive,
      };
    }
    if (reset === undefined) reset = null;

    let flexibleBounds = invocation.flexibleBounds
      ?? settings.flexibleBounds;
    const needsBounds = handoff.edges.some((edge) =>
      getOperatorSupport(edge.shape)?.requiresExplicitBounds === true);
    if (needsBounds && !flexibleBounds) {
      const suggestion = flexibleBoundsSuggestion(handoff);
      if (!interactive || !suggestion) {
        return {
          diagnostics: handoff.edges
            .filter((edge) =>
              getOperatorSupport(edge.shape)?.requiresExplicitBounds === true)
            .map((edge) => svaDiagnostic(
              "invalid-flexible-bounds",
              `${edge.shape} requires explicit finite min/max cycles; no protocol range was inferred.`,
              edge.pointer,
            )),
        };
      }
      const flexibleEdgeSuggestions = handoff.edges
        .filter((edge) =>
          getOperatorSupport(edge.shape)?.requiresExplicitBounds === true)
        .map((edge) =>
          `${edge.from.name}->${edge.to.name}: 0..${String(edge.sampleDelta)}`)
        .join(", ");
      const input = await vscode.window.showInputBox({
        title: "Flexible SVA timing bounds",
        prompt:
          `Enter min..max cycles. Visual suggestions: ${flexibleEdgeSuggestions}. Default 0..${String(suggestion.maxCycles)} requires your confirmation.`,
        value: `0..${String(suggestion.maxCycles)}`,
        ignoreFocusOut: true,
        validateInput: validateFlexibleRange,
      });
      if (input === undefined) return "SVA generation cancelled.";
      flexibleBounds = parseFlexibleRange(input);
    }

    let protocolTemplates = invocation.protocolTemplates ?? [];
    if (interactive && offerProtocolTemplate && protocolTemplates.length === 0) {
      const choice = await vscode.window.showQuickPick(
        [
          { label: "No protocol latency template", value: false },
          { label: "Add explicit latency template…", value: true },
        ],
        {
          title: "Optional SVA protocol template",
          placeHolder: "Heuristics remain suggestions; templates are explicit assertions.",
        },
      );
      if (!choice) return "SVA generation cancelled.";
      if (choice.value) {
        const template = await promptLatencyTemplate();
        if (!template) return "SVA generation cancelled.";
        protocolTemplates = [template];
      }
    }

    const notes = [
      ...metadata.diagnostics
        .filter((entry) => entry.severity === "warning")
        .map((entry) => entry.message),
    ];
    if (invocation.useMetadata === false) {
      notes.push("Waveform metadata adoption was explicitly disabled.");
    }
    if (usesClockMetadata) {
      notes.push(
        `Adopted clock metadata: ${sampling.clockSignal} (${sampling.clockEdge}).`,
      );
    } else if (invocation.sampling) {
      notes.push("Explicit sampling options took precedence over waveform clock metadata.");
    }
    if (adoptedReset) {
      notes.push(
        `Adopted reset metadata: ${reset?.signal ?? "?"} (${reset?.active ?? "?"}).`,
      );
    }
    if (flexibleBounds) {
      notes.push(
        `Flexible timing bounds explicitly selected: ${String(flexibleBounds.minCycles)}..${String(flexibleBounds.maxCycles)} cycles.`,
      );
    }
    if (protocolTemplates.length > 0) {
      notes.push(
        `${String(protocolTemplates.length)} explicit protocol latency template(s) requested.`,
      );
    }
    const moduleName = invocation.moduleName
      ?? settings.moduleName
      ?? `${sanitizeModuleName(path.basename(document.uri.fsPath, path.extname(document.uri.fsPath)))}_sva`;
    const wrapInModule = invocation.wrapInModule ?? false;
    const signalDeclarations = invocation.signalDeclarations;
    if (wrapInModule) {
      const widthDiagnostics = missingDataWidthDiagnostics(
        handoff,
        signalDeclarations,
      );
      if (widthDiagnostics.length > 0) {
        return { diagnostics: widthDiagnostics };
      }
    }
    return {
      options: {
        sampling,
        reset,
        ...(flexibleBounds ? { flexibleBounds } : {}),
        protocolTemplates,
        moduleName,
        wrapInModule,
        ...(signalDeclarations ? { signalDeclarations } : {}),
        notes,
        omitAdoptedClockResetMetadata:
          metadata.omitClockReset && reset !== undefined,
      },
      diagnostics: [],
    };
  }

  private async resolveSourceDocument(
    resource?: vscode.Uri,
  ): Promise<vscode.TextDocument | undefined> {
    if (resource) {
      const existing = vscode.workspace.textDocuments.find((document) =>
        document.uri.toString() === resource.toString());
      const document = existing ?? await vscode.workspace.openTextDocument(resource);
      return isJwaveDocument(document) ? document : undefined;
    }
    const document = vscode.window.activeTextEditor?.document;
    return document && isJwaveDocument(document) ? document : undefined;
  }

  private async chooseDestination(
    document: vscode.TextDocument,
  ): Promise<vscode.Uri | undefined> {
    const stem = path.basename(document.uri.fsPath, path.extname(document.uri.fsPath));
    const defaultUri = document.uri.scheme === "file"
      || document.uri.scheme === "vscode-remote"
      ? vscode.Uri.file(path.join(path.dirname(document.uri.fsPath), `${stem}.sva.sv`))
      : undefined;
    return await vscode.window.showSaveDialog({
      defaultUri,
      saveLabel: "Export SVA",
      title: "Export generated SVA (existing files are never overwritten)",
      filters: { "SystemVerilog": ["sv"] },
    });
  }

  private async writeResult(
    source: vscode.TextDocument,
    preview: SvaPreview,
    destination: vscode.Uri,
  ): Promise<SvaExportResult> {
    try {
      await writeExclusiveFile(
        destination,
        Buffer.from(preview.preview ?? "", "utf8"),
      );
      this.options.log(`Exported SVA from ${source.uri.toString()} to ${destination.toString()}.`);
      void vscode.window.showInformationMessage(
        `Created ${path.basename(destination.fsPath)}. The source .jwave was not changed.`,
      );
      return {
        ok: true,
        cancelled: false,
        message: `Exported SVA to ${destination.fsPath}.`,
        preview,
        destination,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.options.log(`SVA export failed: ${message}`);
      void vscode.window.showWarningMessage(
        error instanceof ExistingFileError
          ? `${path.basename(destination.fsPath)} already exists. The generated SVA was not saved.`
          : `SVA export failed: ${message}`,
      );
      return {
        ok: false,
        cancelled: false,
        message,
        preview,
        destination,
      };
    }
  }

  private assertActive(): void {
    if (this.disposed) throw new Error("SvaController has been disposed.");
  }

  private reportInteractiveGenerationFailure(preview: SvaPreview): void {
    if (preview.ok || preview.cancelled === true) return;
    const message = preview.message || "SVA generation failed.";
    this.options.log(`SVA generation failed: ${message}`);
    void vscode.window.showWarningMessage(message);
  }
}

function resolveMetadata(
  handoff: SvaWaveHandoff,
  useMetadata: boolean,
): MetadataResolution {
  if (!useMetadata) {
    return {
      diagnostics: [],
      omitClockReset: false,
    };
  }
  const diagnostics: SvaDiagnostic[] = [];
  let clockSignal: string | undefined;
  let clockEdge: "posedge" | "negedge" | undefined;
  let reset: SvaReset | undefined;
  if (handoff.clock !== undefined) {
    if (typeof handoff.clock === "string" && handoff.clock.trim()) {
      clockSignal = handoff.clock.trim();
    } else if (isJsonRecord(handoff.clock)) {
      if (typeof handoff.clock.signal === "string"
        && handoff.clock.signal.trim()) {
        clockSignal = handoff.clock.signal.trim();
      }
      if (
        handoff.clock.edge === "posedge"
        || handoff.clock.edge === "negedge"
      ) {
        clockEdge = handoff.clock.edge;
      }
      if (!clockSignal || !clockEdge) {
        diagnostics.push(svaDiagnostic(
          "invalid-sampling",
          "Clock metadata is incomplete; it must provide a signal and posedge/negedge edge.",
          "/clock",
          "warning",
        ));
      }
    } else {
      diagnostics.push(svaDiagnostic(
        "invalid-sampling",
        "Clock metadata must be a signal string or {signal, edge} object.",
        "/clock",
        "warning",
      ));
    }
  }
  if (handoff.reset !== undefined) {
    if (isResetMetadata(handoff.reset)) {
      reset = {
        signal: handoff.reset.signal,
        active: handoff.reset.active,
      };
    } else {
      diagnostics.push(svaDiagnostic(
        "invalid-reset",
        "Reset metadata requires an explicit signal and high/low active polarity.",
        "/reset",
        "warning",
      ));
    }
  }
  return {
    clockSignal,
    clockEdge,
    reset,
    diagnostics,
    omitClockReset: clockSignal !== undefined || reset !== undefined,
  };
}

function isResetMetadata(
  value: JsonValue,
): value is {
  readonly signal: string;
  readonly active: "high" | "low";
} {
  return isJsonRecord(value)
    && typeof value.signal === "string"
    && /^[A-Za-z_][A-Za-z0-9_$]*$/u.test(value.signal)
    && (value.active === "high" || value.active === "low");
}

function isJsonRecord(
  value: JsonValue,
): value is Readonly<Record<string, JsonValue>> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function missingDataWidthDiagnostics(
  handoff: SvaWaveHandoff,
  declarations: readonly SvaSignalDeclaration[] | undefined,
): readonly SvaDiagnostic[] {
  const widthByName = new Map(
    (declarations ?? []).map((declaration) =>
      [declaration.name, declaration.width] as const),
  );
  return handoff.lanes
    .filter((lane) => lane.data !== undefined && lane.data.length > 0)
    .flatMap((lane) => {
      const width = widthByName.get(lane.name);
      return typeof width === "number"
        && Number.isSafeInteger(width)
        && width > 0
        ? []
        : [svaDiagnostic(
            "invalid-signal",
            `Signal ${lane.name} has data/\"=\" values but no declared positive width. Provide signalDeclarations or emit properties only.`,
            lane.pointer,
          )];
    });
}

function readVsCodeSettings(resource: vscode.Uri): SvaSettings {
  const configuration = vscode.workspace.getConfiguration("OneVerilog", resource);
  const problems: string[] = [];
  const stringValue = (key: string): string | undefined => {
    const value = configuration.get<unknown>(key);
    if (value === undefined) return undefined;
    if (typeof value !== "string") {
      problems.push(`OneVerilog.${key} must be a string.`);
      return undefined;
    }
    return value.trim() || undefined;
  };
  const integerValue = (key: string): number | undefined => {
    const value = configuration.get<unknown>(key);
    if (value === undefined || value === null) return undefined;
    if (typeof value !== "number" || !Number.isSafeInteger(value)) {
      problems.push(`OneVerilog.${key} must be an integer.`);
      return undefined;
    }
    return value;
  };
  const clock = stringValue("sva.sampling.clock");
  const rawEdge = stringValue("sva.sampling.edge");
  let edge: "posedge" | "negedge" | undefined;
  if (rawEdge === "posedge" || rawEdge === "negedge") {
    edge = rawEdge;
  } else if (rawEdge !== undefined) {
    problems.push("OneVerilog.sva.sampling.edge must be posedge or negedge.");
  }
  const period = integerValue("sva.sampling.period");
  const phase = integerValue("sva.sampling.phase");
  const rawResetEnabled = configuration.get<unknown>("sva.reset.enabled", false);
  const resetEnabled = rawResetEnabled === true;
  if (rawResetEnabled !== true && rawResetEnabled !== false) {
    problems.push("OneVerilog.sva.reset.enabled must be boolean.");
  }
  const resetSignal = stringValue("sva.reset.signal");
  const rawResetActive = stringValue("sva.reset.active");
  let resetActive: "high" | "low" | undefined;
  if (rawResetActive === "high" || rawResetActive === "low") {
    resetActive = rawResetActive;
  } else if (rawResetActive !== undefined) {
    problems.push("OneVerilog.sva.reset.active must be high or low.");
  }
  const moduleName = stringValue("sva.moduleName");
  const minimum = integerValue("sva.flexibleBounds.minCycles");
  const maximum = integerValue("sva.flexibleBounds.maxCycles");
  let flexibleBounds: SvaFlexibleDelay | undefined;
  if (minimum !== undefined || maximum !== undefined) {
    if (
      minimum === undefined
      || maximum === undefined
      || minimum < 0
      || maximum < minimum
    ) {
      problems.push(
        "Flexible bounds require non-negative min/maxCycles with maxCycles >= minCycles.",
      );
    } else {
      flexibleBounds = { minCycles: minimum, maxCycles: maximum };
    }
  }
  return {
    clock,
    edge,
    period,
    phase,
    resetEnabled,
    resetSignal,
    resetActive,
    moduleName,
    flexibleBounds,
    ...(problems.length > 0 ? { problems } : {}),
  };
}

async function pickClockEdge(): Promise<"posedge" | "negedge" | undefined> {
  const picked = await vscode.window.showQuickPick(
    [
      { label: "posedge", detail: "Explicit positive clock edge" },
      { label: "negedge", detail: "Explicit negative clock edge" },
    ],
    {
      title: "SVA sampling edge",
      placeHolder: "Choose the explicit SystemVerilog sampling edge",
    },
  );
  return picked?.label === "posedge" || picked?.label === "negedge"
    ? picked.label
    : undefined;
}

async function promptLatencyTemplate(): Promise<SvaLatencyTemplate | undefined> {
  const trigger = await vscode.window.showInputBox({
    title: "Latency template trigger",
    prompt: "Enter the explicit trigger signal identifier.",
    ignoreFocusOut: true,
    validateInput: identifierValidation,
  });
  if (!trigger) return undefined;
  const triggerEvent = await pickEvent("Trigger event");
  if (!triggerEvent) return undefined;
  const response = await vscode.window.showInputBox({
    title: "Latency template response",
    prompt: "Enter the explicit response signal identifier.",
    ignoreFocusOut: true,
    validateInput: identifierValidation,
  });
  if (!response) return undefined;
  const responseEvent = await pickEvent("Response event");
  if (!responseEvent) return undefined;
  const range = await vscode.window.showInputBox({
    title: "Latency template cycle window",
    prompt: "Enter min..max clock cycles.",
    value: "1..3",
    ignoreFocusOut: true,
    validateInput: validateFlexibleRange,
  });
  if (!range) return undefined;
  const bounds = parseFlexibleRange(range);
  if (!bounds) return undefined;
  return {
    kind: "latency",
    name: `${trigger}_${response}_latency`,
    triggerSignal: trigger,
    triggerEvent,
    responseSignal: response,
    responseEvent,
    minCycles: bounds.minCycles,
    maxCycles: bounds.maxCycles,
  };
}

async function pickEvent(
  title: string,
): Promise<"rise" | "fall" | "change" | "stable" | "level" | undefined> {
  const picked = await vscode.window.showQuickPick(
    ["rise", "fall", "change", "stable", "level"].map((label) => ({ label })),
    { title, placeHolder: "Choose an explicit event" },
  );
  return picked?.label === "rise"
    || picked?.label === "fall"
    || picked?.label === "change"
    || picked?.label === "stable"
    || picked?.label === "level"
    ? picked.label
    : undefined;
}

function validateFlexibleRange(value: string): string | undefined {
  return parseFlexibleRange(value)
    ? undefined
    : "Enter min..max as non-negative integers with max >= min.";
}

function parseFlexibleRange(value: string): SvaFlexibleDelay | undefined {
  const match = /^\s*(\d+)\s*\.\.\s*(\d+)\s*$/u.exec(value);
  if (!match) return undefined;
  const minCycles = Number(match[1]);
  const maxCycles = Number(match[2]);
  return Number.isSafeInteger(minCycles)
    && Number.isSafeInteger(maxCycles)
    && maxCycles >= minCycles
    ? { minCycles, maxCycles }
    : undefined;
}

function boundedPositiveInteger(value: string): string | undefined {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0
    ? undefined
    : "Enter a positive integer.";
}

function boundedInteger(value: string): string | undefined {
  return Number.isSafeInteger(Number(value))
    ? undefined
    : "Enter an integer.";
}

function identifierValidation(value: string): string | undefined {
  return /^[A-Za-z_][A-Za-z0-9_$]*$/u.test(value.trim())
    ? undefined
    : "Enter a valid SystemVerilog identifier.";
}

function sanitizeModuleName(value: string): string {
  const sanitized = value
    .replace(/[^A-Za-z0-9_$]+/gu, "_")
    .replace(/^[^A-Za-z_]+/u, "_")
    .replace(/_+/gu, "_")
    .replace(/^_+|_+$/gu, "");
  return sanitized || "waveform";
}

function isJwaveDocument(document: vscode.TextDocument): boolean {
  return !document.isUntitled
    && (document.uri.scheme === "file" || document.uri.scheme === "vscode-remote")
    && isJwaveFileName(document.uri.fsPath);
}

function sourceRequired(): SvaPreview {
  return failure("Open a .jwave document before generating SVA.");
}

function preparedFailure(
  document: vscode.TextDocument,
  preview: SvaPreview,
): PreparedGeneration {
  return {
    preview: {
      ...preview,
      sourceUri: document.uri,
      sourceVersion: document.version,
    },
    document,
    result: {
      ok: false,
      artifact: null,
      diagnostics: [],
      statistics: emptyStatistics(),
      protocolSuggestions: [],
    },
  };
}

function failure(
  message: string,
  diagnostics: readonly (SvaDiagnostic | JwaveDiagnostic)[] = [],
  document?: vscode.TextDocument,
  cancelled = false,
): SvaPreview {
  return {
    ok: false,
    ...(cancelled ? { cancelled: true } : {}),
    message,
    preview: diagnostics.length > 0 ? formatDiagnostics(diagnostics) : undefined,
    ...(document
      ? {
          sourceUri: document.uri,
          sourceVersion: document.version,
        }
      : {}),
    diagnostics,
  };
}

function formatDiagnostics(
  diagnostics: readonly (SvaDiagnostic | JwaveDiagnostic)[],
): string {
  if (diagnostics.length === 0) return "SVA generation failed.";
  return diagnostics.map((entry) => {
    const pointer = "pointer" in entry
      ? entry.pointer
      : entry.source?.pointer ?? "";
    return `${entry.severity}: ${pointer || "/"}: ${entry.message}`;
  }).join("\n");
}

function modelDiagnostic(
  pointer: string,
  message: string,
): SvaDiagnostic {
  return {
    code: "invalid-input",
    severity: "error",
    message,
    source: { pointer },
  };
}

function svaDiagnostic(
  code: SvaDiagnostic["code"],
  message: string,
  pointer?: string,
  severity: SvaDiagnostic["severity"] = "error",
): SvaDiagnostic {
  return {
    code,
    severity,
    message,
    ...(pointer ? { source: { pointer } } : {}),
  };
}

function emptyStatistics(): NonNullable<SvaPreview["statistics"]> {
  return {
    inputEdges: 0,
    inputSegments: 0,
    generatedProperties: 0,
    exact: 0,
    immediate: 0,
    flexible: 0,
    stability: 0,
    change: 0,
    guarded: 0,
    withReset: 0,
    protocolTemplates: 0,
    protocolSuggestions: 0,
    errors: 1,
    warnings: 0,
  };
}
