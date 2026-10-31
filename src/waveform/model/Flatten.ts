import type {
  CollectedWaveNode,
  FlattenedWaveRow,
  WaveLane,
  WaveSignalEntry,
  TimingWaveDocument,
  WaveText,
} from "./types";

export function flattenWaveSignals(
  document: TimingWaveDocument,
): readonly FlattenedWaveRow[] {
  const result: FlattenedWaveRow[] = [];
  const visit = (
    entries: readonly WaveSignalEntry[],
    groups: readonly WaveText[],
    depth: number,
  ): void => {
    for (const entry of entries) {
      if (entry.kind === "group") {
        visit(entry.items, [...groups, entry.label], depth + 1);
      } else if (entry.kind === "gap") {
        result.push({
          kind: "gap",
          pointer: entry.pointer,
          depth,
          groups,
          gap: entry,
        });
      } else {
        result.push({
          kind: isAnchor(entry) ? "anchor" : "lane",
          pointer: entry.pointer,
          depth,
          groups,
          lane: entry,
        });
      }
    }
  };
  visit(document.signal, [], 0);
  return result;
}

export function collectWaveNodes(
  document: TimingWaveDocument,
): readonly CollectedWaveNode[] {
  const result: CollectedWaveNode[] = [];
  for (const row of flattenWaveSignals(document)) {
    const lane = row.lane;
    if (!lane?.node) continue;
    const characters = Array.from(lane.node);
    for (const [index, name] of characters.entries()) {
      if (name === ".") continue;
      result.push({
        name,
        index,
        pointer: lane.pointer,
        lane,
      });
    }
  }
  return result;
}

export function nodeMap(
  document: TimingWaveDocument,
): ReadonlyMap<string, CollectedWaveNode> {
  return new Map(collectWaveNodes(document).map((node) => [node.name, node]));
}

function isAnchor(lane: WaveLane): boolean {
  return lane.name === undefined
    && lane.wave === undefined
    && lane.data === undefined;
}
