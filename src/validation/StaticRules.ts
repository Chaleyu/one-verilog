/**
 * Conservative static lint rules for Verilog/SystemVerilog source text.
 *
 * The analyzer is intentionally syntactic. It never claims to be an
 * elaboration or simulation engine: constructs whose meaning depends on macro
 * expansion, generate elaboration, interfaces or (cross-file) module semantics
 * are reported in `skipped` with an explicit code instead of being guessed.
 *
 * No VS Code imports are allowed here; the function is a pure text-to-result
 * transform. `elapsedMs` is only populated when the caller explicitly asks for
 * it, so ordinary calls stay deterministic.
 */
import { performance } from "node:perf_hooks";

import {
  tokenizeSource,
  type NavigationLanguage,
  type SourceToken,
} from "../navigation/SourceModel";

export type StaticRulesLanguage = "verilog" | "systemverilog";
export type StaticRuleSeverity = "error" | "warning" | "information" | "hint";

export interface StaticRuleDiagnostic {
  /** Stable rule id such as SCR001. */
  readonly code: string;
  readonly severity: StaticRuleSeverity;
  /** One-based source line. */
  readonly line: number;
  /** One-based source column, in UTF-16 code units like the rest of the host. */
  readonly column: number;
  readonly endLine?: number;
  readonly endColumn?: number;
  readonly message: string;
}

export interface StaticRuleSkip {
  /** Stable skip id such as SCR-SKIP-MACRO-USE. */
  readonly code: string;
  readonly line: number;
  readonly column: number;
  readonly message: string;
}

export interface StaticRuleOptions {
  /**
   * When true the result also contains elapsedMs. Defaults to false so two
   * calls with the same input are exactly comparable.
   */
  readonly includeElapsedMs?: boolean;
}

export interface StaticRuleResult {
  readonly diagnostics: readonly StaticRuleDiagnostic[];
  readonly skipped: readonly StaticRuleSkip[];
  readonly elapsedMs?: number;
}

export const STATIC_RULE_CODES = Object.freeze({
  implicitNet: "SCR001",
  widthMismatch: "SCR002",
  multipleDrivers: "SCR003",
  blockingInSequential: "SCR004",
  latchInference: "SCR005",
  duplicateDeclaration: "SCR006",
  duplicateContinuousAssignment: "SCR007",
  duplicateAlwaysAssignment: "SCR008",
  caseWithoutDefault: "SCR009",
  incompleteSensitivity: "SCR010",
  unusedInputPort: "SCR011",
  undrivenOutput: "SCR012",
  constantWidthMismatch: "SCR013",
  mixedAssignments: "SCR014",
  assignToInput: "SCR015",
  nonblockingInCombinational: "SCR016",
  selfAssignment: "SCR017",
  bitwiseCondition: "SCR018",
  emptyAlways: "SCR019",
  portWidthMismatch: "SCR020",
  alwaysFfWithoutEvent: "SCR021",
  assignToParameter: "SCR022",
  continuousAssignToReg: "SCR023",
} as const);

export const STATIC_SKIP_CODES = Object.freeze({
  language: "SCR-SKIP-LANGUAGE",
  macroDefinition: "SCR-SKIP-MACRO-DEFINITION",
  macroConditional: "SCR-SKIP-MACRO-CONDITIONAL",
  macroUse: "SCR-SKIP-MACRO-USE",
  preprocessor: "SCR-SKIP-PREPROCESSOR",
  generate: "SCR-SKIP-GENERATE",
  interface: "SCR-SKIP-INTERFACE",
  unsupported: "SCR-SKIP-UNSUPPORTED",
  initial: "SCR-SKIP-INITIAL",
  unknownStatement: "SCR-SKIP-UNKNOWN-STATEMENT",
  unknownWidth: "SCR-SKIP-UNKNOWN-WIDTH",
  externalModule: "SCR-SKIP-EXTERNAL-MODULE",
  missingPort: "SCR-SKIP-MISSING-PORT",
  implicitNet: "SCR-SKIP-IMPLICIT-NET",
  implicitRead: "SCR-SKIP-IMPLICIT-READ",
  instanceArray: "SCR-SKIP-INSTANCE-ARRAY",
  duplicateModule: "SCR-SKIP-DUPLICATE-MODULE",
  driverOverlap: "SCR-SKIP-DRIVER-OVERLAP",
  unusedInput: "SCR-SKIP-UNUSED-INPUT",
  undrivenOutput: "SCR-SKIP-UNDRIVEN-OUTPUT",
  latchAnalysis: "SCR-SKIP-LATCH-ANALYSIS",
  sensitivity: "SCR-SKIP-SENSITIVITY",
} as const);

/** IEEE 1364/1800 reserved words, shared with the rename planner's list. */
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

const DIRECTIONS: ReadonlySet<string> = new Set(["input", "output", "inout", "ref"]);
const NET_TYPES: ReadonlySet<string> = new Set([
  "wire", "tri", "tri0", "tri1", "triand", "trior", "trireg", "wand", "wor",
  "uwire", "supply0", "supply1", "interconnect",
]);
const DATA_TYPES: ReadonlySet<string> = new Set([
  "reg", "logic", "bit", "byte", "shortint", "int", "longint", "integer",
  "time", "real", "realtime", "shortreal", "string", "event", "chandle",
  "struct", "union", "enum",
]);
const DECLARATION_STARTS: ReadonlySet<string> = new Set([
  ...DIRECTIONS, ...NET_TYPES, ...DATA_TYPES,
  "parameter", "localparam", "genvar", "typedef", "specparam", "nettype",
]);
const DECLARATION_MODIFIERS: ReadonlySet<string> = new Set([
  "automatic", "static", "const", "var",
]);
const ALWAYS_STARTS = new Set(["always", "always_ff", "always_comb", "always_latch"]);
const OPEN_BRACKETS = new Set(["(", "[", "{"]);
const MACRO_DIRECTIVES: ReadonlySet<string> = new Set([
  "define", "include", "ifdef", "ifndef", "elsif", "else", "endif", "undef",
  "timescale", "line", "default_nettype", "resetall", "celldefine",
  "endcelldefine", "begin_keywords", "end_keywords", "pragma", "unconnected_drive",
  "nounconnected_drive", "default_decay_time", "default_trireg_strength",
  "delay_mode_distributed", "delay_mode_path", "delay_mode_unit", "delay_mode_zero",
  "protect", "endprotect", "protected", "endprotected",
]);
const CONDITIONAL_DIRECTIVES: ReadonlySet<string> = new Set(["ifdef", "ifndef"]);
const STATEMENT_MODIFIERS: ReadonlySet<string> = new Set(["unique", "unique0", "priority"]);
const UNSUPPORTED_FILE_BLOCKS = new Map<string, string>([
  ["package", "endpackage"],
  ["program", "endprogram"],
  ["class", "endclass"],
  ["checker", "endchecker"],
  ["primitive", "endprimitive"],
  ["config", "endconfig"],
  ["property", "endproperty"],
  ["sequence", "endsequence"],
  ["covergroup", "endgroup"],
  ["clocking", "endclocking"],
  ["function", "endfunction"],
  ["task", "endtask"],
]);
const MAX_DRIVER_PAIR_DIAGNOSTICS = 16;
const MAX_REPLICATION_TARGETS = 4096;

interface Width {
  readonly known: boolean;
  readonly bits?: number;
  readonly reason?: string;
}

type SelectInfo =
  | { readonly kind: "full" }
  | { readonly kind: "bits"; readonly low: number; readonly high: number }
  | { readonly kind: "unknown" };

type Direction = "input" | "output" | "inout" | "ref";

interface DeclInfo {
  readonly name: string;
  readonly tokenIndex: number;
  readonly kind: "port" | "signal" | "parameter" | "localparam" | "genvar" | "type" | "event";
  readonly direction?: Direction;
  readonly width: Width;
  readonly netType?: string;
  readonly dataType?: string;
  readonly isArray: boolean;
  readonly initializer?: { readonly start: number; readonly end: number };
}

interface PortInfo {
  readonly name: string;
  tokenIndex: number;
  declarationTokenIndex: number;
  direction?: Direction;
  width: Width;
  netType?: string;
  dataType?: string;
  readonly isAnsi: boolean;
  isArray: boolean;
  declared: boolean;
}

interface TargetRef {
  readonly name: string;
  readonly tokenIndex: number;
  readonly select: SelectInfo;
  /** Token ranges for bracket expressions, scanned for read references. */
  readonly selectorRanges: readonly { readonly start: number; readonly end: number }[];
}

interface AssignmentInfo {
  readonly kind: "procedural" | "continuous" | "initializer" | "initial" | "instance-output";
  readonly op: "=" | "<=";
  readonly targets: readonly TargetRef[];
  readonly rhsStart: number;
  readonly rhsEnd: number;
  readonly tokenIndex: number;
  readonly blockId?: number;
}

interface DriverInfo {
  readonly kind: AssignmentInfo["kind"];
  readonly name: string;
  readonly tokenIndex: number;
  readonly select: SelectInfo;
  readonly blockId?: number;
}

interface CaseInfo {
  readonly tokenIndex: number;
  readonly hasDefault: boolean;
}

interface ConditionInfo {
  readonly tokenIndex: number;
  readonly start: number;
  readonly end: number;
}

interface ReadRef {
  readonly name: string;
  readonly tokenIndex: number;
}

interface StmtNode {
  readonly kind: "block" | "if" | "case" | "loop" | "assign" | "other" | "unknown";
  readonly tokenIndex: number;
  readonly items?: readonly StmtNode[];
  readonly thenBranch?: StmtNode;
  readonly elseBranch?: StmtNode;
  readonly caseItems?: readonly { readonly stmt: StmtNode; readonly isDefault: boolean }[];
  readonly hasDefault?: boolean;
  readonly body?: StmtNode;
  readonly targetNames?: readonly string[];
}

interface StatementContext {
  readonly assignments: AssignmentInfo[];
  readonly cases: CaseInfo[];
  readonly conditions: ConditionInfo[];
  readonly reads: ReadRef[];
  readonly localNames: Set<string>;
  readonly loopNames: Set<string>;
  unknown: boolean;
  unknownToken?: number;
  hasMacro: boolean;
}

interface SensitivityInfo {
  readonly star: boolean;
  readonly names: ReadonlySet<string>;
  readonly hasEdge: boolean;
  readonly hasSensitivity: boolean;
}

interface RawInstance {
  readonly moduleName: string;
  readonly moduleNameIndex: number;
  readonly instanceName: string;
  readonly instanceNameIndex: number;
  readonly connectionStart: number;
  readonly connectionEnd: number;
  readonly unsupportedArray: boolean;
}

interface ModuleInfo {
  readonly name: string;
  readonly nameIndex: number;
  readonly keywordIndex: number;
  readonly headerStart: number;
  readonly headerEnd: number;
  readonly bodyStart: number;
  readonly bodyEnd: number;
  ansiPorts: boolean;
  readonly ports: PortInfo[];
  readonly portByName: Map<string, PortInfo>;
  readonly declarations: DeclInfo[];
  readonly declarationByName: Map<string, DeclInfo>;
  readonly localParameters: Map<string, number>;
  readonly assignments: AssignmentInfo[];
  readonly continuousAssigns: AssignmentInfo[];
  readonly alwaysBlocks: AlwaysBlockInfo[];
  readonly instances: RawInstance[];
  readonly drivers: DriverInfo[];
  readonly implicitTargets: { readonly name: string; readonly tokenIndex: number }[];
  readonly implicitReadRanges: { readonly start: number; readonly end: number }[];
  opaqueConstants: boolean;
  readonly declarationTokens: Set<number>;
  readonly ignoredUsageTokens: Set<number>;
  readonly writeTokens: Set<number>;
  readonly uncertainNames: Set<string>;
  readonly uncertainCodes: Set<string>;
  nextBlockId: number;
  hasMacroTokens: boolean;
}

interface AlwaysBlockInfo {
  readonly id: number;
  readonly keywordIndex: number;
  readonly kind: "sequential" | "combinational" | "latch";
  readonly sensitivity: SensitivityInfo;
}

interface WalkResult {
  readonly node: StmtNode;
  readonly end: number;
}

interface SensitivityParseResult {
  readonly info: SensitivityInfo;
  readonly end: number;
}

class LineMap {
  private readonly starts: number[];

  constructor(text: string) {
    this.starts = [0];
    for (let index = 0; index < text.length; index += 1) {
      if (text.charCodeAt(index) === 10) this.starts.push(index + 1);
    }
  }

  position(offset: number): { readonly line: number; readonly column: number } {
    const starts = this.starts;
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (starts[middle] <= offset) low = middle;
      else high = middle - 1;
    }
    return { line: low + 1, column: offset - starts[low] + 1 };
  }
}

function knownWidth(bits: number): Width {
  return { known: true, bits: Math.max(0, Math.trunc(bits)) };
}

function unknownWidth(reason: string): Width {
  return { known: false, reason };
}

function isWordToken(token: SourceToken | undefined): boolean {
  return token !== undefined
    && token.identifier
    && !VERILOG_KEYWORDS.has(token.text)
    && !token.text.startsWith("$");
}

function isIdentifierToken(token: SourceToken | undefined): boolean {
  return token !== undefined && token.identifier && !token.text.startsWith("$");
}

function buildJumpTable(tokens: readonly SourceToken[]): Int32Array {
  const jump = new Int32Array(tokens.length);
  jump.fill(-1);
  const stacks: number[][] = [[], [], []];
  const indexOf = new Map<string, number>([["(", 0], ["[", 1], ["{", 2]]);
  const closeIndex = new Map<string, number>([[")", 0], ["]", 1], ["}", 2]]);
  for (let index = 0; index < tokens.length; index += 1) {
    const open = indexOf.get(tokens[index].text);
    if (open !== undefined) {
      stacks[open].push(index);
      continue;
    }
    const close = closeIndex.get(tokens[index].text);
    if (close === undefined) continue;
    const opening = stacks[close].pop();
    if (opening !== undefined) {
      jump[opening] = index;
      jump[index] = opening;
    }
  }
  return jump;
}

interface IntegerLiteral {
  readonly value?: number;
  readonly size?: number;
}

function parseIntegerLiteral(text: string): IntegerLiteral | undefined {
  const normalized = text.replace(/_/gu, "");
  const based = /^(\d+)?'([sS])?([dDhHbBoO])([0-9a-fA-FxXzZ?]+)$/u.exec(normalized);
  if (based) {
    const size = based[1] === undefined ? undefined : Number.parseInt(based[1], 10);
    const digits = based[4];
    if (/[xXzZ?]/u.test(digits)) return { size };
    const radix = based[3].toLowerCase() === "d" ? 10
      : based[3].toLowerCase() === "h" ? 16
        : based[3].toLowerCase() === "o" ? 8 : 2;
    const value = Number.parseInt(digits, radix);
    if (!Number.isFinite(value)) return { size };
    return size === undefined ? { value } : { value, size };
  }
  if (/^\d+$/u.test(normalized)) {
    const value = Number.parseInt(normalized, 10);
    return Number.isFinite(value) ? { value } : undefined;
  }
  return undefined;
}

class StaticRuleAnalyzer {
  private readonly text: string;
  private readonly tokens: readonly SourceToken[];
  private readonly jump: Int32Array;
  private readonly lineMap: LineMap;
  private readonly macroMask: Uint8Array;
  private readonly skipMask: Uint8Array;
  private readonly macroPrefix: Uint32Array;
  private readonly skipRecords: { readonly code: string; readonly tokenIndex: number; readonly message: string }[] = [];
  private readonly skipKeys = new Set<string>();
  private readonly diagnostics: StaticRuleDiagnostic[] = [];
  private readonly diagnosticKeys = new Set<string>();
  private readonly modules: ModuleInfo[] = [];
  private readonly moduleByName = new Map<string, ModuleInfo>();

  constructor(text: string, language: StaticRulesLanguage) {
    this.text = text;
    this.tokens = tokenizeSource(text, language as NavigationLanguage);
    this.jump = buildJumpTable(this.tokens);
    this.lineMap = new LineMap(text);
    this.macroMask = new Uint8Array(this.tokens.length);
    this.skipMask = new Uint8Array(this.tokens.length);
    this.macroPrefix = new Uint32Array(this.tokens.length + 1);
  }

  analyze(): StaticRuleResult {
    this.collectSkips();
    for (let index = 0; index < this.tokens.length; index += 1) {
      this.macroPrefix[index + 1] = this.macroPrefix[index] + (this.macroMask[index] === 1 ? 1 : 0);
    }
    this.collectModules();
    for (const module of this.modules) this.parseModule(module);
    for (const module of this.modules) this.resolveInstances(module);
    for (const module of this.modules) {
      this.collectUncertainNames(module);
      this.runImplicitRules(module);
      this.collectUsage(module);
      this.runDriverRules(module);
    }
    this.diagnostics.sort(compareDiagnostics);
    const skipped = this.skipRecords.map((record) => this.toSkip(record));
    skipped.sort(compareSkips);
    return { diagnostics: this.diagnostics, skipped };
  }

  // ---------------------------------------------------------------------------
  // Skip collection
  // ---------------------------------------------------------------------------

  private collectSkips(): void {
    this.collectConditionalMacroRegions();
    this.collectMacroDirectivesAndUses();
    this.collectFileLevelBlocks();
  }

  private collectConditionalMacroRegions(): void {
    const stack: number[] = [];
    for (let index = 0; index < this.tokens.length; index += 1) {
      if (this.tokens[index].text !== "`") continue;
      const directive = this.tokens[index + 1]?.text;
      if (directive === undefined || !isIdentifierToken(this.tokens[index + 1])) continue;
      if (CONDITIONAL_DIRECTIVES.has(directive)) {
        stack.push(index);
      } else if (directive === "endif") {
        const start = stack.pop();
        if (start !== undefined) {
          this.markRange(
            start,
            this.directiveLineEnd(index),
            "SCR-SKIP-MACRO-CONDITIONAL",
            "conditional compilation region; both branches are ignored for static rules",
          );
        }
      }
    }
    for (const start of stack) {
      this.markRange(
        start,
        this.tokens.length - 1,
        "SCR-SKIP-MACRO-CONDITIONAL",
        "unterminated conditional compilation region",
      );
    }
  }

  private directiveLineEnd(tokenIndex: number): number {
    const token = this.tokens[tokenIndex];
    if (token === undefined) return Math.max(0, this.tokens.length - 1);
    const lineEnd = this.text.indexOf("\n", token.start);
    if (lineEnd < 0) return Math.max(0, this.tokens.length - 1);
    let end = tokenIndex;
    while (end + 1 < this.tokens.length && this.tokens[end + 1].start < lineEnd) end += 1;
    return end;
  }

  private collectMacroDirectivesAndUses(): void {
    for (let index = 0; index < this.tokens.length; index += 1) {
      if (this.skipMask[index] === 1 || this.tokens[index].text !== "`") continue;
      const nameToken = this.tokens[index + 1];
      if (nameToken === undefined || !nameToken.identifier) {
        this.markRange(index, index, "SCR-SKIP-PREPROCESSOR", "stray preprocessor token");
        continue;
      }
      const directive = nameToken.text;
      if (directive === "define") {
        let lineEnd = this.text.indexOf("\n", nameToken.start);
        while (lineEnd >= 0 && this.text.slice(this.tokens[index].start, lineEnd).trimEnd().endsWith("\\")) {
          lineEnd = this.text.indexOf("\n", lineEnd + 1);
        }
        if (lineEnd < 0) lineEnd = this.text.length;
        let end = index;
        while (end + 1 < this.tokens.length && this.tokens[end + 1].start < lineEnd) end += 1;
        this.markRange(index, end, "SCR-SKIP-MACRO-DEFINITION", "macro definition is not expanded");
        continue;
      }
      if (MACRO_DIRECTIVES.has(directive)) {
        let lineEnd = this.text.indexOf("\n", nameToken.start);
        if (lineEnd < 0) lineEnd = this.text.length;
        let end = index;
        while (end + 1 < this.tokens.length && this.tokens[end + 1].start < lineEnd) end += 1;
        this.markRange(index, end, "SCR-SKIP-PREPROCESSOR", `preprocessor directive '${directive}' is not interpreted`);
        continue;
      }
      let end = index + 1;
      const next = this.tokens[index + 2];
      if (next !== undefined && next.text === "(") {
        const close = this.jump[index + 2];
        if (close >= 0) end = close;
      }
      this.markRange(index, end, "SCR-SKIP-MACRO-USE", `macro '${directive}' is not expanded`);
    }
  }

  private collectFileLevelBlocks(): void {
    let index = 0;
    while (index < this.tokens.length) {
      if (this.skipMask[index] === 1) {
        index += 1;
        continue;
      }
      const text = this.tokens[index].text;
      if (text === "interface" && this.tokens[index - 1]?.text !== "virtual") {
        if (this.tokens[index + 1]?.text === "class") {
          const end = this.findKeywordBlock(index + 1, new Set(["class"]), new Set(["endclass"]));
          this.markRange(index, end, "SCR-SKIP-UNSUPPORTED", "interface class is not analyzed");
          index = end + 1;
          continue;
        }
        const end = this.findKeywordBlock(index, new Set(["interface"]), new Set(["endinterface"]));
        this.markRange(index, end, "SCR-SKIP-INTERFACE", "interface body is not analyzed by module rules");
        index = end + 1;
        continue;
      }
      const close = UNSUPPORTED_FILE_BLOCKS.get(text);
      if (close !== undefined) {
        const end = this.findKeywordBlock(index, new Set([text]), new Set([close]));
        this.markRange(index, end, "SCR-SKIP-UNSUPPORTED", `'${text}' construct is not analyzed by module rules`);
        index = end + 1;
        continue;
      }
      index += 1;
    }
  }

  private markRange(start: number, end: number, code: string, message: string): void {
    if (this.tokens.length === 0) return;
    const from = Math.max(0, Math.min(start, this.tokens.length - 1));
    const to = Math.max(from, Math.min(end, this.tokens.length - 1));
    for (let index = from; index <= to; index += 1) this.skipMask[index] = 1;
    this.addSkip(code, from, message);
  }

  private addSkip(code: string, tokenIndex: number, message: string): void {
    const token = this.tokens[tokenIndex];
    if (token === undefined) return;
    const key = `${code}|${token.start}|${message}`;
    if (this.skipKeys.has(key)) return;
    this.skipKeys.add(key);
    this.skipRecords.push({ code, tokenIndex, message });
  }

  private toSkip(record: { readonly code: string; readonly tokenIndex: number; readonly message: string }): StaticRuleSkip {
    const token = this.tokens[record.tokenIndex];
    const position = this.lineMap.position(token?.start ?? 0);
    return { code: record.code, line: position.line, column: position.column, message: record.message };
  }

  private addDiagnostic(
    code: string,
    severity: StaticRuleSeverity,
    offset: number,
    message: string,
    endOffset?: number,
  ): void {
    const start = this.lineMap.position(offset);
    const key = `${code}|${start.line}|${start.column}|${message}`;
    if (this.diagnosticKeys.has(key)) return;
    this.diagnosticKeys.add(key);
    const diagnostic: StaticRuleDiagnostic = {
      code,
      severity,
      line: start.line,
      column: start.column,
      message,
    };
    if (endOffset !== undefined) {
      const end = this.lineMap.position(endOffset);
      this.diagnostics.push({ ...diagnostic, endLine: end.line, endColumn: end.column });
    } else {
      this.diagnostics.push(diagnostic);
    }
  }

  // ---------------------------------------------------------------------------
  // Token helpers
  // ---------------------------------------------------------------------------

  private hasMacro(start: number, end: number): boolean {
    if (start >= end) return false;
    return this.macroPrefix[Math.min(end, this.tokens.length)]
      > this.macroPrefix[Math.max(0, start)];
  }

  private findKeywordBlock(start: number, openWords: ReadonlySet<string>, closeWords: ReadonlySet<string>): number {
    let depth = 0;
    for (let index = start; index < this.tokens.length; index += 1) {
      const text = this.tokens[index].text;
      if (openWords.has(text)) {
        depth += 1;
      } else if (closeWords.has(text)) {
        depth -= 1;
        if (depth <= 0) return index;
      }
    }
    return Math.max(0, this.tokens.length - 1);
  }

  private findTopLevelSemicolon(start: number, end: number): number {
    let index = start;
    while (index < end) {
      const text = this.tokens[index].text;
      if (OPEN_BRACKETS.has(text)) {
        const close = this.jump[index];
        if (close > index) {
          index = close + 1;
          continue;
        }
      }
      if (text === ";") return index;
      index += 1;
    }
    return -1;
  }

  private findTopLevelComma(start: number, end: number): number {
    let index = start;
    while (index < end) {
      const text = this.tokens[index].text;
      if (OPEN_BRACKETS.has(text)) {
        const close = this.jump[index];
        if (close > index) {
          index = close + 1;
          continue;
        }
      }
      if (text === ",") return index;
      index += 1;
    }
    return -1;
  }

  private findTopLevelEq(start: number, end: number): number {
    let index = start;
    while (index < end) {
      const text = this.tokens[index].text;
      if (OPEN_BRACKETS.has(text)) {
        const close = this.jump[index];
        if (close > index) {
          index = close + 1;
          continue;
        }
      }
      if (text === "=") return index;
      index += 1;
    }
    return -1;
  }

  private findTopLevelColon(start: number, end: number): number {
    let index = start;
    while (index < end) {
      const text = this.tokens[index].text;
      if (OPEN_BRACKETS.has(text)) {
        const close = this.jump[index];
        if (close > index) {
          index = close + 1;
          continue;
        }
      }
      if (text === ":" || text === ":=") return index;
      index += 1;
    }
    return -1;
  }

  private findTopLevelKeyword(start: number, end: number, words: ReadonlySet<string>): number {
    let index = start;
    while (index < end) {
      const text = this.tokens[index].text;
      if (OPEN_BRACKETS.has(text)) {
        const close = this.jump[index];
        if (close > index) {
          index = close + 1;
          continue;
        }
      }
      if (words.has(text)) return index;
      index += 1;
    }
    return -1;
  }

  private splitTopLevel(start: number, end: number): { readonly start: number; readonly end: number }[] {
    const ranges: { readonly start: number; readonly end: number }[] = [];
    let cursor = start;
    while (cursor <= end) {
      const comma = this.findTopLevelComma(cursor, end);
      const segmentEnd = comma < 0 ? end : comma;
      if (segmentEnd > cursor) ranges.push({ start: cursor, end: segmentEnd });
      if (comma < 0) break;
      cursor = comma + 1;
    }
    return ranges;
  }

  private declarationModifierStart(start: number, end: number): number {
    let index = start;
    while (index < end && DECLARATION_MODIFIERS.has(this.tokens[index].text)) index += 1;
    return index;
  }

  private findLastIdentifier(start: number, end: number): number {
    let result = -1;
    let index = start;
    while (index < end) {
      const text = this.tokens[index].text;
      if (OPEN_BRACKETS.has(text)) {
        const close = this.jump[index];
        if (close > index) {
          index = close + 1;
          continue;
        }
      }
      if (isWordToken(this.tokens[index])) result = index;
      index += 1;
    }
    return result;
  }

  private skipAttributes(start: number, end: number): number {
    let index = start;
    while (index + 1 < end && this.tokens[index].text === "(" && this.tokens[index + 1].text === "*") {
      const close = this.jump[index];
      if (close < 0) break;
      index = close + 1;
    }
    return index;
  }

  private statementEnd(start: number, limit: number): number {
    if (start >= limit) return start;
    const text = this.tokens[start].text;
    if (text === "begin") return this.findKeywordBlock(start, new Set(["begin"]), new Set(["end"])) + 1;
    if (text === "fork") {
      return this.findKeywordBlock(start, new Set(["fork"]), new Set(["join", "join_any", "join_none"])) + 1;
    }
    if (text === "case" || text === "casex" || text === "casez") {
      return this.findKeywordBlock(start, new Set(["case", "casex", "casez"]), new Set(["endcase"])) + 1;
    }
    if (text === "if") {
      const cursor = start + 1;
      if (this.tokens[cursor]?.text !== "(") return this.simpleStatementEnd(start, limit);
      const close = this.jump[cursor];
      if (close < 0) return limit;
      const thenEnd = this.statementEnd(close + 1, limit);
      if (this.tokens[thenEnd]?.text === "else") return this.statementEnd(thenEnd + 1, limit);
      return thenEnd;
    }
    if (text === "for" || text === "while" || text === "repeat") {
      const cursor = start + 1;
      if (this.tokens[cursor]?.text === "(") {
        const close = this.jump[cursor];
        if (close > cursor) return this.statementEnd(close + 1, limit);
      }
      return this.simpleStatementEnd(start, limit);
    }
    if (text === "foreach") {
      const cursor = start + 1;
      if (this.tokens[cursor]?.text === "(") {
        const close = this.jump[cursor];
        if (close > cursor) return this.statementEnd(close + 1, limit);
      }
      return this.simpleStatementEnd(start, limit);
    }
    if (text === "forever") return this.statementEnd(start + 1, limit);
    if (text === "do") {
      const bodyEnd = this.statementEnd(start + 1, limit);
      if (this.tokens[bodyEnd]?.text === "while") {
        const cursor = bodyEnd + 1;
        if (this.tokens[cursor]?.text === "(") {
          const close = this.jump[cursor];
          if (close > cursor) return close + 1 < limit && this.tokens[close + 1].text === ";"
            ? close + 2 : close + 1;
        }
      }
      return bodyEnd;
    }
    if (STATEMENT_MODIFIERS.has(text)) return this.statementEnd(start + 1, limit);
    if (text === "@") {
      const cursor = start + 1;
      if (this.tokens[cursor]?.text === "(") {
        const close = this.jump[cursor];
        if (close > cursor) return this.statementEnd(close + 1, limit);
      }
      return this.statementEnd(cursor + 1, limit);
    }
    if (text === "#") {
      const cursor = start + 1;
      if (this.tokens[cursor]?.text === "(") {
        const close = this.jump[cursor];
        if (close > cursor) return this.statementEnd(close + 1, limit);
      }
      return this.statementEnd(cursor + 1, limit);
    }
    if (text === "wait") {
      const cursor = start + 1;
      if (this.tokens[cursor]?.text === "(") {
        const close = this.jump[cursor];
        if (close > cursor) return this.statementEnd(close + 1, limit);
      }
      return this.simpleStatementEnd(start, limit);
    }
    return this.simpleStatementEnd(start, limit);
  }

  private simpleStatementEnd(start: number, limit: number): number {
    let index = start;
    while (index < limit) {
      const text = this.tokens[index].text;
      if (OPEN_BRACKETS.has(text)) {
        const close = this.jump[index];
        if (close > index) {
          index = close + 1;
          continue;
        }
      }
      if (text === ";") return index + 1;
      if (text === "end" || text === "endcase" || text === "join" || text === "join_any" || text === "join_none") {
        return index;
      }
      index += 1;
    }
    return limit;
  }

  // ---------------------------------------------------------------------------
  // Constant + width evaluation
  // ---------------------------------------------------------------------------

  private evalConstant(start: number, end: number, constants: ReadonlyMap<string, number>): number | undefined {
    const precedenceGroups: readonly (readonly string[])[] = [
      ["|"],
      ["^"],
      ["&"],
      ["<<", ">>"],
      ["+", "-"],
      ["*", "/", "%"],
    ];
    const evaluate = (from: number, to: number): number | undefined => {
      let cursor = from;
      let limit = to;
      while (cursor < limit - 1 && this.tokens[cursor].text === "(" && this.jump[cursor] === limit - 1) {
        cursor += 1;
        limit -= 1;
      }
      if (cursor >= limit) return undefined;
      for (const group of precedenceGroups) {
        let split = -1;
        let index = cursor;
        while (index < limit) {
          const text = this.tokens[index].text;
          if (OPEN_BRACKETS.has(text)) {
            const close = this.jump[index];
            if (close > index) {
              index = close + 1;
              continue;
            }
          }
          if (group.includes(text)) split = index;
          index += 1;
        }
        if (split > cursor) {
          const left = evaluate(cursor, split);
          const right = evaluate(split + 1, limit);
          if (left === undefined || right === undefined) return undefined;
          const operator = this.tokens[split].text;
          if ((operator === "/" || operator === "%") && right === 0) return undefined;
          if (operator === "|") return left | right;
          if (operator === "^") return left ^ right;
          if (operator === "&") return left & right;
          if (operator === "<<") return right >= 0 ? left * (2 ** right) : undefined;
          if (operator === ">>") return right >= 0 ? Math.floor(left / (2 ** right)) : undefined;
          if (operator === "+") return left + right;
          if (operator === "-") return left - right;
          if (operator === "*") return left * right;
          if (operator === "/") return Math.trunc(left / right);
          if (operator === "%") return left % right;
          return undefined;
        }
      }
      const first = this.tokens[cursor].text;
      if (first === "+" || first === "-" || first === "~") {
        const value = evaluate(cursor + 1, limit);
        if (value === undefined) return undefined;
        return first === "-" ? -value : first === "~" ? ~value : value;
      }
      if (cursor + 1 !== limit) return undefined;
      const token = this.tokens[cursor];
      if (token.identifier && !VERILOG_KEYWORDS.has(token.text) && !token.text.startsWith("$")) {
        return constants.get(token.text);
      }
      return parseIntegerLiteral(token.text)?.value;
    };
    const value = evaluate(start, end);
    if (value === undefined || !Number.isFinite(value)) return undefined;
    return value;
  }

  private parseDimensions(
    start: number,
    end: number,
    constants: ReadonlyMap<string, number>,
  ): { readonly present: boolean; readonly width: Width; readonly tokenIndex: number } {
    let width = knownWidth(1);
    let present = false;
    let unknownAt = -1;
    let index = start;
    while (index < end) {
      if (this.tokens[index].text === "[") {
        const close = this.jump[index];
        if (close < 0 || close > end) break;
        present = true;
        const innerStart = index + 1;
        const innerEnd = close;
        const topIndex = this.findTopLevelToken(innerStart, innerEnd, "+:");
        const bottomIndex = this.findTopLevelToken(innerStart, innerEnd, "-:");
        let dimensionWidth: number | undefined;
        if (topIndex >= 0 || bottomIndex >= 0) {
          const split = topIndex >= 0 ? topIndex : bottomIndex;
          const base = this.evalConstant(innerStart, split, constants);
          const amount = this.evalConstant(split + 2, innerEnd, constants);
          if (base !== undefined && amount !== undefined && amount > 0) dimensionWidth = amount;
        } else {
          const colon = this.findTopLevelColon(innerStart, innerEnd);
          if (colon >= 0 && colon + 1 < innerEnd) {
            const msb = this.evalConstant(innerStart, colon, constants);
            const lsb = this.evalConstant(colon + 1, innerEnd, constants);
            if (msb !== undefined && lsb !== undefined) dimensionWidth = Math.abs(msb - lsb) + 1;
          } else {
            // A packed dimension without a colon (for example [7]) is not a
            // statically comparable declared width; leave it unknown instead
            // of inventing a Verilog-2001 interpretation.
            dimensionWidth = undefined;
          }
        }
        if (dimensionWidth === undefined || dimensionWidth <= 0) {
          width = unknownWidth("non-constant packed dimension");
          if (unknownAt < 0) unknownAt = index;
        } else if (width.known) {
          width = knownWidth((width.bits ?? 0) * dimensionWidth);
        }
        index = close + 1;
        continue;
      }
      index += 1;
    }
    return { present, width, tokenIndex: unknownAt };
  }

  private findTopLevelToken(start: number, end: number, target: string): number {
    let index = start;
    while (index < end) {
      const text = this.tokens[index].text;
      if (OPEN_BRACKETS.has(text)) {
        const close = this.jump[index];
        if (close > index) {
          index = close + 1;
          continue;
        }
      }
      const combined = text + (this.tokens[index + 1]?.text ?? "");
      if (text === target || combined === target) return index;
      index += 1;
    }
    return -1;
  }

  private expressionWidth(start: number, end: number, module: ModuleInfo): Width {
    const trimmed = this.trimRange(start, end);
    if (trimmed.start >= trimmed.end) return unknownWidth("empty expression");
    if (this.hasMacro(trimmed.start, trimmed.end)) return unknownWidth("macro expression");
    let { start: cursor, end: limit } = trimmed;
    while (cursor < limit - 1 && this.tokens[cursor].text === "(") {
      const close = this.jump[cursor];
      if (close !== limit - 1) break;
      cursor += 1;
      limit -= 1;
    }
    if (cursor >= limit) return unknownWidth("empty expression");
    const first = this.tokens[cursor];
    if (cursor + 1 === limit) {
      if (isWordToken(first)) return this.identifierWidth(first.text, module);
      const literal = parseIntegerLiteral(first.text);
      if (literal?.size !== undefined) return knownWidth(literal.size);
      return unknownWidth("unsized constant or unknown token");
    }
    if (first.text === "{" && this.jump[cursor] === limit - 1) {
      return this.concatenationWidth(cursor, limit, module);
    }
    if (isWordToken(first) && this.tokens[cursor + 1].text === "(") {
      return unknownWidth("function call");
    }
    if (isWordToken(first) && this.tokens[cursor + 1].text === ".") {
      return unknownWidth("hierarchical reference");
    }
    if (first.text === "~" || first.text === "+" || first.text === "-") {
      return this.expressionWidth(cursor + 1, limit, module);
    }
    if (first.text === "!") return knownWidth(1);
    if (isWordToken(first) && this.tokens[cursor + 1].text === "[") {
      const select = this.parseSelects(cursor + 1, limit, module);
      if (select.extra) return unknownWidth("multi-dimensional selection");
      if (select.select.kind === "bits") {
        return knownWidth(select.select.high - select.select.low + 1);
      }
      return unknownWidth("unknown part select");
    }
    const topOperator = this.topLevelOperator(cursor, limit);
    if (topOperator !== -1) {
      const operator = this.tokens[topOperator].text;
      if (["==", "!=", "<", ">", "<=", ">=", "&&", "||", "===", "!==", "==?"].includes(operator)) {
        return knownWidth(1);
      }
      if (operator === "?") {
        const colon = this.findMatchingColon(topOperator + 1, limit);
        if (colon < 0) return unknownWidth("incomplete ternary");
        const left = this.expressionWidth(topOperator + 1, colon, module);
        const right = this.expressionWidth(colon + 1, limit, module);
        if (left.known && right.known) return knownWidth(Math.max(left.bits ?? 0, right.bits ?? 0));
        return unknownWidth("ternary branch width unknown");
      }
      return unknownWidth("compound expression");
    }
    return unknownWidth("unknown expression");
  }

  private concatenationWidth(start: number, end: number, module: ModuleInfo): Width {
    const innerStart = start + 1;
    const innerEnd = end - 1;
    if (innerStart >= innerEnd) return unknownWidth("empty concatenation");
    const first = this.tokens[innerStart];
    if (parseIntegerLiteral(first.text)?.size === undefined
      && /^\d+$/u.test(first.text)
      && innerStart + 1 < innerEnd
      && this.tokens[innerStart + 1].text === "{"
      && this.jump[innerStart + 1] === innerEnd - 1) {
      const count = Number.parseInt(first.text.replace(/_/gu, ""), 10);
      if (!Number.isFinite(count) || count <= 0) return unknownWidth("unknown replication count");
      const inner = this.expressionWidth(innerStart + 2, innerEnd - 1, module);
      if (!inner.known) return inner;
      return knownWidth(count * (inner.bits ?? 0));
    }
    const ranges = this.splitTopLevel(innerStart, innerEnd);
    if (ranges.length === 0) return unknownWidth("empty concatenation");
    let total = 0;
    for (const range of ranges) {
      const width = this.expressionWidth(range.start, range.end, module);
      if (!width.known) return width;
      total += width.bits ?? 0;
    }
    return knownWidth(total);
  }

  private identifierWidth(name: string, module: ModuleInfo): Width {
    const declaration = module.declarationByName.get(name);
    if (declaration === undefined) return unknownWidth("undeclared identifier");
    if (declaration.kind === "parameter" || declaration.kind === "localparam" || declaration.kind === "type") {
      return unknownWidth("non-signal declaration");
    }
    return declaration.width;
  }

  private topLevelOperator(start: number, end: number): number {
    let index = start;
    while (index < end) {
      const text = this.tokens[index].text;
      if (OPEN_BRACKETS.has(text)) {
        const close = this.jump[index];
        if (close > index) {
          index = close + 1;
          continue;
        }
      }
      if (["?", "+", "-", "*", "/", "%", "&", "|", "^", "==", "!=", "<", ">", "<=", ">=", "&&", "||"].includes(text)) {
        return index;
      }
      index += 1;
    }
    return -1;
  }

  private findMatchingColon(start: number, end: number): number {
    let depth = 0;
    for (let index = start; index < end; index += 1) {
      const text = this.tokens[index].text;
      if (text === "?") depth += 1;
      else if (text === ":") {
        if (depth === 0) return index;
        depth -= 1;
      }
    }
    return -1;
  }

  private trimRange(start: number, end: number): { readonly start: number; readonly end: number } {
    let cursor = start;
    while (cursor < end && this.tokens[cursor].text === ";") cursor += 1;
    let limit = end;
    while (limit > cursor && this.tokens[limit - 1].text === ";") limit -= 1;
    return { start: cursor, end: limit };
  }

  private parseSelects(start: number, end: number, module: ModuleInfo): { readonly select: SelectInfo; readonly extra: boolean; readonly ranges: { readonly start: number; readonly end: number }[] } {
    const ranges: { readonly start: number; readonly end: number }[] = [];
    let select: SelectInfo = { kind: "full" };
    let cursor = start;
    let count = 0;
    while (cursor < end && this.tokens[cursor].text === "[") {
      const close = this.jump[cursor];
      if (close < 0) {
        select = { kind: "unknown" };
        break;
      }
      count += 1;
      ranges.push({ start: cursor + 1, end: close });
      if (count === 1) {
        select = this.parseSelectDimension(cursor + 1, close, module);
      } else {
        select = { kind: "unknown" };
      }
      cursor = close + 1;
    }
    return { select, extra: cursor !== end || count > 1, ranges };
  }

  private parseSelectDimension(start: number, end: number, module: ModuleInfo): SelectInfo {
    const top = this.findTopLevelToken(start, end, "+:");
    const bottom = this.findTopLevelToken(start, end, "-:");
    if (top >= 0 || bottom >= 0) {
      const split = top >= 0 ? top : bottom;
      const base = this.evalConstant(start, split, module.localParameters);
      const amount = this.evalConstant(split + 2, end, module.localParameters);
      if (base === undefined || amount === undefined || amount <= 0) return { kind: "unknown" };
      if (top >= 0) return { kind: "bits", low: base, high: base + amount - 1 };
      return { kind: "bits", low: base - amount + 1, high: base };
    }
    const colon = this.findTopLevelColon(start, end);
    if (colon >= 0) {
      const msb = this.evalConstant(start, colon, module.localParameters);
      const lsb = this.evalConstant(colon + 1, end, module.localParameters);
      if (msb === undefined || lsb === undefined) return { kind: "unknown" };
      return { kind: "bits", low: Math.min(msb, lsb), high: Math.max(msb, lsb) };
    }
    const index = this.evalConstant(start, end, module.localParameters);
    if (index === undefined) return { kind: "unknown" };
    return { kind: "bits", low: index, high: index };
  }

  // ---------------------------------------------------------------------------
  // Module discovery and parsing
  // ---------------------------------------------------------------------------

  private collectModules(): void {
    let index = 0;
    while (index < this.tokens.length) {
      if (this.skipMask[index] === 1) {
        index += 1;
        continue;
      }
      const text = this.tokens[index].text;
      if (text !== "module" && text !== "macromodule") {
        index += 1;
        continue;
      }
      const nameIndex = index + 1;
      if (!isWordToken(this.tokens[nameIndex])) {
        index += 1;
        continue;
      }
      const name = this.tokens[nameIndex].text;
      const semicolon = this.findTopLevelSemicolon(nameIndex + 1, this.tokens.length);
      if (semicolon < 0) {
        this.addSkip("SCR-SKIP-UNSUPPORTED", index, "module header has no terminating semicolon");
        index += 1;
        continue;
      }
      const bodyEnd = this.findKeywordBlock(index, new Set(["module", "macromodule"]), new Set(["endmodule"]));
      if (bodyEnd <= semicolon) {
        this.addSkip("SCR-SKIP-UNSUPPORTED", index, "module has no endmodule");
        index = semicolon + 1;
        continue;
      }
      if (this.moduleByName.has(name)) {
        this.markRange(index, bodyEnd, "SCR-SKIP-DUPLICATE-MODULE", `duplicate module '${name}' is not analyzed`);
        index = bodyEnd + 1;
        continue;
      }
      const module: ModuleInfo = {
        name,
        nameIndex,
        keywordIndex: index,
        headerStart: index,
        headerEnd: semicolon,
        bodyStart: semicolon + 1,
        bodyEnd,
        ansiPorts: false,
        ports: [],
        portByName: new Map(),
        declarations: [],
        declarationByName: new Map(),
        localParameters: new Map(),
        assignments: [],
        continuousAssigns: [],
        alwaysBlocks: [],
        instances: [],
        drivers: [],
        implicitTargets: [],
        implicitReadRanges: [],
        opaqueConstants: false,
        declarationTokens: new Set(),
        ignoredUsageTokens: new Set(),
        writeTokens: new Set(),
        uncertainNames: new Set(),
        uncertainCodes: new Set(),
        nextBlockId: 0,
        hasMacroTokens: false,
      };
      this.modules.push(module);
      this.moduleByName.set(name, module);
      index = bodyEnd + 1;
    }
  }

  private parseModule(module: ModuleInfo): void {
    this.parseHeader(module);
    this.parseBody(module);
  }

  private parseHeader(module: ModuleInfo): void {
    let cursor = module.nameIndex + 1;
    if (this.tokens[cursor]?.text === "#") {
      const open = cursor + 1;
      if (this.tokens[open]?.text === "(") {
        const close = this.jump[open];
        if (close > open) {
          this.parseParameterList(module, open + 1, close);
          cursor = close + 1;
        }
      }
    }
    if (this.tokens[cursor]?.text === "(") {
      const close = this.jump[cursor];
      if (close > cursor) {
        this.parseHeaderPorts(module, cursor + 1, close);
      }
    }
  }

  private parseParameterList(module: ModuleInfo, start: number, end: number): void {
    for (const segment of this.splitTopLevel(start, end)) {
      const segmentStart = this.skipAttributes(segment.start, segment.end);
      if (segmentStart >= segment.end) continue;
      const eq = this.findTopLevelEq(segmentStart, segment.end);
      const contentEnd = eq < 0 ? segment.end : eq;
      const nameIndex = this.findLastIdentifier(segmentStart, contentEnd);
      if (nameIndex < 0) continue;
      const name = this.tokens[nameIndex].text;
      const keyword = this.tokens[segmentStart].text;
      const isLocal = keyword === "localparam";
      this.addDeclaration(module, {
        name,
        tokenIndex: nameIndex,
        kind: isLocal ? "localparam" : "parameter",
        width: unknownWidth("parameter value"),
        isArray: false,
      });
      if (isLocal && eq >= 0) {
        const value = this.evalConstant(eq + 1, segment.end, module.localParameters);
        if (value !== undefined) module.localParameters.set(name, value);
      }
    }
  }

  private parseHeaderPorts(module: ModuleInfo, start: number, end: number): void {
    const segments = this.splitTopLevel(start, end);
    if (segments.length === 0) return;
    const ansi = segments.some((segment) => {
      const clean = this.skipAttributes(segment.start, segment.end);
      return this.findTopLevelKeyword(clean, segment.end, DIRECTIONS) >= 0;
    });
    module.ansiPorts = ansi;
    if (!ansi) {
      for (const segment of segments) {
        const clean = this.skipAttributes(segment.start, segment.end);
        const nameIndex = this.findLastIdentifier(clean, segment.end);
        if (nameIndex < 0) continue;
        if (this.findTopLevelKeyword(clean, segment.end, new Set([".", "*"])) >= 0) {
          this.addSkip("SCR-SKIP-UNSUPPORTED", clean, "non-ANSI module header contains a non-identifier port item");
          continue;
        }
        const name = this.tokens[nameIndex].text;
        this.createPendingPort(module, name, nameIndex);
      }
      return;
    }
    let direction: Direction | undefined;
    let netType: string | undefined;
    let dataType: string | undefined;
    let inheritedWidth: Width = knownWidth(1);
    for (const segment of segments) {
      const clean = this.skipAttributes(segment.start, segment.end);
      if (clean >= segment.end) continue;
      const directionIndex = this.findTopLevelKeyword(clean, segment.end, DIRECTIONS);
      const contentEnd = this.findTopLevelEq(clean, segment.end);
      const nameIndex = this.findLastIdentifier(clean, contentEnd < 0 ? segment.end : contentEnd);
      if (nameIndex < 0) continue;
      const name = this.tokens[nameIndex].text;
      let hasOwnType = false;
      if (directionIndex >= 0) {
        direction = this.tokens[directionIndex].text as Direction;
        netType = undefined;
        dataType = undefined;
        hasOwnType = true;
      }
      const typeStart = directionIndex >= 0 ? directionIndex + 1 : clean;
      for (let index = typeStart; index < nameIndex; index += 1) {
        const text = this.tokens[index].text;
        if (OPEN_BRACKETS.has(text)) {
          const close = this.jump[index];
          if (close > index) {
            index = close;
            continue;
          }
        }
        if (NET_TYPES.has(text)) {
          netType = text;
          hasOwnType = true;
        } else if (DATA_TYPES.has(text)) {
          dataType = text;
          hasOwnType = true;
        } else if (isWordToken(this.tokens[index])) {
          // A user-defined type: width is unknown but the port is still real.
          dataType = text;
          hasOwnType = true;
        }
      }
      const dimensions = this.parseDimensions(clean, nameIndex, module.localParameters);
      let width: Width;
      if (dimensions.present) width = dimensions.width;
      else if (hasOwnType) width = this.defaultWidth(netType, dataType, direction !== undefined);
      else width = inheritedWidth;
      const unpacked = this.hasBracketBetween(nameIndex + 1, contentEnd < 0 ? segment.end : contentEnd);
      if (unpacked) width = unknownWidth("unpacked port dimension");
      if (!width.known) {
        this.addSkip("SCR-SKIP-UNKNOWN-WIDTH", nameIndex, `width of port '${name}' is not statically known`);
      }
      inheritedWidth = width;
      if (direction === undefined) {
        this.addSkip("SCR-SKIP-UNKNOWN-WIDTH", nameIndex, `direction of port '${name}' is not statically known`);
        continue;
      }
      this.addPort(module, {
        name,
        tokenIndex: nameIndex,
        declarationTokenIndex: nameIndex,
        direction,
        width,
        netType,
        dataType,
        isAnsi: true,
        isArray: unpacked,
        declared: true,
      });
    }
  }

  private createPendingPort(module: ModuleInfo, name: string, tokenIndex: number): void {
    if (module.portByName.has(name)) {
      this.addDiagnostic(
        "SCR006",
        "error",
        this.tokens[tokenIndex].start,
        `duplicate port declaration '${name}' in module '${module.name}'`,
      );
      return;
    }
    const port: PortInfo = {
      name,
      tokenIndex,
      declarationTokenIndex: tokenIndex,
      width: unknownWidth("non-ANSI port not yet declared"),
      isAnsi: false,
      isArray: false,
      declared: false,
    };
    module.ports.push(port);
    module.portByName.set(name, port);
  }

  private addPort(module: ModuleInfo, port: PortInfo): PortInfo {
    const existing = module.portByName.get(port.name);
    if (existing !== undefined) {
      this.addDiagnostic(
        "SCR006",
        "error",
        this.tokens[port.tokenIndex].start,
        `duplicate declaration of '${port.name}' in module '${module.name}'`,
      );
      return existing;
    }
    const declaration: DeclInfo = {
      name: port.name,
      tokenIndex: port.tokenIndex,
      kind: "port",
      direction: port.direction,
      width: port.width,
      netType: port.netType,
      dataType: port.dataType,
      isArray: port.isArray,
    };
    this.addDeclaration(module, declaration, false);
    module.ports.push(port);
    module.portByName.set(port.name, port);
    return port;
  }

  private addDeclaration(module: ModuleInfo, declaration: DeclInfo, reportDuplicate = true): boolean {
    const existing = module.declarationByName.get(declaration.name);
    if (existing !== undefined) {
      if (reportDuplicate) {
        const first = this.lineMap.position(this.tokens[existing.tokenIndex].start);
        this.addDiagnostic(
          "SCR006",
          "error",
          this.tokens[declaration.tokenIndex].start,
          `duplicate declaration of '${declaration.name}' in module '${module.name}' (first declared on line ${String(first.line)})`,
        );
      }
      return false;
    }
    module.declarationByName.set(declaration.name, declaration);
    module.declarations.push(declaration);
    module.declarationTokens.add(declaration.tokenIndex);
    if (declaration.kind === "event") {
      // Event variables have no synthesizable width; keep them out of width checks.
      return true;
    }
    return true;
  }

  private defaultWidth(netType: string | undefined, dataType: string | undefined, hasDirection: boolean): Width {
    const type = dataType ?? netType;
    if (type === "integer" || type === "int") return knownWidth(32);
    if (type === "byte") return knownWidth(8);
    if (type === "shortint") return knownWidth(16);
    if (type === "longint" || type === "time") return knownWidth(64);
    if (type === "bit" || type === "logic" || type === "reg") return knownWidth(1);
    if (netType !== undefined) return knownWidth(1);
    if (hasDirection) return knownWidth(1);
    if (dataType !== undefined) return unknownWidth("unknown data type");
    return unknownWidth("no known data type");
  }

  private hasBracketBetween(start: number, end: number): boolean {
    for (let index = start; index < end; index += 1) {
      if (this.tokens[index].text === "[") return true;
    }
    return false;
  }

  // ---------------------------------------------------------------------------
  // Module body
  // ---------------------------------------------------------------------------

  private parseBody(module: ModuleInfo): void {
    let index = module.bodyStart;
    while (index < module.bodyEnd) {
      if (this.skipMask[index] === 1) {
        index += 1;
        continue;
      }
      const text = this.tokens[index].text;
      if (text === ";") {
        index += 1;
        continue;
      }
      if (text === "(" && this.tokens[index + 1]?.text === "*") {
        const close = this.jump[index];
        index = close > index ? close + 1 : index + 1;
        continue;
      }
      if (ALWAYS_STARTS.has(text)) {
        index = this.parseAlways(module, index);
        continue;
      }
      if (text === "initial" || text === "final") {
        index = this.parseInitial(module, index, text === "initial");
        continue;
      }
      if (text === "generate") {
        const end = this.findKeywordBlock(index, new Set(["generate"]), new Set(["endgenerate"]));
        this.markRange(index, end, "SCR-SKIP-GENERATE", "generate region is not elaborated by static rules");
        index = end + 1;
        continue;
      }
      if (text === "if" || text === "for" || text === "case" || text === "casex" || text === "casez") {
        const end = this.statementEnd(index, module.bodyEnd);
        this.markRange(index, Math.max(index, end - 1), "SCR-SKIP-GENERATE", "implicit generate construct is not elaborated by static rules");
        index = end > index ? end : index + 1;
        continue;
      }
      if (text === "function" || text === "task") {
        const close = text === "function" ? "endfunction" : "endtask";
        const end = this.findKeywordBlock(index, new Set([text]), new Set([close]));
        this.markRange(index, end, "SCR-SKIP-UNSUPPORTED", `'${text}' body is not analyzed by module rules`);
        index = end + 1;
        continue;
      }
      if (text === "specify") {
        const end = this.findKeywordBlock(index, new Set(["specify"]), new Set(["endspecify"]));
        this.markRange(index, end, "SCR-SKIP-UNSUPPORTED", "specify block is not analyzed");
        index = end + 1;
        continue;
      }
      if (text === "typedef" || text === "nettype" || text === "import" || text === "export" || text === "defparam") {
        const end = this.statementEnd(index, module.bodyEnd);
        if (text === "import" || text === "export" || text === "typedef") module.opaqueConstants = true;
        this.markRange(index, Math.max(index, end - 1), "SCR-SKIP-UNSUPPORTED", `'${text}' declaration is not analyzed`);
        index = end > index ? end : index + 1;
        continue;
      }
      if (text === "module" || text === "macromodule" || text === "interface" || text === "package" || text === "program" || text === "class") {
        const end = this.statementEnd(index, module.bodyEnd);
        this.markRange(index, Math.max(index, end - 1), "SCR-SKIP-UNSUPPORTED", `nested '${text}' construct is not analyzed`);
        index = end > index ? end : index + 1;
        continue;
      }
      const declarationStart = this.declarationModifierStart(index, module.bodyEnd);
      if (DECLARATION_STARTS.has(this.tokens[declarationStart]?.text ?? "")) {
        index = this.parseDeclaration(module, declarationStart, module.bodyEnd);
        continue;
      }
      if (text === "assign") {
        index = this.parseContinuousAssignments(module, index);
        continue;
      }
      const instance = this.parseInstanceAt(module, index);
      if (instance !== undefined) {
        if (instance.record !== undefined) module.instances.push(instance.record);
        index = instance.end;
        continue;
      }
      const end = this.statementEnd(index, module.bodyEnd);
      this.markRange(index, Math.max(index, end - 1), "SCR-SKIP-UNKNOWN-STATEMENT", `unsupported module-level statement starting with '${text}'`);
      index = end > index ? end : index + 1;
    }
  }

  private parseDeclaration(module: ModuleInfo, start: number, limit: number): number {
    const first = this.tokens[start];
    if (first.text === "typedef") {
      const end = this.statementEnd(start, limit);
      this.markRange(start, Math.max(start, end - 1), "SCR-SKIP-UNSUPPORTED", "typedef declaration is not resolved by static rules");
      return end;
    }
    const semicolon = this.findTopLevelSemicolon(start, limit);
    const statementEnd = semicolon < 0 ? limit : semicolon;
    const keyword = first.text;
    const isParameter = keyword === "parameter" || keyword === "localparam";
    const isGenvar = keyword === "genvar";
    let inheritedDirection: Direction | undefined = DIRECTIONS.has(keyword) ? keyword as Direction : undefined;
    let inheritedNetType: string | undefined = NET_TYPES.has(keyword) ? keyword : undefined;
    let inheritedDataType: string | undefined = DATA_TYPES.has(keyword) ? keyword : undefined;
    let inheritedWidth = this.defaultWidth(inheritedNetType, inheritedDataType, inheritedDirection !== undefined);
    let cursor = start;
    while (cursor < statementEnd) {
      const comma = this.findTopLevelComma(cursor, statementEnd);
      const segmentEnd = comma < 0 ? statementEnd : comma;
      const effectiveStart = this.declarationModifierStart(cursor, segmentEnd);
      const eq = this.findTopLevelEq(effectiveStart, segmentEnd);
      const contentEnd = eq < 0 ? segmentEnd : eq;
      const nameIndex = this.findLastIdentifier(effectiveStart, contentEnd);
      if (nameIndex >= 0) {
        const name = this.tokens[nameIndex].text;
        const directionIndex = this.findTopLevelKeyword(effectiveStart, nameIndex, DIRECTIONS);
        let hasOwnType = directionIndex >= 0;
        let sawOpaqueType = false;
        if (directionIndex >= 0) {
          inheritedDirection = this.tokens[directionIndex].text as Direction;
          inheritedNetType = undefined;
          inheritedDataType = undefined;
          for (let index = directionIndex + 1; index < nameIndex; index += 1) {
            const token = this.tokens[index].text;
            if (OPEN_BRACKETS.has(token)) {
              const close = this.jump[index];
              if (close > index) {
                index = close;
                continue;
              }
            }
            if (NET_TYPES.has(token)) {
              inheritedNetType = token;
              hasOwnType = true;
            } else if (DATA_TYPES.has(token)) {
              inheritedDataType = token;
              hasOwnType = true;
              if (token === "enum" || token === "struct" || token === "union") sawOpaqueType = true;
            } else if (isWordToken(this.tokens[index])) {
              inheritedDataType = token;
              hasOwnType = true;
            }
          }
        } else {
          for (let index = effectiveStart; index < nameIndex; index += 1) {
            const token = this.tokens[index].text;
            if (OPEN_BRACKETS.has(token)) {
              const close = this.jump[index];
              if (close > index) {
                index = close;
                continue;
              }
            }
            if (NET_TYPES.has(token)) {
              inheritedNetType = token;
              hasOwnType = true;
            } else if (DATA_TYPES.has(token)) {
              inheritedDataType = token;
              hasOwnType = true;
              if (token === "enum" || token === "struct" || token === "union") sawOpaqueType = true;
            } else if (isWordToken(this.tokens[index])) {
              inheritedDataType = token;
              hasOwnType = true;
            }
          }
        }
        if (sawOpaqueType) {
          module.opaqueConstants = true;
          inheritedWidth = unknownWidth("aggregate or enum type");
        }
        const dimensions = this.parseDimensions(effectiveStart, nameIndex, module.localParameters);
        if (dimensions.present) inheritedWidth = dimensions.width;
        else if (hasOwnType && !isParameter && !isGenvar) {
          inheritedWidth = this.defaultWidth(inheritedNetType, inheritedDataType, inheritedDirection !== undefined);
        }
        const unpacked = this.hasBracketBetween(nameIndex + 1, contentEnd);
        if (unpacked) inheritedWidth = unknownWidth("unpacked array dimension");
        for (let index = effectiveStart; index < nameIndex; index += 1) {
          if (isWordToken(this.tokens[index]) && this.tokens[index].text !== name) {
            module.ignoredUsageTokens.add(index);
          }
        }
        if (isParameter) {
          const isLocal = keyword === "localparam";
          const added = this.addDeclaration(module, {
            name,
            tokenIndex: nameIndex,
            kind: isLocal ? "localparam" : "parameter",
            width: unknownWidth("parameter value"),
            isArray: false,
          });
          if (isLocal && eq >= 0) {
            const value = this.evalConstant(eq + 1, segmentEnd, module.localParameters);
            if (value !== undefined) module.localParameters.set(name, value);
          }
          if (added && this.hasBracketBetween(nameIndex + 1, contentEnd)) {
            this.addSkip("SCR-SKIP-UNKNOWN-WIDTH", nameIndex, `parameter '${name}' has an unpacked dimension`);
          }
        } else if (isGenvar) {
          this.addDeclaration(module, {
            name,
            tokenIndex: nameIndex,
            kind: "genvar",
            width: unknownWidth("genvar is not a hardware signal"),
            isArray: false,
          });
        } else {
          const pending = module.portByName.get(name);
          const direction = inheritedDirection
            ?? (pending !== undefined && !pending.declared ? pending.direction : undefined);
          if (pending !== undefined && !pending.declared) {
            pending.tokenIndex = nameIndex;
            pending.declarationTokenIndex = nameIndex;
            pending.direction = direction;
            pending.width = inheritedWidth;
            pending.netType = inheritedNetType;
            pending.dataType = inheritedDataType;
            pending.isArray = unpacked;
            pending.declared = true;
            const added = this.addDeclaration(module, {
              name,
              tokenIndex: nameIndex,
              kind: "port",
              direction,
              width: inheritedWidth,
              netType: inheritedNetType,
              dataType: inheritedDataType,
              isArray: unpacked,
            });
            if (!added) pending.declared = false;
          } else if (direction !== undefined) {
            this.addPort(module, {
              name,
              tokenIndex: nameIndex,
              declarationTokenIndex: nameIndex,
              direction,
              width: inheritedWidth,
              netType: inheritedNetType,
              dataType: inheritedDataType,
              isAnsi: false,
              isArray: unpacked,
              declared: true,
            });
          } else {
            this.addDeclaration(module, {
              name,
              tokenIndex: nameIndex,
              kind: "signal",
              width: inheritedWidth,
              netType: inheritedNetType,
              dataType: inheritedDataType,
              isArray: unpacked,
            });
          }
          if (!inheritedWidth.known) {
            this.addSkip("SCR-SKIP-UNKNOWN-WIDTH", nameIndex, `width of '${name}' is not statically known`);
          }
          if (eq >= 0 && direction !== "input") {
            const target: TargetRef = { name, tokenIndex: nameIndex, select: { kind: "full" }, selectorRanges: [] };
            const assignment: AssignmentInfo = {
              kind: inheritedNetType !== undefined ? "initializer" : "initial",
              op: "=",
              targets: [target],
              rhsStart: eq + 1,
              rhsEnd: segmentEnd,
              tokenIndex: nameIndex,
            };
            module.assignments.push(assignment);
            this.addDriver(module, assignment, target);
            module.writeTokens.add(nameIndex);
            this.checkAssignmentTarget(module, target, assignment);
            module.implicitReadRanges.push({ start: eq + 1, end: segmentEnd });
            this.collectReads(eq + 1, segmentEnd, module, this.createContext());
          }
        }
      }
      if (comma < 0) break;
      cursor = comma + 1;
      inheritedDirection = inheritedDirection ?? undefined;
      if (isParameter || isGenvar) {
        inheritedWidth = unknownWidth("parameter value");
      }
    }
    if (semicolon < 0) return limit;
    return semicolon + 1;
  }

  // ---------------------------------------------------------------------------
  // Continuous assignments and instances
  // ---------------------------------------------------------------------------

  private parseContinuousAssignments(module: ModuleInfo, start: number): number {
    const semicolon = this.findTopLevelSemicolon(start + 1, module.bodyEnd);
    const end = semicolon < 0 ? module.bodyEnd : semicolon;
    let contentStart = start + 1;
    if (this.tokens[contentStart]?.text === "(") {
      const close = this.jump[contentStart];
      if (close > contentStart) contentStart = close + 1;
    }
    if (this.tokens[contentStart]?.text === "#") {
      contentStart += 1;
      if (this.tokens[contentStart]?.text === "(") {
        const close = this.jump[contentStart];
        if (close > contentStart) contentStart = close + 1;
      } else {
        contentStart += 1;
      }
    }
    for (const segment of this.splitTopLevel(contentStart, end)) {
      const eq = this.findTopLevelEq(segment.start, segment.end);
      if (eq < 0) continue;
      const targets = this.parseTargets(segment.start, eq, module);
      if (targets.length === 0) continue;
      const assignment: AssignmentInfo = {
        kind: "continuous",
        op: "=",
        targets,
        rhsStart: eq + 1,
        rhsEnd: segment.end,
        tokenIndex: segment.start,
      };
      module.assignments.push(assignment);
      module.continuousAssigns.push(assignment);
      module.implicitReadRanges.push({ start: assignment.rhsStart, end: assignment.rhsEnd });
      for (const target of targets) {
        if (this.targetIsParameter(module, target)) {
          this.addDiagnostic(
            "SCR022",
            "error",
            this.tokens[target.tokenIndex].start,
            `continuous assignment drives parameter or localparam '${target.name}'`,
          );
          continue;
        }
        const declaration = module.declarationByName.get(target.name);
        if ((declaration?.kind === "port" || declaration?.kind === "signal")
          && declaration.dataType === "reg") {
          this.addDiagnostic(
            "SCR023",
            "error",
            this.tokens[target.tokenIndex].start,
            `continuous assignment drives '${target.name}' declared as reg; use a net or a procedural block`,
          );
        }
        if (this.targetIsInput(module, target)) {
          this.addDiagnostic(
            "SCR015",
            "error",
            this.tokens[target.tokenIndex].start,
            `input port '${target.name}' cannot be assigned`,
          );
          continue;
        }
        if (!module.declarationByName.has(target.name) && !this.targetIsKnownNonSignal(module, target.name)) {
          module.implicitTargets.push({ name: target.name, tokenIndex: target.tokenIndex });
        }
        this.checkSelfAssignment(module, target, assignment);
        this.checkAssignmentWidth(module, target, assignment);
        this.addDriver(module, assignment, target);
        module.writeTokens.add(target.tokenIndex);
      }
    }
    return end + 1 > module.bodyEnd ? module.bodyEnd : end + 1;
  }

  private parseInstanceAt(module: ModuleInfo, start: number): { readonly record?: RawInstance; readonly end: number } | undefined {
    if (!isWordToken(this.tokens[start])) return undefined;
    const moduleName = this.tokens[start].text;
    let cursor = start + 1;
    if (this.tokens[cursor]?.text === "#") {
      cursor += 1;
      if (this.tokens[cursor]?.text !== "(") return undefined;
      const close = this.jump[cursor];
      if (close < 0) return undefined;
      cursor = close + 1;
    }
    if (!isWordToken(this.tokens[cursor])) return undefined;
    const instanceNameIndex = cursor;
    const instanceName = this.tokens[cursor].text;
    cursor += 1;
    if (this.tokens[cursor]?.text === "[") {
      const close = this.jump[cursor];
      if (close < 0) return undefined;
      cursor = close + 1;
      const semicolon = this.findTopLevelSemicolon(cursor, module.bodyEnd);
      const end = semicolon < 0 ? module.bodyEnd : semicolon + 1;
      this.markRange(start, Math.max(start, end - 1), "SCR-SKIP-INSTANCE-ARRAY", "arrays of instances are not analyzed");
      return { end };
    }
    if (this.tokens[cursor]?.text !== "(") return undefined;
    const connectionStart = cursor + 1;
    const close = this.jump[cursor];
    if (close < 0) return undefined;
    const connectionEnd = close;
    const after = close + 1;
    if (this.tokens[after]?.text === ";") {
      return {
        record: {
          moduleName,
          moduleNameIndex: start,
          instanceName,
          instanceNameIndex,
          connectionStart,
          connectionEnd,
          unsupportedArray: false,
        },
        end: after + 1,
      };
    }
    if (this.tokens[after]?.text === ",") {
      const semicolon = this.findTopLevelSemicolon(after, module.bodyEnd);
      const end = semicolon < 0 ? module.bodyEnd : semicolon + 1;
      this.markRange(start, Math.max(start, end - 1), "SCR-SKIP-UNSUPPORTED", "multiple instances in one statement are not analyzed");
      return { end };
    }
    return undefined;
  }

  private resolveInstances(module: ModuleInfo): void {
    for (const instance of module.instances) {
      module.ignoredUsageTokens.add(instance.moduleNameIndex);
      module.ignoredUsageTokens.add(instance.instanceNameIndex);
      const target = this.moduleByName.get(instance.moduleName);
      if (target === undefined) {
        this.addSkip(
          "SCR-SKIP-EXTERNAL-MODULE",
          instance.moduleNameIndex,
          `module '${instance.moduleName}' is not defined in this file; port directions and widths are not checked`,
        );
        for (const segment of this.splitTopLevel(instance.connectionStart, instance.connectionEnd)) {
          this.resolveConnectionExpression(module, undefined, segment.start, segment.end);
        }
        continue;
      }
      const named = this.parseConnections(instance);
      if (named.anyWildcard) continue;
      for (const connection of named.connections) {
        const port = connection.portName !== undefined
          ? target.portByName.get(connection.portName)
          : target.ports[connection.position ?? -1];
        const expression = this.trimRange(connection.start, connection.end);
        if (port === undefined) {
          this.addSkip(
            "SCR-SKIP-MISSING-PORT",
            connection.tokenIndex,
            `port '${connection.portName ?? String(connection.position)}' is not declared by module '${target.name}'`,
          );
          this.resolveConnectionExpression(module, undefined, expression.start, expression.end);
          continue;
        }
        if (expression.start >= expression.end) continue;
        this.resolveConnectionExpression(module, port, expression.start, expression.end);
        if (!port.width.known) {
          this.addSkip("SCR-SKIP-UNKNOWN-WIDTH", connection.tokenIndex, `width of port '${port.name}' is not statically known`);
          continue;
        }
        const expressionWidth = this.expressionWidth(expression.start, expression.end, module);
        if (expressionWidth.known && expressionWidth.bits !== port.width.bits) {
          this.addDiagnostic(
            "SCR020",
            "warning",
            this.tokens[expression.start].start,
            `port width mismatch: '${target.name}.${port.name}' is ${String(port.width.bits)} bit(s), connection is ${String(expressionWidth.bits)} bit(s)`,
          );
        }
      }
    }
  }

  private parseConnections(instance: RawInstance): {
    readonly anyWildcard: boolean;
    readonly connections: readonly {
      readonly portName?: string;
      readonly position?: number;
      readonly start: number;
      readonly end: number;
      readonly tokenIndex: number;
    }[];
  } {
    const connections: {
      portName?: string;
      position?: number;
      start: number;
      end: number;
      tokenIndex: number;
    }[] = [];
    let anyWildcard = false;
    let position = 0;
    for (const segment of this.splitTopLevel(instance.connectionStart, instance.connectionEnd)) {
      let start = this.skipAttributes(segment.start, segment.end);
      if (start >= segment.end) continue;
      if (this.tokens[start].text === ".") {
        if (this.tokens[start + 1]?.text === "*") {
          anyWildcard = true;
          this.addSkip("SCR-SKIP-UNSUPPORTED", start, "wildcard port connection is not analyzed");
          continue;
        }
        const nameIndex = start + 1;
        if (!isWordToken(this.tokens[nameIndex])) continue;
        const portName = this.tokens[nameIndex].text;
        start = nameIndex + 1;
        if (this.tokens[start]?.text === "(") {
          const close = this.jump[start];
          if (close < 0) continue;
          connections.push({ portName, start: start + 1, end: close, tokenIndex: nameIndex });
        } else {
          connections.push({ portName, start: nameIndex, end: nameIndex + 1, tokenIndex: nameIndex });
        }
        continue;
      }
      connections.push({ position, start, end: segment.end, tokenIndex: start });
      position += 1;
    }
    return { anyWildcard, connections };
  }

  private resolveConnectionExpression(
    module: ModuleInfo,
    port: PortInfo | undefined,
    start: number,
    end: number,
  ): void {
    if (start >= end) return;
    const identifiers = this.baseIdentifierTokens(start, end);
    if (identifiers.length === 0) return;
    // A connection expression is a read unless the target port drives a simple
    // current-module signal; only that narrow case becomes a write/driver.
    if (port?.direction === "output" || port?.direction === "inout") {
      const targets = this.parseTargets(start, end, module);
      if (targets.length === 1) {
        const target = targets[0];
        if (this.targetIsInput(module, target)) {
          this.addDiagnostic(
            "SCR015",
            "error",
            this.tokens[target.tokenIndex].start,
            `input port '${target.name}' cannot be driven by an instance output`,
          );
        } else if (this.targetIsParameter(module, target)) {
          this.addDiagnostic(
            "SCR022",
            "error",
            this.tokens[target.tokenIndex].start,
            `instance output cannot drive parameter or localparam '${target.name}'`,
          );
        } else {
          this.addDriver(module, {
            kind: "instance-output",
            op: "=",
            targets: [target],
            rhsStart: start,
            rhsEnd: end,
            tokenIndex: target.tokenIndex,
          }, target);
          module.writeTokens.add(target.tokenIndex);
        }
      } else {
        for (const tokenIndex of identifiers) module.uncertainNames.add(this.tokens[tokenIndex].text);
      }
    } else if (port === undefined) {
      for (const tokenIndex of identifiers) module.uncertainNames.add(this.tokens[tokenIndex].text);
    }
    for (const tokenIndex of identifiers) {
      module.implicitTargets.push({ name: this.tokens[tokenIndex].text, tokenIndex });
    }
  }

  private baseIdentifierTokens(start: number, end: number): number[] {
    const result: number[] = [];
    for (let index = start; index < end; index += 1) {
      const token = this.tokens[index];
      if (!isWordToken(token)) continue;
      const previous = this.tokens[index - 1]?.text;
      const next = this.tokens[index + 1]?.text;
      if (previous === "." || previous === "::") continue;
      if (next === "." || next === "::" || next === "(" || next === "'") continue;
      result.push(index);
    }
    return result;
  }

  private runImplicitRules(module: ModuleInfo): void {
    const opaqueNetSource = module.hasMacroTokens
      || module.uncertainCodes.has("SCR-SKIP-GENERATE")
      || module.uncertainCodes.has("SCR-SKIP-MACRO-CONDITIONAL");
    if (module.implicitTargets.length > 0) {
      if (opaqueNetSource) {
        this.addSkip(
          "SCR-SKIP-IMPLICIT-NET",
          module.implicitTargets[0].tokenIndex,
          `implicit-net checks in module '${module.name}' skipped because macros/generate are not expanded`,
        );
      } else {
        const reported = new Set<string>();
        for (const target of module.implicitTargets) {
          if (reported.has(target.name)) continue;
          reported.add(target.name);
          if (module.declarationByName.has(target.name) || this.targetIsKnownNonSignal(module, target.name)) continue;
          if (module.uncertainNames.has(target.name)) continue;
          this.addDiagnostic(
            "SCR001",
            "warning",
            this.tokens[target.tokenIndex].start,
            `implicit net '${target.name}' is used but not declared in module '${module.name}'`,
          );
        }
      }
    }
    if (module.implicitReadRanges.length === 0) return;
    if (module.opaqueConstants || module.hasMacroTokens) {
      this.addSkip(
        "SCR-SKIP-IMPLICIT-READ",
        module.implicitReadRanges[0].start,
        `implicit-read checks in module '${module.name}' skipped because constants/imports/macros are not resolved`,
      );
      return;
    }
    for (const range of module.implicitReadRanges) {
      this.checkImplicitReadNets(module, range.start, range.end);
    }
  }

  private checkImplicitReadNets(module: ModuleInfo, start: number, end: number): void {
    const reported = new Set<string>();
    for (const tokenIndex of this.baseIdentifierTokens(start, end)) {
      const name = this.tokens[tokenIndex].text;
      if (reported.has(name)) continue;
      reported.add(name);
      if (module.declarationByName.has(name) || this.targetIsKnownNonSignal(module, name)) continue;
      if (module.uncertainNames.has(name)) continue;
      this.addDiagnostic(
        "SCR001",
        "warning",
        this.tokens[tokenIndex].start,
        `implicit net '${name}' is read but not declared in module '${module.name}'`,
      );
    }
  }

  private targetIsParameter(module: ModuleInfo, target: TargetRef): boolean {
    const declaration = module.declarationByName.get(target.name);
    return declaration?.kind === "parameter" || declaration?.kind === "localparam";
  }

  private targetIsInput(module: ModuleInfo, target: TargetRef): boolean {
    const port = module.portByName.get(target.name);
    return port?.direction === "input";
  }

  private targetIsKnownNonSignal(module: ModuleInfo, name: string): boolean {
    const declaration = module.declarationByName.get(name);
    if (declaration === undefined) return false;
    return declaration.kind !== "signal" && declaration.kind !== "port";
  }

  // ---------------------------------------------------------------------------
  // Assignment / block parsing
  // ---------------------------------------------------------------------------

  private parseAlways(module: ModuleInfo, start: number): number {
    const keyword = this.tokens[start].text;
    let cursor = start + 1;
    let sensitivity: SensitivityInfo = {
      star: false,
      names: new Set(),
      hasEdge: false,
      hasSensitivity: false,
    };
    if (keyword === "always" || keyword === "always_ff") {
      if (this.tokens[cursor]?.text === "@") {
        const parsed = this.parseEventControl(cursor);
        sensitivity = parsed.info;
        cursor = parsed.end;
      } else if (keyword === "always_ff") {
        this.addDiagnostic(
          "SCR021",
          "warning",
          this.tokens[start].start,
          "always_ff has no event control; the process is not inferable as sequential logic",
        );
      } else {
        const end = this.statementEnd(cursor, module.bodyEnd);
        this.markRange(start, Math.max(start, end - 1), "SCR-SKIP-UNKNOWN-STATEMENT", "always without event control is not analyzed");
        return end > start ? end : start + 1;
      }
    }
    if (cursor >= module.bodyEnd) return start + 1;
    const kind: AlwaysBlockInfo["kind"] = keyword === "always_ff" || (keyword === "always" && sensitivity.hasEdge)
      ? "sequential"
      : keyword === "always_latch" ? "latch" : "combinational";
    if (keyword === "always_ff" && sensitivity.hasSensitivity && !sensitivity.hasEdge) {
      this.addDiagnostic(
        "SCR021",
        "warning",
        this.tokens[start].start,
        "always_ff event control has no posedge/negedge edge",
      );
    }
    const context = this.createContext();
    const walked = this.parseStatement(cursor, module.bodyEnd, context, module, 0);
    const end = walked.end > cursor ? walked.end : cursor + 1;
    const blockId = module.nextBlockId;
    module.nextBlockId += 1;
    const block: AlwaysBlockInfo = { id: blockId, keywordIndex: start, kind, sensitivity };
    module.alwaysBlocks.push(block);
    for (const assignment of context.assignments) {
      for (const target of assignment.targets) {
        if (context.localNames.has(target.name) || context.loopNames.has(target.name)) continue;
        this.addDriver(module, { ...assignment, blockId }, target);
        module.writeTokens.add(target.tokenIndex);
      }
    }
    this.runBlockRules(module, block, context, walked.node);
    return end;
  }

  private parseInitial(module: ModuleInfo, start: number, collect: boolean): number {
    const keyword = this.tokens[start].text;
    const statementStart = start + 1;
    if (statementStart >= module.bodyEnd) return start + 1;
    const context = this.createContext();
    const walked = this.parseStatement(statementStart, module.bodyEnd, context, module, 0);
    const end = walked.end > statementStart ? walked.end : statementStart + 1;
    if (collect) {
      for (const assignment of context.assignments) {
        for (const target of assignment.targets) {
          if (context.localNames.has(target.name) || context.loopNames.has(target.name)) continue;
          this.addDriver(module, { ...assignment, kind: "initial" }, target);
          module.writeTokens.add(target.tokenIndex);
        }
      }
    }
    this.markRange(start, Math.max(start, end - 1), "SCR-SKIP-INITIAL", `'${keyword}' block is not analyzed for synthesis rules`);
    return end;
  }

  private parseEventControl(atIndex: number): SensitivityParseResult {
    const names = new Set<string>();
    let cursor = atIndex + 1;
    if (this.tokens[cursor]?.text === "*") {
      return {
        info: { star: true, names, hasEdge: false, hasSensitivity: true },
        end: cursor + 1,
      };
    }
    if (this.tokens[cursor]?.text === "(") {
      const close = this.jump[cursor];
      if (close < 0) {
        return { info: { star: false, names, hasEdge: false, hasSensitivity: false }, end: cursor + 1 };
      }
      let hasEdge = false;
      for (let index = cursor + 1; index < close; index += 1) {
        const token = this.tokens[index];
        if (token.text === "posedge" || token.text === "negedge") hasEdge = true;
        else if (token.text === "*") {
          return {
            info: { star: true, names, hasEdge: false, hasSensitivity: true },
            end: close + 1,
          };
        } else if (isWordToken(token)) names.add(token.text);
      }
      return { info: { star: false, names, hasEdge, hasSensitivity: true }, end: close + 1 };
    }
    if (isWordToken(this.tokens[cursor])) {
      names.add(this.tokens[cursor].text);
      return { info: { star: false, names, hasEdge: false, hasSensitivity: true }, end: cursor + 1 };
    }
    return { info: { star: false, names, hasEdge: false, hasSensitivity: false }, end: cursor + 1 };
  }

  private createContext(): StatementContext {
    return {
      assignments: [],
      cases: [],
      conditions: [],
      reads: [],
      localNames: new Set(),
      loopNames: new Set(),
      unknown: false,
      hasMacro: false,
    };
  }

  private parseStatement(
    start: number,
    limit: number,
    context: StatementContext,
    module: ModuleInfo,
    depth: number,
  ): WalkResult {
    if (start >= limit) return { node: { kind: "other", tokenIndex: start }, end: start };
    if (depth > 128) {
      context.unknown = true;
      context.unknownToken ??= start;
      return { node: { kind: "unknown", tokenIndex: start }, end: this.statementEnd(start, limit) };
    }
    const text = this.tokens[start].text;
    if (text === "begin") return this.parseBlock(start, limit, context, module, depth);
    if (text === "if") return this.parseIf(start, limit, context, module, depth);
    if (text === "case" || text === "casex" || text === "casez") {
      return this.parseCase(start, limit, context, module, depth);
    }
    if (text === "for" || text === "foreach" || text === "while" || text === "repeat" || text === "forever") {
      return this.parseLoop(start, limit, context, module, depth);
    }
    if (text === "do") return this.parseDo(start, limit, context, module, depth);
    if (STATEMENT_MODIFIERS.has(text)) return this.parseStatement(start + 1, limit, context, module, depth);
    if (text === "@" || text === "#") {
      context.unknown = true;
      context.unknownToken ??= start;
      const end = this.statementEnd(start, limit);
      return { node: { kind: "unknown", tokenIndex: start }, end };
    }
    if (text === "wait" || text === "fork" || text === "assert" || text === "assume" || text === "cover" || text === "expect" || text === "restrict") {
      context.unknown = true;
      context.unknownToken ??= start;
      const end = this.statementEnd(start, limit);
      return { node: { kind: "unknown", tokenIndex: start }, end };
    }
    if (text === "end" || text === "endcase" || text === "join" || text === "join_any" || text === "join_none") {
      return { node: { kind: "other", tokenIndex: start }, end: start };
    }
    if (text === "return") {
      const end = this.simpleStatementEnd(start, limit);
      const contentEnd = this.tokens[end - 1]?.text === ";" ? end - 1 : end;
      this.collectReads(start + 1, contentEnd, module, context);
      return { node: { kind: "other", tokenIndex: start }, end };
    }
    if (text === "break" || text === "continue") {
      return { node: { kind: "other", tokenIndex: start }, end: this.simpleStatementEnd(start, limit) };
    }
    return this.parseSimpleStatement(start, limit, context, module);
  }

  private parseBlock(
    start: number,
    limit: number,
    context: StatementContext,
    module: ModuleInfo,
    depth: number,
  ): WalkResult {
    let cursor = start + 1;
    if (this.tokens[cursor]?.text === ":") cursor += 2;
    const items: StmtNode[] = [];
    while (cursor < limit) {
      if (this.tokens[cursor].text === "end") {
        cursor += 1;
        return { node: { kind: "block", tokenIndex: start, items }, end: cursor };
      }
      const declarationStart = this.declarationModifierStart(cursor, limit);
      if (DECLARATION_STARTS.has(this.tokens[declarationStart]?.text ?? "")) {
        const next = this.parseLocalDeclaration(declarationStart, limit, context, module);
        if (next <= cursor) {
          context.unknown = true;
          context.unknownToken ??= cursor;
          cursor += 1;
        } else cursor = next;
        continue;
      }
      const item = this.parseStatement(cursor, limit, context, module, depth + 1);
      if (item.end <= cursor) {
        context.unknown = true;
        context.unknownToken ??= cursor;
        cursor += 1;
      } else cursor = item.end;
      items.push(item.node);
      if (items.length > 100_000) {
        context.unknown = true;
        break;
      }
    }
    context.unknown = true;
    context.unknownToken ??= start;
    return { node: { kind: "unknown", tokenIndex: start }, end: limit };
  }

  private parseIf(
    start: number,
    limit: number,
    context: StatementContext,
    module: ModuleInfo,
    depth: number,
  ): WalkResult {
    const open = start + 1;
    if (this.tokens[open]?.text !== "(") {
      context.unknown = true;
      context.unknownToken ??= start;
      return { node: { kind: "unknown", tokenIndex: start }, end: this.statementEnd(start, limit) };
    }
    const close = this.jump[open];
    if (close < 0) {
      context.unknown = true;
      context.unknownToken ??= start;
      return { node: { kind: "unknown", tokenIndex: start }, end: this.statementEnd(start, limit) };
    }
    this.collectReads(open + 1, close, module, context);
    context.conditions.push({ tokenIndex: start, start: open + 1, end: close });
    const thenResult = this.parseStatement(close + 1, limit, context, module, depth + 1);
    let elseBranch: StmtNode | undefined;
    let end = thenResult.end;
    if (this.tokens[end]?.text === "else") {
      const elseResult = this.parseStatement(end + 1, limit, context, module, depth + 1);
      elseBranch = elseResult.node;
      end = elseResult.end;
    }
    return { node: { kind: "if", tokenIndex: start, thenBranch: thenResult.node, elseBranch }, end };
  }

  private parseCase(
    start: number,
    limit: number,
    context: StatementContext,
    module: ModuleInfo,
    depth: number,
  ): WalkResult {
    const open = start + 1;
    if (this.tokens[open]?.text !== "(") {
      context.unknown = true;
      context.unknownToken ??= start;
      return { node: { kind: "unknown", tokenIndex: start }, end: this.statementEnd(start, limit) };
    }
    const close = this.jump[open];
    if (close < 0) {
      context.unknown = true;
      context.unknownToken ??= start;
      return { node: { kind: "unknown", tokenIndex: start }, end: this.statementEnd(start, limit) };
    }
    this.collectReads(open + 1, close, module, context);
    let cursor = close + 1;
    if (this.tokens[cursor]?.text === "inside") cursor += 1;
    const caseItems: { stmt: StmtNode; isDefault: boolean }[] = [];
    let hasDefault = false;
    while (cursor < limit) {
      if (this.tokens[cursor].text === "endcase") {
        cursor += 1;
        break;
      }
      let isDefault = false;
      if (this.tokens[cursor].text === "default") {
        isDefault = true;
        hasDefault = true;
        cursor += 1;
        if (this.tokens[cursor]?.text === ":") cursor += 1;
      } else {
        const colon = this.findTopLevelColon(cursor, limit);
        if (colon < 0) {
          context.unknown = true;
          context.unknownToken ??= cursor;
          cursor = limit;
          break;
        }
        cursor = colon + 1;
      }
      const item = this.parseStatement(cursor, limit, context, module, depth + 1);
      if (item.end <= cursor) cursor += 1;
      else cursor = item.end;
      caseItems.push({ stmt: item.node, isDefault });
      if (caseItems.length > 100_000) {
        context.unknown = true;
        break;
      }
    }
    context.cases.push({ tokenIndex: start, hasDefault });
    return { node: { kind: "case", tokenIndex: start, caseItems, hasDefault }, end: cursor };
  }

  private parseLoop(
    start: number,
    limit: number,
    context: StatementContext,
    module: ModuleInfo,
    depth: number,
  ): WalkResult {
    const text = this.tokens[start].text;
    let cursor = start + 1;
    let body: StmtNode | undefined;
    if (text === "forever") {
      const bodyResult = this.parseStatement(cursor, limit, context, module, depth + 1);
      body = bodyResult.node;
      return { node: { kind: "loop", tokenIndex: start, body }, end: bodyResult.end };
    }
    if (this.tokens[cursor]?.text !== "(") {
      context.unknown = true;
      context.unknownToken ??= start;
      return { node: { kind: "unknown", tokenIndex: start }, end: this.statementEnd(start, limit) };
    }
    const close = this.jump[cursor];
    if (close < 0) {
      context.unknown = true;
      context.unknownToken ??= start;
      return { node: { kind: "unknown", tokenIndex: start }, end: this.statementEnd(start, limit) };
    }
    if (text === "for") {
      const firstSemicolon = this.findTopLevelToken(cursor + 1, close, ";");
      const secondSemicolon = firstSemicolon < 0 ? -1 : this.findTopLevelToken(firstSemicolon + 1, close, ";");
      const initStart = cursor + 1;
      const initEnd = firstSemicolon < 0 ? close : firstSemicolon;
      const condStart = firstSemicolon < 0 ? close : firstSemicolon + 1;
      const condEnd = secondSemicolon < 0 ? close : secondSemicolon;
      const stepStart = secondSemicolon < 0 ? close : secondSemicolon + 1;
      for (const segment of this.splitTopLevel(initStart, initEnd)) {
        const eq = this.findTopLevelEq(segment.start, segment.end);
        if (eq < 0) continue;
        const nameIndex = this.findLastIdentifier(segment.start, eq);
        if (nameIndex >= 0) context.loopNames.add(this.tokens[nameIndex].text);
        this.collectReads(eq + 1, segment.end, module, context);
      }
      this.collectReads(condStart, condEnd, module, context);
      this.collectReads(stepStart, close, module, context);
    } else if (text === "foreach") {
      for (let index = cursor + 1; index < close; index += 1) {
        if (isWordToken(this.tokens[index])) context.loopNames.add(this.tokens[index].text);
      }
      context.unknown = true;
      context.unknownToken ??= start;
    } else {
      this.collectReads(cursor + 1, close, module, context);
    }
    const bodyResult = this.parseStatement(close + 1, limit, context, module, depth + 1);
    body = bodyResult.node;
    return { node: { kind: "loop", tokenIndex: start, body }, end: bodyResult.end };
  }

  private parseDo(
    start: number,
    limit: number,
    context: StatementContext,
    module: ModuleInfo,
    depth: number,
  ): WalkResult {
    const bodyResult = this.parseStatement(start + 1, limit, context, module, depth + 1);
    let cursor = bodyResult.end;
    if (this.tokens[cursor]?.text === "while") {
      const open = cursor + 1;
      if (this.tokens[open]?.text === "(") {
        const close = this.jump[open];
        if (close > open) {
          this.collectReads(open + 1, close, module, context);
          cursor = this.tokens[close + 1]?.text === ";" ? close + 2 : close + 1;
        }
      }
    }
    return { node: { kind: "loop", tokenIndex: start, body: bodyResult.node }, end: cursor };
  }

  private parseSimpleStatement(
    start: number,
    limit: number,
    context: StatementContext,
    module: ModuleInfo,
  ): WalkResult {
    const end = this.simpleStatementEnd(start, limit);
    const contentEnd = this.tokens[end - 1]?.text === ";" ? end - 1 : end;
    if (contentEnd <= start) return { node: { kind: "other", tokenIndex: start }, end };
    let operator = -1;
    let index = start;
    while (index < contentEnd) {
      const text = this.tokens[index].text;
      if (OPEN_BRACKETS.has(text)) {
        const close = this.jump[index];
        if (close > index) {
          index = close + 1;
          continue;
        }
      }
      if (text === "=" || text === "<=") {
        operator = index;
        break;
      }
      index += 1;
    }
    if (operator > start) {
      const previous = this.tokens[operator - 1].text;
      if (operator !== start && ["+", "-", "*", "/", "%", "&", "|", "^", "<<", ">>"].includes(previous)) {
        context.unknown = true;
        context.unknownToken ??= start;
        return { node: { kind: "unknown", tokenIndex: start }, end };
      }
      const lhsStart = start;
      const lhsEnd = operator;
      const targets = this.parseTargets(lhsStart, lhsEnd, module);
      if (targets.length > 0) {
        const op = this.tokens[operator].text === "<=" ? "<=" : "=";
        const assignment: AssignmentInfo = {
          kind: "procedural",
          op,
          targets,
          rhsStart: operator + 1,
          rhsEnd: contentEnd,
          tokenIndex: start,
        };
        context.assignments.push(assignment);
        for (const target of targets) {
          for (const range of target.selectorRanges) this.collectReads(range.start, range.end, module, context);
        }
        this.collectReads(operator + 1, contentEnd, module, context);
        return {
          node: { kind: "assign", tokenIndex: start, targetNames: targets.map((target) => target.name) },
          end,
        };
      }
    }
    const first = this.tokens[start];
    if (isWordToken(first) && this.tokens[start + 1]?.text === "(") {
      context.unknown = true;
      context.unknownToken ??= start;
    } else if (first.text.startsWith("$") || first.text === "disable" || first.text === "->") {
      context.unknown = true;
      context.unknownToken ??= start;
    }
    this.collectReads(start, contentEnd, module, context);
    return { node: { kind: "other", tokenIndex: start }, end };
  }

  private parseLocalDeclaration(
    start: number,
    limit: number,
    context: StatementContext,
    module: ModuleInfo,
  ): number {
    const semicolon = this.findTopLevelSemicolon(start, limit);
    const end = semicolon < 0 ? limit : semicolon;
    let cursor = start;
    while (cursor < end) {
      const comma = this.findTopLevelComma(cursor, end);
      const segmentEnd = comma < 0 ? end : comma;
      const eq = this.findTopLevelEq(cursor, segmentEnd);
      const contentEnd = eq < 0 ? segmentEnd : eq;
      const nameIndex = this.findLastIdentifier(cursor, contentEnd);
      if (nameIndex >= 0) {
        const name = this.tokens[nameIndex].text;
        context.localNames.add(name);
        module.declarationTokens.add(nameIndex);
        module.ignoredUsageTokens.add(nameIndex);
        if (eq >= 0) this.collectReads(eq + 1, segmentEnd, module, context);
      }
      if (comma < 0) break;
      cursor = comma + 1;
    }
    return semicolon < 0 ? limit : semicolon + 1;
  }

  private parseTargets(start: number, end: number, module: ModuleInfo): TargetRef[] {
    const range = this.trimRange(start, end);
    if (range.start >= range.end) return [];
    if (this.tokens[range.start].text === "{" && this.jump[range.start] === range.end - 1) {
      const innerStart = range.start + 1;
      const innerEnd = range.end - 1;
      const first = this.tokens[innerStart];
      if (parseIntegerLiteral(first?.text ?? "")?.size === undefined
        && /^\d+$/u.test(first?.text ?? "")
        && innerStart + 1 < innerEnd
        && this.tokens[innerStart + 1].text === "{"
        && this.jump[innerStart + 1] === innerEnd - 1) {
        const count = Math.min(Number.parseInt(first.text.replace(/_/gu, ""), 10), MAX_REPLICATION_TARGETS);
        if (!Number.isFinite(count) || count <= 0) return [];
        const inner = this.parseTargets(innerStart + 2, innerEnd - 1, module);
        const result: TargetRef[] = [];
        for (let index = 0; index < count; index += 1) result.push(...inner);
        return result;
      }
      const result: TargetRef[] = [];
      for (const segment of this.splitTopLevel(innerStart, innerEnd)) {
        result.push(...this.parseTargets(segment.start, segment.end, module));
      }
      return result;
    }
    const nameIndex = range.start;
    if (!isWordToken(this.tokens[nameIndex])) return [];
    if (this.tokens[nameIndex + 1]?.text === ".") return [];
    const name = this.tokens[nameIndex].text;
    if (nameIndex + 1 >= range.end) {
      return [{ name, tokenIndex: nameIndex, select: { kind: "full" }, selectorRanges: [] }];
    }
    if (this.tokens[nameIndex + 1].text !== "[") return [];
    const parsed = this.parseSelects(nameIndex + 1, range.end, module);
    if (parsed.extra) {
      return [{ name, tokenIndex: nameIndex, select: { kind: "unknown" }, selectorRanges: parsed.ranges }];
    }
    return [{ name, tokenIndex: nameIndex, select: parsed.select, selectorRanges: parsed.ranges }];
  }

  private collectReads(start: number, end: number, module: ModuleInfo, context: StatementContext): void {
    if (this.hasMacro(start, end)) context.hasMacro = true;
    for (let index = start; index < end; index += 1) {
      const token = this.tokens[index];
      if (!isWordToken(token)) continue;
      const previous = this.tokens[index - 1]?.text;
      const next = this.tokens[index + 1]?.text;
      if (previous === "." || previous === "::") continue;
      if (next === "." || next === "::" || next === "(" || next === "'") continue;
      if (context.localNames.has(token.text) || context.loopNames.has(token.text)) continue;
      const declaration = module.declarationByName.get(token.text);
      if (declaration?.kind === "signal" || declaration?.kind === "port") {
        context.reads.push({ name: token.text, tokenIndex: index });
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Per-block rules
  // ---------------------------------------------------------------------------

  private runBlockRules(
    module: ModuleInfo,
    block: AlwaysBlockInfo,
    context: StatementContext,
    node: StmtNode,
  ): void {
    const filteredAssignments = context.assignments.filter((assignment) => (
      assignment.targets.some((target) => (
        !context.localNames.has(target.name) && !context.loopNames.has(target.name)
      ))
    ));
    for (const assignment of filteredAssignments) {
      for (const target of assignment.targets) {
        if (context.localNames.has(target.name) || context.loopNames.has(target.name)) continue;
        this.checkAssignmentTarget(module, target, assignment);
      }
    }
    for (const caseInfo of context.cases) {
      if (!caseInfo.hasDefault) {
        this.addDiagnostic(
          "SCR009",
          "warning",
          this.tokens[caseInfo.tokenIndex].start,
          "case statement has no default branch; simulation and synthesis can diverge",
        );
      }
    }
    for (const condition of context.conditions) {
      if (this.looksLikeBitwiseCondition(condition.start, condition.end, module)) {
        this.addDiagnostic(
          "SCR018",
          "information",
          this.tokens[condition.tokenIndex].start,
          "bitwise operator used as an if/while condition; use &&/|| or an explicit comparison for multi-bit operands",
        );
      }
    }
    const executableAssignments = filteredAssignments.filter((assignment) => assignment.targets.some((target) => (
      !context.localNames.has(target.name) && !context.loopNames.has(target.name)
    )));
    const hasBlocking = executableAssignments.some((assignment) => assignment.op === "=");
    const hasNonblocking = executableAssignments.some((assignment) => assignment.op === "<=");
    if (block.kind === "sequential") {
      for (const assignment of executableAssignments) {
        if (assignment.op !== "=") continue;
        this.addDiagnostic(
          "SCR004",
          "warning",
          this.tokens[assignment.targets[0]?.tokenIndex ?? assignment.tokenIndex].start,
          "blocking assignment in a sequential always/always_ff block; use nonblocking '<=' for state elements",
        );
      }
    }
    if (hasBlocking && hasNonblocking && block.kind !== "latch") {
      const minority = executableAssignments.find((assignment) => assignment.op === "<=") ?? executableAssignments[0];
      const style = block.kind === "sequential" ? "sequential" : "combinational";
      this.addDiagnostic(
        "SCR014",
        "warning",
        this.tokens[minority.targets[0]?.tokenIndex ?? minority.tokenIndex].start,
        `mixed blocking and nonblocking assignments in one ${style} block; keep one assignment style`,
      );
    }
    if (block.kind === "combinational") {
      if (hasNonblocking) {
        const first = executableAssignments.find((assignment) => assignment.op === "<=");
        this.addDiagnostic(
          "SCR016",
          "warning",
          this.tokens[first?.targets[0]?.tokenIndex ?? block.keywordIndex].start,
          "nonblocking assignment in combinational logic; use blocking '=' to avoid simulation ordering surprises",
        );
      }
      if (!context.unknown) {
        this.checkLatchInference(module, context, node);
      } else {
        this.addSkip(
          "SCR-SKIP-LATCH-ANALYSIS",
          block.keywordIndex,
          "latch inference skipped because the block contains an unsupported statement",
        );
      }
      if (block.sensitivity.hasSensitivity && !block.sensitivity.star && !block.sensitivity.hasEdge) {
        if (context.unknown || context.hasMacro) {
          this.addSkip(
            "SCR-SKIP-SENSITIVITY",
            block.keywordIndex,
            "sensitivity list check skipped because the block contains an unsupported statement or macro",
          );
        } else {
          this.checkSensitivity(module, block, context);
        }
      }
    }
    if (executableAssignments.length === 0 && !context.unknown) {
      this.addDiagnostic(
        "SCR019",
        "warning",
        this.tokens[block.keywordIndex].start,
        "always block does not assign any signal",
      );
    }
  }

  private checkAssignmentTarget(module: ModuleInfo, target: TargetRef, assignment: AssignmentInfo): void {
    if (this.targetIsParameter(module, target)) {
      this.addDiagnostic(
        "SCR022",
        "error",
        this.tokens[target.tokenIndex].start,
        `assignment drives parameter or localparam '${target.name}'`,
      );
      return;
    }
    if (this.targetIsInput(module, target)) {
      this.addDiagnostic(
        "SCR015",
        "error",
        this.tokens[target.tokenIndex].start,
        `input port '${target.name}' cannot be assigned`,
      );
      return;
    }
    this.checkSelfAssignment(module, target, assignment);
    this.checkAssignmentWidth(module, target, assignment);
  }

  private checkAssignmentWidth(module: ModuleInfo, target: TargetRef, assignment: AssignmentInfo): void {
    const left = this.targetWidth(module, target);
    if (!left.known) return;
    const right = this.expressionWidth(assignment.rhsStart, assignment.rhsEnd, module);
    if (!right.known) return;
    if (left.bits === right.bits) return;
    const constant = this.isSizedConstant(assignment.rhsStart, assignment.rhsEnd);
    const code = constant ? "SCR013" : "SCR002";
    const message = constant
      ? `multi-bit constant width mismatch: ${String(right.bits)}-bit constant assigned to ${String(left.bits)}-bit target '${target.name}'`
      : `assignment width mismatch: ${String(left.bits)}-bit target '${target.name}' receives ${String(right.bits)} bit(s)`;
    this.addDiagnostic(code, "warning", this.tokens[target.tokenIndex].start, message);
  }

  private targetWidth(module: ModuleInfo, target: TargetRef): Width {
    const declaration = module.declarationByName.get(target.name);
    if (declaration === undefined || !declaration.width.known) return unknownWidth("target width unknown");
    if (target.select.kind === "full") return declaration.width;
    if (target.select.kind === "bits") {
      return knownWidth(target.select.high - target.select.low + 1);
    }
    return unknownWidth("unknown target select");
  }

  private isSizedConstant(start: number, end: number): boolean {
    const range = this.trimRange(start, end);
    let cursor = range.start;
    let limit = range.end;
    while (cursor < limit - 1 && this.tokens[cursor].text === "(") {
      const close = this.jump[cursor];
      if (close !== limit - 1) break;
      cursor += 1;
      limit -= 1;
    }
    if (cursor + 1 !== limit) return false;
    const literal = parseIntegerLiteral(this.tokens[cursor].text);
    return literal?.size !== undefined;
  }

  private checkSelfAssignment(module: ModuleInfo, target: TargetRef, assignment: AssignmentInfo): void {
    const rhs = this.trimRange(assignment.rhsStart, assignment.rhsEnd);
    let cursor = rhs.start;
    let limit = rhs.end;
    while (cursor < limit - 1 && this.tokens[cursor].text === "(") {
      const close = this.jump[cursor];
      if (close !== limit - 1) break;
      cursor += 1;
      limit -= 1;
    }
    if (cursor >= limit) return;
    const identifier = this.tokens[cursor];
    if (!isWordToken(identifier) || identifier.text !== target.name) return;
    if (cursor + 1 === limit) {
      if (target.select.kind !== "full") return;
      this.addDiagnostic(
        "SCR017",
        "warning",
        this.tokens[target.tokenIndex].start,
        `self-assignment of '${target.name}' has no effect`,
      );
      return;
    }
    if (this.tokens[cursor + 1].text !== "[") return;
    const parsed = this.parseSelects(cursor + 1, limit, module);
    if (parsed.extra) return;
    const lhs = target.select;
    const rhsSelect = parsed.select;
    if (lhs.kind === "full" && rhsSelect.kind === "full") {
      this.addDiagnostic(
        "SCR017",
        "warning",
        this.tokens[target.tokenIndex].start,
        `self-assignment of '${target.name}' has no effect`,
      );
    } else if (lhs.kind === "bits" && rhsSelect.kind === "bits"
      && lhs.low === rhsSelect.low && lhs.high === rhsSelect.high) {
      this.addDiagnostic(
        "SCR017",
        "warning",
        this.tokens[target.tokenIndex].start,
        `self-assignment of '${target.name}' has no effect`,
      );
    }
  }

  private checkLatchInference(
    module: ModuleInfo,
    context: StatementContext,
    node: StmtNode,
  ): void {
    const local = context.localNames;
    const loops = context.loopNames;
    const targets = new Map<string, number>();
    for (const assignment of context.assignments) {
      for (const target of assignment.targets) {
        if (local.has(target.name) || loops.has(target.name)) continue;
        if (!targets.has(target.name)) targets.set(target.name, target.tokenIndex);
      }
    }
    if (targets.size === 0) return;
    const assignedAll = this.assignedOnAllPaths(node, local, loops);
    const loopAssigned = this.collectLoopAssigned(node, local, loops);
    for (const [name, tokenIndex] of targets) {
      if (assignedAll.has(name) || loopAssigned.has(name)) continue;
      const declaration = module.declarationByName.get(name);
      if (declaration === undefined) continue;
      if (declaration.kind !== "signal" && declaration.kind !== "port") continue;
      if (module.portByName.get(name)?.direction === "input") continue;
      this.addDiagnostic(
        "SCR005",
        "warning",
        this.tokens[tokenIndex].start,
        `latch inferred for '${name}' in always block: it is not assigned on every control path`,
      );
    }
  }

  private assignedOnAllPaths(
    node: StmtNode,
    local: ReadonlySet<string>,
    loops: ReadonlySet<string>,
  ): Set<string> {
    if (node.kind === "assign") {
      return new Set((node.targetNames ?? []).filter((name) => !local.has(name) && !loops.has(name)));
    }
    if (node.kind === "block") {
      const result = new Set<string>();
      for (const item of node.items ?? []) {
        for (const name of this.assignedOnAllPaths(item, local, loops)) result.add(name);
      }
      return result;
    }
    if (node.kind === "if") {
      const thenSet = this.assignedOnAllPaths(node.thenBranch ?? { kind: "other", tokenIndex: node.tokenIndex }, local, loops);
      if (node.elseBranch === undefined) return new Set();
      const elseSet = this.assignedOnAllPaths(node.elseBranch, local, loops);
      return new Set([...thenSet].filter((name) => elseSet.has(name)));
    }
    if (node.kind === "case") {
      if ((node.caseItems?.length ?? 0) === 0 || node.hasDefault !== true) return new Set();
      let intersection: Set<string> | undefined;
      for (const item of node.caseItems ?? []) {
        const assigned = this.assignedOnAllPaths(item.stmt, local, loops);
        if (intersection === undefined) intersection = assigned;
        else intersection = new Set([...intersection].filter((name) => assigned.has(name)));
      }
      return intersection ?? new Set();
    }
    return new Set();
  }

  private collectLoopAssigned(
    node: StmtNode,
    local: ReadonlySet<string>,
    loops: ReadonlySet<string>,
  ): Set<string> {
    const result = new Set<string>();
    const visit = (current: StmtNode): void => {
      if (current.kind === "loop") {
        for (const name of this.allAssignedNames(current.body, local, loops)) result.add(name);
        visit(current.body ?? { kind: "other", tokenIndex: current.tokenIndex });
        return;
      }
      if (current.kind === "block") for (const item of current.items ?? []) visit(item);
      else if (current.kind === "if") {
        visit(current.thenBranch ?? { kind: "other", tokenIndex: current.tokenIndex });
        if (current.elseBranch !== undefined) visit(current.elseBranch);
      } else if (current.kind === "case") {
        for (const item of current.caseItems ?? []) visit(item.stmt);
      }
    };
    visit(node);
    return result;
  }

  private allAssignedNames(
    node: StmtNode | undefined,
    local: ReadonlySet<string>,
    loops: ReadonlySet<string>,
  ): Set<string> {
    const result = new Set<string>();
    if (node === undefined) return result;
    if (node.kind === "assign") {
      for (const name of node.targetNames ?? []) {
        if (!local.has(name) && !loops.has(name)) result.add(name);
      }
    } else if (node.kind === "block") {
      for (const item of node.items ?? []) for (const name of this.allAssignedNames(item, local, loops)) result.add(name);
    } else if (node.kind === "if") {
      for (const name of this.allAssignedNames(node.thenBranch, local, loops)) result.add(name);
      for (const name of this.allAssignedNames(node.elseBranch, local, loops)) result.add(name);
    } else if (node.kind === "case") {
      for (const item of node.caseItems ?? []) for (const name of this.allAssignedNames(item.stmt, local, loops)) result.add(name);
    } else if (node.kind === "loop") {
      for (const name of this.allAssignedNames(node.body, local, loops)) result.add(name);
    }
    return result;
  }

  private checkSensitivity(module: ModuleInfo, block: AlwaysBlockInfo, context: StatementContext): void {
    const missing = new Set<string>();
    for (const read of context.reads) {
      if (block.sensitivity.names.has(read.name)) continue;
      const declaration = module.declarationByName.get(read.name);
      if (declaration === undefined) continue;
      if (declaration.kind !== "signal" && declaration.kind !== "port") continue;
      missing.add(read.name);
    }
    if (missing.size === 0) return;
    const names = [...missing].sort();
    const suffix = names.length > 4 ? `${names.slice(0, 4).join(", ")}, ...` : names.join(", ");
    this.addDiagnostic(
      "SCR010",
      "warning",
      this.tokens[block.keywordIndex].start,
      `incomplete sensitivity list; missing: ${suffix} (use always_comb or @(*) where possible)`,
    );
  }

  private looksLikeBitwiseCondition(start: number, end: number, module: ModuleInfo): boolean {
    const range = this.trimRange(start, end);
    let cursor = range.start;
    let limit = range.end;
    while (cursor < limit - 1 && this.tokens[cursor].text === "(") {
      const close = this.jump[cursor];
      if (close !== limit - 1) break;
      cursor += 1;
      limit -= 1;
    }
    if (cursor >= limit) return false;
    if (this.hasMacro(cursor, limit)) return false;
    let operator = -1;
    let index = cursor;
    while (index < limit) {
      const text = this.tokens[index].text;
      if (OPEN_BRACKETS.has(text)) {
        const close = this.jump[index];
        if (close > index) {
          index = close + 1;
          continue;
        }
      }
      if (["==", "!=", "<", ">", "<=", ">=", "&&", "||", "!"].includes(text)) return false;
      if ((text === "&" || text === "|" || text === "^") && operator < 0) operator = index;
      index += 1;
    }
    if (operator < 0) return false;
    const left = this.expressionWidth(cursor, operator, module);
    const right = this.expressionWidth(operator + 1, limit, module);
    if (left.known && right.known && (left.bits ?? 0) <= 1 && (right.bits ?? 0) <= 1) return false;
    return true;
  }

  // ---------------------------------------------------------------------------
  // Drivers, ports, usage
  // ---------------------------------------------------------------------------

  private addDriver(module: ModuleInfo, assignment: AssignmentInfo, target: TargetRef): void {
    module.drivers.push({
      kind: assignment.kind,
      name: target.name,
      tokenIndex: target.tokenIndex,
      select: target.select,
      blockId: assignment.blockId,
    });
  }

  private runDriverRules(module: ModuleInfo): void {
    const byName = new Map<string, DriverInfo[]>();
    for (const driver of module.drivers) {
      const list = byName.get(driver.name);
      if (list === undefined) byName.set(driver.name, [driver]);
      else list.push(driver);
    }
    for (const [name, drivers] of byName) {
      if (drivers.length < 2) continue;
      drivers.sort((first, second) => first.tokenIndex - second.tokenIndex);
      const emitted = new Set<string>();
      let pairDiagnostics = 0;
      for (let right = 1; right < drivers.length; right += 1) {
        for (let left = 0; left < right; left += 1) {
          if (pairDiagnostics >= MAX_DRIVER_PAIR_DIAGNOSTICS) break;
          const first = drivers[left];
          const second = drivers[right];
          if (first.kind === "initial" || second.kind === "initial") continue;
          const overlap = this.selectsOverlap(first.select, second.select);
          if (overlap === "no") continue;
          if (overlap === "unknown") {
            this.addSkip(
              "SCR-SKIP-DRIVER-OVERLAP",
              second.tokenIndex,
              `overlap of drivers for '${name}' is not statically known`,
            );
            continue;
          }
          const key = `${String(first.tokenIndex)}|${String(second.tokenIndex)}`;
          if (emitted.has(key)) continue;
          emitted.add(key);
          const firstLine = this.lineMap.position(this.tokens[first.tokenIndex].start).line;
          if (first.kind === "procedural" && second.kind === "procedural") {
            if (first.blockId === second.blockId) continue;
            pairDiagnostics += 1;
            this.addDiagnostic(
              "SCR008",
              "warning",
              this.tokens[second.tokenIndex].start,
              `signal '${name}' is assigned in multiple always blocks (also on line ${String(firstLine)})`,
            );
          } else if (first.kind === "procedural" || second.kind === "procedural") {
            pairDiagnostics += 1;
            this.addDiagnostic(
              "SCR003",
              "warning",
              this.tokens[second.tokenIndex].start,
              `multiple drivers for '${name}': procedural and continuous sources (also on line ${String(firstLine)})`,
            );
          } else if (first.kind === "continuous" && second.kind === "continuous") {
            pairDiagnostics += 1;
            this.addDiagnostic(
              "SCR007",
              "warning",
              this.tokens[second.tokenIndex].start,
              `duplicate continuous assignment to '${name}' (also on line ${String(firstLine)})`,
            );
          } else if (first.kind === "continuous" || second.kind === "continuous"
            || first.kind === "initializer" || second.kind === "initializer") {
            pairDiagnostics += 1;
            this.addDiagnostic(
              "SCR003",
              "warning",
              this.tokens[second.tokenIndex].start,
              `multiple drivers for '${name}': continuous and instance/initializer sources (also on line ${String(firstLine)})`,
            );
          } else {
            pairDiagnostics += 1;
            this.addDiagnostic(
              "SCR003",
              "warning",
              this.tokens[second.tokenIndex].start,
              `multiple drivers for '${name}' (also on line ${String(firstLine)})`,
            );
          }
        }
        if (pairDiagnostics >= MAX_DRIVER_PAIR_DIAGNOSTICS) break;
      }
    }
  }

  private selectsOverlap(first: SelectInfo, second: SelectInfo): "yes" | "no" | "unknown" {
    if (first.kind === "full" || second.kind === "full") return "yes";
    if (first.kind === "unknown" || second.kind === "unknown") return "unknown";
    return first.low <= second.high && second.low <= first.high ? "yes" : "no";
  }

  private collectUncertainNames(module: ModuleInfo): void {
    for (let index = module.bodyStart; index < module.bodyEnd; index += 1) {
      if (this.macroMask[index] === 1) module.hasMacroTokens = true;
      if (this.skipMask[index] !== 1) continue;
      const token = this.tokens[index];
      if (isWordToken(token)) module.uncertainNames.add(token.text);
    }
    for (const record of this.skipRecords) {
      if (record.tokenIndex >= module.bodyStart && record.tokenIndex < module.bodyEnd) {
        module.uncertainCodes.add(record.code);
      }
    }
  }

  private collectUsage(module: ModuleInfo): void {
    const usage = new Map<string, number>();
    const driversByName = new Map<string, DriverInfo[]>();
    for (const driver of module.drivers) {
      const list = driversByName.get(driver.name);
      if (list === undefined) driversByName.set(driver.name, [driver]);
      else list.push(driver);
    }
    for (let index = module.bodyStart; index < module.bodyEnd; index += 1) {
      const token = this.tokens[index];
      if (!isWordToken(token)) continue;
      if (module.declarationTokens.has(index)) continue;
      if (module.writeTokens.has(index)) continue;
      if (module.ignoredUsageTokens.has(index)) continue;
      const previous = this.tokens[index - 1]?.text;
      const next = this.tokens[index + 1]?.text;
      if (previous === "." || previous === "::" || next === "." || next === "::" || next === "(") continue;
      usage.set(token.text, (usage.get(token.text) ?? 0) + 1);
    }
    for (const port of module.ports) {
      if (port.direction === undefined) {
        this.addSkip(
          "SCR-SKIP-UNKNOWN-WIDTH",
          port.tokenIndex,
          `direction of port '${port.name}' is not statically known`,
        );
        continue;
      }
      if (port.direction === "input") {
        if ((usage.get(port.name) ?? 0) > 0) continue;
        if (module.hasMacroTokens
          || module.uncertainCodes.has("SCR-SKIP-GENERATE")
          || module.uncertainCodes.has("SCR-SKIP-MACRO-CONDITIONAL")) {
          this.addSkip(
            "SCR-SKIP-UNUSED-INPUT",
            port.tokenIndex,
            `unused-input check for '${port.name}' skipped because the module contains macro or generate code`,
          );
          continue;
        }
        this.addDiagnostic(
          "SCR011",
          "warning",
          this.tokens[port.tokenIndex].start,
          `input port '${port.name}' is never read in module '${module.name}'`,
        );
      } else if (port.direction === "output") {
        this.checkUndrivenOutput(module, port, driversByName);
      }
    }
  }

  private checkUndrivenOutput(
    module: ModuleInfo,
    port: PortInfo,
    driversByName: ReadonlyMap<string, DriverInfo[]>,
  ): void {
    if (port.isArray) {
      this.addSkip("SCR-SKIP-UNDRIVEN-OUTPUT", port.tokenIndex, `array output '${port.name}' is not coverage-checked`);
      return;
    }
    const drivers = driversByName.get(port.name) ?? [];
    if (module.uncertainNames.has(port.name)) {
      this.addSkip(
        "SCR-SKIP-UNDRIVEN-OUTPUT",
        port.tokenIndex,
        `undriven-output check for '${port.name}' skipped because a generate/macro/unsupported region references it`,
      );
      return;
    }
    if (drivers.length === 0) {
      if (this.moduleMayDriveFromOpaqueCode(module)) {
        this.addSkip(
          "SCR-SKIP-UNDRIVEN-OUTPUT",
          port.tokenIndex,
          `undriven-output check for '${port.name}' skipped because the module contains macro or generate code`,
        );
        return;
      }
      this.addDiagnostic(
        "SCR012",
        "warning",
        this.tokens[port.tokenIndex].start,
        `output port '${port.name}' is never driven in module '${module.name}'`,
      );
      return;
    }
    if (!port.width.known || (port.width.bits ?? 0) <= 0) return;
    const bits = port.width.bits ?? 0;
    if (bits > 65_536) {
      this.addSkip(
        "SCR-SKIP-UNDRIVEN-OUTPUT",
        port.tokenIndex,
        `bit coverage for output '${port.name}' is too wide to verify`,
      );
      return;
    }
    const covered = new Uint8Array(bits);
    for (const driver of drivers) {
      if (driver.select.kind === "full" || driver.select.kind === "unknown") {
        covered.fill(1);
        continue;
      }
      const low = Math.max(0, driver.select.low);
      const high = Math.min(bits - 1, driver.select.high);
      for (let index = low; index <= high; index += 1) covered[index] = 1;
    }
    const missing: number[] = [];
    for (let index = 0; index < bits; index += 1) if (covered[index] === 0) missing.push(index);
    if (missing.length === 0) return;
    if (this.moduleMayDriveFromOpaqueCode(module)) {
      this.addSkip(
        "SCR-SKIP-UNDRIVEN-OUTPUT",
        port.tokenIndex,
        `partial-driver check for '${port.name}' skipped because the module contains macro or generate code`,
      );
      return;
    }
    const ranges = this.formatBitRanges(missing);
    this.addDiagnostic(
      "SCR012",
      "warning",
      this.tokens[port.tokenIndex].start,
      `output port '${port.name}' is not driven for bit(s) ${ranges}`,
    );
  }

  private moduleMayDriveFromOpaqueCode(module: ModuleInfo): boolean {
    return module.hasMacroTokens
      || module.uncertainCodes.has("SCR-SKIP-GENERATE")
      || module.uncertainCodes.has("SCR-SKIP-MACRO-CONDITIONAL")
      || module.uncertainCodes.has("SCR-SKIP-MACRO-USE")
      || module.uncertainCodes.has("SCR-SKIP-MACRO-DEFINITION");
  }

  private formatBitRanges(bits: readonly number[]): string {
    if (bits.length === 0) return "";
    const ranges: string[] = [];
    let start = bits[0];
    let previous = bits[0];
    for (let index = 1; index <= bits.length; index += 1) {
      const current = bits[index];
      if (current !== undefined && current === previous + 1) {
        previous = current;
        continue;
      }
      ranges.push(start === previous ? String(start) : `${String(start)}-${String(previous)}`);
      start = current ?? previous;
      previous = current ?? previous;
      if (ranges.length >= 12) {
        ranges.push("...");
        break;
      }
    }
    return ranges.join(", ");
  }
}

function compareDiagnostics(first: StaticRuleDiagnostic, second: StaticRuleDiagnostic): number {
  return first.line - second.line
    || first.column - second.column
    || first.code.localeCompare(second.code)
    || first.message.localeCompare(second.message);
}

function compareSkips(first: StaticRuleSkip, second: StaticRuleSkip): number {
  return first.line - second.line
    || first.column - second.column
    || first.code.localeCompare(second.code)
    || first.message.localeCompare(second.message);
}

/**
 * Check one Verilog/SystemVerilog source text and return deterministic static
 * diagnostics plus explicit skip records for constructs the rules refuse to
 * guess about. Comments and string literals are excluded by the shared
 * SourceModel tokenizer.
 */
export function checkStaticRules(
  text: string,
  language: StaticRulesLanguage,
  options: StaticRuleOptions = {},
): StaticRuleResult {
  const startedAt = options.includeElapsedMs === true ? performance.now() : 0;
  if (language !== "verilog" && language !== "systemverilog") {
    const result: StaticRuleResult = {
      diagnostics: [],
      skipped: [{
        code: "SCR-SKIP-LANGUAGE",
        line: 1,
        column: 1,
        message: `static rules support Verilog/SystemVerilog only, not '${String(language)}'`,
      }],
    };
    return options.includeElapsedMs === true
      ? { ...result, elapsedMs: roundMilliseconds(performance.now() - startedAt) }
      : result;
  }
  const analyzer = new StaticRuleAnalyzer(text, language);
  const result = analyzer.analyze();
  return options.includeElapsedMs === true
    ? { ...result, elapsedMs: roundMilliseconds(performance.now() - startedAt) }
    : result;
}

function roundMilliseconds(value: number): number {
  return Math.round(value * 1000) / 1000;
}
