import {
  errorDiagnostic,
  infoDiagnostic,
  warningDiagnostic,
} from "./diagnostics";
import { collectWaveNodes } from "./Flatten";
import {
  byteLength,
  parseStrictJson,
  resolveJwaveLimits,
  scanJsonStructure,
  strictJsonDiagnostic,
  suggestJwaveCorrections,
} from "./jsonText";
import { pointerJoin } from "./pointers";
import type {
  AssignWaveDocument,
  JsonObject,
  JsonValue,
  JwaveCorrectedParseResult,
  JwaveDiagnostic,
  JwaveLimits,
  JwaveParseOptions,
  JwaveParseResult,
  RegWaveDocument,
  SvaExtensionMetadata,
  TimingWaveDocument,
  WaveAssignment,
  WaveConfig,
  WaveDocument,
  WaveEdge,
  WaveEdgeSegment,
  WaveGapRow,
  WaveLane,
  WavePattern,
  WaveRegisterField,
  WaveSignalEntry,
  WaveSignalGroup,
  WaveText,
  WaveTextBlock,
} from "./types";

const WAVE_CHARACTERS = new Set(Array.from("pPnNhHlL01xzud=2-9.|<>"));
const EDGE_SHAPES = [
  "<-|->", "-|->", "<-|>", "|->", "-|-", "<~>", "-~>", "~->", "<->", "-|>",
  "|=>", "->", "-~", "~-", "~>", "-|", "|-", "=>", "-", "~", "+", "/",
] as const;
const SKINS = new Set([
  "default",
  "narrow",
  "narrower",
  "narrowerer",
  "lowkey",
  "dark",
]);
const SVA_EXTENSION_KEYS = [
  "clock",
  "reset",
  "condition",
  "conditions",
  "properties",
  "custom_properties",
  "extended_config",
] as const;

interface ParserContext {
  readonly text: string;
  readonly limits: JwaveLimits;
  readonly diagnostics: JwaveDiagnostic[];
  jsonNodes: number;
  signalEntries: number;
  diagnosticLimitReported: boolean;
  jsonNodeLimitReported: boolean;
  signalLimitReported: boolean;
}

interface EdgeParseResult {
  readonly segments?: readonly WaveEdgeSegment[];
  readonly label?: string;
}

export function parseJwave(
  text: string,
  options: JwaveParseOptions = {},
): JwaveParseResult {
  const limits = resolveJwaveLimits(options);
  if (typeof text !== "string") {
    return {
      ok: false,
      diagnostics: [errorDiagnostic(
        "json-syntax",
        "",
        "JWave source must be a string containing standard JSON.",
      )],
    };
  }
  if (byteLength(text) > limits.maxBytes) {
    return {
      ok: false,
      diagnostics: [errorDiagnostic(
        "document-too-large",
        "",
        `JWave source exceeds the ${String(limits.maxBytes)}-byte limit.`,
      )],
    };
  }
  const scan = scanJsonStructure(text);
  if (scan.depth > limits.maxJsonDepth) {
    return {
      ok: false,
      diagnostics: [errorDiagnostic(
        "depth-limit",
        "",
        `JSON nesting depth ${String(scan.depth)} exceeds the limit of ${String(limits.maxJsonDepth)}.`,
      )],
    };
  }
  const parsed = parseStrictJson(text);
  if (parsed.error) {
    return {
      ok: false,
      diagnostics: [strictJsonDiagnostic(text, parsed.error)],
    };
  }

  const context: ParserContext = {
    text,
    limits,
    diagnostics: [],
    jsonNodes: 0,
    signalEntries: 0,
    diagnosticLimitReported: false,
    jsonNodeLimitReported: false,
    signalLimitReported: false,
  };
  const root = convertJsonValue(parsed.result, "", context, 0);
  if (!isJsonObject(root)) {
    addDiagnostic(context, errorDiagnostic(
      "root-type",
      "",
      "The WaveJSON root must be a JSON object.",
    ));
    return { ok: false, diagnostics: context.diagnostics };
  }
  if (Object.keys(root).length > limits.maxRootProperties) {
    addDiagnostic(context, errorDiagnostic(
      "node-limit",
      "",
      `The root has more than ${String(limits.maxRootProperties)} properties.`,
    ));
  }

  const roots = (["signal", "assign", "reg"] as const)
    .filter((key) => Object.hasOwn(root, key));
  if (roots.length === 0) {
    addDiagnostic(context, errorDiagnostic(
      "root-missing",
      "",
      'WaveJSON requires a paint root property: "signal", "assign", or "reg".',
    ));
    return { ok: false, diagnostics: context.diagnostics };
  }
  if (roots.length > 1) {
    addDiagnostic(context, warningDiagnostic(
      "multiple-roots",
      "",
      `Multiple WaveJSON roots are present; WaveDrom selects ${roots[0]} first and other root keys are ignored for rendering.`,
    ));
  }

  let document: WaveDocument;
  if (roots[0] === "signal") {
    document = parseTimingDocument(root, context);
  } else if (roots[0] === "assign") {
    document = parseAssignDocument(root, context);
  } else {
    document = parseRegisterDocument(root, context);
  }
  if (document.kind === "timing") {
    validateTimingSemantics(document, context);
  }

  if (hasErrors(context.diagnostics)) {
    return { ok: false, diagnostics: context.diagnostics };
  }
  return {
    ok: true,
    document,
    diagnostics: context.diagnostics,
  };
}

export function parseJwaveWithCorrections(
  text: string,
  options: JwaveParseOptions = {},
): JwaveCorrectedParseResult {
  const correction = suggestJwaveCorrections(text);
  const result = parseJwave(correction.correctedText, options);
  return {
    correction,
    result: {
      ...result,
      diagnostics: [...correction.diagnostics, ...result.diagnostics],
    },
  };
}

function parseTimingDocument(
  root: JsonObject,
  context: ParserContext,
): TimingWaveDocument {
  const config = parseConfig(root.config, "/config", "timing", context);
  const signalRaw = root.signal;
  const signal: WaveSignalEntry[] = [];
  if (!Array.isArray(signalRaw)) {
    addDiagnostic(context, errorDiagnostic(
      "invalid-type",
      "/signal",
      '"signal" must be a JSON array.',
    ));
  } else {
    signal.push(...parseSignalEntries(signalRaw, "/signal", 0, context));
  }
  const edge = parseEdges(root.edge, "/edge", context);
  const gaps = parseGaps(root.gaps, "/gaps", context);
  const head = parseTextBlock(root.head, "/head", "head", context);
  const foot = parseTextBlock(root.foot, "/foot", "foot", context);
  const knownRootKeys = new Set([
    "signal",
    "edge",
    "gaps",
    "head",
    "foot",
    "config",
    "$schema",
    ...SVA_EXTENSION_KEYS,
  ]);
  return {
    kind: "timing",
    rootKey: "signal",
    pointer: "",
    schemaUri: parseSchemaUri(root.$schema, context),
    config,
    sva: parseSvaExtensions(root),
    extra: extraProperties(root, knownRootKeys),
    signal,
    edge,
    gaps,
    head,
    foot,
  };
}

function parseAssignDocument(
  root: JsonObject,
  context: ParserContext,
): AssignWaveDocument {
  const raw = root.assign;
  const assignments: WaveAssignment[] = [];
  if (!Array.isArray(raw)) {
    addDiagnostic(context, errorDiagnostic(
      "invalid-type",
      "/assign",
      '"assign" must be a JSON array.',
    ));
  } else {
    if (raw.length > context.limits.maxSignalEntries) {
      addDiagnostic(context, errorDiagnostic(
        "signal-limit",
        "/assign",
        `Assign entries exceed the limit of ${String(context.limits.maxSignalEntries)}.`,
      ));
    }
    for (const [index, row] of raw
      .slice(0, context.limits.maxSignalEntries)
      .entries()) {
      if (!Array.isArray(row) || row.length < 2 || typeof row[0] !== "string") {
        addDiagnostic(context, errorDiagnostic(
          "invalid-assign",
          pointerJoin("/assign", index),
          "An assign entry must be an array with a string output name and an expression.",
        ));
        continue;
      }
      assignments.push({
        pointer: pointerJoin("/assign", index),
        target: row[0],
        expression: row[1],
        row,
      });
    }
  }
  const knownRootKeys = new Set([
    "assign",
    "config",
    "$schema",
    ...SVA_EXTENSION_KEYS,
  ]);
  return {
    kind: "assign",
    rootKey: "assign",
    pointer: "",
    schemaUri: parseSchemaUri(root.$schema, context),
    config: parseConfig(root.config, "/config", "assign", context),
    sva: parseSvaExtensions(root),
    extra: extraProperties(root, knownRootKeys),
    assign: assignments,
  };
}

function parseRegisterDocument(
  root: JsonObject,
  context: ParserContext,
): RegWaveDocument {
  const raw = root.reg;
  const fields: WaveRegisterField[] = [];
  if (!Array.isArray(raw)) {
    addDiagnostic(context, errorDiagnostic(
      "invalid-type",
      "/reg",
      '"reg" must be a JSON array.',
    ));
  } else {
    if (raw.length > context.limits.maxSignalEntries) {
      addDiagnostic(context, errorDiagnostic(
        "signal-limit",
        "/reg",
        `Register fields exceed the limit of ${String(context.limits.maxSignalEntries)}.`,
      ));
    }
    for (const [index, item] of raw
      .slice(0, context.limits.maxSignalEntries)
      .entries()) {
      const pointer = pointerJoin("/reg", index);
      if (!isJsonObject(item)) {
        addDiagnostic(context, errorDiagnostic(
          "invalid-reg",
          pointer,
          "A register field must be a JSON object.",
        ));
        continue;
      }
      const bits = item.bits;
      if (
        typeof bits !== "number"
        || !Number.isSafeInteger(bits)
        || bits < 1
      ) {
        addDiagnostic(context, errorDiagnostic(
          "invalid-reg",
          pointerJoin(pointer, "bits"),
          'Register field "bits" must be an integer greater than or equal to 1.',
        ));
      }
      const name = item.name === undefined
        ? undefined
        : parseWaveText(item.name, pointerJoin(pointer, "name"), "register name", context);
      const attr = parseRegisterAttribute(
        item.attr,
        pointerJoin(pointer, "attr"),
        context,
      );
      const type = item.type;
      if (type !== undefined && typeof type !== "number") {
        addDiagnostic(context, errorDiagnostic(
          "invalid-reg",
          pointerJoin(pointer, "type"),
          'Register field "type" must be a number.',
        ));
      }
      const rotate = item.rotate;
      if (
        rotate !== undefined
        && (typeof rotate !== "number" || !Number.isFinite(rotate))
      ) {
        addDiagnostic(context, errorDiagnostic(
          "invalid-reg",
          pointerJoin(pointer, "rotate"),
          'Register field "rotate" must be a finite number.',
        ));
      }
      const rect = item.rect;
      if (rect !== undefined && !isJsonObject(rect)) {
        addDiagnostic(context, errorDiagnostic(
          "invalid-reg",
          pointerJoin(pointer, "rect"),
          'Register field "rect" must be a JSON object.',
        ));
      }
      fields.push({
        bits: typeof bits === "number" && Number.isSafeInteger(bits) ? bits : 0,
        name,
        attr,
        type: typeof type === "number" ? type : undefined,
        rotate: typeof rotate === "number" ? rotate : undefined,
        rect: isJsonObject(rect) ? rect : undefined,
        extra: extraProperties(
          item,
          new Set(["bits", "name", "attr", "type", "rotate", "rect"]),
        ),
      });
    }
  }
  const knownRootKeys = new Set([
    "reg",
    "config",
    "$schema",
    ...SVA_EXTENSION_KEYS,
  ]);
  return {
    kind: "reg",
    rootKey: "reg",
    pointer: "",
    schemaUri: parseSchemaUri(root.$schema, context),
    config: parseConfig(root.config, "/config", "reg", context),
    sva: parseSvaExtensions(root),
    extra: extraProperties(root, knownRootKeys),
    reg: fields,
  };
}

function parseSignalEntries(
  entries: readonly JsonValue[],
  pointer: string,
  groupDepth: number,
  context: ParserContext,
): readonly WaveSignalEntry[] {
  if (groupDepth > context.limits.maxSignalDepth) {
    addDiagnostic(context, errorDiagnostic(
      "group-depth",
      pointer,
      `Signal group nesting exceeds the limit of ${String(context.limits.maxSignalDepth)}.`,
    ));
    return [];
  }
  const result: WaveSignalEntry[] = [];
  for (const [index, entry] of entries.entries()) {
    const entryPointer = pointerJoin(pointer, index);
    if (!reserveSignalEntry(context, pointer)) break;
    if (Array.isArray(entry)) {
      const group = parseGroup(entry, entryPointer, groupDepth, context);
      if (group) result.push(group);
    } else if (isJsonObject(entry)) {
      result.push(parseLane(entry, entryPointer, context));
    } else {
      addDiagnostic(context, errorDiagnostic(
        "invalid-type",
        entryPointer,
        "A signal entry must be an object (lane/gap) or an array (nested group).",
      ));
    }
  }
  return result;
}

function parseGroup(
  value: readonly JsonValue[],
  pointer: string,
  groupDepth: number,
  context: ParserContext,
): WaveSignalGroup | undefined {
  if (groupDepth > context.limits.maxSignalDepth) {
    addDiagnostic(context, errorDiagnostic(
      "group-depth",
      pointer,
      `Signal group nesting exceeds the limit of ${String(context.limits.maxSignalDepth)}.`,
    ));
    return undefined;
  }
  if (value.length === 0) {
    addDiagnostic(context, errorDiagnostic(
      "invalid-group",
      pointer,
      "A signal group array requires a leading label.",
    ));
    return undefined;
  }
  const label = parseWaveText(
    value[0],
    pointerJoin(pointer, 0),
    "signal group label",
    context,
  );
  if (label === undefined) return undefined;
  const items: WaveSignalEntry[] = [];
  for (const [offset, item] of value.slice(1).entries()) {
    const itemPointer = pointerJoin(pointer, offset + 1);
    if (Array.isArray(item)) {
      if (!reserveSignalEntry(context, pointer)) break;
      const nested = parseGroup(item, itemPointer, groupDepth + 1, context);
      if (nested) items.push(nested);
    } else if (isJsonObject(item)) {
      if (!reserveSignalEntry(context, pointer)) break;
      items.push(parseLane(item, itemPointer, context));
    } else {
      addDiagnostic(context, warningDiagnostic(
        "invalid-group",
        itemPointer,
        "WaveDrom ignores non-object, non-array values after a signal group label.",
      ));
    }
  }
  return {
    kind: "group",
    pointer,
    label,
    items,
  };
}

function parseLane(
  raw: JsonObject,
  pointer: string,
  context: ParserContext,
): WaveLane | WaveGapRow {
  if (Object.keys(raw).length === 0) {
    return { kind: "gap", pointer };
  }
  const name = raw.name === undefined
    ? undefined
    : parseWaveText(
      raw.name,
      pointerJoin(pointer, "name"),
      "signal name",
      context,
    );
  const wave = raw.wave === undefined
    ? undefined
    : parseWavePattern(
      raw.wave,
      pointerJoin(pointer, "wave"),
      context,
    );
  const data = parseLaneData(raw.data, pointerJoin(pointer, "data"), context);
  const node = parseStringProperty(
    raw.node,
    pointerJoin(pointer, "node"),
    "node",
    context,
  );
  const period = parseNumberProperty(
    raw.period,
    pointerJoin(pointer, "period"),
    context,
    (value) => value > 0 && value <= context.limits.maxPeriod,
    `Period must be a finite number greater than 0 and no more than ${String(context.limits.maxPeriod)}.`,
    "invalid-period",
  );
  const phase = parseNumberProperty(
    raw.phase,
    pointerJoin(pointer, "phase"),
    context,
    (value) => Math.abs(value) <= context.limits.maxAbsPhase,
    `Phase must be finite and within +/-${String(context.limits.maxAbsPhase)}.`,
    "invalid-phase",
  );
  const over = parseStringProperty(
    raw.over,
    pointerJoin(pointer, "over"),
    "over",
    context,
  );
  const under = parseStringProperty(
    raw.under,
    pointerJoin(pointer, "under"),
    "under",
    context,
  );
  if (name !== undefined && wave === undefined && node === undefined) {
    addDiagnostic(context, warningDiagnostic(
      "invalid-type",
      pointer,
      `Signal ${String(name)} has no wave or node pattern.`,
    ));
  }
  if (node !== undefined) {
    const characters = Array.from(node);
    if (characters.length > context.limits.maxWaveLength) {
      addDiagnostic(context, errorDiagnostic(
        "node-limit",
        pointerJoin(pointer, "node"),
        `Node pattern exceeds the ${String(context.limits.maxWaveLength)}-character limit.`,
      ));
    }
    for (const [index, character] of characters.entries()) {
      if (character === ".") continue;
      if (/\s/u.test(character)) {
        addDiagnostic(context, errorDiagnostic(
          "invalid-node",
          pointerJoin(pointer, "node"),
          `Node pattern character ${String(index)} is whitespace and cannot be referenced by an edge.`,
        ));
      }
    }
  }
  for (const [property, value] of [
    ["over", over],
    ["under", under],
  ] as const) {
    if (value !== undefined
      && Array.from(value).length > context.limits.maxWaveLength) {
      addDiagnostic(context, errorDiagnostic(
        "invalid-wave",
        pointerJoin(pointer, property),
        `${property} pattern exceeds the ${String(context.limits.maxWaveLength)}-character limit.`,
      ));
    }
  }
  return {
    kind: "lane",
    pointer,
    name,
    wave,
    data,
    node,
    period,
    phase,
    over,
    under,
    extra: extraProperties(
      raw,
      new Set([
        "name",
        "wave",
        "data",
        "node",
        "period",
        "phase",
        "over",
        "under",
      ]),
    ),
  };
}

function parseWavePattern(
  raw: JsonValue,
  pointer: string,
  context: ParserContext,
): WavePattern | undefined {
  if (typeof raw === "string") {
    const characters = Array.from(raw);
    if (characters.length > context.limits.maxWaveLength) {
      addDiagnostic(context, errorDiagnostic(
        "invalid-wave",
        pointer,
        `Wave pattern exceeds the ${String(context.limits.maxWaveLength)}-character limit.`,
      ));
      return raw;
    }
    const invalid = characters.findIndex((character) =>
      !WAVE_CHARACTERS.has(character));
    if (invalid >= 0) {
      addDiagnostic(context, errorDiagnostic(
        "invalid-wave",
        pointer,
        `Wave character ${JSON.stringify(characters[invalid])} at index ${String(invalid)} is not supported.`,
      ));
    }
    let subCycles = 0;
    for (const [index, character] of characters.entries()) {
      if (character === "<") subCycles += 1;
      else if (character === ">") {
        subCycles -= 1;
        if (subCycles < 0) {
          addDiagnostic(context, errorDiagnostic(
            "invalid-wave",
            pointer,
            `Wave sub-cycle closes without an opening "<" at index ${String(index)}.`,
          ));
          break;
        }
      }
    }
    if (subCycles > 0) {
      addDiagnostic(context, errorDiagnostic(
        "invalid-wave",
        pointer,
        'Wave pattern contains an unclosed "<" sub-cycle group.',
      ));
    }
    if (raw.length === 0) {
      addDiagnostic(context, errorDiagnostic(
        "invalid-wave",
        pointer,
        "A present wave property must not be an empty string.",
      ));
    } else if (raw.startsWith(".") || raw.startsWith("|")) {
      addDiagnostic(context, warningDiagnostic(
        "invalid-wave",
        pointer,
        "A wave that starts with a continuation has no preceding state to extend.",
      ));
    }
    return raw;
  }
  if (Array.isArray(raw)) {
    if (raw.length !== 2 || raw[0] !== "pw" || !isJsonObject(raw[1])) {
      addDiagnostic(context, errorDiagnostic(
        "invalid-wave",
        pointer,
        'Analog wave arrays must have the form ["pw", {"d": path}].',
      ));
      return undefined;
    }
    const path = raw[1].d;
    if (typeof path !== "string" && !Array.isArray(path)) {
      addDiagnostic(context, errorDiagnostic(
        "invalid-wave",
        pointerJoin(pointer, 1),
        'Analog wave path "d" must be a string or array.',
      ));
      return undefined;
    }
    return {
      kind: "pw",
      path,
      attributes: raw[1],
      pointer: pointerJoin(pointer, 1),
    };
  }
  addDiagnostic(context, errorDiagnostic(
    "invalid-wave",
    pointer,
    "Wave must be a string or a supported analog wave array.",
  ));
  return undefined;
}

function parseLaneData(
  raw: JsonValue | undefined,
  pointer: string,
  context: ParserContext,
): readonly WaveText[] | undefined {
  if (raw === undefined) return undefined;
  let values: readonly JsonValue[];
  if (typeof raw === "string") {
    if (Array.from(raw).length > context.limits.maxWaveLength) {
      addDiagnostic(context, errorDiagnostic(
        "node-limit",
        pointer,
        `Lane data string exceeds the ${String(context.limits.maxWaveLength)}-character limit.`,
      ));
    }
    values = raw.trim() ? raw.trim().split(/\s+/u) : [];
  } else if (Array.isArray(raw)) {
    values = raw;
  } else {
    addDiagnostic(context, errorDiagnostic(
      "invalid-type",
      pointer,
      'Lane "data" must be an array or a whitespace-separated string.',
    ));
    return undefined;
  }
  if (values.length > context.limits.maxDataEntries) {
    addDiagnostic(context, errorDiagnostic(
      "node-limit",
      pointer,
      `Lane data exceeds the ${String(context.limits.maxDataEntries)}-entry limit.`,
    ));
    values = values.slice(0, context.limits.maxDataEntries);
  }
  const result: WaveText[] = [];
  for (const [index, value] of values.entries()) {
    const text = parseWaveText(
      value,
      pointerJoin(pointer, index),
      "data label",
      context,
    );
    if (text !== undefined) result.push(text);
  }
  return result;
}

function parseEdges(
  raw: JsonValue | undefined,
  pointer: string,
  context: ParserContext,
): readonly WaveEdge[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    addDiagnostic(context, errorDiagnostic(
      "invalid-type",
      pointer,
      '"edge" must be an array of strings.',
    ));
    return [];
  }
  if (raw.length > context.limits.maxEdges) {
    addDiagnostic(context, errorDiagnostic(
      "edge-limit",
      pointer,
      `Edge count exceeds the limit of ${String(context.limits.maxEdges)}.`,
    ));
  }
  const result: WaveEdge[] = [];
  for (const [index, value] of raw.slice(0, context.limits.maxEdges).entries()) {
    const edgePointer = pointerJoin(pointer, index);
    if (typeof value !== "string") {
      addDiagnostic(context, errorDiagnostic(
        "invalid-edge",
        edgePointer,
        "Each edge must be a string.",
      ));
      continue;
    }
    if (value.length > context.limits.maxEdgeLength) {
      addDiagnostic(context, errorDiagnostic(
        "invalid-edge",
        edgePointer,
        `Edge exceeds the ${String(context.limits.maxEdgeLength)}-character limit.`,
      ));
      continue;
    }
    const parsed = parseEdge(value, edgePointer, context);
    if (!parsed.segments) continue;
    result.push({
      raw: value,
      label: parsed.label,
      segments: parsed.segments,
      pointer: edgePointer,
    });
  }
  return result;
}

function parseGaps(
  raw: JsonValue | undefined,
  pointer: string,
  context: ParserContext,
): string | undefined {
  const value = parseStringProperty(raw, pointer, "gaps", context);
  if (value === undefined) return undefined;
  if (Array.from(value).length > context.limits.maxWaveLength) {
    addDiagnostic(context, errorDiagnostic(
      "invalid-wave",
      pointer,
      `Gaps pattern exceeds the ${String(context.limits.maxWaveLength)}-character limit.`,
    ));
  }
  const allowed = new Set([
    ".",
    "0",
    "1",
    "|",
    "2",
    "3",
    "[",
    "]",
    "(",
    ")",
    ")(",
    "((",
    "))",
    "s",
  ]);
  for (const token of value.trim().split(/\s+/u).filter(Boolean)) {
    if (!allowed.has(token)) {
      addDiagnostic(context, errorDiagnostic(
        "invalid-wave",
        pointer,
        `Gaps token ${JSON.stringify(token)} is not supported by WaveDrom.`,
      ));
    }
  }
  return value;
}

function parseEdge(
  raw: string,
  pointer: string,
  context: ParserContext,
): EdgeParseResult {
  const trimmed = raw.trim();
  const firstSpace = trimmed.search(/\s/u);
  const pattern = firstSpace < 0 ? trimmed : trimmed.slice(0, firstSpace);
  const label = firstSpace < 0 ? undefined : trimmed.slice(firstSpace).trim() || undefined;
  const characters = Array.from(pattern);
  if (characters.length < 3) {
    addDiagnostic(context, errorDiagnostic(
      "invalid-edge",
      pointer,
      "An edge requires a source node, shape, and target node.",
    ));
    return {};
  }
  const segments: WaveEdgeSegment[] = [];
  let cursor = 0;
  let from = characters[cursor];
  cursor += 1;
  while (cursor < characters.length) {
    const remainder = characters.slice(cursor).join("");
    const shape = EDGE_SHAPES.find((candidate) => remainder.startsWith(candidate));
    if (!shape) {
      addDiagnostic(context, errorDiagnostic(
        "invalid-edge",
        pointer,
        `Edge has an unsupported shape near ${JSON.stringify(remainder)}.`,
      ));
      return { label };
    }
    cursor += Array.from(shape).length;
    const to = characters[cursor];
    if (!to) {
      addDiagnostic(context, errorDiagnostic(
        "invalid-edge",
        pointer,
        `Edge shape ${shape} has no target node.`,
      ));
      return { label };
    }
    segments.push({
      from,
      to,
      shape,
      pointer: pointerJoin(pointer, `segment-${String(segments.length)}`),
    });
    from = to;
    cursor += 1;
  }
  return { segments, label };
}

function validateTimingSemantics(
  document: TimingWaveDocument,
  context: ParserContext,
): void {
  const nodes = new Map<string, string>();
  for (const node of collectWaveNodes(document)) {
    const previous = nodes.get(node.name);
    if (previous) {
      addDiagnostic(context, errorDiagnostic(
        "duplicate-node",
        node.pointer,
        `Node ${node.name} is defined more than once (first at ${previous}).`,
      ));
    } else {
      nodes.set(node.name, node.pointer);
    }
  }
  for (const edge of document.edge) {
    for (const segment of edge.segments) {
      for (const endpoint of [segment.from, segment.to]) {
        if (!nodes.has(endpoint)) {
          addDiagnostic(context, errorDiagnostic(
            "missing-node-reference",
            edge.pointer,
            `Edge ${JSON.stringify(edge.raw)} references undefined node ${endpoint}.`,
          ));
        }
      }
    }
  }
}

function parseConfig(
  raw: JsonValue | undefined,
  pointer: string,
  kind: "timing" | "assign" | "reg",
  context: ParserContext,
): WaveConfig | undefined {
  if (raw === undefined) return undefined;
  if (!isJsonObject(raw)) {
    addDiagnostic(context, errorDiagnostic(
      "invalid-type",
      pointer,
      '"config" must be a JSON object.',
    ));
    return undefined;
  }
  if (kind === "timing") {
    validateOptionalNumber(
      raw.hscale,
      pointerJoin(pointer, "hscale"),
      (value) => value >= 1 && value <= 100,
      "config.hscale must be a finite number from 1 to 100.",
      context,
    );
    validateOptionalNumber(
      raw.arcFontSize,
      pointerJoin(pointer, "arcFontSize"),
      (value) => value > 0,
      "config.arcFontSize must be a positive finite number.",
      context,
    );
    if (raw.skin !== undefined && typeof raw.skin !== "string") {
      addDiagnostic(context, errorDiagnostic(
        "invalid-config",
        pointerJoin(pointer, "skin"),
        "config.skin must be a string.",
      ));
    } else if (typeof raw.skin === "string" && !SKINS.has(raw.skin)) {
      addDiagnostic(context, warningDiagnostic(
        "invalid-config",
        pointerJoin(pointer, "skin"),
        `Unknown skin ${JSON.stringify(raw.skin)} falls back to the renderer's default.`,
      ));
    }
    if (raw.marks !== undefined && typeof raw.marks !== "boolean") {
      addDiagnostic(context, errorDiagnostic(
        "invalid-config",
        pointerJoin(pointer, "marks"),
        "config.marks must be boolean.",
      ));
    }
    if (raw.hbounds !== undefined) {
      if (
        !Array.isArray(raw.hbounds)
        || raw.hbounds.length !== 2
        || typeof raw.hbounds[0] !== "number"
        || typeof raw.hbounds[1] !== "number"
        || !Number.isFinite(raw.hbounds[0])
        || !Number.isFinite(raw.hbounds[1])
        || raw.hbounds[0] >= raw.hbounds[1]
      ) {
        addDiagnostic(context, errorDiagnostic(
          "invalid-config",
          pointerJoin(pointer, "hbounds"),
          "config.hbounds must be [start, end] with finite start < end.",
        ));
      }
    }
  } else if (kind === "reg") {
    validateOptionalNumber(
      raw.hspace,
      pointerJoin(pointer, "hspace"),
      (value) => value >= 40,
      "config.hspace must be a finite number greater than or equal to 40.",
      context,
    );
    validateOptionalNumber(
      raw.fontsize,
      pointerJoin(pointer, "fontsize"),
      (value) => Number.isInteger(value) && value >= 6,
      "config.fontsize must be an integer greater than or equal to 6.",
      context,
    );
  } else {
    validateOptionalNumber(
      raw.fontWidth,
      pointerJoin(pointer, "fontWidth"),
      (value) => value > 0,
      "config.fontWidth must be a positive finite number.",
      context,
    );
    validateOptionalNumber(
      raw.treeSpacing,
      pointerJoin(pointer, "treeSpacing"),
      (value) => value >= 0,
      "config.treeSpacing must be a non-negative finite number.",
      context,
    );
  }
  return raw;
}

function parseTextBlock(
  raw: JsonValue | undefined,
  pointer: string,
  property: "head" | "foot",
  context: ParserContext,
): WaveTextBlock | undefined {
  if (raw === undefined) return undefined;
  if (!isJsonObject(raw)) {
    addDiagnostic(context, errorDiagnostic(
      "invalid-type",
      pointer,
      `"${property}" must be a JSON object.`,
    ));
    return undefined;
  }
  if (raw.text !== undefined) {
    parseWaveText(
      raw.text,
      pointerJoin(pointer, "text"),
      `${property} text`,
      context,
    );
  }
  for (const key of ["tick", "tock"] as const) {
    const value = raw[key];
    if (
      value !== undefined
      && typeof value !== "string"
      && (typeof value !== "number" || !Number.isFinite(value))
    ) {
      addDiagnostic(context, errorDiagnostic(
        "invalid-head-foot",
        pointerJoin(pointer, key),
        `${property}.${key} must be a finite number or string.`,
      ));
    }
  }
  if (raw.every !== undefined) {
    if (
      typeof raw.every !== "number"
      || !Number.isSafeInteger(raw.every)
      || raw.every < 1
    ) {
      addDiagnostic(context, errorDiagnostic(
        "invalid-head-foot",
        pointerJoin(pointer, "every"),
        `${property}.every must be a positive integer.`,
      ));
    }
  }
  return raw;
}

function parseWaveText(
  raw: JsonValue,
  pointer: string,
  description: string,
  context: ParserContext,
): WaveText | undefined {
  if (
    typeof raw === "string"
    || (typeof raw === "number" && Number.isFinite(raw))
  ) {
    return raw;
  }
  if (
    Array.isArray(raw)
    && raw.length > 0
    && typeof raw[0] === "string"
  ) {
    return raw;
  }
  addDiagnostic(context, errorDiagnostic(
    "invalid-type",
    pointer,
    `${description} must be a string, finite number, or JSONML text array.`,
  ));
  return undefined;
}

function parseRegisterAttribute(
  raw: JsonValue | undefined,
  pointer: string,
  context: ParserContext,
): WaveText | readonly (WaveText | null)[] | undefined {
  if (raw === undefined) return undefined;
  if (Array.isArray(raw)) {
    const rows: (WaveText | null)[] = [];
    for (const [index, row] of raw.entries()) {
      if (row === null) {
        rows.push(null);
        continue;
      }
      const text = parseWaveText(
        row,
        pointerJoin(pointer, index),
        "register attribute row",
        context,
      );
      if (text !== undefined) rows.push(text);
    }
    return rows;
  }
  return parseWaveText(raw, pointer, "register attribute", context);
}

function parseNumberProperty(
  raw: JsonValue | undefined,
  pointer: string,
  context: ParserContext,
  predicate: (value: number) => boolean,
  message: string,
  code: "invalid-period" | "invalid-phase",
): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "number" || !Number.isFinite(raw) || !predicate(raw)) {
    addDiagnostic(context, errorDiagnostic(code, pointer, message));
    return undefined;
  }
  return Object.is(raw, -0) ? 0 : raw;
}

function parseStringProperty(
  raw: JsonValue | undefined,
  pointer: string,
  property: string,
  context: ParserContext,
): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") {
    addDiagnostic(context, errorDiagnostic(
      "invalid-type",
      pointer,
      `"${property}" must be a string.`,
    ));
    return undefined;
  }
  return raw;
}

function validateOptionalNumber(
  raw: JsonValue | undefined,
  pointer: string,
  predicate: (value: number) => boolean,
  message: string,
  context: ParserContext,
): void {
  if (raw === undefined) return;
  if (typeof raw !== "number" || !Number.isFinite(raw) || !predicate(raw)) {
    addDiagnostic(context, errorDiagnostic("invalid-config", pointer, message));
  }
}

function parseSchemaUri(
  raw: JsonValue | undefined,
  context: ParserContext,
): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") {
    addDiagnostic(context, warningDiagnostic(
      "invalid-type",
      "/$schema",
      '"$schema" should be a string and is otherwise ignored.',
    ));
    return undefined;
  }
  return raw;
}

function parseSvaExtensions(root: JsonObject): SvaExtensionMetadata {
  return {
    clock: root.clock,
    reset: root.reset,
    condition: root.condition,
    conditions: root.conditions,
    properties: root.properties,
    custom_properties: root.custom_properties,
    extended_config: root.extended_config,
  };
}

function convertJsonValue(
  raw: unknown,
  pointer: string,
  context: ParserContext,
  depth: number,
): JsonValue | undefined {
  if (depth > context.limits.maxJsonDepth) {
    addDiagnostic(context, errorDiagnostic(
      "depth-limit",
      pointer,
      `JSON value exceeds the nesting limit of ${String(context.limits.maxJsonDepth)}.`,
    ));
    return undefined;
  }
  context.jsonNodes += 1;
  if (context.jsonNodes > context.limits.maxJsonNodes) {
    if (!context.jsonNodeLimitReported) {
      context.jsonNodeLimitReported = true;
      addDiagnostic(context, errorDiagnostic(
        "node-limit",
        pointer,
        `JSON node count exceeds the limit of ${String(context.limits.maxJsonNodes)}.`,
      ));
    }
    return undefined;
  }
  if (
    raw === null
    || typeof raw === "string"
    || typeof raw === "boolean"
  ) {
    return raw;
  }
  if (typeof raw === "number") {
    if (Number.isFinite(raw)) {
      return Object.is(raw, -0) ? 0 : raw;
    }
    addDiagnostic(context, errorDiagnostic(
      "invalid-type",
      pointer,
      "JSON number must be finite.",
    ));
    return undefined;
  }
  if (Array.isArray(raw)) {
    const values: JsonValue[] = [];
    for (const [index, value] of raw.entries()) {
      const converted = convertJsonValue(
        value,
        pointerJoin(pointer, index),
        context,
        depth + 1,
      );
      if (converted !== undefined) values.push(converted);
    }
    return values;
  }
  if (raw && typeof raw === "object") {
    const entries: [string, JsonValue][] = [];
    for (const [key, value] of Object.entries(raw)) {
      const converted = convertJsonValue(
        value,
        pointerJoin(pointer, key),
        context,
        depth + 1,
      );
      if (converted !== undefined) entries.push([key, converted]);
    }
    return Object.fromEntries(entries);
  }
  addDiagnostic(context, errorDiagnostic(
    "invalid-type",
    pointer,
    "The parsed value is not representable as JSON.",
  ));
  return undefined;
}

function isJsonObject(value: JsonValue | undefined): value is JsonObject {
  return value !== null
    && typeof value === "object"
    && !Array.isArray(value);
}

function extraProperties(
  source: JsonObject,
  known: ReadonlySet<string>,
): JsonObject {
  return Object.fromEntries(
    Object.entries(source).filter(([key]) => !known.has(key)),
  );
}

function hasErrors(diagnostics: readonly JwaveDiagnostic[]): boolean {
  return diagnostics.some((item) => item.severity === "error");
}

function addDiagnostic(
  context: ParserContext,
  item: JwaveDiagnostic,
): void {
  if (context.diagnostics.length < context.limits.maxDiagnostics) {
    context.diagnostics.push(item);
    return;
  }
  if (!context.diagnosticLimitReported) {
    context.diagnosticLimitReported = true;
    context.diagnostics.push(infoDiagnostic(
      "node-limit",
      "",
      `Additional diagnostics were suppressed after the ${String(context.limits.maxDiagnostics)}-item limit.`,
    ));
  }
}

function reserveSignalEntry(
  context: ParserContext,
  pointer: string,
): boolean {
  context.signalEntries += 1;
  if (context.signalEntries <= context.limits.maxSignalEntries) return true;
  if (!context.signalLimitReported) {
    context.signalLimitReported = true;
    addDiagnostic(context, errorDiagnostic(
      "signal-limit",
      pointer,
      `Signal entries exceed the limit of ${String(context.limits.maxSignalEntries)}.`,
    ));
  }
  return false;
}
