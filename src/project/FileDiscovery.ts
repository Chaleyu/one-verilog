import { readdir, readFile, stat } from "node:fs/promises";
import * as path from "node:path";
import {
  canonicalPath,
  languageForPath,
  matchesProjectExclude,
} from "./PathUtils";
import { parseVeribleFilelist } from "./NativeProjectConfiguration";
import type {
  CompilerFilelist,
  ProjectCompilationContext,
  ProjectConfiguration,
  ProjectDiagnostic,
  ProjectSourceFile,
} from "./ProjectTypes";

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

export interface DiscoverProjectOptions {
  readonly root: string;
  /** Limits automatic scanning only; explicit source selections remain authoritative. */
  readonly ownsScanPath?: (candidate: string) => boolean;
  readonly configuration: ProjectConfiguration;
  readonly exclude?: readonly string[];
  readonly maxFiles?: number;
  readonly signal?: AbortSignal;
}

export interface DiscoveredProject extends ProjectCompilationContext {}

function throwIfCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new Error("Project discovery was cancelled.");
}

function comparePaths(left: string, right: string): number {
  const normalizedLeft = left.replaceAll("\\", "/");
  const normalizedRight = right.replaceAll("\\", "/");
  return normalizedLeft < normalizedRight ? -1 : normalizedLeft > normalizedRight ? 1 : 0;
}

function addUnique(values: string[], seen: Set<string>, value: string): void {
  if (seen.has(value)) return;
  seen.add(value);
  values.push(value);
}

async function scanRoot(
  root: string,
  excludes: readonly string[],
  maxFiles: number,
  signal: AbortSignal | undefined,
  ownsScanPath?: (candidate: string) => boolean,
): Promise<{
  readonly files: readonly string[];
  readonly diagnostics: readonly ProjectDiagnostic[];
  readonly truncated: boolean;
}> {
  const files: string[] = [];
  const diagnostics: ProjectDiagnostic[] = [];
  const pending = [root];
  let truncated = false;
  while (pending.length > 0 && !truncated) {
    throwIfCancelled(signal);
    const directory = pending.pop();
    if (!directory) continue;
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      diagnostics.push({
        code: "read-error",
        severity: "warning",
        message: `Unable to scan ${directory}: ${error instanceof Error ? error.message : String(error)}`,
        filePath: directory,
      });
      continue;
    }
    const directories: string[] = [];
    for (const entry of [...entries].sort((left, right) =>
      comparePaths(left.name, right.name))) {
      throwIfCancelled(signal);
      const candidate = path.join(directory, entry.name);
      if (ownsScanPath && !ownsScanPath(candidate)) continue;
      if (entry.isSymbolicLink() || matchesProjectExclude(root, candidate, excludes)) continue;
      if (entry.isDirectory()) {
        if (!DEFAULT_IGNORED_DIRECTORIES.has(entry.name.toLowerCase())) {
          directories.push(candidate);
        }
      } else if (entry.isFile() && languageForPath(entry.name) !== undefined) {
        files.push(candidate);
        if (files.length >= maxFiles) {
          truncated = true;
          diagnostics.push({
            code: "limit",
            severity: "warning",
            message: `Project discovery stopped at the ${String(maxFiles)} file safety limit. Increase the project scope or exclude generated output.`,
            filePath: root,
          });
          break;
        }
      }
    }
    for (const directoryPath of directories.reverse()) pending.push(directoryPath);
  }
  return {
    files: files.sort(comparePaths),
    diagnostics,
    truncated,
  };
}

async function includeConfiguredFiles(
  configured: readonly string[],
  origin: ProjectSourceFile["origin"],
  diagnostics: ProjectDiagnostic[],
  signal: AbortSignal | undefined,
  libraryNames?: readonly string[],
): Promise<ProjectSourceFile[]> {
  const result: ProjectSourceFile[] = [];
  for (const configuredPath of configured) {
    throwIfCancelled(signal);
    const language = languageForPath(configuredPath);
    if (!language) {
      diagnostics.push({
        code: "filelist",
        severity: "warning",
        message: `Configured ${origin} entry does not have a supported HDL source extension and was not indexed: ${configuredPath}`,
        filePath: configuredPath,
      });
      continue;
    }
    try {
      const info = await stat(configuredPath);
      if (!info.isFile()) {
        diagnostics.push({
          code: "filelist",
          severity: "warning",
          message: `Configured ${origin} entry is not a regular file: ${configuredPath}`,
          filePath: configuredPath,
        });
        continue;
      }
      result.push({
        path: path.resolve(configuredPath),
        language,
        origin,
        libraryNames,
      });
    } catch (error) {
      diagnostics.push({
        code: "filelist",
        severity: "warning",
        message: `Configured ${origin} entry cannot be accessed: ${configuredPath}: ${error instanceof Error ? error.message : String(error)}`,
        filePath: configuredPath,
      });
    }
  }
  return result;
}

function orderedCompilerSourceMetadata(
  filelists: readonly CompilerFilelist[],
): {
  readonly files: readonly string[];
  readonly includeDirectories: readonly string[];
  readonly defines: readonly string[];
} {
  const byPath = new Map(filelists.map((filelist) =>
    [canonicalPath(filelist.path), filelist] as const));
  const files: string[] = [];
  const includeDirectories: string[] = [];
  const defines: string[] = [];
  const seenFiles = new Set<string>();
  const seenIncludeDirectories = new Set<string>();
  const seenDefines = new Set<string>();
  const visited = new Set<string>();

  const visit = (filelistPath: string): void => {
    const key = canonicalPath(filelistPath);
    if (visited.has(key)) return;
    visited.add(key);
    const filelist = byPath.get(key);
    if (!filelist) return;
    for (const entry of filelist.orderedEntries) {
      if (entry.kind === "source") {
        addUnique(files, seenFiles, entry.path);
      } else if (entry.kind === "include-directory") {
        addUnique(includeDirectories, seenIncludeDirectories, entry.path);
      } else if (entry.kind === "define") {
        addUnique(defines, seenDefines, entry.value);
      } else {
        visit(entry.path);
      }
    }
  };

  for (const filelist of filelists) visit(filelist.path);
  return { files, includeDirectories, defines };
}

async function veribleSources(
  configuration: ProjectConfiguration,
  root: string,
  diagnostics: ProjectDiagnostic[],
  signal: AbortSignal | undefined,
): Promise<readonly string[]> {
  if (configuration.veribleFiles !== undefined) {
    return configuration.veribleFiles;
  }
  const filelistPath = configuration.veribleFilelist ?? path.join(root, "verible.filelist");
  try {
    const parsed = parseVeribleFilelist(
      await readFile(filelistPath, "utf8"),
      filelistPath,
    );
    diagnostics.push(...parsed.diagnostics);
    return parsed.files;
  } catch (error) {
    diagnostics.push({
      code: "read-error",
      severity: "error",
      message: `Unable to read explicit verible.filelist ${filelistPath}: ${error instanceof Error ? error.message : String(error)}`,
      filePath: filelistPath,
    });
    return [];
  } finally {
    throwIfCancelled(signal);
  }
}

export async function discoverProjectSources(
  options: DiscoverProjectOptions,
): Promise<DiscoveredProject> {
  const root = path.resolve(options.root);
  const excludes = options.exclude ?? [];
  const diagnostics: ProjectDiagnostic[] = [...options.configuration.diagnostics];
  const sources = new Map<string, ProjectSourceFile>();
  const addSource = (file: ProjectSourceFile): void => {
    const key = canonicalPath(file.path);
    const existing = sources.get(key);
    if (!existing) {
      sources.set(key, file);
      return;
    }
    if (file.libraryNames === undefined) return;
    sources.set(key, {
      ...existing,
      libraryNames: [
        ...new Set([
          ...(existing.libraryNames ?? []),
          ...file.libraryNames,
        ]),
      ],
    });
  };

  const compilerMetadata = orderedCompilerSourceMetadata(
    options.configuration.compilerFilelists,
  );
  const hasVeribleConfiguration = options.configuration.veribleFilelist !== undefined
    || options.configuration.veribleFiles !== undefined;
  const selectedVeribleFiles = hasVeribleConfiguration
    ? await veribleSources(options.configuration, root, diagnostics, options.signal)
    : [];
  const explicitSources = options.configuration.explicitSources ?? [];
  const hasExplicitSelection = selectedVeribleFiles.length > 0
    || explicitSources.length > 0
    || options.configuration.compilerFilelists.length > 0
    || options.configuration.vhdlLibraries.some((library) => library.files.length > 0);

  for (const source of explicitSources) {
    addSource(source);
  }

  if (selectedVeribleFiles.length > 0) {
    for (const file of await includeConfiguredFiles(
      selectedVeribleFiles,
      "verible-filelist",
      diagnostics,
      options.signal,
    )) {
      addSource(file);
    }
  }
  for (const file of await includeConfiguredFiles(
    compilerMetadata.files,
    "compiler-filelist",
    diagnostics,
    options.signal,
  )) {
    addSource(file);
  }

  for (const library of options.configuration.vhdlLibraries) {
    for (const file of await includeConfiguredFiles(
      library.files,
      "vhdl-library",
      diagnostics,
      options.signal,
      [library.name],
    )) {
      addSource(file);
    }
  }

  let scanTruncated = false;
  if (!hasExplicitSelection) {
    const scanned = await scanRoot(
      root,
      excludes,
      options.maxFiles ?? 10_000,
      options.signal,
      options.ownsScanPath,
    );
    diagnostics.push(...scanned.diagnostics);
    scanTruncated = scanned.truncated;
    for (const file of scanned.files) {
      const language = languageForPath(file);
      if (language) addSource({ path: file, language, origin: "scan" });
    }
  }

  const orderedSources = [...sources.values()];
  return {
    root,
    sources: orderedSources,
    orderedSources,
    compilerFilelists: options.configuration.compilerFilelists,
    includeDirectories: options.configuration.includeDirectories
      ?? compilerMetadata.includeDirectories,
    defines: options.configuration.defines ?? compilerMetadata.defines,
    vhdlLibraries: options.configuration.vhdlLibraries,
    diagnostics,
    truncated: scanTruncated
      || diagnostics.some((diagnostic) => diagnostic.code === "limit"),
  };
}
