import {
  normalizeName,
  type NavigationLanguage,
  type NavigationSource,
  type SourceToken,
  type SymbolTarget,
} from "../navigation/SourceModel";
import { resolveNavigationSymbol } from "../navigation/NavigationIndex";

/**
 * Pure, preview-first rename planning over already-parsed navigation sources.
 *
 * The planner never reads or writes the filesystem and does not import VS Code:
 * callers receive ranges that a host can turn into a WorkspaceEdit. Identity is
 * only accepted when the existing navigation resolver can establish it; every
 * other occurrence with the same spelling makes the whole plan refuse instead
 * of producing a best-effort partial rename.
 */

/** One declaration selected by the user, addressed by URI and spelling. */
export interface RenameTarget {
  /** URI of the file that contains the requested declaration. */
  readonly uri: string;
  /** Exact source spelling of the declaration (escaped identifiers included). */
  readonly name: string;
  /** Optional declaration offset used to disambiguate same-name declarations. */
  readonly offset?: number;
  /** Optional scope id used to disambiguate same-name declarations. */
  readonly scope?: number;
}

export interface RenameRequest {
  /** Parsed navigation sources visible to the caller; order does not matter. */
  readonly sources: readonly NavigationSource[];
  readonly target: RenameTarget;
  readonly newName: string;
}

export type RenameEditKind = "declaration" | "reference";

/** One text replacement in a single file. Offsets are UTF-16 source offsets. */
export interface RenameEdit {
  readonly start: number;
  readonly end: number;
  readonly oldText: string;
  readonly newText: string;
  readonly kind: RenameEditKind;
}

/** Edits for one file, ordered by ascending start offset. */
export interface RenameFileEdits {
  readonly uri: string;
  readonly edits: readonly RenameEdit[];
}

export type RenameRefusalCode =
  | "name-collision"
  | "invalid-new-name"
  | "target-missing"
  | "target-ambiguous"
  | "unsupported-language"
  | "unsupported-target"
  | "macro-generated"
  | "ambiguous-reference"
  | "unresolved-reference"
  | "unsupported-construct";

export interface RenameSourceLocation {
  readonly uri: string;
  readonly offset: number;
  /** 1-based line number. */
  readonly line: number;
  /** 1-based column number. */
  readonly column: number;
}

/** A same-name declaration offered when the target itself is ambiguous. */
export interface RenameCandidate {
  readonly uri: string;
  readonly offset: number;
  readonly kind: string;
  readonly declaration: string;
}

export interface RenameRefusal {
  readonly code: RenameRefusalCode;
  readonly message: string;
  readonly location?: RenameSourceLocation;
  readonly candidates?: readonly RenameCandidate[];
}

/** Deterministic, human-reviewable rename proposal; no edit has been applied. */
export interface RenamePreview {
  readonly oldName: string;
  readonly newName: string;
  readonly target: {
    readonly uri: string;
    readonly kind: string;
    readonly offset: number;
  };
  readonly files: readonly RenameFileEdits[];
  readonly fileCount: number;
  readonly editCount: number;
  readonly declarationCount: number;
  readonly referenceCount: number;
  readonly summary: string;
}

export type RenamePlan =
  | { readonly ok: true; readonly preview: RenamePreview }
  | { readonly ok: false; readonly refusal: RenameRefusal };

interface MacroRegion {
  readonly start: number;
  readonly end: number;
}

type TargetResolution =
  | { readonly ok: true; readonly target: SymbolTarget }
  | { readonly ok: false; readonly refusal: RenameRefusal };

/**
 * Declaration kinds with an identity story in the current resolver. Every other
 * kind is refused instead of guessed; macro bodies and directives are refused
 * as macro-generated below. Functions, tasks, struct fields and labeled blocks
 * are intentionally absent: their references are not resolved conservatively
 * enough to rename them safely yet.
 */
const SUPPORTED_TARGET_KINDS: ReadonlySet<string> = new Set([
  "module", "interface", "package", "program", "class", "type",
  "port", "parameter", "variable", "instance", "enumMember",
]);

const SUPPORTED_TARGET_KIND_LIST = [...SUPPORTED_TARGET_KINDS].join(", ");

/** IEEE 1800 reserved words; identifiers in this set are never named or renamed. */
const VERILOG_KEYWORDS: ReadonlySet<string> = new Set([
  "accept_on", "alias", "always", "always_comb", "always_ff", "always_latch", "and",
  "assert", "assign", "assume", "automatic", "before", "begin", "bind", "bins",
  "binsof", "bit", "break", "buf", "bufif0", "bufif1", "byte", "case", "casex",
  "casez", "cell", "chandle", "checker", "class", "clocking", "cmos", "config",
  "const", "constraint", "context", "continue", "cover", "covergroup", "coverpoint",
  "cross", "deassign", "default", "defparam", "design", "disable", "dist", "do",
  "edge", "else", "end", "endcase", "endchecker", "endclass", "endclocking",
  "endconfig", "endfunction", "endgenerate", "endgroup", "endinterface",
  "endmodule", "endpackage", "endprimitive", "endprogram", "endproperty",
  "endspecify", "endsequence", "endtable", "endtask", "enum", "event",
  "eventually", "expect", "export", "extends", "extern", "final", "first_match",
  "for", "force", "foreach", "forever", "fork", "forkjoin", "function",
  "generate", "genvar", "global", "highz0", "highz1", "if", "iff", "ifnone",
  "ignore_bins", "illegal_bins", "implements", "implies", "import", "incdir",
  "include", "initial", "inout", "input", "inside", "instance", "int", "integer",
  "interconnect", "interface", "intersect", "join", "join_any", "join_none",
  "large", "let", "liblist", "library", "local", "localparam", "logic", "longint",
  "macromodule", "matches", "medium", "modport", "module", "nand", "negedge",
  "nettype", "new", "nexttime", "nmos", "nor", "noshowcancelled", "not", "notif0",
  "notif1", "null", "or", "output", "package", "packed", "parameter", "pmos",
  "posedge", "primitive", "priority", "program", "property", "protected", "pull0",
  "pull1", "pulldown", "pullup", "pulsestyle_ondetect", "pulsestyle_onevent",
  "pure", "rand", "randc", "randcase", "randsequence", "rcmos", "real", "realtime",
  "ref", "reg", "reject_on", "release", "repeat", "restrict", "return", "rnmos",
  "rpmos", "rtran", "rtranif0", "rtranif1", "s_always", "s_eventually",
  "s_nexttime", "s_until", "s_until_with", "scalared", "sequence", "shortint",
  "shortreal", "showcancelled", "signed", "small", "solve", "specify", "specparam",
  "static", "string", "strong", "strong0", "strong1", "struct", "super",
  "supply0", "supply1", "sync_accept_on", "sync_reject_on", "table", "tagged",
  "task", "this", "throughout", "time", "timeprecision", "timeunit", "tran",
  "tranif0", "tranif1", "tri", "tri0", "tri1", "triand", "trior", "trireg", "type",
  "typedef", "union", "unique", "unique0", "unsigned", "use", "uwire", "var",
  "vectored", "virtual", "void", "wait", "wait_order", "wand", "weak", "weak0",
  "weak1", "while", "wildcard", "wire", "with", "within", "wor", "xnor", "xor",
]);

/** Preprocessor directives whose whole logical line is macro-generated text. */
const MACRO_DIRECTIVES: ReadonlySet<string> = new Set([
  "define", "include", "ifdef", "ifndef", "elsif", "else", "endif", "undef",
  "timescale", "line", "default_nettype", "resetall", "celldefine",
  "endcelldefine", "begin_keywords", "end_keywords", "pragma", "unconnected_drive",
  "nounconnected_drive", "default_decay_time", "default_trireg_strength",
  "delay_mode_distributed", "delay_mode_path", "delay_mode_unit", "delay_mode_zero",
  "protect", "endprotect", "protected", "endprotected",
]);

/**
 * Plan a rename and return either a deterministic preview or a structured
 * refusal. The plan is pure: it only inspects the supplied parsed sources.
 */
export function planRename(request: RenameRequest): RenamePlan {
  const sources = uniqueSources(request.sources);
  const nameProblem = validateNewName(request.newName, request.target.name);
  if (nameProblem !== undefined) {
    return { ok: false, refusal: { code: "invalid-new-name", message: nameProblem } };
  }
  const resolution = resolveRenameTarget(sources, request.target);
  if (!resolution.ok) return { ok: false, refusal: resolution.refusal };
  const target = resolution.target;
  const language = target.source.language;
  if (normalizeName(target.symbol.name, language) === normalizeName(request.newName, language)) {
    return {
      ok: false,
      refusal: {
        code: "invalid-new-name",
        message: `"${request.newName}" is already the name of the target symbol`,
      },
    };
  }
  const conflict = crossLanguageConflict(sources, target);
  if (conflict !== undefined) {
    return {
      ok: false,
      refusal: {
        code: "unsupported-language",
        message: `"${target.symbol.name}" is also declared as a VHDL ${conflict.symbol.kind} in `
          + `${conflict.source.uri}; cross-language rename is not supported`,
        location: locationOf(sources, conflict.source.uri, conflict.symbol.start),
      },
    };
  }
  // Even an unresolved use of the proposed spelling might bind differently
  // after the edit. Refuse capture across imports and shadowed scopes.
  for (const source of sources) {
    const collision = source.tokens.find(t => t.identifier &&
      normalizeName(t.text, source.language) === normalizeName(request.newName, source.language));
    if (collision) return refuse(sources, "name-collision",
      `"${request.newName}" already occurs in ${source.uri}. Choose an unused name to avoid capture`,
      source.uri, collision.start);
  }
  return collectPreview(sources, target, request.newName);
}

function resolveRenameTarget(
  sources: readonly NavigationSource[],
  requested: RenameTarget,
): TargetResolution {
  const source = sources.find(file => file.uri === requested.uri);
  if (source === undefined) {
    return {
      ok: false,
      refusal: {
        code: "target-missing",
        message: `target file ${requested.uri} is not part of the parsed source set`,
      },
    };
  }
  if (source.language === "vhdl") {
    return {
      ok: false,
      refusal: {
        code: "unsupported-language",
        message: "rename planning for VHDL sources is not supported; no edit was planned",
        location: locationOf(sources, requested.uri, requested.offset ?? 0),
      },
    };
  }
  const language = source.language;
  const requestedName = normalizeName(requested.name, language);
  const sameName = uniqueTargets(source.symbols
    .filter(symbol => normalizeName(symbol.name, language) === requestedName)
    .filter(symbol => requested.scope === undefined || symbol.scope === requested.scope)
    .map(symbol => ({ source, symbol })));
  const offset = requested.offset;
  let candidates: readonly SymbolTarget[] = sameName;
  if (offset !== undefined) {
    const exact = sameName.filter(candidate => candidate.symbol.start === offset);
    const spanning = exact.length ? exact : sameName.filter(candidate =>
      candidate.symbol.declarationStart <= offset && offset <= candidate.symbol.declarationEnd);
    if (spanning.length) candidates = spanning;
    else {
      // The caller may point at a reference instead of the declaration; use the
      // existing resolver, but only accept same-name declarations it identifies.
      candidates = uniqueTargets(resolveNavigationSymbol(source, offset, sources))
        .filter(candidate => normalizeName(candidate.symbol.name, candidate.source.language) === requestedName)
        .filter(candidate => requested.scope === undefined || candidate.symbol.scope === requested.scope);
    }
  }
  if (!candidates.length) {
    const where = offset === undefined ? requested.uri : `${requested.uri} at offset ${offset}`;
    return {
      ok: false,
      refusal: {
        code: "target-missing",
        message: `no declaration named "${requested.name}" was found in ${where}`,
        ...(offset === undefined ? {} : { location: locationOf(sources, requested.uri, offset) }),
      },
    };
  }
  if (candidates.length > 1) {
    return {
      ok: false,
      refusal: {
        code: "target-ambiguous",
        message: `${candidates.length} declarations named "${requested.name}" match; `
          + "pass a declaration offset or scope to select exactly one",
        candidates: candidates.map(candidateOf).sort(compareCandidates),
      },
    };
  }
  const [chosen] = candidates;
  if (chosen.symbol.kind === "macro" || isInsideMacroRegion(chosen.source, chosen.symbol.start)) {
    return {
      ok: false,
      refusal: {
        code: "macro-generated",
        message: `"${chosen.symbol.name}" is declared in macro-generated text; rename is refused`,
        location: locationOf(sources, chosen.source.uri, chosen.symbol.start),
      },
    };
  }
  if (normalizeName(chosen.symbol.name, chosen.source.language) === "") {
    return {
      ok: false,
      refusal: { code: "target-missing", message: "the resolved declaration has an empty name" },
    };
  }
  if (!SUPPORTED_TARGET_KINDS.has(chosen.symbol.kind)) {
    return {
      ok: false,
      refusal: {
        code: "unsupported-target",
        message: `renaming ${chosen.symbol.kind} symbols is not supported yet; `
          + `supported kinds are: ${SUPPORTED_TARGET_KIND_LIST}`,
        location: locationOf(sources, chosen.source.uri, chosen.symbol.start),
      },
    };
  }
  return { ok: true, target: chosen };
}

function collectPreview(
  sources: readonly NavigationSource[],
  target: SymbolTarget,
  newName: string,
): RenamePlan {
  const language = target.source.language;
  const family = languageFamily(language);
  const compatible = sources
    .filter(file => languageFamily(file.language) === family)
    .slice()
    .sort((left, right) => compareStrings(left.uri, right.uri));
  const editsByUri = new Map<string, RenameEdit[]>();
  for (const file of compatible) {
    const regions = macroRegions(file);
    for (let index = 0; index < file.tokens.length; index += 1) {
      const token = file.tokens[index];
      if (["port","variable"].includes(target.symbol.kind) && token.text === "." && file.tokens[index+1]?.text === "*") {
        return refuse(sources,"unsupported-construct","Wildcard port connections can bind by spelling",file.uri,token.start);
      }
      if (!token.identifier) continue;
      if (normalizeName(token.text, file.language) !== normalizeName(target.symbol.name, language)) continue;
      if (isInsideAny(regions, token.start)) {
        return refuse(sources, "macro-generated",
          `"${token.text}" appears in macro-generated text; refusing to rename it`, file.uri, token.start);
      }
      if (["port","variable"].includes(target.symbol.kind) && file.tokens[index-1]?.text === "." &&
          ["(",","].includes(file.tokens[index-2]?.text) && [")",","].includes(file.tokens[index+1]?.text)) {
        return refuse(sources,"unsupported-construct","Implicit port connections can bind by spelling",file.uri,token.start);
      }
      if (isAssignmentPatternKey(file.tokens, index)) {
        return refuse(sources, "unsupported-construct",
          `"${token.text}" appears as a SystemVerilog assignment-pattern member; `
          + "it cannot be distinguished from the target reference", file.uri, token.start);
      }
      const edit: RenameEdit = {
        start: token.start,
        end: token.end,
        oldText: token.text,
        newText: newName,
        kind: "reference",
      };
      if (file.uri === target.source.uri && token.start === target.symbol.start) {
        addEdit(editsByUri, file.uri, { ...edit, kind: "declaration" });
        continue;
      }
      const resolved = uniqueTargets(resolveNavigationSymbol(file, token.start, compatible));
      if (!resolved.length) {
        return refuse(sources, "unresolved-reference",
          `the resolver cannot establish what "${token.text}" refers to; refusing a partial rename`,
          file.uri, token.start);
      }
      const matchesTarget = resolved.filter(candidate => sameIdentity(candidate, target));
      if (resolved.length > 1) {
        if (matchesTarget.length) {
          const location = locationOf(sources, file.uri, token.start);
          return {
            ok: false,
            refusal: {
              code: "ambiguous-reference",
              message: `"${token.text}" at ${describeLocation(location)} resolves to `
                + `${resolved.length} declarations; refusing to guess which one to rename`,
              location,
              candidates: resolved.map(candidateOf).sort(compareCandidates),
            },
          };
        }
        continue;
      }
      if (!matchesTarget.length) continue;
      addEdit(editsByUri, file.uri, edit);
    }
  }
  if (!editsByUri.has(target.source.uri)) {
    return {
      ok: false,
      refusal: {
        code: "target-missing",
        message: `the declaration of "${target.symbol.name}" was not found while scanning`,
        location: locationOf(sources, target.source.uri, target.symbol.start),
      },
    };
  }
  const files: RenameFileEdits[] = [...editsByUri.entries()]
    .sort(([left], [right]) => compareStrings(left, right))
    .map(([uri, edits]) => ({
      uri,
      edits: edits.slice().sort((left, right) => left.start - right.start),
    }));
  let declarationCount = 0;
  let referenceCount = 0;
  for (const file of files) {
    for (const edit of file.edits) {
      if (edit.kind === "declaration") declarationCount += 1;
      else referenceCount += 1;
    }
  }
  const editCount = declarationCount + referenceCount;
  const fileCount = files.length;
  const preview: RenamePreview = {
    oldName: target.symbol.name,
    newName,
    target: {
      uri: target.source.uri,
      kind: target.symbol.kind,
      offset: target.symbol.start,
    },
    files,
    fileCount,
    editCount,
    declarationCount,
    referenceCount,
    summary: summarize(target.symbol.name, newName, fileCount, editCount, declarationCount, referenceCount),
  };
  return { ok: true, preview };
}

function refuse(
  sources: readonly NavigationSource[],
  code: RenameRefusalCode,
  message: string,
  uri: string,
  offset: number,
): RenamePlan {
  return {
    ok: false,
    refusal: { code, message, location: locationOf(sources, uri, offset) },
  };
}

function summarize(
  oldName: string,
  newName: string,
  fileCount: number,
  editCount: number,
  declarationCount: number,
  referenceCount: number,
): string {
  return `Rename "${oldName}" to "${newName}": ${editCount} ${plural(editCount, "edit")} in `
    + `${fileCount} ${plural(fileCount, "file")} (${declarationCount} `
    + `${plural(declarationCount, "declaration")}, ${referenceCount} `
    + `${plural(referenceCount, "reference")}).`;
}

function plural(count: number, singular: string): string {
  return count === 1 ? singular : `${singular}s`;
}

function validateNewName(newName: string, oldName: string): string | undefined {
  if (!newName) return "the new name is empty";
  if (newName === oldName) return `the new name "${newName}" is unchanged`;
  if (newName.startsWith("\\")) {
    if (!/^\\\S+$/u.test(newName)) return `"${newName}" is not a valid escaped Verilog identifier`;
    return undefined;
  }
  if (!/^[A-Za-z_][A-Za-z0-9_$]*$/u.test(newName)) {
    return `"${newName}" is not a valid Verilog identifier`;
  }
  if (VERILOG_KEYWORDS.has(newName)) return `"${newName}" is a reserved Verilog keyword`;
  return undefined;
}

function uniqueSources(sources: readonly NavigationSource[]): readonly NavigationSource[] {
  const byUri = new Map<string, NavigationSource>();
  for (const source of sources) {
    if (!byUri.has(source.uri)) byUri.set(source.uri, source);
  }
  return [...byUri.values()];
}

function uniqueTargets(targets: readonly SymbolTarget[]): readonly SymbolTarget[] {
  const seen = new Set<string>();
  const result: SymbolTarget[] = [];
  for (const target of targets) {
    const key = `${target.source.uri}\u0000${target.symbol.start}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(target);
  }
  return result;
}

function sameIdentity(left: SymbolTarget, right: SymbolTarget): boolean {
  return left.source.uri === right.source.uri && left.symbol.start === right.symbol.start;
}

function candidateOf(target: SymbolTarget): RenameCandidate {
  return {
    uri: target.source.uri,
    offset: target.symbol.start,
    kind: target.symbol.kind,
    declaration: target.symbol.declaration,
  };
}

function compareCandidates(left: RenameCandidate, right: RenameCandidate): number {
  return compareStrings(left.uri, right.uri) || left.offset - right.offset;
}

function compareStrings(left: string, right: string): number {
  if (left < right) return -1;
  return left > right ? 1 : 0;
}

function languageFamily(language: NavigationLanguage): string {
  return language === "vhdl" ? "vhdl" : "verilog";
}

function crossLanguageConflict(
  sources: readonly NavigationSource[],
  target: SymbolTarget,
): SymbolTarget | undefined {
  const name = normalizeName(target.symbol.name, "vhdl");
  for (const file of sources) {
    if (file.language !== "vhdl") continue;
    for (const symbol of file.symbols) {
      if (!["entity", "package"].includes(symbol.kind)) continue;
      if (normalizeName(symbol.name, "vhdl") === name) return { source: file, symbol };
    }
  }
  return undefined;
}

function addEdit(editsByUri: Map<string, RenameEdit[]>, uri: string, edit: RenameEdit): void {
  const edits = editsByUri.get(uri);
  if (edits === undefined) editsByUri.set(uri, [edit]);
  else edits.push(edit);
}

function locationOf(sources: readonly NavigationSource[], uri: string, offset: number): RenameSourceLocation {
  const text = sources.find(file => file.uri === uri)?.text ?? "";
  const clamped = Math.min(Math.max(offset, 0), text.length);
  const lineStart = text.lastIndexOf("\n", clamped - 1) + 1;
  const line = text.slice(0, clamped).split("\n").length;
  return { uri, offset: clamped, line, column: clamped - lineStart + 1 };
}

function describeLocation(location: RenameSourceLocation): string {
  return `${location.uri}:${location.line}:${location.column}`;
}

/** Ranges whose content is produced by the preprocessor and must not be rewritten. */
function macroRegions(source: NavigationSource): readonly MacroRegion[] {
  const tokens = source.tokens;
  const regions: MacroRegion[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    if (tokens[index].text !== "`") continue;
    const region = macroRegionAt(source, tokens, index);
    regions.push(region);
    while (index + 1 < tokens.length && tokens[index + 1].start < region.end) index += 1;
  }
  return regions;
}

function macroRegionAt(
  source: NavigationSource,
  tokens: readonly SourceToken[],
  index: number,
): MacroRegion {
  const start = tokens[index].start;
  const directive = tokens[index + 1];
  if (directive === undefined || !directive.identifier) {
    return { start, end: logicalLineEnd(source.text, tokens[index].end) };
  }
  if (MACRO_DIRECTIVES.has(directive.text.toLowerCase())) {
    return { start, end: logicalLineEnd(source.text, tokens[index].end) };
  }
  // A macro invocation: cover its argument list when present, otherwise the line.
  const open = tokens[index + 2];
  if (open?.text !== "(") return { start, end: logicalLineEnd(source.text, tokens[index].end) };
  let depth = 0;
  for (let cursor = index + 2; cursor < tokens.length; cursor += 1) {
    const word = tokens[cursor].text;
    if (word === "(") depth += 1;
    else if (word === ")") {
      depth -= 1;
      if (depth === 0) return { start, end: tokens[cursor].end };
    }
  }
  return { start, end: source.text.length };
}

/** End offset of a logical line, following backslash continuations. */
function logicalLineEnd(text: string, from: number): number {
  let cursor = from;
  for (;;) {
    const newline = text.indexOf("\n", cursor);
    if (newline < 0) return text.length;
    if (text.slice(cursor, newline).replace(/\r$/u, "").trimEnd().endsWith("\\")) {
      cursor = newline + 1;
      continue;
    }
    return newline;
  }
}

function isInsideAny(regions: readonly MacroRegion[], offset: number): boolean {
  return regions.some(region => region.start <= offset && offset < region.end);
}

function isInsideMacroRegion(source: NavigationSource, offset: number): boolean {
  return isInsideAny(macroRegions(source), offset);
}

/**
 * True for the member-name position of a SystemVerilog assignment pattern such
 * as `'{data: value}`. Assignment-pattern keys name a field, not the target, and
 * the navigation resolver cannot separate them from a namesake reference.
 */
function isAssignmentPatternKey(tokens: readonly SourceToken[], index: number): boolean {
  const previous = tokens[index - 1]?.text;
  if (previous !== "{" && previous !== ",") return false;
  if (previous === "{") return tokens[index - 2]?.text === "'";
  let depth = 0;
  for (let cursor = index - 2; cursor >= 0; cursor -= 1) {
    const word = tokens[cursor].text;
    if (word === "}") depth += 1;
    else if (word === "{") {
      if (depth === 0) return tokens[cursor - 1]?.text === "'";
      depth -= 1;
    }
  }
  return false;
}

export interface RenameUndo {
  readonly files: readonly RenameFileEdits[];
  readonly expected: ReadonlyMap<string,string>;
}

/** Validate UTF-16 ranges once for preview compilation and undo planning. */
export function projectEdits(original: string, file: RenameFileEdits) {
  let result = "";
  let cursor = 0;
  const inverse = file.edits.map((edit) => {
    if (
      !Number.isSafeInteger(edit.start) ||
      !Number.isSafeInteger(edit.end) ||
      edit.start < cursor ||
      edit.end < edit.start ||
      edit.end > original.length ||
      original.slice(edit.start, edit.end) !== edit.oldText
    ) {
      throw new Error("Stale or overlapping edit in " + file.uri);
    }
    result += original.slice(cursor, edit.start);
    const start = result.length;
    result += edit.newText;
    cursor = edit.end;
    return { start, end: result.length, oldText: edit.newText, newText: edit.oldText, kind: edit.kind };
  });
  return { text: result + original.slice(cursor), inverse };
}

export function inverseRename(preview: RenamePreview, texts: ReadonlyMap<string, string>): RenameUndo {
  const expected = new Map<string, string>();
  const files = preview.files.map((file) => {
    const original = texts.get(file.uri);
    if (original === undefined) throw new Error("Missing source " + file.uri);
    if (expected.has(file.uri)) throw new Error("Duplicate source " + file.uri);
    const { text, inverse } = projectEdits(original, file);
    expected.set(file.uri, text);
    return { uri: file.uri, edits: inverse };
  });
  return { files, expected };
}
