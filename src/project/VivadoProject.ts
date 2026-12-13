import * as path from "node:path";

import { canonicalPath, languageForPath, isWithinRoot } from "./PathUtils";
import type {
  HdlLanguage,
  ProjectConfiguration,
  ProjectDiagnostic,
  ProjectSourceFile,
  VhdlLibrary,
} from "./ProjectTypes";

const MAX_PROJECT_FILE_BYTES = 4 * 1024 * 1024;

export interface VivadoProjectSource {
  readonly path: string;
  readonly language: HdlLanguage;
  readonly fileSet: string;
  readonly fileSetType?: string;
  readonly library?: string;
  /** True when the source lives under the generated-products directory. */
  readonly generated?: boolean;
}

export interface VivadoProjectArtifact {
  readonly path: string;
  readonly fileSet: string;
  readonly kind: "ip" | "block-design" | "netlist";
}

export interface VivadoProjectModel {
  readonly xprPath: string;
  readonly projectDirectory: string;
  readonly projectName: string;
  readonly part?: string;
  readonly top?: string;
  readonly simulationTop?: string;
  readonly simulationOnlyDefines?: readonly string[];
  readonly simulationOnlyIncludes?: readonly string[];
  readonly sources: readonly VivadoProjectSource[];
  readonly constraintFiles: readonly string[];
  readonly ipFiles?: readonly VivadoProjectArtifact[];
  readonly blockDesignFiles?: readonly VivadoProjectArtifact[];
  readonly netlistFiles?: readonly VivadoProjectArtifact[];
  readonly includeDirectories: readonly string[];
  readonly defines: readonly string[];
  readonly diagnostics: readonly ProjectDiagnostic[];
}

interface ParsedTag {
  readonly name: string;
  readonly closing: boolean;
  readonly selfClosing: boolean;
  readonly attributes: ReadonlyMap<string, string>;
}

interface FileSetState {
  readonly name: string;
  readonly type?: string;
}

interface ProjectPathContext {
  readonly projectDirectory: string;
  readonly projectName: string;
}

function diagnostic(
  code: ProjectDiagnostic["code"],
  severity: ProjectDiagnostic["severity"],
  message: string,
  filePath: string,
): ProjectDiagnostic {
  return { code, severity, message, filePath };
}

function decodeXmlEntities(value: string): string {
  return value.replace(
    /&(#x[0-9a-f]+|#[0-9]+|amp|lt|gt|quot|apos);/giu,
    (match, entity: string) => {
      const named: Record<string, string> = {
        amp: "&",
        lt: "<",
        gt: ">",
        quot: "\"",
        apos: "'",
      };
      const lower = entity.toLowerCase();
      if (lower in named) return named[lower]!;
      const codePoint = lower.startsWith("#x")
        ? Number.parseInt(lower.slice(2), 16)
        : Number.parseInt(lower.slice(1), 10);
      if (!Number.isSafeInteger(codePoint) || codePoint < 0 || codePoint > 0x10ffff) {
        return match;
      }
      try {
        return String.fromCodePoint(codePoint);
      } catch {
        return match;
      }
    },
  );
}

function parseTagBody(body: string): { name: string; attributes: Map<string, string>; selfClosing: boolean } | undefined {
  let cursor = 0;
  while (cursor < body.length && /\s/u.test(body[cursor]!)) cursor += 1;
  const nameStart = cursor;
  while (cursor < body.length && !/[\s/]/u.test(body[cursor]!)) cursor += 1;
  const name = body.slice(nameStart, cursor);
  if (name === "") return undefined;
  const attributes = new Map<string, string>();
  while (cursor < body.length) {
    while (cursor < body.length && /\s/u.test(body[cursor]!)) cursor += 1;
    if (cursor >= body.length) break;
    if (body[cursor] === "/") {
      return { name, attributes, selfClosing: true };
    }
    const attributeStart = cursor;
    while (cursor < body.length && !/[\s=]/u.test(body[cursor]!)) cursor += 1;
    const attributeName = body.slice(attributeStart, cursor);
    while (cursor < body.length && /\s/u.test(body[cursor]!)) cursor += 1;
    if (body[cursor] !== "=") {
      if (attributeName !== "") attributes.set(attributeName, "");
      continue;
    }
    cursor += 1;
    while (cursor < body.length && /\s/u.test(body[cursor]!)) cursor += 1;
    const quote = body[cursor];
    if (quote !== "\"" && quote !== "'") {
      const valueStart = cursor;
      while (cursor < body.length && !/\s/u.test(body[cursor]!)) cursor += 1;
      attributes.set(attributeName, decodeXmlEntities(body.slice(valueStart, cursor)));
      continue;
    }
    cursor += 1;
    const valueStart = cursor;
    while (cursor < body.length && body[cursor] !== quote) cursor += 1;
    attributes.set(attributeName, decodeXmlEntities(body.slice(valueStart, cursor)));
    if (body[cursor] === quote) cursor += 1;
  }
  return { name, attributes, selfClosing: false };
}

function* readTags(
  xml: string,
  filePath: string,
  diagnostics: ProjectDiagnostic[],
): Generator<ParsedTag> {
  let cursor = 0;
  while (cursor < xml.length) {
    const open = xml.indexOf("<", cursor);
    if (open < 0) return;
    if (xml.startsWith("<!--", open)) {
      const close = xml.indexOf("-->", open + 4);
      if (close < 0) {
        diagnostics.push(diagnostic("parse-error", "error", "Unterminated XML comment in Vivado project.", filePath));
        return;
      }
      cursor = close + 3;
      continue;
    }
    if (xml.startsWith("<![CDATA[", open)) {
      const close = xml.indexOf("]]>", open + 9);
      if (close < 0) {
        diagnostics.push(diagnostic("parse-error", "error", "Unterminated CDATA section in Vivado project.", filePath));
        return;
      }
      cursor = close + 3;
      continue;
    }
    if (xml.startsWith("<?", open)) {
      const close = xml.indexOf("?>", open + 2);
      if (close < 0) {
        diagnostics.push(diagnostic("parse-error", "error", "Unterminated XML processing instruction in Vivado project.", filePath));
        return;
      }
      cursor = close + 2;
      continue;
    }
    if (xml.startsWith("<!", open)) {
      const close = xml.indexOf(">", open + 2);
      if (close < 0) {
        diagnostics.push(diagnostic("parse-error", "error", "Unterminated XML declaration in Vivado project.", filePath));
        return;
      }
      const declaration = xml.slice(open, close + 1);
      if (/^<!doctype/iu.test(declaration)) {
        diagnostics.push(diagnostic(
          "vivado-project",
          "warning",
          "Vivado project uses a document type declaration; only local tags and attributes are read.",
          filePath,
        ));
      }
      cursor = close + 1;
      continue;
    }
    let close = open + 1;
    let quote: "\"" | "'" | undefined;
    for (; close < xml.length; close += 1) {
      const character = xml[close];
      if (quote !== undefined) {
        if (character === quote) quote = undefined;
        continue;
      }
      if (character === "\"" || character === "'") {
        quote = character;
        continue;
      }
      if (character === ">") break;
    }
    if (close >= xml.length) {
      diagnostics.push(diagnostic("parse-error", "error", "Unterminated XML tag in Vivado project.", filePath));
      return;
    }
    const raw = xml.slice(open + 1, close);
    if (raw.startsWith("/")) {
      const name = raw.slice(1).trim();
      if (name !== "") {
        yield { name, closing: true, selfClosing: false, attributes: new Map() };
      }
    } else {
      const parsed = parseTagBody(raw);
      if (parsed) {
        yield { name: parsed.name, closing: false, selfClosing: parsed.selfClosing, attributes: parsed.attributes };
      } else {
        diagnostics.push(diagnostic("parse-error", "warning", `Unreadable XML tag: <${raw}>`, filePath));
      }
    }
    cursor = close + 1;
  }
}

function splitPathList(value: string): readonly string[] {
  return value
    .split(/[;|]/u)
    .map((item) => item.trim())
    .filter((item) => item !== "");
}

function splitDefineList(value: string): readonly string[] {
  return value
    .split(/[;,\s]+/u)
    .map((item) => item.trim())
    .filter((item) => item !== "");
}

function resolveProjectPath(
  value: string,
  context: ProjectPathContext,
): string | undefined {
  const variables: Record<string, string> = {
    PPRDIR: context.projectDirectory,
    PRJDIR: context.projectDirectory,
    PSRCDIR: path.join(context.projectDirectory, `${context.projectName}.srcs`),
    PGENDIR: path.join(context.projectDirectory, `${context.projectName}.gen`),
  };
  let unresolved: string | undefined;
  const expanded = value.replace(
    /\$(\w+)|\$\{(\w+)\}/gu,
    (match, plain: string | undefined, braced: string | undefined) => {
      const name = (plain ?? braced ?? "").toUpperCase();
      const replacement = variables[name];
      if (replacement === undefined) {
        unresolved = name;
        return match;
      }
      return replacement;
    },
  );
  if (unresolved !== undefined) return undefined;
  const normalized = process.platform === "win32"
    ? expanded
    : expanded.replaceAll("\\", "/");
  return path.isAbsolute(normalized)
    ? path.normalize(normalized)
    : path.resolve(context.projectDirectory, normalized);
}

function pathOutsideProject(projectDirectory: string, filePath: string): boolean {
  return !isWithinRoot(projectDirectory, filePath);
}

export function parseVivadoProject(
  source: string,
  xprPath: string,
  target?: "design" | "simulation",
): VivadoProjectModel {
  const resolvedXprPath = path.resolve(xprPath);
  const projectDirectory = path.dirname(resolvedXprPath);
  const projectName = path.basename(resolvedXprPath, path.extname(resolvedXprPath));
  const diagnostics: ProjectDiagnostic[] = [];
  const context: ProjectPathContext = { projectDirectory, projectName };
  const sources: VivadoProjectSource[] = [];
  const sourceKeys = new Set<string>();
  const constraintFiles: string[] = [];
  const constraintKeys = new Set<string>();
  const ipFiles: VivadoProjectArtifact[] = [];
  const ipKeys = new Set<string>();
  const blockDesignFiles: VivadoProjectArtifact[] = [];
  const blockDesignKeys = new Set<string>();
  const netlistFiles: VivadoProjectArtifact[] = [];
  const netlistKeys = new Set<string>();
  const generatedDirectory = path.join(projectDirectory, `${projectName}.gen`);
  const includeDirectories: string[] = [];
  const includeKeys = new Set<string>();
  const defines: string[] = [];
  const defineKeys = new Set<string>();
  let part: string | undefined;
  let designTop: string | undefined;
  let otherTop: string | undefined;
  let simulationTop: string | undefined;
  let currentFileSet: FileSetState | undefined;
  let currentLibrary: string | undefined;
  const openElements: string[] = [];

  const designIncludes = new Set<string>();
  const designDefines = new Set<string>();
  const addInclude = (value: string, simulation: boolean): void => {
    const resolved = resolveProjectPath(value.replace(/^\+incdir\+/u, ""), context);
    if (resolved === undefined) {
      diagnostics.push(diagnostic("vivado-project", "warning", `Unresolved include path variable: ${value}`, resolvedXprPath));
      return;
    }
    if (!simulation) designIncludes.add(resolved);
    if (includeKeys.has(resolved)) return;
    includeKeys.add(resolved);
    includeDirectories.push(resolved);
  };
  const addDefine = (value: string, simulation: boolean): void => {
    for (const item of splitDefineList(value.replace(/^\+define\+/u, ""))) {
      if (!simulation) designDefines.add(item);
      if (defineKeys.has(item)) continue;
      defineKeys.add(item);
      defines.push(item);
    }
  };

  for (const tag of readTags(source, resolvedXprPath, diagnostics)) {
    const lowerName = tag.name.toLowerCase();
    if (tag.closing) {
      const openIndex = openElements.lastIndexOf(lowerName);
      if (openIndex >= 0) openElements.splice(openIndex, 1);
      else {
        diagnostics.push(diagnostic(
          "parse-error",
          "warning",
          `Unexpected closing XML tag: </${tag.name}>`,
          resolvedXprPath,
        ));
      }
      if (lowerName === "fileset") {
        currentFileSet = undefined;
        currentLibrary = undefined;
      }
      continue;
    }
    if (!tag.selfClosing) openElements.push(lowerName);
    if (lowerName === "fileset") {
      const name = tag.attributes.get("Name")?.trim();
      if (!name) {
        diagnostics.push(diagnostic("vivado-project", "warning", "Vivado FileSet is missing its Name attribute.", resolvedXprPath));
      }
      currentFileSet = { name: name ?? "sources", type: tag.attributes.get("Type")?.trim() };
      currentLibrary = undefined;
      continue;
    }
    const simulation = /^sim/i.test(currentFileSet?.type ?? currentFileSet?.name ?? "");
    if (target === "design" && simulation) continue;
    if (lowerName === "file") {
      const rawPath = tag.attributes.get("Path")?.trim();
      if (!rawPath) {
        diagnostics.push(diagnostic("vivado-project", "warning", "Vivado File entry is missing its Path attribute.", resolvedXprPath));
        continue;
      }
      const resolved = resolveProjectPath(rawPath, context);
      if (resolved === undefined) {
        diagnostics.push(diagnostic("vivado-project", "warning", `Unresolved file path variable: ${rawPath}`, resolvedXprPath));
        continue;
      }
      const extension = path.extname(resolved).toLowerCase();
      const language = languageForPath(resolved);
      if (language === undefined) {
        if (extension === ".xdc") {
          const key = canonicalPath(resolved);
          if (!constraintKeys.has(key)) {
            constraintKeys.add(key);
            constraintFiles.push(resolved);
          }
        } else if (extension === ".xci") {
          const key = canonicalPath(resolved);
          if (!ipKeys.has(key)) {
            ipKeys.add(key);
            ipFiles.push({
              path: resolved,
              fileSet: currentFileSet?.name ?? "sources",
              kind: "ip",
            });
          }
        } else if (extension === ".bd") {
          const key = canonicalPath(resolved);
          if (!blockDesignKeys.has(key)) {
            blockDesignKeys.add(key);
            blockDesignFiles.push({
              path: resolved,
              fileSet: currentFileSet?.name ?? "sources",
              kind: "block-design",
            });
          }
        } else if ([".edif", ".edn", ".edf", ".dcp", ".vqm"].includes(extension)) {
          const key = canonicalPath(resolved);
          if (!netlistKeys.has(key)) {
            netlistKeys.add(key);
            netlistFiles.push({
              path: resolved,
              fileSet: currentFileSet?.name ?? "sources",
              kind: "netlist",
            });
          }
        }
        continue;
      }
      if (pathOutsideProject(projectDirectory, resolved)) {
        diagnostics.push(diagnostic(
          "outside-root",
          "warning",
          `Vivado project references an HDL source outside its directory; it is indexed read-only: ${resolved}`,
          resolvedXprPath,
        ));
      }
      const key = canonicalPath(resolved);
      if (sourceKeys.has(key)) continue;
      sourceKeys.add(key);
      sources.push({
        path: resolved,
        language,
        fileSet: currentFileSet?.name ?? "sources",
        ...(currentFileSet?.type === undefined ? {} : { fileSetType: currentFileSet.type }),
        ...(language === "vhdl" ? { library: currentLibrary ?? "defaultlib" } : {}),
        ...(isWithinRoot(generatedDirectory, resolved) ? { generated: true } : {}),
      });
      continue;
    }
    if (lowerName === "option") {
      const name = tag.attributes.get("Name")?.trim();
      const value = tag.attributes.get("Val")?.trim();
      if (!name || value === undefined) continue;
      const normalized = name.toLowerCase();
      if (normalized === "part") {
        part = value;
      } else if (normalized === "topmodule" || normalized === "top") {
        const isDesign = currentFileSet?.type === undefined
          || /design/iu.test(currentFileSet.type)
          || /sources/iu.test(currentFileSet.type);
        if (simulation) simulationTop ??= value;
        if (isDesign && designTop === undefined) designTop = value;
        else if (otherTop === undefined) otherTop = value;
      } else if (normalized === "library") {
        currentLibrary = value;
      } else if (normalized.includes("include")) {
        for (const item of splitPathList(value)) addInclude(item, simulation);
      } else if (normalized.includes("define")) {
        addDefine(value, simulation);
      }
    }
  }

  if (openElements.length > 0) {
    diagnostics.push(diagnostic(
      "parse-error",
      "error",
      `Unclosed XML tags in Vivado project: ${openElements.slice(-5).join(", ")}`,
      resolvedXprPath,
    ));
  }
  if (sources.length === 0) {
    diagnostics.push(diagnostic(
      "vivado-project",
      "warning",
      "No HDL sources were found in the Vivado project.",
      resolvedXprPath,
    ));
  }
  const selectedTop = target === "simulation" ? simulationTop ?? designTop : designTop ?? otherTop;
  return {
    xprPath: resolvedXprPath,
    projectDirectory,
    projectName,
    ...(part === undefined ? {} : { part }),
    ...(selectedTop === undefined ? {} : { top: selectedTop }),
    ...(simulationTop ? { simulationTop } : {}),
    ...(defines.length > designDefines.size
      ? { simulationOnlyDefines: defines.filter(item => !designDefines.has(item)) } : {}),
    ...(includeDirectories.length > designIncludes.size
      ? { simulationOnlyIncludes: includeDirectories.filter(item => !designIncludes.has(item)) } : {}),
    sources,
    constraintFiles,
    ipFiles,
    blockDesignFiles,
    ...(netlistFiles.length === 0 ? {} : { netlistFiles }),
    includeDirectories,
    defines,
    diagnostics,
  };
}

export function isVivadoProjectPath(filePath: string): boolean {
  return path.extname(filePath).toLowerCase() === ".xpr";
}

export function maxVivadoProjectFileBytes(): number {
  return MAX_PROJECT_FILE_BYTES;
}

function groupVhdlLibraries(
  sources: readonly VivadoProjectSource[],
): readonly VhdlLibrary[] {
  const libraries = new Map<string, string[]>();
  for (const source of sources) {
    if (source.language !== "vhdl") continue;
    const name = source.library ?? "defaultlib";
    const files = libraries.get(name) ?? [];
    if (!files.includes(source.path)) files.push(source.path);
    libraries.set(name, files);
  }
  return [...libraries.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([name, files]) => ({ name, files, dependencies: [] }));
}

export function applyVivadoProjectConfiguration(
  base: ProjectConfiguration,
  project: VivadoProjectModel | undefined,
): ProjectConfiguration {
  if (!project || project.sources.length === 0) {
    return project === undefined
      ? base
      : { ...base, diagnostics: [...base.diagnostics, ...project.diagnostics] };
  }
  const explicitSources: ProjectSourceFile[] = project.sources.map((source) => ({
    path: source.path,
    language: source.language,
    origin: "vivado-project",
    ...(source.language === "vhdl"
      ? { libraryNames: [source.library ?? "defaultlib"] }
      : {}),
    ...(source.generated === true ? { generated: true } : {}),
  }));
  return {
    ...base,
    veribleFilelist: undefined,
    veribleFiles: undefined,
    explicitSources,
    includeDirectories: [
      ...new Set([...(base.includeDirectories ?? []), ...project.includeDirectories]),
    ],
    defines: [...new Set([...(base.defines ?? []), ...project.defines])],
    compilerFilelists: [],
    vhdlLibraries: groupVhdlLibraries(project.sources),
    diagnostics: [...base.diagnostics, ...project.diagnostics],
  };
}
