import * as path from "node:path";

import { canonicalPath, isWithinRoot, languageForPath } from "./PathUtils";
import type { HdlLanguage } from "./ProjectTypes";

/** JSON schema identifier of a review-only repair plan. */
export const VIVADO_REPAIR_TCL_SCHEMA = "one-verilog.vivado-repair-tcl";

/** Recorded project entry kinds that a repair preview can classify. */
export type VivadoRepairTclEntryKind = "hdl" | "constraint" | "ip" | "block-design";

/** On-disk classification the audit recorded for an entry. */
export type VivadoRepairTclFileKind = "file" | "directory" | "missing" | "other" | "error";

/**
 * Recorded project entry with the audit's filesystem verdict.
 *
 * `VivadoProjectAuditEntry` satisfies this shape, so a `VivadoProjectAuditReport`
 * can be passed to `buildVivadoRepairTcl` directly. Nothing here reads the
 * filesystem again: existence is always the audit's recorded verdict.
 */
export interface VivadoRepairTclEntry {
  /** Absolute normalized path as audited. Relative paths are resolved against the project directory. */
  readonly path: string;
  readonly kind: VivadoRepairTclEntryKind;
  readonly fileSet?: string;
  readonly language?: HdlLanguage;
  /** Generated Vivado product (for example a generated IP wrapper). */
  readonly generated?: boolean;
  readonly exists: boolean;
  readonly fileKind?: VivadoRepairTclFileKind;
  readonly insideRoot: boolean;
}

/** Project metadata plus audited entries consumed by the repair preview. */
export interface VivadoRepairTclInput {
  /** Absolute project directory used for outside-root checks and relative inputs. */
  readonly projectDirectory: string;
  readonly xprPath?: string;
  readonly projectName?: string;
  readonly part?: string;
  readonly top?: string;
  /** Recorded entries in audit order. */
  readonly entries: readonly VivadoRepairTclEntry[];
  /** Optional model diagnostics; only their count is summarized in `notes`. */
  readonly diagnostics?: readonly { readonly message: string }[];
}

/**
 * Explicit repair requests. Every option is opt-in and defaults to "off", so a
 * default plan adds and removes nothing at all.
 */
export interface VivadoRepairTclOptions {
  /** HDL paths the caller explicitly wants added. Requires `addFileSet`. */
  readonly addFiles?: readonly string[];
  /** Vivado file set that receives `addFiles`; omit to keep the plan non-additive. */
  readonly addFileSet?: string;
  /** Recorded HDL paths the caller explicitly wants removed from the project records. */
  readonly removeFiles?: readonly string[];
  /** Emit `set_property top` for `input.top`; defaults to false. */
  readonly setTop?: boolean;
  /** Emit `update_compile_order`; defaults to false. */
  readonly updateCompileOrder?: boolean;
  /** File set targeted by `update_compile_order`; defaults to `addFileSet`, a recorded HDL file set, then `sources_1`. */
  readonly compileOrderFileSet?: string;
  /** Root for outside-root checks; defaults to `input.projectDirectory`. */
  readonly root?: string;
}

/** Why a requested record was not turned into a command. */
export type VivadoRepairTclBlockedReason =
  | "outside-root"
  | "non-hdl"
  | "missing"
  | "generated"
  | "already-recorded"
  | "not-recorded"
  | "duplicate"
  | "no-file-set"
  | "invalid";

/** One requested record the preview deliberately did not touch. */
export interface VivadoRepairTclBlockedItem {
  /** Absolute POSIX path when resolvable, otherwise the raw input text. */
  readonly path: string;
  readonly reason: VivadoRepairTclBlockedReason;
  readonly message: string;
}

/** Tcl command families the preview is allowed to emit. */
export type VivadoRepairTclCommandKind =
  | "add_files"
  | "remove_files"
  | "set_property"
  | "update_compile_order";

/** One review-only command with its rationale. */
export interface VivadoRepairTclCommand {
  readonly kind: VivadoRepairTclCommandKind;
  /** The rendered Tcl line. It is never executed by this module. */
  readonly line: string;
  readonly rationale: string;
  /** Absolute POSIX path for file-oriented commands. */
  readonly filePath?: string;
  readonly fileSet?: string;
  readonly top?: string;
}

/** Deterministic, review-only repair plan. */
export interface VivadoRepairTclPlan {
  readonly schema: typeof VIVADO_REPAIR_TCL_SCHEMA;
  readonly schemaVersion: 1;
  readonly projectDirectory: string;
  readonly xprPath?: string;
  readonly projectName?: string;
  readonly root: string;
  /** Complete Tcl preview text, including comments. Empty plans stay comment-only. */
  readonly script: string;
  /** Emitted commands in execution order: removals, additions, top, compile order. */
  readonly commands: readonly VivadoRepairTclCommand[];
  /** Requested or recorded records that produced no command, sorted by path. */
  readonly blocked: readonly VivadoRepairTclBlockedItem[];
  /** Human-readable limitations and fallbacks that are not path-specific. */
  readonly notes: readonly string[];
  /** One-line explanation of why the plan is empty or what it contains. */
  readonly explanation: string;
  /** True when no command was emitted. */
  readonly empty: boolean;
  /** True when the plan contains a `remove_files` command. */
  readonly destructive: boolean;
}

const KIND_LABEL: Readonly<Record<VivadoRepairTclEntryKind, string>> = {
  hdl: "HDL source",
  constraint: "constraint",
  ip: "IP file",
  "block-design": "block design",
};

const DEFAULT_COMPILE_ORDER_FILESET = "sources_1";

interface TargetPath {
  readonly resolved: string;
  readonly posix: string;
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Convert a host path to the POSIX spelling Vivado Tcl uses. */
function toPosixPath(value: string): string {
  return value.replaceAll("\\", "/");
}

function sanitizeComment(value: string): string {
  return value.replace(/[\r\n\t]+/gu, " ").trim();
}

function resolveRequestedPath(value: string, baseDirectory: string): string | undefined {
  const trimmed = value.trim();
  if (trimmed === "") return undefined;
  const normalized = process.platform === "win32"
    ? trimmed
    : trimmed.replaceAll("\\", "/");
  return path.isAbsolute(normalized)
    ? path.normalize(normalized)
    : path.resolve(baseDirectory, normalized);
}

/**
 * Quote one Tcl word so a path or name can never change command structure.
 *
 * Simple path characters stay bare for readability. Values without backslashes,
 * braces, or line breaks are brace-quoted, which Tcl treats literally. Anything
 * else is double-quoted with `\`, `"`, `$`, `[`, and `]` escaped, so neither
 * variable nor command substitution can be injected.
 */
export function quoteTclWord(value: string): string {
  if (value === "") return "{}";
  if (/^[A-Za-z0-9_./:+,@%-]+$/u.test(value)) return value;
  if (!/[\\{}\r\n\t]/u.test(value)) return `{${value}}`;
  const escaped = value
    .replaceAll("\\", "\\\\")
    .replaceAll("\"", "\\\"")
    .replaceAll("$", "\\$")
    .replaceAll("[", "\\[")
    .replaceAll("]", "\\]")
    .replaceAll("\n", "\\n")
    .replaceAll("\r", "\\r")
    .replaceAll("\t", "\\t");
  return `"${escaped}"`;
}

function renderScript(
  input: VivadoRepairTclInput,
  commands: readonly VivadoRepairTclCommand[],
  explanation: string,
): string {
  const lines: string[] = ["# one-verilog Vivado repair preview (review-only)"];
  lines.push(`# Project: ${sanitizeComment(input.xprPath ?? input.projectDirectory)}`);
  const projectName = input.projectName?.trim();
  if (projectName !== undefined && projectName !== "") {
    lines.push(`# Project name: ${sanitizeComment(projectName)}`);
  }
  const top = input.top?.trim();
  if (top !== undefined && top !== "") {
    lines.push(`# Recorded top: ${sanitizeComment(top)}`);
  }
  lines.push("# This file is a preview. one-verilog does not run Vivado and never executes Tcl.");
  lines.push("# Review every path and command in a Vivado Tcl console before sourcing this file.");
  lines.push("# Safety default: nothing is added or removed unless the caller explicitly requested it.");
  if (commands.length === 0) {
    lines.push("#");
    lines.push(`# No commands: ${sanitizeComment(explanation)}`);
  } else {
    lines.push("");
    for (const command of commands) {
      lines.push(`# ${sanitizeComment(command.rationale)}`);
      lines.push(command.line);
      lines.push("");
    }
    lines.pop();
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Build a deterministic, review-only Vivado repair Tcl preview from an audited
 * project model.
 *
 * The default plan is completely inert: no file is added or removed, the top
 * module is not set, and the compile order is not refreshed. Callers must opt in
 * per change. Even when they opt in, generated products, entries outside the
 * repair root, non-HDL entries, and recorded paths that are missing on disk are
 * reported in `blocked` instead of being emitted. The returned script is text
 * for human review only; this module never invokes Vivado or a shell.
 */
export function buildVivadoRepairTcl(
  input: VivadoRepairTclInput,
  options: VivadoRepairTclOptions = {},
): VivadoRepairTclPlan {
  const projectDirectory = path.resolve(input.projectDirectory);
  const root = path.resolve(options.root ?? projectDirectory);
  const notes: string[] = [];
  const blocked: VivadoRepairTclBlockedItem[] = [];
  const blockedKeys = new Set<string>();
  const addBlocked = (
    filePath: string,
    reason: VivadoRepairTclBlockedReason,
    message: string,
  ): void => {
    const key = `${reason}\u0000${filePath}`;
    if (blockedKeys.has(key)) return;
    blockedKeys.add(key);
    blocked.push({ path: filePath, reason, message });
  };

  interface RecordedEntry {
    readonly entry: VivadoRepairTclEntry;
    readonly resolved: string;
    readonly posix: string;
  }
  const recorded = new Map<string, RecordedEntry>();
  let duplicateRecordCount = 0;
  for (const entry of input.entries) {
    const resolved = resolveRequestedPath(entry.path, projectDirectory);
    if (resolved === undefined) {
      addBlocked(entry.path.trim(), "invalid", "A recorded project entry has an empty path.");
      continue;
    }
    const key = canonicalPath(resolved);
    if (recorded.has(key)) {
      duplicateRecordCount += 1;
      continue;
    }
    recorded.set(key, { entry, resolved, posix: toPosixPath(resolved) });
  }
  if (duplicateRecordCount > 0) {
    notes.push(
      `Ignored ${String(duplicateRecordCount)} duplicate recorded path(s); the first record of each path is used.`,
    );
  }
  const modelDiagnostics = input.diagnostics ?? [];
  if (modelDiagnostics.length > 0) {
    notes.push(
      `The project model reported ${String(modelDiagnostics.length)} diagnostic(s); review the audit before applying any repair.`,
    );
  }

  const removalTargets: TargetPath[] = [];
  const removedKeys = new Set<string>();
  const seenRemovals = new Set<string>();
  for (const raw of options.removeFiles ?? []) {
    const resolved = resolveRequestedPath(raw, projectDirectory);
    if (resolved === undefined) {
      addBlocked(raw.trim(), "invalid", "An empty removeFiles entry was ignored.");
      continue;
    }
    const key = canonicalPath(resolved);
    const posix = toPosixPath(resolved);
    if (seenRemovals.has(key)) {
      addBlocked(posix, "duplicate", `Duplicate path in removeFiles: ${posix}`);
      continue;
    }
    seenRemovals.add(key);
    const record = recorded.get(key);
    if (record === undefined) {
      addBlocked(
        posix,
        "not-recorded",
        `Refusing to remove a path that the audit does not record in the project: ${posix}`,
      );
      continue;
    }
    if (record.entry.generated === true) {
      addBlocked(
        posix,
        "generated",
        `Refusing to remove a generated product record: ${posix}`,
      );
      continue;
    }
    if (!record.entry.insideRoot || !isWithinRoot(root, resolved)) {
      addBlocked(
        posix,
        "outside-root",
        `Refusing to remove a recorded path outside the repair root: ${posix}`,
      );
      continue;
    }
    if (record.entry.kind !== "hdl") {
      addBlocked(
        posix,
        "non-hdl",
        `Only recorded HDL entries are managed by this repair preview; the recorded ${KIND_LABEL[record.entry.kind]} is left untouched: ${posix}`,
      );
      continue;
    }
    removedKeys.add(key);
    removalTargets.push({ resolved, posix });
  }
  removalTargets.sort((left, right) => compareText(left.posix, right.posix));

  const addFileSet = options.addFileSet?.trim();
  const hasAddFileSet = addFileSet !== undefined && addFileSet !== "";
  if ((options.addFiles?.length ?? 0) > 0 && !hasAddFileSet) {
    notes.push(
      "addFiles was supplied without addFileSet; no add_files commands were generated.",
    );
  }
  const additionTargets: TargetPath[] = [];
  const seenAdds = new Set<string>();
  for (const raw of options.addFiles ?? []) {
    const resolved = resolveRequestedPath(raw, projectDirectory);
    if (resolved === undefined) {
      addBlocked(raw.trim(), "invalid", "An empty addFiles entry was ignored.");
      continue;
    }
    const key = canonicalPath(resolved);
    const posix = toPosixPath(resolved);
    if (seenAdds.has(key)) {
      addBlocked(posix, "duplicate", `Duplicate path in addFiles: ${posix}`);
      continue;
    }
    seenAdds.add(key);
    if (!isWithinRoot(root, resolved)) {
      addBlocked(
        posix,
        "outside-root",
        `Refusing to add an HDL file outside the repair root: ${posix}`,
      );
      continue;
    }
    if (languageForPath(resolved) === undefined) {
      addBlocked(
        posix,
        "non-hdl",
        `Refusing to add a non-HDL path; only Verilog, SystemVerilog, or VHDL sources are added: ${posix}`,
      );
      continue;
    }
    const record = recorded.get(key);
    if (record !== undefined) {
      if (record.entry.generated === true) {
        addBlocked(
          posix,
          "generated",
          `Refusing to add a path recorded as a generated product: ${posix}`,
        );
      } else if (!record.entry.exists || record.entry.fileKind === "missing") {
        addBlocked(
          posix,
          "missing",
          `Refusing to add a recorded path that the audit reports missing on disk: ${posix}`,
        );
      } else {
        addBlocked(
          posix,
          "already-recorded",
          `The path is already recorded and present in the project, so no add_files command is needed: ${posix}`,
        );
      }
      continue;
    }
    if (!hasAddFileSet) {
      addBlocked(
        posix,
        "no-file-set",
        `No addFileSet was supplied, so this HDL file was not added: ${posix}`,
      );
      continue;
    }
    additionTargets.push({ resolved, posix });
  }
  additionTargets.sort((left, right) => compareText(left.posix, right.posix));

  for (const record of recorded.values()) {
    const key = canonicalPath(record.resolved);
    if (removedKeys.has(key)) continue;
    if (!record.entry.insideRoot || !isWithinRoot(root, record.resolved)) {
      addBlocked(
        record.posix,
        "outside-root",
        `Recorded ${KIND_LABEL[record.entry.kind]} is outside the repair root and is not touched: ${record.posix}`,
      );
    } else if (record.entry.generated === true) {
      addBlocked(
        record.posix,
        "generated",
        `Recorded ${KIND_LABEL[record.entry.kind]} is a generated product and is never added or removed by this preview: ${record.posix}`,
      );
    } else if (!record.entry.exists || record.entry.fileKind === "missing") {
      addBlocked(
        record.posix,
        "missing",
        `Recorded ${KIND_LABEL[record.entry.kind]} is missing on disk and cannot be re-added by add_files; restore the file or request an explicit removal: ${record.posix}`,
      );
    }
  }

  const commands: VivadoRepairTclCommand[] = [];
  for (const target of removalTargets) {
    commands.push({
      kind: "remove_files",
      line: `remove_files [get_files -quiet ${quoteTclWord(target.posix)}]`,
      rationale: "Remove an explicitly requested recorded HDL path from the project records. No file on disk is deleted.",
      filePath: target.posix,
    });
  }
  const addDestination = addFileSet ?? "";
  for (const target of additionTargets) {
    commands.push({
      kind: "add_files",
      line: `add_files -fileset ${quoteTclWord(addDestination)} -norecurse ${quoteTclWord(target.posix)}`,
      rationale: "Add an explicitly requested HDL source to the project without recursing into directories.",
      filePath: target.posix,
      fileSet: addDestination,
    });
  }

  const top = input.top?.trim();
  if (options.setTop === true) {
    if (top === undefined || top === "") {
      notes.push(
        "setTop was requested but no top module is recorded in the project model; no set_property command was generated.",
      );
    } else {
      commands.push({
        kind: "set_property",
        line: `set_property top ${quoteTclWord(top)} [current_fileset]`,
        rationale: "Set the project top module to the top recorded by the project model.",
        top,
      });
    }
  }

  if (options.updateCompileOrder === true) {
    const requestedFileSet = options.compileOrderFileSet?.trim();
    const fromAddFileSet = addFileSet ?? "";
    let compileOrderFileSet = requestedFileSet !== undefined && requestedFileSet !== ""
      ? requestedFileSet
      : fromAddFileSet;
    if (compileOrderFileSet === "") {
      const recordedFileSets = [...recorded.values()]
        .filter(({ entry }) =>
          entry.kind === "hdl"
          && entry.fileSet !== undefined
          && entry.fileSet.trim() !== "")
        .map(({ entry }) => entry.fileSet?.trim() ?? "")
        .sort(compareText);
      const firstFileSet = [...new Set(recordedFileSets)][0];
      if (firstFileSet === undefined) {
        compileOrderFileSet = DEFAULT_COMPILE_ORDER_FILESET;
        notes.push(
          `No recorded HDL file set was found; update_compile_order uses ${DEFAULT_COMPILE_ORDER_FILESET}. Review the file set before running the command.`,
        );
      } else {
        compileOrderFileSet = firstFileSet;
      }
    }
    commands.push({
      kind: "update_compile_order",
      line: `update_compile_order -fileset ${quoteTclWord(compileOrderFileSet)}`,
      rationale: "Refresh the compile order for a file set after the recorded changes.",
      fileSet: compileOrderFileSet,
    });
  }

  blocked.sort((left, right) =>
    compareText(left.path, right.path)
    || compareText(left.reason, right.reason)
    || compareText(left.message, right.message));

  const optionsEnabled = (options.addFiles?.length ?? 0) > 0
    || (options.removeFiles?.length ?? 0) > 0
    || options.setTop === true
    || options.updateCompileOrder === true;
  const explanation = commands.length > 0
    ? `${String(commands.length)} review-only command(s) generated; ${String(blocked.length)} item(s) reported as blocked. one-verilog never executes this script.`
    : optionsEnabled
      ? "No commands were generated because every requested change was blocked or unnecessary. Review the blocked items and notes, then retry with corrected options."
      : "No repair options were enabled. This preview adds or removes nothing unless the caller explicitly supplies addFiles with addFileSet, or removeFiles; setTop and updateCompileOrder stay off by default.";

  return {
    schema: VIVADO_REPAIR_TCL_SCHEMA,
    schemaVersion: 1,
    projectDirectory,
    ...(input.xprPath === undefined ? {} : { xprPath: input.xprPath }),
    ...(input.projectName === undefined ? {} : { projectName: input.projectName }),
    root,
    script: renderScript(input, commands, explanation),
    commands,
    blocked,
    notes,
    explanation,
    empty: commands.length === 0,
    destructive: commands.some((command) => command.kind === "remove_files"),
  };
}
