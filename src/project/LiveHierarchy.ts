import { canonicalPath } from "./PathUtils";
import { buildHierarchy } from "./StaticProjectIndex";
import type { ProjectSnapshot, StaticDeclaration, StaticInstance } from "./ProjectTypes";
import type { CstSourceSpan } from "./VeribleCst";

interface Position { line: number; character: number }
interface Range { start: Position; end: Position }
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
export function liveFile(root: string, file: string, language: "verilog" | "systemverilog",
  dirty: boolean, text: string, data: Structure): LiveFile | undefined {
  // Evaluating conditional branches requires the compilation context. Do not
  // merge mutually exclusive instances, or replace good disk data on parse errors.
  if (data.schema !== 1 || data.hasErrors || /^\s*`(?:ifdef|ifndef|elsif|include|define)\b/mu.test(text)) return;
  const lines = text.split("\n");
  const starts: number[] = [], bytes: number[] = [];
  let offset = 0, byteOffset = 0;
  for (const line of lines) {
    starts.push(offset);
    bytes.push(byteOffset);
    offset += line.length + 1;
    byteOffset += Buffer.byteLength(line) + 1;
  }
  const point = ({ line, character: column }: Position) => {
    if (!Number.isInteger(line) || !Number.isInteger(column) || column < 0 ||
        lines[line] === undefined || column > lines[line].length) throw new Error("Invalid One HDL position");
    return { line, column, offset: starts[line] + column,
      byteOffset: bytes[line] + Buffer.byteLength(lines[line].slice(0, column)) };
  };
  const span = (range: Range): CstSourceSpan => ({ start: point(range.start), end: point(range.end) });
  const modules = data.modules.map((module, index): StaticDeclaration => ({
    id: JSON.stringify(["live", file, module.name, index]), name: module.name,
    language, kind: "module", filePath: file,
    declarationSpan: span(module.range), nameSpan: span(module.selection),
    parameters: [], ports: [], unresolved: [],
    instances: module.instances.map((item): StaticInstance => ({
      name: item.name, typeName: item.target, filePath: file, typeSpan: span(item.targetRange),
      nameSpan: span(item.selection), declarationSpan: span(item.range),
      origin: item.generated ? "generate" : "explicit",
      elaboration: item.generated ? "conditional" : "explicit",
      parameterBindings: [], connections: [], unresolved: [],
    })),
  }));
  return { root, file, dirty, modules };
}

/** A display-only projection. Never replace compiler inputs, rename targets or saved declarations. */
export function projectLiveTree(snapshot: ProjectSnapshot, top: string | undefined, buffers: Iterable<LiveFile>) {
  const overlays = new Map<string, LiveFile>();
  for (const buffer of buffers) {
    if (canonicalPath(buffer.root) !== canonicalPath(snapshot.root)) continue;
    const key = canonicalPath(buffer.file);
    if (!snapshot.sources.some(source => canonicalPath(source.path) === key)) continue;
    if (!buffer.dirty && snapshot.declarations.some(d => d.kind === "module" && canonicalPath(d.filePath) === key)) continue;
    overlays.set(key, buffer);
  }
  if (!overlays.size) return;
  const declarations = snapshot.declarations.filter(d =>
    d.kind !== "module" || !overlays.has(canonicalPath(d.filePath)));
  for (const [key, buffer] of overlays) {
    const saved = snapshot.declarations.filter(d => d.kind === "module" && canonicalPath(d.filePath) === key);
    for (const module of buffer.modules) {
      const match = saved.filter(d => d.name === module.name);
      const stable = match.length === 1 && buffer.modules.filter(m => m.name === module.name).length === 1;
      declarations.push(stable ? { ...module, id: match[0].id } : module);
    }
  }
  return { declarations, nodes: buildHierarchy(declarations, top).nodes };
}
