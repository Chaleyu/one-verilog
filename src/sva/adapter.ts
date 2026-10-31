import type {
  SvaNodeSample,
  SvaSignalLane,
  SvaWaveHandoff,
} from "../waveform/model";
import { parseSvaGuardAnnotations } from "./expression";
import type {
  SvaDiagnostic,
  SvaEventKind,
  SvaExpectedLevel,
  SvaNode,
  SvaProjectionResult,
  SvaWaveMetadata,
} from "./types";

function stateAt(wave: string, index: number): string | undefined {
  if (index < 0 || index >= wave.length) return undefined;
  for (let cursor = index; cursor >= 0; cursor -= 1) {
    const previous = wave[cursor]!;
    if (previous !== "." && previous !== "|") {
      return previous;
    }
  }
  return undefined;
}

function inferEvent(wave: string, index: number): SvaEventKind {
  if (index < 0 || index >= wave.length) return "unknown";
  const raw = wave[index]!;
  if (raw === "." || raw === "|") return "stable";
  const current = stateAt(wave, index);
  if (current === undefined) return "unknown";
  if (current === "." || current === "|") return "unknown";
  if ("pPnN".includes(current)) return "unknown";
  const previous = index > 0 ? stateAt(wave, index - 1) : undefined;
  if (previous === undefined) {
    return current === "0" || current === "1"
      || current === "l" || current === "h"
      ? "level"
      : "unknown";
  }
  const low = new Set(["0", "l", "L"]);
  const high = new Set(["1", "h", "H"]);
  if (low.has(previous) && high.has(current)) return "rise";
  if (high.has(previous) && low.has(current)) return "fall";
  if (previous === current) return "stable";
  if (current === "=" || previous === "=") return "change";
  if (/^[0-9]$/u.test(current) && /^[0-9]$/u.test(previous)) {
    return "change";
  }
  return "unknown";
}

function expectedLevelAt(wave: string, index: number): SvaExpectedLevel | undefined {
  const state = stateAt(wave, index);
  if (state === "0" || state === "l" || state === "L") return "low";
  if (state === "1" || state === "h" || state === "H") return "high";
  return undefined;
}

function laneForSample(
  sample: SvaNodeSample,
  lanesBySignal: ReadonlyMap<string, readonly SvaSignalLane[]>,
): SvaSignalLane | undefined {
  const candidates = lanesBySignal.get(sample.signal) ?? [];
  return candidates.length === 1 ? candidates[0] : undefined;
}

function metadata(handoff: SvaWaveHandoff): SvaWaveMetadata {
  return {
    ...(handoff.clock === undefined ? {} : { clock: handoff.clock }),
    ...(handoff.reset === undefined ? {} : { reset: handoff.reset }),
    ...(handoff.condition === undefined ? {} : { condition: handoff.condition }),
    ...(handoff.conditions === undefined ? {} : { conditions: handoff.conditions }),
    ...(handoff.properties === undefined ? {} : { properties: handoff.properties }),
    ...(handoff.customProperties === undefined
      ? {}
      : { customProperties: handoff.customProperties }),
    ...(handoff.extendedConfig === undefined
      ? {}
      : { extendedConfig: handoff.extendedConfig }),
  };
}

/**
 * Consumes Curie's already validated and timed handoff. This function does not
 * parse JSON or repeat period/phase conversion.
 */
export function projectWaveformHandoff(
  handoff: SvaWaveHandoff,
): SvaProjectionResult {
  const diagnostics: SvaDiagnostic[] = handoff.diagnostics.map((entry) => ({
    code: "source-projection",
    severity: entry.severity,
    message: entry.message,
    source: {
      pointer: entry.pointer,
      ...(entry.span === undefined ? {} : { span: entry.span }),
    },
  }));
  const lanesBySignal = new Map<string, SvaSignalLane[]>();
  for (const lane of handoff.lanes) {
    const current = lanesBySignal.get(lane.name) ?? [];
    current.push(lane);
    lanesBySignal.set(lane.name, current);
  }
  const nodes: SvaNode[] = [];
  for (const sample of handoff.nodes.values()) {
    const lane = laneForSample(sample, lanesBySignal);
    const expectedLevel = lane === undefined
      ? undefined
      : expectedLevelAt(lane.wave, sample.index);
    if (lane === undefined) {
      diagnostics.push({
        code: "invalid-signal",
        severity: "error",
        message:
          `Node ${sample.name} has no unique string lane for event classification.`,
        source: { pointer: sample.pointer },
      });
    }
    nodes.push({
      id: sample.name,
      signal: sample.signal,
      event: lane === undefined ? "unknown" : inferEvent(lane.wave, sample.index),
      ...(expectedLevel === undefined ? {} : { expectedLevel }),
      waveIndex: sample.index,
      sampleTime: sample.time,
      source: { pointer: sample.pointer },
    });
  }
  const edges = handoff.edges.map((segment, index) => {
    const parsedGuards = parseSvaGuardAnnotations(segment.edgeLabel ?? "", {
      pointer: segment.pointer,
      edgeIndex: index,
      segmentIndex: 0,
    });
    diagnostics.push(...parsedGuards.diagnostics);
    return {
      sourceNode: segment.from.name,
      targetNode: segment.to.name,
      operator: segment.shape,
      sampleDelta: segment.sampleDelta,
      guards: parsedGuards.guards,
      source: {
        pointer: segment.pointer,
        edgeIndex: index,
        segmentIndex: 0,
      },
    };
  });
  return {
    input: {
      nodes,
      edges,
      metadata: metadata(handoff),
      diagnostics,
    },
    diagnostics,
  };
}
