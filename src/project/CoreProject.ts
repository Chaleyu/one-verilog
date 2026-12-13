import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ProjectCompilationContext, ProjectSnapshot } from "./ProjectTypes";
import type { VivadoProjectModel } from "./VivadoProject";
import { canonicalPath, isWithinRoot } from "./PathUtils";

export type Target = "design" | "simulation";
export type Position = { line: number; character: number };
export type Location = { uri: string; range: { start: Position; end: Position } };

export function coreInput(
  snapshot: ProjectSnapshot,
  context: ProjectCompilationContext | undefined,
  vivado: VivadoProjectModel | undefined,
  target: Target,
  top: string | undefined,
  revision: number,
) {
  const root = snapshot.root;
  const issues = new Set<string>();
  const relative = (name: string) => path.relative(root, name).split(path.sep).join("/") || ".";
  if (snapshot.status !== "ready" || snapshot.truncated || context?.truncated)
    issues.add("Incomplete saved index");
  for (const d of [...snapshot.diagnostics, ...(context?.diagnostics ?? [])]) {
    // A failed static CST extraction must still allow the compiler to diagnose
    // the source. Manifest and project discovery failures remain blocking.
    if (d.code === "parse-error" && (/\.(s?vh?|vl)$/iu.test(d.filePath ?? "") ||
        d.message.startsWith("Verible reported syntax errors"))) continue;
    if (d.severity === "error" || d.code === "unresolved-include") issues.add(d.code);
  }
  const groups = new Map(vivado?.sources.map((s) => [canonicalPath(s.path), s]));
  const ordered = context?.orderedSources.length ? context.orderedSources : snapshot.sources;
  const sources = ordered.flatMap((source) => {
    const meta = groups.get(canonicalPath(source.path));
    if (
      target === "design" &&
      meta &&
      (/sim/iu.test(meta.fileSetType ?? "") || /^sim(?:ulation)?(?:_|$)/iu.test(meta.fileSet))
    )
      return [];
    if (source.language === "vhdl") {
      issues.add("VHDL stays in the static index");
      return [];
    }
    if (!isWithinRoot(root, source.path)) {
      issues.add("Source outside root");
      return [];
    }
    return [
      {
        path: relative(source.path),
        origin: source.origin,
        language: source.language,
        library: meta?.library ?? source.libraryNames?.[0] ?? "",
      },
    ];
  });
  const includeDirs = (context?.includeDirectories ?? vivado?.includeDirectories ?? []).flatMap((dir) => {
    if (target === "design" && vivado?.simulationOnlyIncludes?.includes(dir)) return [];
    if (isWithinRoot(root, dir)) return [relative(dir)];
    issues.add("Include directory outside root");
    return [];
  });
  const defines = (context?.defines ?? vivado?.defines ?? []).filter(
    (item) => target !== "design" || !vivado?.simulationOnlyDefines?.includes(item),
  );
  return {
    schema: 1,
    target,
    revision,
    top: top ?? (target === "simulation" ? vivado?.simulationTop : undefined) ?? vivado?.top,
    sources,
    includeDirs,
    defines,
    issues: [...issues],
  };
}
export type CoreInput = ReturnType<typeof coreInput>;

export interface CoreReport extends Omit<CoreInput, "top"> {
  rootUri: string;
  top: string | null;
  inputDigest: string;
  snapshotDigest?: string;
  completeness: "complete" | "partial";
  declarations: { uri: string; name: string; kind: string; selection: Location["range"] }[];
  edges: {
    source: string;
    kind: string;
    name: string;
    owner?: string;
    state: string;
    candidates: Location[];
  }[];
  openVersions: Record<string, number>;
  affected: string[];
  sourceDigests?: Record<string,string>;
  referenceCandidates?: {uri:string;name:string;range:Location["range"];state:string;targets:Location[]}[];
  testImpact?: {broaden:boolean; reasons:string[];matches:{test:string;uri:string;path:string[]}[]};
}

export function nativeUri(file: string): string {
  // VS Code lowercases drive letters. Rust creates uppercase drive URLs
  // from disk paths and uses exact URL keys for roots, members and overlays.
  const resolved = path.resolve(file);
  const native = process.platform === "win32" && /^[a-z]:\\/u.test(resolved)
    ? resolved[0].toUpperCase() + resolved.slice(1)
    : resolved;
  return pathToFileURL(native).href;
}

export function sameFile(left: string, right: string): boolean {
  try {
    const a = new URL(left),
      b = new URL(right);
    return (
      a.protocol === "file:" &&
      b.protocol === "file:" &&
      a.host === b.host &&
      !a.search &&
      !a.hash &&
      !b.search &&
      !b.hash &&
      canonicalPath(fileURLToPath(a)) === canonicalPath(fileURLToPath(b))
    );
  } catch {
    return false;
  }
}

export function checkReport(data: CoreReport, root: string, input: CoreInput) {
  if (
    data?.schema !== 1 ||
    data.revision !== input.revision ||
    data.target !== input.target ||
    !sameFile(data.rootUri, nativeUri(root)) ||
    !Array.isArray(data.declarations) ||
    !Array.isArray(data.sources) ||
    !Array.isArray(data.edges) ||
    !Array.isArray(data.issues) ||
    !["complete", "partial"].includes(data.completeness) ||
    !data.openVersions ||
    Array.isArray(data.openVersions) ||
    typeof data.openVersions !== "object" ||
    data.sources.some(
      (s) =>
        !s ||
        typeof s.path !== "string" ||
        path.isAbsolute(s.path) ||
        !isWithinRoot(root, path.resolve(root, s.path)),
    ) ||
    !/^[0-9a-f]{64}$/u.test(data.inputDigest)
  )
    throw new Error("Incompatible Core project report");
  const members = new Set(data.sources.map(s => canonicalPath(path.resolve(root, s.path))));
  for (const [uri, version] of Object.entries(data.openVersions)) {
    const file = fileURLToPath(uri);
    if (!Number.isSafeInteger(version) || version < 0 || !sameFile(uri, nativeUri(file)) ||
        !members.has(canonicalPath(file))) throw new Error("Incompatible Core document version");
  }
  return data;
}

// Compare only saved module locations. Never merge compiler or rename inputs.
export function compareDeclarations(snapshot: ProjectSnapshot, report: CoreReport) {
  const id = (file: string, name: string, line: number, column: number) =>
    JSON.stringify([canonicalPath(file), name, line, column]);
  const included = new Set(report.sources.map((s) => canonicalPath(path.resolve(snapshot.root, s.path))));
  for (const uri of Object.keys(report.openVersions)) included.delete(canonicalPath(fileURLToPath(uri)));
  const saved = new Set(
    snapshot.declarations
      .filter((d) => d.kind === "module" && included.has(canonicalPath(d.filePath)))
      .map((d) => id(d.filePath, d.name, d.nameSpan.start.line, d.nameSpan.start.column)),
  );
  const core = new Set(
    report.declarations
      .filter((d) => d.kind === "module" && included.has(canonicalPath(fileURLToPath(d.uri))))
      .map((d) => id(fileURLToPath(d.uri), d.name, d.selection.start.line, d.selection.start.character)),
  );
  return {
    savedOnly: [...saved].filter((k) => !core.has(k)),
    coreOnly: [...core].filter((k) => !saved.has(k)),
  };
}
