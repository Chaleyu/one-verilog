import type * as vscode from "vscode";
import type {
  SvaArtifact,
  SvaDiagnostic,
  SvaFlexibleDelay,
  SvaLatencyTemplate,
  SvaProtocolSuggestion,
  SvaReset,
  SvaSignalDeclaration,
  SvaStatistics,
  SvaWaveMetadata,
} from "../sva";
import type { SvaSampling } from "../sva/types";
import type { JwaveDiagnostic } from "../waveform/model";

export interface SvaSettings {
  readonly clock?: string;
  readonly edge?: "posedge" | "negedge";
  readonly period?: number;
  readonly phase?: number;
  readonly resetEnabled: boolean;
  readonly resetSignal?: string;
  readonly resetActive?: "high" | "low";
  readonly moduleName?: string;
  readonly flexibleBounds?: SvaFlexibleDelay;
  readonly problems?: readonly string[];
}

export interface SvaGenerationInvocation {
  /** Binds the request to this exact source URI, independent of active editor. */
  readonly resource?: vscode.Uri;
  readonly sampling?: SvaSampling;
  readonly reset?: SvaReset | null;
  readonly flexibleBounds?: SvaFlexibleDelay;
  readonly protocolTemplates?: readonly SvaLatencyTemplate[];
  readonly moduleName?: string;
  /** Defaults to false: emit embeddable properties instead of guessing ports. */
  readonly wrapInModule?: boolean;
  /** Required for data/`=` signals when wrapping in a module. */
  readonly signalDeclarations?: readonly SvaSignalDeclaration[];
  readonly useMetadata?: boolean;
  readonly signal?: AbortSignal;
}

export interface SvaPreview {
  readonly ok: boolean;
  readonly cancelled?: boolean;
  readonly message: string;
  readonly preview?: string;
  readonly sourceUri?: vscode.Uri;
  readonly sourceVersion?: number;
  readonly document?: vscode.TextDocument;
  readonly artifact?: SvaArtifact;
  readonly diagnostics: readonly (SvaDiagnostic | JwaveDiagnostic)[];
  readonly statistics?: SvaStatistics;
  readonly sourceMappings?: SvaArtifact["sourceMappings"];
  readonly protocolSuggestions?: readonly SvaProtocolSuggestion[];
  readonly metadata?: SvaWaveMetadata;
}

export interface SvaExportInvocation extends SvaGenerationInvocation {
  readonly destination?: vscode.Uri;
  readonly showSaveDialog?: boolean;
  /** Test/integration hook executed after generation and before version checks. */
  readonly beforeWrite?: () => Promise<void>;
}

export interface SvaExportResult {
  readonly ok: boolean;
  readonly cancelled: boolean;
  readonly message: string;
  readonly preview?: SvaPreview;
  readonly destination?: vscode.Uri;
}

export interface SvaControllerCommandHandlers {
  readonly generateSva: (
    resource?: vscode.Uri,
  ) => Promise<SvaPreview | undefined>;
  readonly exportSva: (
    resource?: vscode.Uri,
  ) => Promise<SvaExportResult | undefined>;
  readonly createSpiWaveTemplate: () => Promise<vscode.TextDocument>;
}

export type SvaSettingsReader = (resource: vscode.Uri) => SvaSettings;
