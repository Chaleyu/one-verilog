import * as path from "node:path";

import { canonicalPath, languageForPath } from "./PathUtils";
import type { HdlLanguage, ProjectDiagnostic } from "./ProjectTypes";

/**
 * Recorded HDL source used to build the compile database. Structurally
 * compatible with `VivadoProjectSource`, so a parsed `VivadoProjectModel` can be
 * passed to `buildVivadoCompileDatabase` directly.
 */
export interface VivadoCompileDatabaseSource {
  readonly path: string;
  readonly language: HdlLanguage;
  readonly fileSet?: string;
  readonly fileSetType?: string;
  readonly library?: string;
}

/**
 * Narrow structural input for `buildVivadoCompileDatabase`.
 *
 * Only the parsed `.xpr` model fields needed for compilation are read. Nothing
 * here executes Vivado, runs Verible/Slang, or writes a file.
 */
export interface VivadoCompileDatabaseModel {
  readonly xprPath?: string;
  readonly projectDirectory: string;
  readonly projectName?: string;
  readonly part?: string;
  readonly top?: string;
  readonly sources: readonly VivadoCompileDatabaseSource[];
  /** Constraint files are recorded but never emitted as HDL sources. */
  readonly constraintFiles?: readonly string[];
  readonly includeDirectories?: readonly string[];
  readonly defines?: readonly string[];
  readonly diagnostics?: readonly ProjectDiagnostic[];
}

/** One ordered HDL source in the compile database. */
export interface VivadoCompileDatabaseFile {
  /** Absolute normalized path. */
  readonly path: string;
  /** POSIX-style path relative to `VivadoCompileDatabase.root`. */
  readonly relativePath: string;
  readonly language: HdlLanguage;
  readonly fileSet?: string;
  readonly fileSetType?: string;
  readonly library?: string;
}

/** A recorded project entry that is deliberately not part of the HDL source list. */
export interface VivadoCompileDatabaseExclusion {
  /** Absolute normalized path. */
  readonly path: string;
  /**
   * Why the entry is not an HDL source:
   * `constraint` for `.xdc` entries, `non-hdl` for unsupported or mismatched
   * paths, and `duplicate` for repeated paths kept only once.
   */
  readonly reason: "constraint" | "non-hdl" | "duplicate";
}

/**
 * Deterministic JSON-shaped compile context derived from a parsed Vivado project.
 *
 * It is intentionally tool-agnostic: `renderVivadoCompileFilelist` renders the
 * plain path list accepted by Verible, while `buildVivadoCompileArgvFragments`
 * exposes Slang-compatible include/define/top arguments.
 */
export interface VivadoCompileDatabase {
  readonly schema: "one-verilog.vivado-compile-database";
  readonly schemaVersion: 1;
  readonly xprPath?: string;
  readonly projectDirectory: string;
  readonly projectName?: string;
  /** Base directory for relative paths; defaults to `projectDirectory`. */
  readonly root: string;
  readonly part?: string;
  readonly top?: string;
  /** Ordered HDL sources only; constraints, IP, and block designs never appear here. */
  readonly files: readonly VivadoCompileDatabaseFile[];
  /** Absolute normalized include directories in project order, de-duplicated. */
  readonly includeDirectories: readonly string[];
  /** Include directories relative to `root`, POSIX-style. */
  readonly relativeIncludeDirectories: readonly string[];
  /** Macro definitions in project order, de-duplicated. */
  readonly defines: readonly string[];
  readonly exclusions: readonly VivadoCompileDatabaseExclusion[];
  /** Parser diagnostics carried by the input model, preserved for preview. */
  readonly diagnostics: readonly ProjectDiagnostic[];
}

/** Options for `buildVivadoCompileDatabase`. */
export interface VivadoCompileDatabaseOptions {
  /** Base for relative paths; defaults to `model.projectDirectory`. */
  readonly root?: string;
}

function posixRelative(base: string, target: string): string {
  const relative = path.relative(base, target).replaceAll("\\", "/");
  return relative === "" ? path.basename(target).replaceAll("\\", "/") : relative;
}

function resolveConfiguredPath(value: string, baseDirectory: string): string {
  const normalized = process.platform === "win32"
    ? value
    : value.replaceAll("\\", "/");
  return path.isAbsolute(normalized)
    ? path.normalize(normalized)
    : path.resolve(baseDirectory, normalized);
}

function addUnique(
  values: string[],
  seen: Set<string>,
  value: string,
): void {
  const key = canonicalPath(value);
  if (seen.has(key)) return;
  seen.add(key);
  values.push(value);
}

/**
 * Build the deterministic compile context for a parsed Vivado project.
 *
 * Only entries that are genuinely HDL sources are emitted: the model's `sources`
 * array is filtered by extension and by the recorded language, so a constraint,
 * IP archive, or block design can never be presented as a compile source.
 * Constraints are listed in `exclusions`, and repeated paths are emitted once.
 */
export function buildVivadoCompileDatabase(
  model: VivadoCompileDatabaseModel,
  options: VivadoCompileDatabaseOptions = {},
): VivadoCompileDatabase {
  const projectDirectory = path.resolve(model.projectDirectory);
  const root = path.resolve(options.root ?? projectDirectory);
  const files: VivadoCompileDatabaseFile[] = [];
  const exclusions: VivadoCompileDatabaseExclusion[] = [];
  const seenFiles = new Set<string>();
  const seenExclusions = new Set<string>();

  const exclude = (
    candidate: string,
    reason: VivadoCompileDatabaseExclusion["reason"],
  ): void => {
    const key = canonicalPath(candidate);
    if (seenExclusions.has(key)) return;
    seenExclusions.add(key);
    exclusions.push({ path: candidate, reason });
  };

  for (const source of model.sources) {
    const raw = source.path.trim();
    if (raw === "") {
      exclusions.push({ path: "", reason: "non-hdl" });
      continue;
    }
    const resolved = resolveConfiguredPath(raw, projectDirectory);
    const extensionLanguage = languageForPath(resolved);
    if (extensionLanguage === undefined || extensionLanguage !== source.language) {
      exclude(resolved, "non-hdl");
      continue;
    }
    const key = canonicalPath(resolved);
    if (seenFiles.has(key)) {
      exclude(resolved, "duplicate");
      continue;
    }
    seenFiles.add(key);
    files.push({
      path: resolved,
      relativePath: posixRelative(root, resolved),
      language: source.language,
      ...(source.fileSet === undefined ? {} : { fileSet: source.fileSet }),
      ...(source.fileSetType === undefined ? {} : { fileSetType: source.fileSetType }),
      ...(source.library === undefined ? {} : { library: source.library }),
    });
  }
  for (const constraintPath of model.constraintFiles ?? []) {
    const raw = constraintPath.trim();
    if (raw === "") continue;
    exclude(resolveConfiguredPath(raw, projectDirectory), "constraint");
  }

  const includeDirectories: string[] = [];
  const seenIncludeDirectories = new Set<string>();
  for (const includeDirectory of model.includeDirectories ?? []) {
    const raw = includeDirectory.trim();
    if (raw === "") continue;
    addUnique(
      includeDirectories,
      seenIncludeDirectories,
      resolveConfiguredPath(raw, projectDirectory),
    );
  }

  const defines: string[] = [];
  const seenDefines = new Set<string>();
  for (const define of model.defines ?? []) {
    const value = define.trim();
    if (value === "" || seenDefines.has(value)) continue;
    seenDefines.add(value);
    defines.push(value);
  }

  return {
    schema: "one-verilog.vivado-compile-database",
    schemaVersion: 1,
    ...(model.xprPath === undefined ? {} : { xprPath: model.xprPath }),
    projectDirectory,
    ...(model.projectName === undefined ? {} : { projectName: model.projectName }),
    root,
    ...(model.part === undefined ? {} : { part: model.part }),
    ...(model.top === undefined ? {} : { top: model.top }),
    files,
    includeDirectories,
    relativeIncludeDirectories: includeDirectories.map((directory) =>
      posixRelative(root, directory)),
    defines,
    exclusions,
    diagnostics: model.diagnostics ?? [],
  };
}

/** Options for `renderVivadoCompileFilelist` and `buildVivadoCompileArgvFragments`. */
export interface VivadoCompileLanguageOptions {
  /**
   * Sources emitted in file lists and argument vectors.
   * Defaults to Verilog and SystemVerilog because Verible and Slang do not parse
   * VHDL; VHDL sources stay visible in the compile database file metadata.
   */
  readonly languages?: readonly HdlLanguage[];
  /** Emit absolute paths; defaults to `false` for filelists and `true` for argv. */
  readonly absolute?: boolean;
  /** Base directory for relative paths; defaults to `database.root`. */
  readonly root?: string;
}

/** Options for `renderVivadoCompileFilelist`. */
export interface VivadoCompileFilelistOptions extends VivadoCompileLanguageOptions {
  /** Line ending; defaults to `"\n"`. */
  readonly newline?: "\n" | "\r\n";
}

const DEFAULT_COMPILE_LANGUAGES: readonly HdlLanguage[] = ["verilog", "systemverilog"];

function selectedFiles(
  database: VivadoCompileDatabase,
  options: VivadoCompileLanguageOptions,
): readonly VivadoCompileDatabaseFile[] {
  const languages = new Set(options.languages ?? DEFAULT_COMPILE_LANGUAGES);
  return database.files.filter((file) => languages.has(file.language));
}

function fileArgument(
  file: VivadoCompileDatabaseFile,
  database: VivadoCompileDatabase,
  options: VivadoCompileLanguageOptions,
  absoluteByDefault: boolean,
): string {
  const absolute = options.absolute ?? absoluteByDefault;
  if (absolute) return file.path;
  const base = path.resolve(options.root ?? database.root);
  return posixRelative(base, file.path);
}

/**
 * Render a plain one-path-per-line filelist for Verible/Slang.
 *
 * No comments, quotes, `+incdir+`, or `+define+` lines are emitted, because
 * Verible's syntax/lint tools accept positional HDL paths only; include
 * directories, defines, and the top module are exposed separately through
 * `buildVivadoCompileArgvFragments`. VHDL sources are excluded by default.
 */
export function renderVivadoCompileFilelist(
  database: VivadoCompileDatabase,
  options: VivadoCompileFilelistOptions = {},
): string {
  const newline = options.newline ?? "\n";
  const lines = selectedFiles(database, options).map((file) =>
    fileArgument(file, database, options, false));
  return lines.length === 0 ? "" : `${lines.join(newline)}${newline}`;
}

/** Tool-facing argv fragments derived from the compile database. */
export interface VivadoCompileArgvFragments {
  /** One positional HDL source path per entry, in project order. */
  readonly files: readonly string[];
  /** Slang-compatible include arguments: `["-I", directory, ...]`. */
  readonly includeArgs: readonly string[];
  /** Slang-compatible define arguments: `["-D", definition, ...]`. */
  readonly defineArgs: readonly string[];
  /** Slang-compatible top argument: `["--top", module]`, or empty when unknown. */
  readonly topArgs: readonly string[];
}

/**
 * Build tool argv fragments from the compile database.
 *
 * The `files` fragment is valid for Verible syntax/lint and Slang positional
 * usage. `includeArgs`, `defineArgs`, and `topArgs` use Slang flag spelling
 * (`-I`, `-D`, `--top`); Verible tools in this extension accept positional
 * files only, so callers must not forward these three fragments to Verible.
 */
export function buildVivadoCompileArgvFragments(
  database: VivadoCompileDatabase,
  options: VivadoCompileLanguageOptions = {},
): VivadoCompileArgvFragments {
  const files = selectedFiles(database, options).map((file) =>
    fileArgument(file, database, options, true));
  return {
    files,
    includeArgs: database.includeDirectories.flatMap((directory) => ["-I", directory]),
    defineArgs: database.defines.flatMap((definition) => ["-D", definition]),
    topArgs: database.top === undefined ? [] : ["--top", database.top],
  };
}
