import { lstat, readFile, readdir } from "node:fs/promises";
import * as path from "node:path";
import {
  canonicalPath,
  globToRegExp,
  isWithinRoot,
  matchesProjectExclude,
} from "./PathUtils";
import type {
  CompilerFilelist,
  CompilerFilelistOrderedEntry,
  ProjectConfiguration,
  ProjectDiagnostic,
  VhdlLibrary,
  VhdlProjectConfiguration,
} from "./ProjectTypes";

export interface NativeConfigurationOptions {
  readonly root: string;
  /** Applies to discovery, not explicit nested filelist references. */
  readonly ownsScanPath?: (candidate: string) => boolean;
  readonly exclude?: readonly string[];
  readonly maxFilelistBytes?: number;
  readonly maxNestedFilelists?: number;
  readonly signal?: AbortSignal;
}

interface FilelistToken {
  readonly value: string;
  readonly line: number;
}

interface TokenizeResult {
  readonly tokens: readonly FilelistToken[];
  readonly unterminatedQuote: boolean;
}

const DEFAULT_IGNORED_DIRECTORIES = new Set([
  ".git",
  ".hg",
  ".svn",
  "node_modules",
  "build",
  "dist",
  "out",
  "coverage",
  ".cache",
]);

function throwIfConfigurationCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new Error("Native project configuration loading was cancelled.");
}

function readDiagnostic(
  code: ProjectDiagnostic["code"],
  message: string,
  filePath?: string,
  severity: ProjectDiagnostic["severity"] = "warning",
): ProjectDiagnostic {
  return { code, severity, message, filePath };
}

function stripComment(line: string): string {
  let quote: "\"" | "'" | undefined;
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index];
    if ((character === "\"" || character === "'") && line[index - 1] !== "\\") {
      quote = quote === character ? undefined : quote ?? character;
      continue;
    }
    if (quote === undefined && (character === "#" || (character === "/" && line[index + 1] === "/"))) {
      return line.slice(0, index);
    }
  }
  return line;
}

function tokenize(line: string, lineNumber: number): TokenizeResult {
  const result: FilelistToken[] = [];
  let token = "";
  let quote: "\"" | "'" | undefined;
  const flush = (): void => {
    if (token) result.push({ value: token, line: lineNumber });
    token = "";
  };
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index];
    if (quote !== undefined) {
      if (character === quote) {
        quote = undefined;
      } else if (
        character === "\\"
        && (line[index + 1] === quote || line[index + 1] === "\\")
      ) {
        token += line[index + 1];
        index += 1;
      } else {
        token += character;
      }
      continue;
    }
    if (character === "\"" || character === "'") {
      quote = character;
    } else if (/\s/.test(character)) {
      flush();
    } else {
      token += character;
    }
  }
  flush();
  return { tokens: result, unterminatedQuote: quote !== undefined };
}

function resolveConfiguredPath(baseDirectory: string, value: string): string {
  return path.isAbsolute(value) ? path.normalize(value) : path.resolve(baseDirectory, value);
}

function splitPlusOption(value: string, prefix: "+incdir+" | "+define+"): readonly string[] {
  if (value === prefix) return [];
  return value.slice(prefix.length).split("+").filter(Boolean);
}

function addUnique(values: string[], seen: Set<string>, value: string): void {
  if (seen.has(value)) return;
  seen.add(value);
  values.push(value);
}

function isMissingFileError(error: unknown): boolean {
  return typeof error === "object"
    && error !== null
    && "code" in error
    && error.code === "ENOENT";
}

function comparePaths(left: string, right: string): number {
  const normalizedLeft = left.replaceAll("\\", "/");
  const normalizedRight = right.replaceAll("\\", "/");
  return normalizedLeft < normalizedRight ? -1 : normalizedLeft > normalizedRight ? 1 : 0;
}

export function parseCompilerFilelist(
  source: string,
  filelistPath: string,
  options: NativeConfigurationOptions,
  depth = 0,
  visited: ReadonlySet<string> = new Set(),
): CompilerFilelist {
  const baseDirectory = path.dirname(filelistPath);
  const files: string[] = [];
  const nestedFilelists: string[] = [];
  const includeDirectories: string[] = [];
  const defines: string[] = [];
  const orderedEntries: CompilerFilelistOrderedEntry[] = [];
  const diagnostics: ProjectDiagnostic[] = [];
  const seenFiles = new Set<string>();
  const seenNestedFilelists = new Set<string>();
  const seenIncludeDirectories = new Set<string>();
  const seenDefines = new Set<string>();
  const seen = new Set(visited);
  seen.add(filelistPath);

  for (const [lineIndex, rawLine] of source.split(/\r?\n/).entries()) {
    const tokenized = tokenize(stripComment(rawLine), lineIndex + 1);
    const tokens = tokenized.tokens;
    if (tokenized.unterminatedQuote) {
      diagnostics.push(readDiagnostic(
        "parse-error",
        `Line ${String(lineIndex + 1)}: unterminated quoted filelist token.`,
        filelistPath,
      ));
    }
    for (let tokenIndex = 0; tokenIndex < tokens.length; tokenIndex += 1) {
      const token = tokens[tokenIndex];
      const value = token.value;
      const nextValue = (): string | undefined => {
        const next = tokens[tokenIndex + 1];
        if (!next) {
          diagnostics.push(readDiagnostic(
            "compiler-filelist",
            `Line ${String(token.line)}: ${value} requires a following path or value.`,
            filelistPath,
          ));
          return undefined;
        }
        tokenIndex += 1;
        return next.value;
      };

      if (value === "-f" || value === "-F") {
        const nestedValue = nextValue();
        if (!nestedValue) continue;
        const nestedPath = resolveConfiguredPath(baseDirectory, nestedValue);
        addUnique(nestedFilelists, seenNestedFilelists, nestedPath);
        orderedEntries.push({
          kind: "nested-filelist",
          path: nestedPath,
          line: token.line,
          option: value,
        });
        if (depth >= (options.maxNestedFilelists ?? 8)) {
          diagnostics.push(readDiagnostic(
            "limit",
            `Nested filelist depth exceeded ${String(options.maxNestedFilelists ?? 8)} at ${nestedPath}.`,
            filelistPath,
          ));
        } else if (seen.has(nestedPath)) {
          diagnostics.push(readDiagnostic(
            "compiler-filelist",
            `Nested filelist cycle or duplicate was not followed: ${nestedPath}.`,
            filelistPath,
          ));
        }
        continue;
      }
      if (value.startsWith("-f") && value.length > 2) {
        const nestedPath = resolveConfiguredPath(baseDirectory, value.slice(2));
        addUnique(nestedFilelists, seenNestedFilelists, nestedPath);
        orderedEntries.push({
          kind: "nested-filelist",
          path: nestedPath,
          line: token.line,
          option: "-f",
        });
        if (depth >= (options.maxNestedFilelists ?? 8) || seen.has(nestedPath)) {
          diagnostics.push(readDiagnostic(
            "compiler-filelist",
            `Nested filelist was not followed because it is cyclic, duplicate, or too deep: ${nestedPath}.`,
            filelistPath,
          ));
        }
        continue;
      }
      if (value.startsWith("-F") && value.length > 2) {
        const nestedPath = resolveConfiguredPath(baseDirectory, value.slice(2));
        addUnique(nestedFilelists, seenNestedFilelists, nestedPath);
        orderedEntries.push({
          kind: "nested-filelist",
          path: nestedPath,
          line: token.line,
          option: "-F",
        });
        if (depth >= (options.maxNestedFilelists ?? 8) || seen.has(nestedPath)) {
          diagnostics.push(readDiagnostic(
            "compiler-filelist",
            `Nested filelist was not followed because it is cyclic, duplicate, or too deep: ${nestedPath}.`,
            filelistPath,
          ));
        }
        continue;
      }
      if (value.startsWith("+incdir+")) {
        const directories = splitPlusOption(value, "+incdir+");
        for (const directory of splitPlusOption(value, "+incdir+")) {
          const includeDirectory = resolveConfiguredPath(baseDirectory, directory);
          addUnique(includeDirectories, seenIncludeDirectories, includeDirectory);
          orderedEntries.push({
            kind: "include-directory",
            path: includeDirectory,
            line: token.line,
          });
        }
        if (directories.length === 0) {
          diagnostics.push(readDiagnostic(
            "compiler-filelist",
            `Line ${String(token.line)}: +incdir+ has no directory.`,
            filelistPath,
          ));
        }
        continue;
      }
      if (value === "-I") {
        const directory = nextValue();
        if (directory) {
          const includeDirectory = resolveConfiguredPath(baseDirectory, directory);
          addUnique(includeDirectories, seenIncludeDirectories, includeDirectory);
          orderedEntries.push({
            kind: "include-directory",
            path: includeDirectory,
            line: token.line,
          });
        }
        continue;
      }
      if (value.startsWith("-I") && value.length > 2) {
        const includeDirectory = resolveConfiguredPath(baseDirectory, value.slice(2));
        addUnique(includeDirectories, seenIncludeDirectories, includeDirectory);
        orderedEntries.push({
          kind: "include-directory",
          path: includeDirectory,
          line: token.line,
        });
        continue;
      }
      if (value.startsWith("+define+")) {
        const definition = value.slice("+define+".length);
        if (!definition) {
          diagnostics.push(readDiagnostic(
            "compiler-filelist",
            `Line ${String(token.line)}: +define+ has no macro name.`,
            filelistPath,
          ));
        } else {
          for (const define of definition.split("+").filter(Boolean)) {
            addUnique(defines, seenDefines, define);
            orderedEntries.push({
              kind: "define",
              value: define,
              line: token.line,
            });
          }
          diagnostics.push(readDiagnostic(
            "macro-unresolved",
            `Macro definition ${definition} is retained as configuration metadata; macro expansion is not inferred for the static hierarchy.`,
            filelistPath,
          ));
        }
        continue;
      }
      if (value === "-D") {
        const definition = nextValue();
        if (definition) {
          addUnique(defines, seenDefines, definition);
          orderedEntries.push({
            kind: "define",
            value: definition,
            line: token.line,
          });
          diagnostics.push(readDiagnostic(
            "macro-unresolved",
            `Macro definition ${definition} is retained as configuration metadata; macro expansion is not inferred for the static hierarchy.`,
            filelistPath,
          ));
        }
        continue;
      }
      if (value.startsWith("-D") && value.length > 2) {
        const definition = value.slice(2);
        addUnique(defines, seenDefines, definition);
        orderedEntries.push({
          kind: "define",
          value: definition,
          line: token.line,
        });
        diagnostics.push(readDiagnostic(
          "macro-unresolved",
          `Macro definition ${definition} is retained as configuration metadata; macro expansion is not inferred for the static hierarchy.`,
          filelistPath,
        ));
        continue;
      }
      if (value === "-y" || value === "-v" || value === "-l" || value === "-s") {
        const optionValue = nextValue();
        diagnostics.push(readDiagnostic(
          "unsupported-option",
          `Line ${String(token.line)}: unsupported compiler filelist option ${value}${optionValue ? ` ${optionValue}` : ""} was retained as a diagnostic and not executed.`,
          filelistPath,
        ));
        continue;
      }
      if (value.startsWith("-") || value.startsWith("+")) {
        diagnostics.push(readDiagnostic(
          "unsupported-option",
          `Line ${String(token.line)}: unsupported compiler filelist option ${value} was retained as a diagnostic and not executed.`,
          filelistPath,
        ));
        continue;
      }
      const sourcePath = resolveConfiguredPath(baseDirectory, value);
      addUnique(files, seenFiles, sourcePath);
      orderedEntries.push({
        kind: "source",
        path: sourcePath,
        line: token.line,
      });
    }
  }

  return {
    path: filelistPath,
    orderedEntries,
    files,
    nestedFilelists,
    includeDirectories,
    defines,
    diagnostics,
  };
}

export async function readCompilerFilelist(
  filelistPath: string,
  options: NativeConfigurationOptions,
  depth: number,
  visited: ReadonlySet<string>,
): Promise<CompilerFilelist> {
  const source = await readFile(filelistPath, "utf8");
  if (Buffer.byteLength(source, "utf8") > (options.maxFilelistBytes ?? 2 * 1024 * 1024)) {
    return {
      path: filelistPath,
      orderedEntries: [],
      files: [],
      nestedFilelists: [],
      includeDirectories: [],
      defines: [],
      diagnostics: [readDiagnostic(
        "limit",
        `Compiler filelist exceeds ${String(options.maxFilelistBytes ?? 2 * 1024 * 1024)} bytes and was not loaded.`,
        filelistPath,
      )],
    };
  }
  return parseCompilerFilelist(source, filelistPath, options, depth, visited);
}

export function parseVeribleFilelist(
  source: string,
  filelistPath: string,
): { readonly files: readonly string[]; readonly diagnostics: readonly ProjectDiagnostic[] } {
  const files: string[] = [];
  const diagnostics: ProjectDiagnostic[] = [];
  const baseDirectory = path.dirname(filelistPath);
  for (const [lineIndex, rawLine] of source.split(/\r?\n/).entries()) {
    const tokenized = tokenize(stripComment(rawLine), lineIndex + 1);
    const tokens = tokenized.tokens;
    if (tokenized.unterminatedQuote) {
      diagnostics.push(readDiagnostic(
        "parse-error",
        `Line ${String(lineIndex + 1)}: unterminated quoted filelist token.`,
        filelistPath,
      ));
    }
    if (tokens.length === 0) continue;
    if (tokens.length !== 1) {
      diagnostics.push(readDiagnostic(
        "filelist",
        `Line ${String(lineIndex + 1)}: verible.filelist expects one file path per line; this line was parsed conservatively.`,
        filelistPath,
      ));
    }
    for (const token of tokens) {
      if (token.value.startsWith("-") || token.value.startsWith("+")) {
        diagnostics.push(readDiagnostic(
          "unsupported-option",
          `Line ${String(token.line)}: option ${token.value} is not a verible.filelist source path; it was not executed.`,
          filelistPath,
        ));
      } else {
        files.push(resolveConfiguredPath(baseDirectory, token.value));
      }
    }
  }
  return { files: [...new Set(files)], diagnostics };
}

function parseTomlString(value: string): string[] | undefined {
  const trimmed = value.trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return undefined;
  const result: string[] = [];
  let token = "";
  let quoted = false;
  for (let index = 1; index < trimmed.length - 1; index += 1) {
    const character = trimmed[index];
    if (character === "\"") {
      quoted = !quoted;
      if (!quoted) {
        result.push(token);
        token = "";
      }
    } else if (quoted) {
      if (
        character === "\\"
        && (trimmed[index + 1] === "\"" || trimmed[index + 1] === "\\")
      ) {
        token += trimmed[index + 1];
        index += 1;
      } else {
        token += character;
      }
    }
  }
  return quoted ? undefined : result;
}

export function parseVhdlConfiguration(
  source: string,
  configPath: string,
): VhdlProjectConfiguration {
  const diagnostics: ProjectDiagnostic[] = [];
  const libraries = new Map<string, { files: string[]; dependencies: string[] }>();
  let section = "";
  for (const [lineIndex, rawLine] of source.split(/\r?\n/).entries()) {
    const line = stripComment(rawLine).trim();
    if (!line) continue;
    const sectionMatch = /^\[([^\]]+)\]$/.exec(line);
    if (sectionMatch) {
      section = sectionMatch[1].trim();
      continue;
    }
    if (section !== "libraries") continue;
    const assignment = /^([A-Za-z0-9_.-]+)\s*=\s*(.+)$/.exec(line);
    if (!assignment) {
      diagnostics.push(readDiagnostic(
        "vhdl-library",
        `Line ${String(lineIndex + 1)}: unsupported vhdl_ls.toml statement was not interpreted.`,
        configPath,
      ));
      continue;
    }
    const key = assignment[1];
    const values = parseTomlString(assignment[2]);
    if (!values) {
      diagnostics.push(readDiagnostic(
        "vhdl-library",
        `Line ${String(lineIndex + 1)}: only string arrays are supported for native VHDL libraries.`,
        configPath,
      ));
      continue;
    }
    const dot = key.lastIndexOf(".");
    if (dot <= 0) {
      diagnostics.push(readDiagnostic(
        "vhdl-library",
        `Line ${String(lineIndex + 1)}: library property ${key} has no library name.`,
        configPath,
      ));
      continue;
    }
    const libraryName = key.slice(0, dot);
    const property = key.slice(dot + 1);
    const library = libraries.get(libraryName) ?? { files: [], dependencies: [] };
    if (property === "files") library.files.push(...values);
    else if (property === "depend") library.dependencies.push(...values);
    else diagnostics.push(readDiagnostic(
      "vhdl-library",
      `Line ${String(lineIndex + 1)}: library property ${property} is not used by static indexing.`,
      configPath,
    ));
    libraries.set(libraryName, library);
  }
  const baseDirectory = path.dirname(configPath);
  return {
    path: configPath,
    libraries: [...libraries.entries()].map(([name, library]): VhdlLibrary => ({
      name,
      files: library.files.map((file) => resolveConfiguredPath(baseDirectory, file)),
      dependencies: library.dependencies,
    })),
    diagnostics,
  };
}

async function expandLibraryFiles(
  root: string,
  libraries: readonly VhdlLibrary[],
  excludes: readonly string[],
  signal: AbortSignal | undefined,
): Promise<{
  readonly filesByPattern: ReadonlyMap<string, readonly string[]>;
  readonly diagnostics: ProjectDiagnostic[];
}> {
  const filesByPattern = new Map<string, readonly string[]>();
  const diagnostics: ProjectDiagnostic[] = [];
  const noSymlinkBelowRoot = async (directory: string): Promise<boolean> => {
    if (!isWithinRoot(root, directory)) {
      try {
        const info = await lstat(directory);
        if (info.isSymbolicLink()) {
          diagnostics.push(readDiagnostic(
            "outside-root",
            `VHDL library glob root is a symbolic link and was not followed: ${directory}`,
            directory,
          ));
          return false;
        }
        return info.isDirectory();
      } catch (error) {
        if (isMissingFileError(error)) return true;
        diagnostics.push(readDiagnostic(
          "read-error",
          `Unable to inspect VHDL library glob root ${directory}: ${error instanceof Error ? error.message : String(error)}`,
          directory,
        ));
        return false;
      }
    }
    const relative = path.relative(root, directory);
    let current = root;
    for (const segment of relative.split(path.sep).filter(Boolean)) {
      current = path.join(current, segment);
      try {
        const info = await lstat(current);
        if (info.isSymbolicLink()) {
          diagnostics.push(readDiagnostic(
            "outside-root",
            `VHDL library glob path crosses a symbolic link and was not followed: ${current}`,
            current,
          ));
          return false;
        }
      } catch (error) {
        if (isMissingFileError(error)) return true;
        diagnostics.push(readDiagnostic(
          "read-error",
          `Unable to inspect VHDL library glob path ${current}: ${error instanceof Error ? error.message : String(error)}`,
          current,
        ));
        return false;
      }
    }
    return true;
  };
  const visit = async (
    directory: string,
    depth: number,
    collected: string[],
  ): Promise<void> => {
    throwIfConfigurationCancelled(signal);
    if (depth > 64) {
      diagnostics.push(readDiagnostic("limit", `VHDL library directory nesting exceeded 64: ${directory}`));
      return;
    }
    if (!await noSymlinkBelowRoot(directory)) return;
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      diagnostics.push(readDiagnostic(
        "read-error",
        `Unable to read VHDL library directory ${directory}: ${error instanceof Error ? error.message : String(error)}`,
        directory,
      ));
      return;
    }
    for (const entry of [...entries].sort((left, right) =>
      comparePaths(left.name, right.name))) {
      throwIfConfigurationCancelled(signal);
      const candidate = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (matchesProjectExclude(root, candidate, excludes)) continue;
      if (entry.isDirectory()) {
        if (!DEFAULT_IGNORED_DIRECTORIES.has(entry.name.toLowerCase())) {
          await visit(candidate, depth + 1, collected);
        }
      }
      else if (entry.isFile() && /\.(?:vhd|vhdl)$/i.test(entry.name)) collected.push(candidate);
    }
  };
  const patterns = libraries.flatMap((library) => library.files);
  const wildcardPrefixes = new Map<string, readonly string[]>();
  for (const pattern of patterns) {
    throwIfConfigurationCancelled(signal);
    if (!/[*?]/.test(pattern)) {
      filesByPattern.set(pattern, [pattern]);
      continue;
    }
    const wildcardIndex = pattern.search(/[*?]/);
    const prefix = pattern.slice(0, wildcardIndex);
    const slash = Math.max(prefix.lastIndexOf("/"), prefix.lastIndexOf("\\"));
    const directory = slash >= 0
      ? prefix.slice(0, slash) || path.parse(pattern).root
      : ".";
    if (wildcardPrefixes.has(directory)) continue;
    const collected: string[] = [];
    await visit(directory, 0, collected);
    wildcardPrefixes.set(directory, [...new Set(collected)]);
  }
  for (const pattern of patterns) {
    throwIfConfigurationCancelled(signal);
    if (!/[*?]/.test(pattern)) continue;
    const wildcardIndex = pattern.search(/[*?]/);
    const prefix = pattern.slice(0, wildcardIndex);
    const slash = Math.max(prefix.lastIndexOf("/"), prefix.lastIndexOf("\\"));
    const directory = slash >= 0
      ? prefix.slice(0, slash) || path.parse(pattern).root
      : ".";
    const expression = globToRegExp(pattern);
    const candidates = wildcardPrefixes.get(directory) ?? [];
    const matches = candidates.filter((file) =>
      expression.test(file.replaceAll("\\", "/")));
    if (matches.length === 0) {
      diagnostics.push(readDiagnostic(
        "vhdl-library",
        `VHDL library glob matched no source files and was retained as configuration metadata: ${pattern}`,
        pattern,
      ));
    }
    filesByPattern.set(pattern, matches);
  }
  return { filesByPattern, diagnostics };
}

interface NativeTextFile {
  readonly exists: boolean;
  readonly text?: string;
}

async function readNativeTextFile(
  filePath: string,
  label: string,
  diagnostics: ProjectDiagnostic[],
): Promise<NativeTextFile> {
  let info;
  try {
    info = await lstat(filePath);
  } catch (error) {
    if (isMissingFileError(error)) return { exists: false };
    diagnostics.push(readDiagnostic(
      "read-error",
      `Unable to inspect existing ${label} ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
      filePath,
    ));
    return { exists: true };
  }
  if (!info.isFile()) {
    diagnostics.push(readDiagnostic(
      "parse-error",
      `${label} must be a regular file and was not loaded: ${filePath}`,
      filePath,
      "error",
    ));
    return { exists: true };
  }
  try {
    return { exists: true, text: await readFile(filePath, "utf8") };
  } catch (error) {
    diagnostics.push(readDiagnostic(
      "read-error",
      `Unable to read existing ${label} ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
      filePath,
      "error",
    ));
    return { exists: true };
  }
}

async function discoverCompilerFilelistPaths(
  root: string,
  excludes: readonly string[],
  diagnostics: ProjectDiagnostic[],
  signal: AbortSignal | undefined,
  ownsScanPath?: (candidate: string) => boolean,
): Promise<readonly string[]> {
  const filelistPaths: string[] = [];
  // Auto-discovery is limited to the root and its immediate subdirectories.
  // Deeper .f files are usually per-component fragments, not the project file
  // list; they are still loaded when a discovered root explicitly references
  // them with -f/-F.
  const pending: Array<{ readonly directory: string; readonly depth: number }> = [
    { directory: root, depth: 0 },
  ];
  while (pending.length > 0) {
    throwIfConfigurationCancelled(signal);
    const entry = pending.pop();
    if (!entry) continue;
    const { directory, depth } = entry;
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      diagnostics.push(readDiagnostic(
        "read-error",
        `Unable to scan compiler filelists in ${directory}: ${error instanceof Error ? error.message : String(error)}`,
        directory,
      ));
      continue;
    }
    for (const entry of [...entries].sort((left, right) =>
      comparePaths(left.name, right.name))) {
      throwIfConfigurationCancelled(signal);
      const candidate = path.join(directory, entry.name);
      if (entry.isSymbolicLink() || matchesProjectExclude(root, candidate, excludes)
        || (ownsScanPath && !ownsScanPath(candidate))) continue;
      if (entry.isDirectory()) {
        if (depth < 1 && !DEFAULT_IGNORED_DIRECTORIES.has(entry.name.toLowerCase())) {
          pending.push({ directory: candidate, depth: depth + 1 });
        }
      } else if (entry.isFile() && path.extname(entry.name).toLowerCase() === ".f") {
        filelistPaths.push(candidate);
      }
    }
  }
  return filelistPaths.sort(comparePaths);
}

interface CompilerFilelistLoadResult {
  readonly filelists: readonly CompilerFilelist[];
  readonly includeDirectories: readonly string[];
  readonly defines: readonly string[];
}

async function loadCompilerFilelists(
  root: string,
  options: NativeConfigurationOptions,
  diagnostics: ProjectDiagnostic[],
): Promise<CompilerFilelistLoadResult> {
  const discoveredPaths = await discoverCompilerFilelistPaths(
    root,
    options.exclude ?? [],
    diagnostics,
    options.signal,
    options.ownsScanPath,
  );
  const cache = new Map<string, CompilerFilelist>();
  const readFailures = new Map<string, string>();
  for (const filelistPath of discoveredPaths) {
    throwIfConfigurationCancelled(options.signal);
    try {
      cache.set(
        canonicalPath(filelistPath),
        await readCompilerFilelist(filelistPath, options, 0, new Set()),
      );
    } catch (error) {
      readFailures.set(
        canonicalPath(filelistPath),
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  const nestedPaths = new Set<string>();
  for (const filelist of cache.values()) {
    for (const nestedPath of filelist.nestedFilelists) {
      nestedPaths.add(canonicalPath(nestedPath));
    }
  }
  let roots = discoveredPaths.filter((filelistPath) =>
    !nestedPaths.has(canonicalPath(filelistPath)));
  if (roots.length === 0 && discoveredPaths.length > 0) {
    roots = [discoveredPaths[0]];
  }

  const loaded: CompilerFilelist[] = [];
  const includeDirectories: string[] = [];
  const defines: string[] = [];
  const seenIncludeDirectories = new Set<string>();
  const seenDefines = new Set<string>();
  const visited = new Set<string>();
  const outsideRootReported = new Set<string>();
  const maximumNestedDepth = options.maxNestedFilelists ?? 8;

  const reportOutsideRoot = (entryKind: string, entryPath: string): void => {
    if (isWithinRoot(root, entryPath)) return;
    const key = `${entryKind}\0${canonicalPath(entryPath)}`;
    if (outsideRootReported.has(key)) return;
    outsideRootReported.add(key);
    diagnostics.push(readDiagnostic(
      "outside-root",
      `Explicit ${entryKind} outside the project root was loaded but remains scoped to this project: ${entryPath}`,
      entryPath,
    ));
  };

  const readFilelist = async (
    filelistPath: string,
  ): Promise<CompilerFilelist | undefined> => {
    const key = canonicalPath(filelistPath);
    const cached = cache.get(key);
    if (cached) return cached;
    const failure = readFailures.get(key);
    if (failure) {
      diagnostics.push(readDiagnostic(
        "read-error",
        `Unable to read compiler filelist ${filelistPath}: ${failure}`,
        filelistPath,
      ));
      return undefined;
    }
    try {
      const parsed = await readCompilerFilelist(filelistPath, options, 0, new Set());
      cache.set(key, parsed);
      return parsed;
    } catch (error) {
      diagnostics.push(readDiagnostic(
        "read-error",
        `Unable to read compiler filelist ${filelistPath}: ${error instanceof Error ? error.message : String(error)}`,
        filelistPath,
      ));
      return undefined;
    }
  };

  const visit = async (filelistPath: string, depth: number): Promise<void> => {
    throwIfConfigurationCancelled(options.signal);
    const key = canonicalPath(filelistPath);
    if (visited.has(key)) {
      diagnostics.push(readDiagnostic(
        "compiler-filelist",
        `Nested filelist cycle or duplicate was not followed: ${filelistPath}`,
        filelistPath,
      ));
      return;
    }
    visited.add(key);
    const filelist = await readFilelist(filelistPath);
    if (!filelist) return;
    loaded.push(filelist);
    diagnostics.push(...filelist.diagnostics);
    reportOutsideRoot("compiler filelist", filelist.path);

    for (const entry of filelist.orderedEntries) {
      if (entry.kind === "nested-filelist") {
        reportOutsideRoot("nested compiler filelist", entry.path);
        if (depth >= maximumNestedDepth) {
          diagnostics.push(readDiagnostic(
            "limit",
            `Nested filelist depth exceeded ${String(maximumNestedDepth)}; ${entry.path} was not followed.`,
            filelist.path,
          ));
        } else {
          await visit(entry.path, depth + 1);
        }
      } else if (entry.kind === "source") {
        reportOutsideRoot("compiler source", entry.path);
      } else if (entry.kind === "include-directory") {
        reportOutsideRoot("include directory", entry.path);
        addUnique(
          includeDirectories,
          seenIncludeDirectories,
          entry.path,
        );
      } else {
        addUnique(defines, seenDefines, entry.value);
      }
    }
  };

  const graphReachable = new Set<string>();
  const markGraphReachable = (filelistPath: string): void => {
    const key = canonicalPath(filelistPath);
    if (graphReachable.has(key)) return;
    graphReachable.add(key);
    const filelist = cache.get(key);
    if (!filelist) return;
    for (const nestedPath of filelist.nestedFilelists) {
      markGraphReachable(nestedPath);
    }
  };
  for (const rootFilelist of roots) {
    markGraphReachable(rootFilelist);
    await visit(rootFilelist, 0);
  }
  for (const filelistPath of discoveredPaths) {
    throwIfConfigurationCancelled(options.signal);
    if (graphReachable.has(canonicalPath(filelistPath))) continue;
    markGraphReachable(filelistPath);
    await visit(filelistPath, 0);
  }
  for (const includeDirectory of includeDirectories) {
    throwIfConfigurationCancelled(options.signal);
    try {
      const info = await lstat(includeDirectory);
      if (!info.isDirectory()) {
        diagnostics.push(readDiagnostic(
          "unresolved-include",
          `Include directory is not a directory: ${includeDirectory}`,
          includeDirectory,
        ));
      }
    } catch (error) {
      diagnostics.push(readDiagnostic(
        "unresolved-include",
        `Include directory cannot be accessed: ${includeDirectory}: ${error instanceof Error ? error.message : String(error)}`,
        includeDirectory,
      ));
    }
  }
  return {
    filelists: loaded,
    includeDirectories,
    defines,
  };
}

export async function loadNativeProjectConfiguration(
  options: NativeConfigurationOptions,
): Promise<ProjectConfiguration> {
  throwIfConfigurationCancelled(options.signal);
  const root = path.resolve(options.root);
  const veribleFilelist = path.join(root, "verible.filelist");
  const vhdlConfiguration = path.join(root, "vhdl_ls.toml");
  const diagnostics: ProjectDiagnostic[] = [];
  let veribleFiles: readonly string[] = [];
  let vhdlLibraries: VhdlLibrary[] = [];

  const veribleConfiguration = await readNativeTextFile(
    veribleFilelist,
    "verible.filelist",
    diagnostics,
  );
  if (veribleConfiguration.text !== undefined) {
    const parsed = parseVeribleFilelist(veribleConfiguration.text, veribleFilelist);
    veribleFiles = parsed.files;
    diagnostics.push(...parsed.diagnostics);
    for (const file of veribleFiles) {
      if (!isWithinRoot(root, file)) {
        diagnostics.push(readDiagnostic(
          "outside-root",
          `verible.filelist contains an explicit external path. It is scoped to this root's manager: ${file}`,
          veribleFilelist,
        ));
      }
    }
  }

  const compiler = await loadCompilerFilelists(root, options, diagnostics);

  throwIfConfigurationCancelled(options.signal);
  const vhdlNativeConfiguration = await readNativeTextFile(
    vhdlConfiguration,
    "vhdl_ls.toml",
    diagnostics,
  );
  if (vhdlNativeConfiguration.text !== undefined) {
    const parsed = parseVhdlConfiguration(
      vhdlNativeConfiguration.text,
      vhdlConfiguration,
    );
    diagnostics.push(...parsed.diagnostics);
    const expanded = await expandLibraryFiles(
      root,
      parsed.libraries,
      options.exclude ?? [],
      options.signal,
    );
    throwIfConfigurationCancelled(options.signal);
    diagnostics.push(...expanded.diagnostics);
    vhdlLibraries = parsed.libraries.map((library) => ({
      ...library,
      files: library.files.flatMap((pattern) =>
        expanded.filesByPattern.get(pattern) ?? []),
    }));
  }

  return {
    root,
    veribleFilelist: veribleConfiguration.exists ? veribleFilelist : undefined,
    vhdlConfiguration: vhdlNativeConfiguration.exists ? vhdlConfiguration : undefined,
    veribleFiles,
    includeDirectories: compiler.includeDirectories,
    defines: compiler.defines,
    compilerFilelists: compiler.filelists,
    vhdlLibraries,
    diagnostics,
  };
}
