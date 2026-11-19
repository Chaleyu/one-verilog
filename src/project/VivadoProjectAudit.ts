import { readdirSync, statSync } from "node:fs";
import * as path from "node:path";

import {
  canonicalPath,
  isWithinRoot,
  languageForPath,
  matchesProjectExclude,
} from "./PathUtils";
import type { HdlLanguage, ProjectDiagnostic } from "./ProjectTypes";

/** Filesystem classification reported by the audit probe. */
export type VivadoProjectAuditFileKind =
  | "file"
  | "directory"
  | "missing"
  | "other"
  | "error";

/** Immediate directory child returned by the audit probe. */
export interface VivadoProjectAuditDirectoryEntry {
  readonly name: string;
  readonly kind: "file" | "directory" | "other";
}

/**
 * Minimal read-only filesystem surface used to audit a Vivado project.
 *
 * The probe never writes and never executes Vivado. Implementations must not
 * throw from `stat`; an unreadable path is reported as `"error"`. `readDirectory`
 * may throw and the audit converts that into an `unreadable` diagnostic.
 */
export interface VivadoProjectAuditProbe {
  stat(candidate: string): VivadoProjectAuditFileKind;
  readDirectory(candidate: string): readonly VivadoProjectAuditDirectoryEntry[];
}

/** Recorded project entry kinds that the drift report distinguishes. */
export type VivadoProjectAuditEntryKind = "hdl" | "constraint" | "ip" | "block-design";

/**
 * Recorded HDL source. Structurally compatible with `VivadoProjectSource`, so
 * a parsed `VivadoProjectModel` can be passed to `auditVivadoProject` directly.
 */
export interface VivadoProjectAuditSource {
  readonly path: string;
  readonly language: HdlLanguage;
  readonly fileSet?: string;
  readonly library?: string;
  /** Generated metadata when the project or caller already knows it. */
  readonly generated?: boolean;
}

/** Recorded non-HDL project file (constraint, IP archive, or block design). */
export interface VivadoProjectAuditFile {
  readonly path: string;
  readonly fileSet?: string;
  readonly generated?: boolean;
}

/**
 * Narrow structural input for `auditVivadoProject`.
 *
 * `VivadoProjectModel` satisfies this shape. IP and block-design arrays are
 * optional because the current `.xpr` parser does not record them yet; callers
 * that do know those entries can supply them without changing the parser.
 */
export interface VivadoProjectAuditModel {
  readonly xprPath?: string;
  readonly projectDirectory: string;
  readonly projectName?: string;
  readonly part?: string;
  readonly top?: string;
  readonly sources: readonly VivadoProjectAuditSource[];
  readonly constraintFiles?: readonly (string | VivadoProjectAuditFile)[];
  readonly ipFiles?: readonly (string | VivadoProjectAuditFile)[];
  readonly blockDesignFiles?: readonly (string | VivadoProjectAuditFile)[];
  readonly diagnostics?: readonly ProjectDiagnostic[];
}

/** One recorded entry with its on-disk state. */
export interface VivadoProjectAuditEntry {
  /** Absolute normalized path exactly as audited. */
  readonly path: string;
  /** Path relative to the audit root; omitted when the entry is outside the root. */
  readonly relativePath?: string;
  readonly kind: VivadoProjectAuditEntryKind;
  readonly fileSet?: string;
  readonly language?: HdlLanguage;
  readonly library?: string;
  readonly generated?: boolean;
  /** True when the probe confirmed the path exists, even if it is not a regular file. */
  readonly exists: boolean;
  readonly fileKind: VivadoProjectAuditFileKind;
  readonly insideRoot: boolean;
}

/** Machine-readable drift diagnostic codes. */
export type VivadoProjectAuditDiagnosticCode =
  | "missing"
  | "outside-root"
  | "unknown"
  | "duplicate"
  | "case-conflict"
  | "unreadable"
  | "limit";

export type VivadoProjectAuditSeverity = "error" | "warning" | "info";

/** Pure drift diagnostic; intentionally independent of VS Code and Vivado. */
export interface VivadoProjectAuditDiagnostic {
  readonly code: VivadoProjectAuditDiagnosticCode;
  readonly severity: VivadoProjectAuditSeverity;
  readonly message: string;
  readonly filePath?: string;
  readonly relatedFiles?: readonly string[];
}

/** Aggregate counters for previews and status text. */
export interface VivadoProjectAuditCounts {
  readonly recorded: number;
  readonly hdl: number;
  readonly constraints: number;
  readonly ip: number;
  readonly blockDesign: number;
  readonly missing: number;
  readonly outsideRoot: number;
  readonly untracked: number;
  readonly duplicateGroups: number;
  readonly caseConflictGroups: number;
}

/** Deterministic, read-only drift report for a parsed Vivado project model. */
export interface VivadoProjectAuditReport {
  readonly xprPath?: string;
  readonly projectDirectory: string;
  readonly projectName?: string;
  /** Root used for outside-root checks and the untracked scan. */
  readonly root: string;
  readonly part?: string;
  readonly top?: string;
  /** Recorded entries in model order: HDL sources, constraints, IP, block designs. */
  readonly entries: readonly VivadoProjectAuditEntry[];
  /** Recorded entries whose path does not exist, sorted by path. */
  readonly missing: readonly VivadoProjectAuditEntry[];
  /** Recorded entries outside the audit root, sorted by path. */
  readonly outsideRoot: readonly VivadoProjectAuditEntry[];
  /** Absolute paths of HDL files on disk that the project does not record, sorted by path. */
  readonly untracked: readonly string[];
  /** Groups of recorded paths that resolve to the same absolute path. */
  readonly duplicates: readonly (readonly string[])[];
  /** Groups of recorded paths that differ only by character case. */
  readonly caseConflicts: readonly (readonly string[])[];
  readonly counts: VivadoProjectAuditCounts;
  readonly diagnostics: readonly VivadoProjectAuditDiagnostic[];
  /** Parser diagnostics carried by the input model, preserved for preview. */
  readonly projectDiagnostics: readonly ProjectDiagnostic[];
  /** True when the untracked scan hit its safety limit. */
  readonly truncated: boolean;
}

/** Options for `auditVivadoProject`. */
export interface VivadoProjectAuditOptions {
  /** Root for outside-root checks and the untracked scan; defaults to `model.projectDirectory`. */
  readonly root?: string;
  /** Read-only filesystem probe; defaults to `createNodeVivadoProjectAuditProbe()`. */
  readonly probe?: VivadoProjectAuditProbe;
  /** Project exclude globs (same syntax as `matchesProjectExclude`) for the untracked scan. */
  readonly exclude?: readonly string[];
  /** Set false to skip scanning HDL files on disk; defaults to true. */
  readonly scanUntracked?: boolean;
  /** Safety limit for untracked HDL files; defaults to 10,000. */
  readonly maxUntrackedFiles?: number;
}

const DEFAULT_MAX_UNTRACKED_FILES = 10_000;

const IGNORED_SCAN_DIRECTORIES = new Set([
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

/** Vivado writes generated sources into these suffixed directories. */
const GENERATED_DIRECTORY_SUFFIXES: readonly string[] = [
  ".gen",
  ".runs",
  ".hw",
  ".cache",
  ".ip_user_files",
  ".sim",
  ".xil",
];

const KIND_LABEL: Readonly<Record<VivadoProjectAuditEntryKind, string>> = {
  hdl: "HDL source",
  constraint: "constraint",
  ip: "IP file",
  "block-design": "block design",
};

function comparePaths(left: string, right: string): number {
  const normalizedLeft = left.replaceAll("\\", "/");
  const normalizedRight = right.replaceAll("\\", "/");
  return normalizedLeft < normalizedRight ? -1 : normalizedLeft > normalizedRight ? 1 : 0;
}

function isMissingError(error: unknown): boolean {
  return typeof error === "object"
    && error !== null
    && "code" in error
    && (error.code === "ENOENT" || error.code === "ENOTDIR");
}

/**
 * Node-backed read-only probe. `stat` follows symbolic links, while directory
 * listings classify symbolic links as `"other"` so the scan never traverses them.
 */
export function createNodeVivadoProjectAuditProbe(): VivadoProjectAuditProbe {
  return {
    stat(candidate: string): VivadoProjectAuditFileKind {
      try {
        const info = statSync(candidate);
        if (info.isFile()) return "file";
        if (info.isDirectory()) return "directory";
        return "other";
      } catch (error) {
        return isMissingError(error) ? "missing" : "error";
      }
    },
    readDirectory(candidate: string): readonly VivadoProjectAuditDirectoryEntry[] {
      return readdirSync(candidate, { withFileTypes: true }).map((entry) => ({
        name: entry.name,
        kind: entry.isFile()
          ? "file"
          : entry.isDirectory()
            ? "directory"
            : "other",
      }));
    },
  };
}

function resolveRecordedPath(value: string, baseDirectory: string): string {
  const normalized = process.platform === "win32"
    ? value
    : value.replaceAll("\\", "/");
  return path.isAbsolute(normalized)
    ? path.normalize(normalized)
    : path.resolve(baseDirectory, normalized);
}

function relativeToRoot(root: string, candidate: string): string | undefined {
  if (!isWithinRoot(root, candidate)) return undefined;
  const relative = path.relative(root, candidate);
  return relative === "" ? path.basename(candidate) : relative;
}

function normalizeRecordedFiles(
  values: readonly (string | VivadoProjectAuditFile)[] | undefined,
): readonly VivadoProjectAuditFile[] {
  if (values === undefined) return [];
  return values.map((value) =>
    typeof value === "string" ? { path: value } : value);
}

function isIgnoredScanDirectory(name: string): boolean {
  const lower = name.toLowerCase();
  return IGNORED_SCAN_DIRECTORIES.has(lower)
    || GENERATED_DIRECTORY_SUFFIXES.some((suffix) => lower.endsWith(suffix));
}

interface UntrackedScanResult {
  readonly files: readonly string[];
  readonly truncated: boolean;
}

function scanUntrackedHdl(
  root: string,
  probe: VivadoProjectAuditProbe,
  excludes: readonly string[],
  limit: number,
  recordedKeys: ReadonlySet<string>,
  diagnostics: VivadoProjectAuditDiagnostic[],
): UntrackedScanResult {
  const files: string[] = [];
  const pending: string[] = [root];
  let truncated = false;
  while (pending.length > 0 && !truncated) {
    const directory = pending.pop();
    if (directory === undefined) continue;
    let children: readonly VivadoProjectAuditDirectoryEntry[];
    try {
      children = probe.readDirectory(directory);
    } catch (error) {
      diagnostics.push({
        code: "unreadable",
        severity: "warning",
        message: `Unable to scan ${directory}: ${error instanceof Error ? error.message : String(error)}`,
        filePath: directory,
      });
      continue;
    }
    const directories: string[] = [];
    const sortedChildren = [...children].sort((left, right) =>
      comparePaths(left.name, right.name));
    for (const child of sortedChildren) {
      const candidate = path.join(directory, child.name);
      if (matchesProjectExclude(root, candidate, excludes)) continue;
      if (child.kind === "directory") {
        if (!isIgnoredScanDirectory(child.name)) directories.push(candidate);
        continue;
      }
      if (child.kind !== "file" || languageForPath(child.name) === undefined) continue;
      if (recordedKeys.has(canonicalPath(candidate))) continue;
      files.push(candidate);
      if (files.length >= limit) {
        truncated = true;
        diagnostics.push({
          code: "limit",
          severity: "warning",
          message: `Untracked HDL scan stopped at the ${String(limit)} file safety limit.`,
          filePath: root,
        });
        break;
      }
    }
    for (const directoryPath of directories.reverse()) pending.push(directoryPath);
  }
  return { files: files.sort(comparePaths), truncated };
}

function findPathGroups(entries: readonly VivadoProjectAuditEntry[]): {
  readonly duplicates: readonly (readonly string[])[];
  readonly caseConflicts: readonly (readonly string[])[];
} {
  const groups = new Map<string, string[]>();
  for (const entry of entries) {
    const normalized = entry.path.replaceAll("\\", "/");
    const key = normalized.toLowerCase();
    const group = groups.get(key) ?? [];
    group.push(entry.path);
    groups.set(key, group);
  }
  const duplicates: string[][] = [];
  const caseConflicts: string[][] = [];
  for (const group of groups.values()) {
    const unique = [...new Set(group)];
    if (unique.length < group.length) {
      duplicates.push(unique.sort(comparePaths));
    }
    if (unique.length > 1) {
      caseConflicts.push(unique.sort(comparePaths));
    }
  }
  duplicates.sort((left, right) => comparePaths(left[0] ?? "", right[0] ?? ""));
  caseConflicts.sort((left, right) => comparePaths(left[0] ?? "", right[0] ?? ""));
  return { duplicates, caseConflicts };
}

/**
 * Compare recorded project entries with the local filesystem and report drift.
 *
 * The audit is pure with respect to project state: it never writes files, never
 * starts Vivado, and never parses constraint/IP/block-design formats. Only paths
 * and existence are inspected. Recorded entry order is preserved; every derived
 * list is sorted by path so equal inputs always produce equal reports.
 *
 * The untracked scan skips dependency/build directories and Vivado generated
 * directories (`*.gen`, `*.runs`, `*.hw`, `*.cache`, `*.ip_user_files`, `*.sim`,
 * `*.xil`). Pass `exclude` to skip more project-specific paths.
 */
export function auditVivadoProject(
  model: VivadoProjectAuditModel,
  options: VivadoProjectAuditOptions = {},
): VivadoProjectAuditReport {
  const projectDirectory = path.resolve(model.projectDirectory);
  const root = path.resolve(options.root ?? projectDirectory);
  const probe = options.probe ?? createNodeVivadoProjectAuditProbe();
  const diagnostics: VivadoProjectAuditDiagnostic[] = [];
  const entries: VivadoProjectAuditEntry[] = [];

  const appendEntry = (
    rawPath: string,
    kind: VivadoProjectAuditEntryKind,
    metadata: {
      readonly fileSet?: string;
      readonly language?: HdlLanguage;
      readonly library?: string;
      readonly generated?: boolean;
    },
  ): void => {
    const raw = rawPath.trim();
    const label = KIND_LABEL[kind];
    if (raw === "") {
      diagnostics.push({
        code: "unknown",
        severity: "warning",
        message: `Recorded ${label} entry has an empty path.`,
      });
      return;
    }
    const resolved = resolveRecordedPath(raw, projectDirectory);
    const fileKind = probe.stat(resolved);
    const exists = fileKind !== "missing" && fileKind !== "error";
    const relativePath = relativeToRoot(root, resolved);
    const language = metadata.language;
    if (kind === "hdl") {
      const extensionLanguage = languageForPath(resolved);
      if (language === undefined || extensionLanguage === undefined || extensionLanguage !== language) {
        diagnostics.push({
          code: "unknown",
          severity: "warning",
          message: `Recorded HDL source has an unsupported or mismatched language extension: ${resolved}`,
          filePath: resolved,
        });
      }
    }
    if (fileKind === "missing") {
      diagnostics.push({
        code: "missing",
        severity: "error",
        message: `Recorded ${label} is missing on disk: ${resolved}`,
        filePath: resolved,
      });
    } else if (fileKind === "error") {
      diagnostics.push({
        code: "unreadable",
        severity: "warning",
        message: `Recorded ${label} cannot be inspected: ${resolved}`,
        filePath: resolved,
      });
    } else if (fileKind !== "file") {
      diagnostics.push({
        code: "unknown",
        severity: "warning",
        message: `Recorded ${label} is not a regular file: ${resolved}`,
        filePath: resolved,
      });
    }
    if (relativePath === undefined) {
      diagnostics.push({
        code: "outside-root",
        severity: "warning",
        message: `Recorded ${label} is outside the project root: ${resolved}`,
        filePath: resolved,
      });
    }
    entries.push({
      path: resolved,
      ...(relativePath === undefined ? {} : { relativePath }),
      kind,
      ...(metadata.fileSet === undefined ? {} : { fileSet: metadata.fileSet }),
      ...(language === undefined ? {} : { language }),
      ...(metadata.library === undefined ? {} : { library: metadata.library }),
      ...(metadata.generated === undefined ? {} : { generated: metadata.generated }),
      exists,
      fileKind,
      insideRoot: relativePath !== undefined,
    });
  };

  for (const source of model.sources) {
    appendEntry(source.path, "hdl", {
      ...(source.fileSet === undefined ? {} : { fileSet: source.fileSet }),
      language: source.language,
      ...(source.library === undefined ? {} : { library: source.library }),
      ...(source.generated === undefined ? {} : { generated: source.generated }),
    });
  }
  for (const file of normalizeRecordedFiles(model.constraintFiles)) {
    appendEntry(file.path, "constraint", {
      ...(file.fileSet === undefined ? {} : { fileSet: file.fileSet }),
      ...(file.generated === undefined ? {} : { generated: file.generated }),
    });
  }
  for (const file of normalizeRecordedFiles(model.ipFiles)) {
    appendEntry(file.path, "ip", {
      ...(file.fileSet === undefined ? {} : { fileSet: file.fileSet }),
      ...(file.generated === undefined ? {} : { generated: file.generated }),
    });
  }
  for (const file of normalizeRecordedFiles(model.blockDesignFiles)) {
    appendEntry(file.path, "block-design", {
      ...(file.fileSet === undefined ? {} : { fileSet: file.fileSet }),
      ...(file.generated === undefined ? {} : { generated: file.generated }),
    });
  }

  const missing = entries
    .filter((entry) => entry.fileKind === "missing")
    .sort((left, right) => comparePaths(left.path, right.path));
  const outsideRoot = entries
    .filter((entry) => !entry.insideRoot)
    .sort((left, right) => comparePaths(left.path, right.path));

  const pathGroups = findPathGroups(entries);
  for (const group of pathGroups.duplicates) {
    diagnostics.push({
      code: "duplicate",
      severity: "warning",
      message: `The same recorded path appears ${String(group.length)} times: ${group[0] ?? ""}`,
      ...(group[0] === undefined ? {} : { filePath: group[0] }),
      relatedFiles: group,
    });
  }
  for (const group of pathGroups.caseConflicts) {
    diagnostics.push({
      code: "case-conflict",
      severity: "error",
      message: `Recorded paths differ only by character case: ${group.join(", ")}`,
      ...(group[0] === undefined ? {} : { filePath: group[0] }),
      relatedFiles: group,
    });
  }

  const recordedKeys = new Set(entries.map((entry) => canonicalPath(entry.path)));
  const maxUntrackedFiles = Math.max(
    1,
    Math.trunc(options.maxUntrackedFiles ?? DEFAULT_MAX_UNTRACKED_FILES),
  );
  const scan = options.scanUntracked === false
    ? { files: [] as readonly string[], truncated: false }
    : scanUntrackedHdl(
      root,
      probe,
      options.exclude ?? [],
      maxUntrackedFiles,
      recordedKeys,
      diagnostics,
    );

  const counts: VivadoProjectAuditCounts = {
    recorded: entries.length,
    hdl: entries.filter((entry) => entry.kind === "hdl").length,
    constraints: entries.filter((entry) => entry.kind === "constraint").length,
    ip: entries.filter((entry) => entry.kind === "ip").length,
    blockDesign: entries.filter((entry) => entry.kind === "block-design").length,
    missing: missing.length,
    outsideRoot: outsideRoot.length,
    untracked: scan.files.length,
    duplicateGroups: pathGroups.duplicates.length,
    caseConflictGroups: pathGroups.caseConflicts.length,
  };

  return {
    ...(model.xprPath === undefined ? {} : { xprPath: model.xprPath }),
    projectDirectory,
    ...(model.projectName === undefined ? {} : { projectName: model.projectName }),
    root,
    ...(model.part === undefined ? {} : { part: model.part }),
    ...(model.top === undefined ? {} : { top: model.top }),
    entries,
    missing,
    outsideRoot,
    untracked: scan.files,
    duplicates: pathGroups.duplicates,
    caseConflicts: pathGroups.caseConflicts,
    counts,
    diagnostics,
    projectDiagnostics: model.diagnostics ?? [],
    truncated: scan.truncated,
  };
}
