export type PeriodReferenceEdge = "rising" | "falling";

export interface PeriodClockTiming {
  readonly periodNs: number;
  readonly highNs: number;
  readonly lowNs: number;
  readonly risingEdgeNs: number;
  readonly fallingEdgeNs: number;
  readonly defaultReferenceEdge: PeriodReferenceEdge;
}

export function createPeriodClockTiming(
  periodNs: number,
  highNs: number,
  firstPulse: "high" | "low",
): PeriodClockTiming {
  if (
    !Number.isFinite(periodNs)
    || periodNs <= 0
    || !Number.isFinite(highNs)
    || highNs <= 0
    || highNs >= periodNs
  ) {
    throw new TypeError("Period and high time must define a positive waveform.");
  }
  if (firstPulse === "high") {
    return {
      periodNs,
      highNs,
      lowNs: periodNs - highNs,
      risingEdgeNs: 0,
      fallingEdgeNs: highNs,
      defaultReferenceEdge: "rising",
    };
  }
  const lowNs = periodNs - highNs;
  return {
    periodNs,
    highNs,
    lowNs,
    risingEdgeNs: lowNs,
    fallingEdgeNs: periodNs,
    defaultReferenceEdge: "falling",
  };
}

export function periodRelativeDelayNs(
  clock: PeriodClockTiming,
  offsetNs: number,
): number {
  if (!Number.isFinite(offsetNs)) {
    throw new TypeError("UCF OFFSET must contain a finite time.");
  }
  return clock.periodNs - offsetNs;
}
