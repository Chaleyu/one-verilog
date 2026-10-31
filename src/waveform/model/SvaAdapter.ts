import {
  errorDiagnostic,
  warningDiagnostic,
} from "./diagnostics";
import {
  flattenWaveSignals,
  nodeMap,
} from "./Flatten";
import type {
  JsonValue,
  JwaveDiagnostic,
  SvaExtensionMetadata,
  WaveDocument,
  WaveEdge,
  WaveLane,
  WaveText,
  TimingWaveDocument,
} from "./types";

export interface SvaSignalLane {
  readonly name: string;
  readonly wave: string;
  readonly data?: readonly WaveText[];
  readonly node?: string;
  readonly period: number;
  readonly phase: number;
  readonly pointer: string;
}

export interface SvaNodeSample {
  readonly name: string;
  readonly signal: string;
  /** Zero-based character position in the lane's node/wave pattern. */
  readonly index: number;
  readonly period: number;
  readonly phase: number;
  /** index * period - phase. */
  readonly time: number;
  readonly pointer: string;
}

export interface SvaTimedEdgeSegment {
  readonly pointer: string;
  readonly edgePointer: string;
  readonly edgeLabel?: string;
  readonly edge: WaveEdge;
  readonly from: SvaNodeSample;
  readonly to: SvaNodeSample;
  readonly shape: string;
  /** to.time - from.time; never negative or fractional in a supported result. */
  readonly sampleDelta: number;
}

export interface SvaWaveHandoff {
  readonly kind: "signal";
  readonly lanes: readonly SvaSignalLane[];
  readonly nodes: ReadonlyMap<string, SvaNodeSample>;
  readonly edges: readonly SvaTimedEdgeSegment[];
  readonly clock?: JsonValue;
  readonly reset?: JsonValue;
  readonly condition?: JsonValue;
  readonly conditions?: JsonValue;
  readonly properties?: JsonValue;
  readonly customProperties?: JsonValue;
  readonly extendedConfig?: JsonValue;
  readonly diagnostics: readonly JwaveDiagnostic[];
}

export type SvaCompatibilityResult =
  | {
    readonly supported: true;
    readonly handoff: SvaWaveHandoff;
    readonly diagnostics: readonly JwaveDiagnostic[];
  }
  | {
    readonly supported: false;
    readonly diagnostics: readonly JwaveDiagnostic[];
  };

/**
 * Convert a renderable document into the narrow input accepted by the SVA
 * core. No clock/reset inference and no relationship generation occurs here.
 */
export function toSvaWaveInput(
  document: WaveDocument,
): SvaCompatibilityResult {
  if (document.kind !== "timing") {
    return unsupported(errorDiagnostic(
      "unsupported-sva-root",
      "",
      `SVA adaptation requires a WaveDrom "signal" document; ${document.rootKey} is render-only in this pipeline.`,
    ));
  }
  return timingToSva(document);
}

function timingToSva(
  document: TimingWaveDocument,
): SvaCompatibilityResult {
  const diagnostics: JwaveDiagnostic[] = [];
  const lanes: SvaSignalLane[] = [];
  const unsupportedNodes = new Map<string, string>();

  for (const row of flattenWaveSignals(document)) {
    const lane = row.lane;
    if (!lane) continue;
    const supported = supportedLane(lane, diagnostics);
    if (supported) lanes.push(supported);
    if (lane.node) {
      const reason = nodeUnsupportedReason(supported);
      if (reason) {
        for (const name of Array.from(lane.node)) {
          if (name !== ".") unsupportedNodes.set(name, reason);
        }
      }
    }
  }

  const nodes = nodeMap(document);
  const samples = new Map<string, SvaNodeSample>();
  for (const [name, node] of nodes) {
    const lane = node.lane;
    if (typeof lane.name !== "string" || typeof lane.wave !== "string") {
      unsupportedNodes.set(
        name,
        "The node needs a string signal name and uniform wave timing for SVA sampling.",
      );
      continue;
    }
    if (lane.wave.includes("<") || lane.wave.includes(">")) {
      unsupportedNodes.set(name, "Sub-cycle wave syntax needs non-uniform timing that SVA sampling does not support.");
      continue;
    }
    if (node.index >= Array.from(lane.wave).length) {
      unsupportedNodes.set(
        name,
        `Node ${name} occurs at character ${String(node.index)}, beyond the wave pattern length ${String(Array.from(lane.wave).length)}.`,
      );
      continue;
    }
    const period = lane.period ?? 1;
    const phase = lane.phase ?? 0;
    const time = node.index * period - phase;
    if (!Number.isFinite(time) || !Number.isInteger(time)) {
      unsupportedNodes.set(
        name,
        `Node ${name} samples at ${String(time)} cycles (index=${String(node.index)}, period=${String(period)}, phase=${String(phase)}), which is not an integer SVA sample.`,
      );
      continue;
    }
    samples.set(name, {
      name,
      signal: lane.name,
      index: node.index,
      period,
      phase,
      time: Object.is(time, -0) ? 0 : time,
      pointer: node.pointer,
    });
  }

  const timedEdges: SvaTimedEdgeSegment[] = [];
  for (const edge of document.edge) {
    for (const segment of edge.segments) {
      const from = samples.get(segment.from);
      const to = samples.get(segment.to);
      if (!from) {
        diagnostics.push(errorDiagnostic(
          "unsupported-sva-sampling",
          segment.pointer,
          unsupportedNodes.get(segment.from)
            ?? `SVA source node ${segment.from} has no integer sample.`,
        ));
        continue;
      }
      if (!to) {
        diagnostics.push(errorDiagnostic(
          "unsupported-sva-sampling",
          segment.pointer,
          unsupportedNodes.get(segment.to)
            ?? `SVA target node ${segment.to} has no integer sample.`,
        ));
        continue;
      }
      const sampleDelta = to.time - from.time;
      if (sampleDelta < 0) {
        diagnostics.push(errorDiagnostic(
          "unsupported-sva-sampling",
          segment.pointer,
          `SVA edge ${segment.from}->${segment.to} goes backwards in sampled time (${String(from.time)} -> ${String(to.time)}); negative delays are not rewritten.`,
        ));
        continue;
      }
      timedEdges.push({
        pointer: segment.pointer,
        edgePointer: edge.pointer,
        edgeLabel: edge.label,
        edge,
        from,
        to,
        shape: segment.shape,
        sampleDelta,
      });
    }
  }

  for (const [name, reason] of unsupportedNodes) {
    if (!document.edge.some((edge) =>
      edge.segments.some((segment) =>
        segment.from === name || segment.to === name))) {
      diagnostics.push(warningDiagnostic(
        "unsupported-sva-sampling",
        `/node/${name.replaceAll("~", "~0").replaceAll("/", "~1")}`,
        `Node ${name} is not used by an edge. ${reason}`,
      ));
    }
  }

  if (diagnostics.some((item) => item.severity === "error")) {
    return {
      supported: false,
      diagnostics,
    };
  }
  return {
    supported: true,
    handoff: {
      kind: "signal",
      lanes,
      nodes: samples,
      edges: timedEdges,
      clock: document.sva.clock,
      reset: document.sva.reset,
      condition: document.sva.condition,
      conditions: document.sva.conditions,
      properties: document.sva.properties,
      customProperties: document.sva.custom_properties,
      extendedConfig: document.sva.extended_config,
      diagnostics,
    },
    diagnostics,
  };
}

function supportedLane(
  lane: WaveLane,
  diagnostics: JwaveDiagnostic[],
): SvaSignalLane | undefined {
  if (typeof lane.name !== "string" || typeof lane.wave !== "string") {
    diagnostics.push(warningDiagnostic(
      "unsupported-sva-lane",
      lane.pointer,
      "This lane is excluded from SVA adaptation because it has no string name and string wave pattern.",
    ));
    return undefined;
  }
  if (lane.wave.includes("<") || lane.wave.includes(">")) {
    diagnostics.push(warningDiagnostic(
      "unsupported-sva-lane",
      lane.pointer,
      "Sub-cycle wave lanes are excluded from SVA adaptation because one character is not guaranteed to occupy one period.",
    ));
    return undefined;
  }
  return {
    name: lane.name,
    wave: lane.wave,
    data: lane.data,
    node: lane.node,
    period: lane.period ?? 1,
    phase: lane.phase ?? 0,
    pointer: lane.pointer,
  };
}

function nodeUnsupportedReason(
  supported: SvaSignalLane | undefined,
): string | undefined {
  if (!supported) {
    return "The node belongs to a lane that is not representable with a string signal name and uniform wave timing.";
  }
  return undefined;
}

function unsupported(
  diagnostic: JwaveDiagnostic,
): SvaCompatibilityResult {
  return {
    supported: false,
    diagnostics: [diagnostic],
  };
}

export function svaMetadata(document: WaveDocument): SvaExtensionMetadata {
  return document.sva;
}
