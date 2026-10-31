import type {
  SvaNode,
  SvaProtocolSuggestion,
} from "./types";

function normalized(signal: string): string {
  return signal.toLowerCase().replaceAll("_", "");
}

function uniqueMatch(
  signals: readonly string[],
  patterns: readonly RegExp[],
): string | undefined {
  const matches = signals.filter((signal) =>
    patterns.some((pattern) => pattern.test(normalized(signal))));
  return matches.length === 1 ? matches[0] : undefined;
}

/**
 * Name-only suggestions for UI affordances. They are never converted into
 * assertions unless the caller explicitly maps a protocol template.
 */
export function analyzeProtocolSuggestions(
  nodes: readonly SvaNode[],
): readonly SvaProtocolSuggestion[] {
  const signals = [...new Set(
    nodes.map((node) => node.signal).filter((signal) => signal !== ""),
  )].sort();
  const suggestions: SvaProtocolSuggestion[] = [];
  const request = uniqueMatch(signals, [/req/u, /request/u]);
  const acknowledge = uniqueMatch(signals, [/ack/u, /acknowledge/u]);
  if (request !== undefined && acknowledge !== undefined && request !== acknowledge) {
    suggestions.push({
      kind: "request-acknowledge",
      confidence: "heuristic",
      signals: { request, acknowledge },
      message:
        "Names resemble request/acknowledge. This is a suggestion only; map an explicit latency template to generate an assertion.",
    });
  }

  const valid = uniqueMatch(signals, [/valid/u]);
  const ready = uniqueMatch(signals, [/ready/u]);
  if (valid !== undefined && ready !== undefined && valid !== ready) {
    suggestions.push({
      kind: "valid-ready",
      confidence: "heuristic",
      signals: { valid, ready },
      message:
        "Names resemble valid/ready. No handshake law was inferred; explicit protocol rules are required.",
    });
  }

  const start = uniqueMatch(signals, [/start/u]);
  const busy = uniqueMatch(signals, [/busy/u]);
  const done = uniqueMatch(signals, [/done/u]);
  if (
    start !== undefined
    && busy !== undefined
    && done !== undefined
    && new Set([start, busy, done]).size === 3
  ) {
    suggestions.push({
      kind: "start-busy-done",
      confidence: "heuristic",
      signals: { start, busy, done },
      message:
        "Names resemble a start/busy/done sequence. Sequence timing and exclusivity were not inferred.",
    });
  }

  const chipSelect = uniqueMatch(signals, [/^cs$/u, /chipselect/u, /^csn?$/u]);
  const serialClock = uniqueMatch(signals, [/sclk/u, /spiclk/u]);
  const serialData = signals.filter((signal) =>
    /mosi|miso/u.test(normalized(signal)));
  if (
    chipSelect !== undefined
    && serialClock !== undefined
    && serialData.length > 0
  ) {
    suggestions.push({
      kind: "spi",
      confidence: "heuristic",
      signals: {
        chipSelect,
        serialClock,
        ...(serialData.length === 1
          ? { data: serialData[0]! }
          : { mosi: serialData[0]!, miso: serialData[1]! }),
      },
      message:
        "Names resemble SPI. Clock polarity/phase, bit order, and transaction timing are not inferred.",
    });
  }
  return suggestions;
}
