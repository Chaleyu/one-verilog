import { canonicalPath } from "./PathUtils";
import { buildHierarchy } from "./StaticProjectIndex";
import type { ProjectSnapshot, StaticDeclaration, StaticInstance } from "./ProjectTypes";
import type { CstSourceSpan } from "./VeribleCst";

interface Position {
  line: number;
  character: number;
}
interface Range {
  start: Position;
  end: Position;
}
interface LiveInstance {
  name: string;
  target: string;
  targetRange: Range;
  range: Range;
  selection: Range;
  generated: boolean;
}
interface LiveModule {
  name: string;
  range: Range;
  selection: Range;
  instances: LiveInstance[];
}
export interface Structure {
  schema: number;
  uri: string;
  version: number;
  hasErrors: boolean;
  modules: LiveModule[];
}
export interface LiveFile {
  readonly file: string;
  readonly root: string;
  readonly dirty: boolean;
  readonly modules: readonly StaticDeclaration[];
}

/** Translate UTF-16 LSP coordinates without treating non-ASCII offsets as byte counts. */
export function liveFile(...args: Parameters<typeof convert>): LiveFile | undefined {
  try {
    return convert(...args);
  } catch {
    return undefined;
  } // An invalid external position invalidates only this projection.
}

function convert(
  root: string,
  file: string,
  language: "verilog" | "systemverilog",
  dirty: boolean,
  text: string,
  data: Structure,
): LiveFile | undefined {
  // Evaluating conditional branches requires the compilation context. Do not
  // merge mutually exclusive instances, or replace good disk data on parse errors.
  if (data.schema !== 1 || data.hasErrors || /^\s*`(?:ifdef|ifndef|elsif|include|define)\b/mu.test(text))
    return;
  const lines = text.split("\n");
  const starts: number[] = [],
    bytes: number[] = [];
  let offset = 0,
    byteOffset = 0;
  for (const line of lines) {
    starts.push(offset);
    bytes.push(byteOffset);
    offset += line.length + 1;
    byteOffset += Buffer.byteLength(line) + 1;
  }
  const point = ({ line, character: column }: Position) => {
    if (
      !Number.isInteger(line) ||
      !Number.isInteger(column) ||
      column < 0 ||
      lines[line] === undefined ||
      column > lines[line].length ||
      (lines[line].endsWith("\r") && column === lines[line].length) ||
      (column > 0 &&
        /[\uD800-\uDBFF]/u.test(lines[line][column - 1]) &&
        /[\uDC00-\uDFFF]/u.test(lines[line][column]))
    )
      throw new Error("Invalid One HDL position");
    return {
      line,
      column,
      offset: starts[line] + column,
      byteOffset: bytes[line] + Buffer.byteLength(lines[line].slice(0, column)),
    };
  };
  const span = (range: Range): CstSourceSpan => ({ start: point(range.start), end: point(range.end) });
  const checked = (range: Range, expected?: string): CstSourceSpan => {
    const result = span(range);
    if (
      result.start.offset > result.end.offset ||
      (expected !== undefined &&
        text.slice(result.start.offset, result.end.offset).trim() !== expected.trim())
    ) {
      throw new Error("Invalid structure range");
    }
    return result;
  };
  if (data.hasErrors !== false || !Array.isArray(data.modules)) return;
  for (const mod of data.modules) {
    if (typeof mod?.name !== "string" || !mod.name || !Array.isArray(mod.instances)) return;
    const bounds = checked(mod.range);
    const within = (r: Range, expected?: string) => {
      const s = checked(r, expected);
      return s.start.offset >= bounds.start.offset && s.end.offset <= bounds.end.offset;
    };
    if (!within(mod.selection, mod.name)) return;
    for (const item of mod.instances) {
      if (
        typeof item?.name !== "string" ||
        !item.name ||
        typeof item.target !== "string" ||
        !item.target ||
        typeof item.generated !== "boolean" ||
        !within(item.selection, item.name) ||
        !within(item.targetRange, item.target) ||
        !within(item.range)
      )
        return;
    }
  }
  const modules = data.modules.map((module, index): StaticDeclaration => ({
    id: JSON.stringify(["live", file, module.name, index]),
    name: module.name,
    language,
    kind: "module",
    filePath: file,
    declarationSpan: span(module.range),
    nameSpan: span(module.selection),
    parameters: [],
    ports: [],
    unresolved: [],
    instances: module.instances.map((item): StaticInstance => ({
      name: item.name,
      typeName: item.target,
      filePath: file,
      typeSpan: span(item.targetRange),
      nameSpan: span(item.selection),
      declarationSpan: span(item.range),
      origin: item.generated ? "generate" : "explicit",
      elaboration: item.generated ? "conditional" : "explicit",
      parameterBindings: [],
      connections: [],
      unresolved: [],
    })),
  }));
  return { root, file, dirty, modules };
}

/** A display-only projection. Never replace compiler inputs, rename targets or saved declarations. */
export function projectLiveTree(
  snapshot: ProjectSnapshot,
  top: string | undefined,
  buffers: Iterable<LiveFile>,
) {
  const overlays = new Map<string, LiveFile>();
  const { sources, savedModules } = lookup(snapshot);
  for (const buffer of buffers) {
    if (canonicalPath(buffer.root) !== canonicalPath(snapshot.root)) continue;
    const key = canonicalPath(buffer.file);
    if (!sources.has(key)) continue;
    if (!buffer.dirty && savedModules.has(key)) continue;
    overlays.set(key, buffer);
  }
  if (!overlays.size) return;
  const declarations = snapshot.declarations.filter(
    (d) => d.kind !== "module" || !overlays.has(canonicalPath(d.filePath)),
  );
  for (const [key, buffer] of overlays) {
    const saved = savedModules.get(key) ?? [];
    for (const module of buffer.modules) {
      const match = saved.filter((d) => d.name === module.name);
      const stable = match.length === 1 && buffer.modules.filter((m) => m.name === module.name).length === 1;
      declarations.push(stable ? { ...module, id: match[0].id } : module);
    }
  }
  return {
    declarations,
    byId: new Map(declarations.map((d) => [d.id, d])),
    nodes: buildHierarchy(declarations, top).nodes,
  };
}

const indexes = new WeakMap<
  ProjectSnapshot,
  {
    sources: Set<string>;
    savedModules: Map<string, StaticDeclaration[]>;
  }
>();

function lookup(snapshot: ProjectSnapshot) {
  const existing = indexes.get(snapshot);
  if (existing) return existing;
  const sources = new Set(snapshot.sources.map((source) => canonicalPath(source.path)));
  const savedModules = new Map<string, StaticDeclaration[]>();
  for (const d of snapshot.declarations) {
    if (d.kind !== "module") continue;
    const key = canonicalPath(d.filePath);
    const values = savedModules.get(key) ?? [];
    values.push(d);
    savedModules.set(key, values);
  }
  const result = { sources, savedModules };
  indexes.set(snapshot, result);
  return result;
}
