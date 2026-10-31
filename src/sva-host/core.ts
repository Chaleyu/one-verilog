import {
  generateSva,
  generateSvaFromWaveHandoff,
  getOperatorSupport,
  projectWaveformHandoff,
  type SvaArtifact,
  type SvaFlexibleDelay,
  type SvaGenerationOptions,
  type SvaGenerationResult,
  type SvaLatencyTemplate,
  type SvaReset,
  type SvaSignalDeclaration,
  type SvaWaveMetadata,
} from "../sva";
import type { SvaSampling } from "../sva/types";
import type { SvaWaveHandoff } from "../waveform/model";

export interface HostSvaRequest {
  readonly handoff: SvaWaveHandoff;
  readonly sampling: SvaSampling;
  readonly reset?: SvaReset | null;
  readonly flexibleBounds?: SvaFlexibleDelay;
  readonly protocolTemplates?: readonly SvaLatencyTemplate[];
  readonly moduleName?: string;
  readonly wrapInModule?: boolean;
  readonly signalDeclarations?: readonly SvaSignalDeclaration[];
  /** The host previews adopted metadata separately and can remove it here. */
  readonly omitAdoptedClockResetMetadata?: boolean;
}

export interface HostSvaGeneration {
  readonly result: SvaGenerationResult;
  readonly metadata?: SvaWaveMetadata;
  readonly flexibleOperatorCount: number;
}

/**
 * Use Lovelace's renderer-facing integration when no extra edge fields are
 * required. Flexible WaveDrom operators need caller-confirmed bounds attached
 * to SvaEdge, so that branch uses the same projection and generator with the
 * bounds made explicit.
 */
export function generateHostSva(
  request: HostSvaRequest,
): HostSvaGeneration {
  const projected = projectWaveformHandoff(request.handoff);
  const metadata = projected.input.metadata;
  const flexibleEdges = projected.input.edges.filter((edge) =>
    getOperatorSupport(edge.operator)?.requiresExplicitBounds === true);
  const options: SvaGenerationOptions = {
    sampling: request.sampling,
    reset: request.reset,
    wrapInModule: request.wrapInModule ?? false,
    module: {
      ...(request.moduleName ? { name: request.moduleName } : {}),
      ...(request.signalDeclarations
        ? { signalDeclarations: request.signalDeclarations }
        : {}),
    },
    ...(request.protocolTemplates
      ? { protocolTemplates: request.protocolTemplates }
      : {}),
  };

  if (
    flexibleEdges.length === 0
    && !request.omitAdoptedClockResetMetadata
  ) {
    return {
      result: generateSvaFromWaveHandoff(request.handoff, options),
      metadata,
      flexibleOperatorCount: 0,
    };
  }

  const inputMetadata = request.omitAdoptedClockResetMetadata
    ? omitClockAndReset(metadata)
    : metadata;
  const input = {
    ...projected.input,
    ...(inputMetadata === undefined ? {} : { metadata: inputMetadata }),
    edges: projected.input.edges.map((edge) => {
      if (
        getOperatorSupport(edge.operator)?.requiresExplicitBounds !== true
        || request.flexibleBounds === undefined
      ) {
        return edge;
      }
      return {
        ...edge,
        flexibleDelay: request.flexibleBounds,
      };
    }),
  };
  return {
    result: generateSva(input, options),
    metadata,
    flexibleOperatorCount: flexibleEdges.length,
  };
}

export function flexibleBoundsSuggestion(
  handoff: SvaWaveHandoff,
): SvaFlexibleDelay | undefined {
  const deltas = handoff.edges
    .filter((edge) =>
      getOperatorSupport(edge.shape)?.requiresExplicitBounds === true)
    .map((edge) => edge.sampleDelta)
    .filter((delta) => Number.isSafeInteger(delta) && delta >= 0);
  if (deltas.length === 0) return undefined;
  return {
    minCycles: 0,
    maxCycles: Math.max(...deltas),
  };
}

export function renderSvaPreview(
  artifact: SvaArtifact,
  notes: readonly string[],
): string {
  const lines = [
    artifact.code.trimEnd(),
    "",
    "// --- one-verilog SVA generation report ---",
    `// statistics: ${JSON.stringify(artifact.statistics)}`,
  ];
  for (const note of notes) lines.push(`// note: ${singleLine(note)}`);
  for (const mapping of artifact.sourceMappings) {
    const timing = mapping.timing === undefined
      ? "no timing"
      : [
          `visual=${String(mapping.timing.visualDelta)}`,
          `delay=${String(mapping.timing.delayCycles)}`,
          ...(mapping.timing.flexibleMinCycles === undefined
            ? []
            : [
                `flexible=${String(mapping.timing.flexibleMinCycles)}..${String(mapping.timing.flexibleMaxCycles)}`,
              ]),
        ].join(",");
    lines.push(
      `// mapping: ${mapping.generatedName} ${mapping.sourceNode}->${mapping.targetNode} `
      + `${mapping.operator} ${mapping.relation} ${timing} `
      + `pointer=${mapping.pointer ?? "(none)"}`,
    );
  }
  if (artifact.protocolSuggestions.length === 0) {
    lines.push("// protocol suggestions: none");
  } else {
    for (const suggestion of artifact.protocolSuggestions) {
      lines.push(
        `// protocol suggestion (${suggestion.confidence}, heuristic, not proof): `
        + `${suggestion.kind}: ${singleLine(suggestion.message)}`,
      );
    }
  }
  return `${lines.join("\n")}\n`;
}

export function previewMessage(artifact: SvaArtifact): string {
  const statistics = artifact.statistics;
  const suggestions = artifact.protocolSuggestions.length === 0
    ? "no protocol heuristic suggestions"
    : `${String(artifact.protocolSuggestions.length)} heuristic protocol suggestion(s), not verified`;
  return [
    `Generated ${String(statistics.generatedProperties)} editable SVA propert${statistics.generatedProperties === 1 ? "y" : "ies"}.`,
    `Input edges ${String(statistics.inputEdges)}; exact ${String(statistics.exact)}; immediate ${String(statistics.immediate)}; flexible ${String(statistics.flexible)}.`,
    suggestions,
  ].join(" ");
}

function omitClockAndReset(
  metadata: SvaWaveMetadata | undefined,
): SvaWaveMetadata | undefined {
  if (metadata === undefined) return undefined;
  const {
    clock: _clock,
    reset: _reset,
    ...rest
  } = metadata;
  return Object.keys(rest).length === 0 ? undefined : rest;
}

function singleLine(value: string): string {
  return value.replace(/[\r\n]+/g, " ").replaceAll("\0", "");
}
