/**
 * Deterministic, bounded conversion of a parsed FST document to a WaveDrom
 * `signal` document.
 *
 * The lane rules mirror `VcdToJwave` so both waveform front ends render the
 * same way: one column per recorded timestamp, scalars use their `0/1/x/z`
 * character, and non-scalar values become `=` markers with WaveDrom data
 * labels. Missing samples stay `x`. This is a schematic waveform, not an
 * analog timing reconstruction.
 */

import type { FstDocument, FstSignal } from "./FstParser";

export interface FstToJwaveOptions {
  /** Maximum number of timestamp columns; defaults to 1,000. */
  readonly maxSteps?: number;
  readonly maxSignals?: number;
  /** Optional title shown in the WaveDrom head. */
  readonly title?: string;
}

export interface FstToJwaveResult {
  readonly document: Record<string, unknown>;
  readonly steps: number;
  readonly truncated: boolean;
  readonly signalCount: number;
}

const DEFAULT_MAX_STEPS = 1_000;

function scalarText(signal: FstSignal, value: string | undefined): string {
  if (signal.width === 1) {
    if (value === "0" || value === "1" || value === "x" || value === "z") return value;
    return "x";
  }
  return "=";
}

/** Convert one signal to a WaveDrom lane. Missing samples stay `x`. */
function lane(
  document: FstDocument,
  signal: FstSignal,
  times: readonly number[],
): Record<string, unknown> {
  const wave: string[] = [];
  const data: string[] = [];
  for (const time of times) {
    const text = document.valueAt(signal, time)?.text;
    const character = scalarText(signal, text);
    wave.push(character);
    if (character === "=") data.push(text ?? "x");
  }
  return {
    name: signal.name,
    wave: wave.join(""),
    ...(data.length === 0 ? {} : { data }),
  };
}

export function convertFstToJwave(
  document: FstDocument,
  options: FstToJwaveOptions = {},
): FstToJwaveResult {
  const requested = options.maxSteps ?? DEFAULT_MAX_STEPS;
  const maxSteps = Number.isFinite(requested)
    ? Math.max(1, Math.trunc(requested))
    : DEFAULT_MAX_STEPS;
  const allTimes = document.times();
  const times = allTimes.slice(0, maxSteps);
  const truncated = allTimes.length > times.length || document.truncated;
  const allSignals = document.signals();
  const signals = options.maxSignals === undefined ? allSignals : allSignals.slice(0, options.maxSignals);
  return {
    document: {
      ...(options.title === undefined ? {} : { head: { text: options.title } }),
      signal: signals.map((signal) => lane(document, signal, times)),
      config: { hscale: 1 },
    },
    steps: times.length,
    truncated: truncated || signals.length < allSignals.length,
    signalCount: signals.length,
  };
}
