/**
 * Deterministic seven-stage Verilog/SystemVerilog formatter.
 *
 * The formatter is deliberately conservative.  It only rewrites whitespace in
 * constructs it fully recognises (ANSI port lists, non-ANSI port declarations,
 * signal declarations, parameter declarations and named instance mappings).
 * Everything else is copied through unchanged (apart from leading indentation
 * for block-aware lines).  No external formatter or Verible binary is used.
 *
 * The seven stages are:
 *   1. split same-line port / instance lists into one item per line
 *   2. align ANSI / Verilog port declarations in six columns
 *      (direction, net/type, signed, range, name, comma)
 *   3. align signal declarations in five columns
 *      (type, signed, range, name, assignment/comma)
 *   4. align parameter / localparam declarations in four columns
 *      (keyword, type, name, value/comma)
 *   5. indent always / initial / generate / case blocks
 *   6. align named instance parameter / port mappings in seven positions
 *      (.name, open paren, expression, close paren, comma, suffix, comment)
 *   7. put top-level module / interface / package / class keywords at column 0
 *      and separate top-level blocks with one blank line
 *
 * A post-condition verifies that stripping all whitespace from input and output
 * yields the same character sequence.  If that check ever fails the original
 * text is returned unchanged with an error diagnostic.
 */

const DEFAULT_INDENT_WIDTH = 4;
const MAX_STATEMENT_LINES = 400;

const STAGE_NAMES = [
  "split-same-line-lists",
  "align-port-declarations",
  "align-signal-declarations",
  "align-parameter-declarations",
  "indent-blocks",
  "align-instance-mappings",
  "separate-top-level-blocks",
] as const;

export type SevenStageId = 1 | 2 | 3 | 4 | 5 | 6 | 7;
export type SevenStageDiagnosticSeverity = "warning" | "error";

export interface SevenStageFormatOptions {
  /** Number of spaces per indentation level. Defaults to 4. */
  readonly indentWidth?: number;
  /**
   * Output line ending.  When omitted the dominant line ending of the input is
   * preserved.
   */
  readonly lineEnding?: "\n" | "\r\n";
  /** Stage 1 toggle. Defaults to true. */
  readonly splitSameLineLists?: boolean;
  /** Stage 2 toggle. Defaults to true. */
  readonly alignPorts?: boolean;
  /** Stage 3 toggle. Defaults to true. */
  readonly alignSignals?: boolean;
  /** Stage 4 toggle. Defaults to true. */
  readonly alignParameters?: boolean;
  /** Stage 5 toggle. Defaults to true. */
  readonly indentBlocks?: boolean;
  /** Stage 6 toggle. Defaults to true. */
  readonly alignInstances?: boolean;
  /** Stage 7 toggle. Defaults to true. */
  readonly separateTopLevelBlocks?: boolean;
}

export interface SevenStageDiagnostic {
  readonly stage: SevenStageId;
  readonly stageName: string;
  readonly severity: SevenStageDiagnosticSeverity;
  readonly message: string;
  /** 1-based line number in the input document. */
  readonly line?: number;
}

export interface SevenStageStageResult {
  readonly stage: SevenStageId;
  readonly name: string;
  readonly changed: boolean;
  /** Number of statements/lines the stage rewrote. */
  readonly edits: number;
}

export interface SevenStageFormatResult {
  readonly text: string;
  readonly changed: boolean;
  readonly diagnostics: readonly SevenStageDiagnostic[];
  readonly stages: readonly SevenStageStageResult[];
}

interface StageContext {
  readonly indentWidth: number;
  readonly indentUnit: string;
  readonly options: Required<Pick<
    SevenStageFormatOptions,
    | "splitSameLineLists"
    | "alignPorts"
    | "alignSignals"
    | "alignParameters"
    | "indentBlocks"
    | "alignInstances"
    | "separateTopLevelBlocks"
  >>;
  readonly diagnostics: SevenStageDiagnostic[];
  stage: SevenStageId;
  edits: number;
}

type BuiltinTokenKind = "word" | "number" | "string" | "escaped" | "punct";

interface Token {
  readonly kind: BuiltinTokenKind;
  readonly text: string;
  readonly start: number;
  readonly end: number;
}

interface ScannedLine {
  readonly tokens: readonly Token[];
  /** Line comment including the leading `//`, without surrounding whitespace. */
  readonly comment?: string;
  /** True when the line contains a block comment, attribute instance or an
   * unterminated string; such lines are never rewritten. */
  readonly opaque: boolean;
}

interface LineProtection {
  readonly opaque: boolean;
  readonly directive: boolean;
}

const LINE_COMMENT = "//";

const QUALIFIER_KEYWORDS = new Set([
  "automatic",
  "const",
  "local",
  "protected",
  "static",
  "var",
]);

const DATA_TYPE_KEYWORDS = new Set([
  "bit",
  "byte",
  "chandle",
  "event",
  "int",
  "integer",
  "longint",
  "logic",
  "real",
  "realtime",
  "reg",
  "shortint",
  "shortreal",
  "string",
  "time",
  "type",
]);

const NET_TYPE_KEYWORDS = new Set([
  "supply0",
  "supply1",
  "tri",
  "tri0",
  "tri1",
  "triand",
  "trior",
  "trireg",
  "uwire",
  "wand",
  "wire",
  "wor",
]);

const PORT_DIRECTION_KEYWORDS = new Set(["input", "inout", "output", "ref"]);

const SIGNAL_TYPE_KEYWORDS = new Set([
  ...NET_TYPE_KEYWORDS,
  ...DATA_TYPE_KEYWORDS,
  "genvar",
]);

const RESERVED_NON_INSTANCE_KEYWORDS = new Set([
  "always",
  "always_comb",
  "always_ff",
  "always_latch",
  "assign",
  "assert",
  "assume",
  "begin",
  "bind",
  "case",
  "casex",
  "casez",
  "class",
  "constraint",
  "cover",
  "defparam",
  "else",
  "end",
  "endcase",
  "endclass",
  "endfunction",
  "endgenerate",
  "endinterface",
  "endmodule",
  "endpackage",
  "endprogram",
  "endtask",
  "enum",
  "final",
  "for",
  "foreach",
  "forever",
  "fork",
  "function",
  "generate",
  "genvar",
  "if",
  "import",
  "initial",
  "inout",
  "input",
  "interface",
  "join",
  "join_any",
  "join_none",
  "localparam",
  "macromodule",
  "module",
  "output",
  "package",
  "parameter",
  "primitive",
  "program",
  "property",
  "repeat",
  "return",
  "sequence",
  "task",
  "typedef",
  "while",
]);

const STRUCTURAL_START_KEYWORDS = new Set([
  "class",
  "interface",
  "macromodule",
  "module",
  "package",
  "primitive",
  "program",
]);

const STRUCTURAL_END_KEYWORDS = new Set([
  "endclass",
  "endinterface",
  "endmodule",
  "endpackage",
  "endprimitive",
  "endprogram",
]);

const BLOCK_OPEN_KEYWORDS = new Set([
  "begin",
  "case",
  "casex",
  "casez",
  "fork",
  "generate",
  "randcase",
]);

const BLOCK_CLOSE_KEYWORDS = new Set([
  "end",
  "endcase",
  "endgenerate",
  "join",
  "join_any",
  "join_none",
]);

const PUNCTUATION = [
  "<<<=",
  ">>>=",
  "===",
  "!==",
  "<<<",
  ">>>",
  "<->",
  "=>",
  "<=",
  ">=",
  "==",
  "!=",
  "&&",
  "||",
  "<<",
  ">>",
  "->",
  "::",
  "+=",
  "-=",
  "*=",
  "/=",
  "%=",
  "&=",
  "|=",
  "^=",
  "**",
  "~&",
  "~|",
  "~^",
  "^~",
  "##",
  "+:",
  "-:",
  ".*",
  "(*",
  "*)",
  "+",
  "-",
  "*",
  "/",
  "%",
  "&",
  "|",
  "^",
  "~",
  "!",
  "<",
  ">",
  "=",
  "?",
  ":",
  ";",
  ",",
  ".",
  "(",
  ")",
  "[",
  "]",
  "{",
  "}",
  "@",
  "#",
];

const IDENTIFIER_START = /[A-Za-z_$]/u;
const IDENTIFIER_PART = /[A-Za-z0-9_$]/u;
const DIGIT = /[0-9]/u;

function isDigit(character: string | undefined): boolean {
  return character !== undefined && DIGIT.test(character);
}

function isIdentifierStart(character: string | undefined): boolean {
  return character !== undefined && IDENTIFIER_START.test(character);
}

function isIdentifierPart(character: string | undefined): boolean {
  return character !== undefined && IDENTIFIER_PART.test(character);
}

function normalizeIndentWidth(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) {
    return DEFAULT_INDENT_WIDTH;
  }
  return Math.max(1, Math.min(16, Math.floor(value)));
}

function detectLineEnding(text: string): "\r" | "\r\n" | "\n" {
  const crlfCount = (text.match(/\r\n/gu) ?? []).length;
  const bareLfCount = (text.match(/(?<!\r)\n/gu) ?? []).length;
  const bareCrCount = (text.match(/\r(?!\n)/gu) ?? []).length;
  if (crlfCount > 0 && crlfCount >= bareLfCount && crlfCount >= bareCrCount) {
    return "\r\n";
  }
  if (bareLfCount > 0) {
    return "\n";
  }
  if (bareCrCount > 0) {
    return "\r";
  }
  return "\n";
}

function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n|\r|\n/gu, "\n");
}

function applyLineEnding(text: string, lineEnding: "\r" | "\r\n" | "\n"): string {
  return lineEnding === "\n" ? text : text.replace(/\n/gu, lineEnding);
}

function stripWhitespace(text: string): string {
  return text.replace(/\s+/gu, "");
}

function leadingWhitespace(text: string): string {
  return (/^[ \t]*/u.exec(text) ?? [""])[0];
}

function isBlankLine(line: string): boolean {
  return line.trim().length === 0;
}

function isLineCommentLine(line: string): boolean {
  const trimmed = line.trimStart();
  return trimmed.startsWith(LINE_COMMENT);
}

function widthOf(text: string): number {
  return [...text].length;
}

function padTo(text: string, width: number): string {
  return text + " ".repeat(Math.max(0, width - widthOf(text)));
}

function tokensWord(tokens: readonly Token[], index: number): string | undefined {
  const token = tokens[index];
  return token?.kind === "word" ? token.text : undefined;
}

function isKeyword(tokens: readonly Token[], index: number, values: ReadonlySet<string>): boolean {
  const word = tokensWord(tokens, index);
  return word !== undefined && values.has(word);
}

function isPunct(tokens: readonly Token[], index: number, text: string): boolean {
  return tokens[index]?.kind === "punct" && tokens[index]?.text === text;
}

function findMatching(tokens: readonly Token[], openIndex: number): number | undefined {
  const open = tokens[openIndex]?.text;
  const close = open === "(" ? ")" : open === "[" ? "]" : open === "{" ? "}" : undefined;
  if (close === undefined) {
    return undefined;
  }
  let depth = 0;
  for (let index = openIndex; index < tokens.length; index += 1) {
    if (tokens[index].text === open) {
      depth += 1;
    } else if (tokens[index].text === close) {
      depth -= 1;
      if (depth === 0) {
        return index;
      }
    }
  }
  return undefined;
}

function countTokenText(tokens: readonly Token[], text: string): number {
  return tokens.reduce((count, token) => (token.text === text ? count + 1 : count), 0);
}

function hasTopLevelComma(tokens: readonly Token[]): boolean {
  let depth = 0;
  for (const token of tokens) {
    if (token.text === "(" || token.text === "[" || token.text === "{") {
      depth += 1;
    } else if (token.text === ")" || token.text === "]" || token.text === "}") {
      depth = Math.max(0, depth - 1);
    } else if (depth === 0 && token.kind === "punct" && token.text === ",") {
      return true;
    }
  }
  return false;
}

function splitTopLevelCommas(
  tokens: readonly Token[],
): readonly { readonly tokens: readonly Token[]; readonly comma: boolean }[] {
  const items: { tokens: Token[]; comma: boolean }[] = [];
  let current: Token[] = [];
  let depth = 0;
  for (const token of tokens) {
    if (token.text === "(" || token.text === "[" || token.text === "{") {
      depth += 1;
    } else if (token.text === ")" || token.text === "]" || token.text === "}") {
      depth = Math.max(0, depth - 1);
    }
    if (depth === 0 && token.kind === "punct" && token.text === ",") {
      items.push({ tokens: current, comma: true });
      current = [];
      continue;
    }
    current.push(token);
  }
  if (current.length > 0) {
    items.push({ tokens: current, comma: false });
  }
  return items;
}

function needsSpace(
  previous: Token,
  current: Token,
  bracketDepth: number,
): boolean {
  if (previous.kind === "escaped" || current.kind === "escaped") {
    // An escaped identifier is terminated by whitespace, so always separate it
    // from neighbouring tokens.
    return true;
  }
  const before = previous.text;
  const after = current.text;
  if (
    after === ","
    || after === ";"
    || after === ")"
    || after === "]"
    || after === "}"
  ) {
    return false;
  }
  if (
    before === "("
    || before === "["
    || before === "{"
    || before === "."
    || before === "::"
    || before === "#"
    || before === "@"
    || before === "`"
  ) {
    return false;
  }
  if (after === "." || after === "::" || after === "(" || after === "[") {
    return false;
  }
  if (before === ":" || after === ":") {
    return bracketDepth === 0;
  }
  if (before === "!" || before === "~") {
    return false;
  }
  return true;
}

/** Renders a token sequence with deterministic, syntax-safe spacing. */
function renderTokens(tokens: readonly Token[]): string {
  let result = "";
  let bracketDepth = 0;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    const previous = index > 0 ? tokens[index - 1] : undefined;
    if (previous !== undefined && needsSpace(previous, token, bracketDepth)) {
      result += " ";
    }
    result += token.text;
    if (token.text === "[" || token.text === "{") {
      bracketDepth += 1;
    } else if (token.text === "]" || token.text === "}") {
      bracketDepth = Math.max(0, bracketDepth - 1);
    }
  }
  if (tokens.length > 0 && tokens[tokens.length - 1].kind === "escaped") {
    // Escaped identifiers are whitespace-terminated.
    result += " ";
  }
  return result;
}

function consumeNumber(line: string, start: number): number {
  let index = start;
  if (line[index] === "'") {
    index += 1;
    if (line[index] === "s" || line[index] === "S") {
      index += 1;
    }
    if (/[bBoOdDhH]/u.test(line[index] ?? "")) {
      index += 1;
      while (/[0-9a-fA-FxXzZ?_]/u.test(line[index] ?? "")) {
        index += 1;
      }
    } else if (/[01xXzZ]/u.test(line[index] ?? "")) {
      index += 1;
    }
    return index;
  }
  while (isDigit(line[index]) || line[index] === "_") {
    index += 1;
  }
  if (line[index] === "." && isDigit(line[index + 1])) {
    index += 1;
    while (isDigit(line[index]) || line[index] === "_") {
      index += 1;
    }
  }
  if (line[index] === "e" || line[index] === "E") {
    let exponent = index + 1;
    if (line[exponent] === "+" || line[exponent] === "-") {
      exponent += 1;
    }
    if (isDigit(line[exponent])) {
      index = exponent;
      while (isDigit(line[index]) || line[index] === "_") {
        index += 1;
      }
    }
  }
  if (line[index] === "'") {
    index += 1;
    if (line[index] === "s" || line[index] === "S") {
      index += 1;
    }
    if (/[bBoOdDhH]/u.test(line[index] ?? "")) {
      index += 1;
      while (/[0-9a-fA-FxXzZ?_]/u.test(line[index] ?? "")) {
        index += 1;
      }
    }
  }
  return index;
}

function scanCodeLine(line: string): ScannedLine {
  const tokens: Token[] = [];
  let index = 0;
  let comment: string | undefined;
  let opaque = false;
  while (index < line.length) {
    const character = line[index];
    if (character === " " || character === "\t" || character === "\r") {
      index += 1;
      continue;
    }
    if (character === "/" && line[index + 1] === "/") {
      comment = line.slice(index).trimEnd();
      break;
    }
    if (character === "/" && line[index + 1] === "*") {
      opaque = true;
      break;
    }
    if (character === "(" && line[index + 1] === "*") {
      opaque = true;
      break;
    }
    if (character === "\"") {
      let end = index + 1;
      let closed = false;
      while (end < line.length) {
        if (line[end] === "\\") {
          end += 2;
          continue;
        }
        if (line[end] === "\"") {
          end += 1;
          closed = true;
          break;
        }
        end += 1;
      }
      if (!closed) {
        opaque = true;
        break;
      }
      tokens.push({ kind: "string", text: line.slice(index, end), start: index, end });
      index = end;
      continue;
    }
    if (character === "\\") {
      let end = index + 1;
      while (end < line.length && !/\s/u.test(line[end])) {
        end += 1;
      }
      tokens.push({ kind: "escaped", text: line.slice(index, end), start: index, end });
      index = end;
      continue;
    }
    if (character === "`") {
      let end = index + 1;
      while (isIdentifierPart(line[end])) {
        end += 1;
      }
      tokens.push({ kind: "word", text: line.slice(index, end), start: index, end });
      index = end;
      continue;
    }
    if (isDigit(character) || character === "'") {
      const end = consumeNumber(line, index);
      if (end > index) {
        tokens.push({ kind: "number", text: line.slice(index, end), start: index, end });
        index = end;
        continue;
      }
    }
    if (isIdentifierStart(character)) {
      let end = index + 1;
      while (isIdentifierPart(line[end])) {
        end += 1;
      }
      tokens.push({ kind: "word", text: line.slice(index, end), start: index, end });
      index = end;
      continue;
    }
    const punct = PUNCTUATION.find((candidate) => line.startsWith(candidate, index));
    if (punct !== undefined) {
      tokens.push({
        kind: "punct",
        text: punct,
        start: index,
        end: index + punct.length,
      });
      index += punct.length;
      continue;
    }
    // Unknown character: emit as a one-character punctuation token so token
    // preservation is still possible, but mark the line opaque.
    opaque = true;
    break;
  }
  return { tokens, comment, opaque };
}

function analyzeLines(lines: readonly string[]): readonly LineProtection[] {
  const result: LineProtection[] = [];
  let blockComment = false;
  let directive = false;
  for (const line of lines) {
    let opaque = false;
    let inString = false;
    let isDirective = directive;
    let index = 0;
    while (index < line.length) {
      const character = line[index];
      if (blockComment) {
        opaque = true;
        if (character === "*" && line[index + 1] === "/") {
          blockComment = false;
          index += 2;
          continue;
        }
        index += 1;
        continue;
      }
      if (inString) {
        if (character === "\\") {
          index += 2;
          continue;
        }
        if (character === "\"") {
          inString = false;
        }
        index += 1;
        continue;
      }
      if (character === "/" && line[index + 1] === "/") {
        break;
      }
      if (character === "/" && line[index + 1] === "*") {
        blockComment = true;
        opaque = true;
        index += 2;
        continue;
      }
      if (character === "\"") {
        inString = true;
        index += 1;
        continue;
      }
      if (character === "`" && line.slice(0, index).trim().length === 0) {
        isDirective = true;
        opaque = true;
      }
      index += 1;
    }
    if (blockComment) {
      opaque = true;
    }
    if (isDirective) {
      opaque = true;
      const trimmed = line.trimEnd();
      directive = trimmed.endsWith("\\");
    }
    result.push({ opaque, directive: isDirective });
  }
  return result;
}

function reportDiagnostic(
  context: StageContext,
  severity: SevenStageDiagnosticSeverity,
  message: string,
  line?: number,
): void {
  context.diagnostics.push({
    stage: context.stage,
    stageName: STAGE_NAMES[context.stage - 1],
    severity,
    message,
    ...(line === undefined ? {} : { line }),
  });
}

/* ------------------------------------------------------------------------- */
/* Shared declaration parsers                                                */
/* ------------------------------------------------------------------------- */

interface PortFields {
  readonly direction: string;
  readonly type: string;
  readonly signed: string;
  readonly range: string;
  readonly name: string;
  readonly comma: boolean;
  readonly comment?: string;
}

interface SignalFields {
  readonly type: string;
  readonly signed: string;
  readonly range: string;
  readonly name: string;
  readonly comment?: string;
}

interface ParameterFields {
  readonly keyword: string;
  readonly type: string;
  readonly name: string;
  readonly value: string;
  readonly comma: boolean;
  readonly comment?: string;
}

function parsePortEntry(tokens: readonly Token[], requireDirection: boolean): PortFields | undefined {
  let index = 0;
  let direction = "";
  if (isKeyword(tokens, index, PORT_DIRECTION_KEYWORDS)) {
    direction = tokens[index].text;
    index += 1;
  } else if (requireDirection) {
    return undefined;
  }

  const typeTokens: Token[] = [];
  while (
    index < tokens.length
    && tokens[index].kind === "word"
    && (
      QUALIFIER_KEYWORDS.has(tokens[index].text)
      || NET_TYPE_KEYWORDS.has(tokens[index].text)
      || DATA_TYPE_KEYWORDS.has(tokens[index].text)
    )
  ) {
    typeTokens.push(tokens[index]);
    index += 1;
  }

  if (typeTokens.length === 0 && tokens[index]?.kind === "word") {
    // A user-defined type may legally precede the port name.  Only treat it as
    // a type when another identifier follows; otherwise this token is the name.
    const next = tokens[index + 1];
    const looksLikeType =
      next !== undefined
      && (
        next.kind === "word"
        || next.kind === "escaped"
        || (next.kind === "punct" && (next.text === "." || next.text === "::"))
      );
    if (looksLikeType) {
      typeTokens.push(tokens[index]);
      index += 1;
      while (
        index + 1 < tokens.length
        && (tokens[index].text === "." || tokens[index].text === "::")
        && tokens[index + 1].kind === "word"
      ) {
        typeTokens.push(tokens[index], tokens[index + 1]);
        index += 2;
      }
    }
  }

  let signed = "";
  if (
    tokens[index]?.kind === "word"
    && (tokens[index].text === "signed" || tokens[index].text === "unsigned")
  ) {
    signed = tokens[index].text;
    index += 1;
  }

  const rangeParts: string[] = [];
  while (isPunct(tokens, index, "[")) {
    const end = findMatching(tokens, index);
    if (end === undefined) {
      return undefined;
    }
    rangeParts.push(renderTokens(tokens.slice(index, end + 1)));
    index = end + 1;
  }

  if (tokens[index]?.kind !== "word" && tokens[index]?.kind !== "escaped") {
    return undefined;
  }
  const escapedName = tokens[index].kind === "escaped";
  let name = tokens[index].text;
  index += 1;
  let dimensions = "";
  while (isPunct(tokens, index, "[")) {
    const end = findMatching(tokens, index);
    if (end === undefined) {
      return undefined;
    }
    dimensions += renderTokens(tokens.slice(index, end + 1));
    index = end + 1;
  }
  name = escapedName ? `${name} ${dimensions}` : `${name}${dimensions}`;

  if (isPunct(tokens, index, "=")) {
    const valueStart = index + 1;
    let valueEnd = valueStart;
    let depth = 0;
    while (valueEnd < tokens.length) {
      const token = tokens[valueEnd];
      if (token.text === "(" || token.text === "[" || token.text === "{") {
        depth += 1;
      } else if (token.text === ")" || token.text === "]" || token.text === "}") {
        depth = Math.max(0, depth - 1);
      } else if (token.kind === "punct" && token.text === "," && depth === 0) {
        break;
      }
      valueEnd += 1;
    }
    if (valueEnd === valueStart) {
      return undefined;
    }
    name += ` = ${renderTokens(tokens.slice(valueStart, valueEnd))}`;
    index = valueEnd;
  }

  let comma = false;
  if (isPunct(tokens, index, ",")) {
    comma = true;
    index += 1;
  }
  if (index !== tokens.length) {
    return undefined;
  }

  return {
    direction,
    type: renderTokens(typeTokens),
    signed,
    range: rangeParts.join(" "),
    name,
    comma,
  };
}

function parseSignalEntry(tokens: readonly Token[]): SignalFields | undefined {
  let index = 0;
  const typeTokens: Token[] = [];
  while (
    index < tokens.length
    && tokens[index].kind === "word"
    && (
      QUALIFIER_KEYWORDS.has(tokens[index].text)
      || SIGNAL_TYPE_KEYWORDS.has(tokens[index].text)
    )
  ) {
    typeTokens.push(tokens[index]);
    index += 1;
  }
  if (typeTokens.length === 0) {
    return undefined;
  }
  let signed = "";
  if (
    tokens[index]?.kind === "word"
    && (tokens[index].text === "signed" || tokens[index].text === "unsigned")
  ) {
    signed = tokens[index].text;
    index += 1;
  }
  const rangeParts: string[] = [];
  while (isPunct(tokens, index, "[")) {
    const end = findMatching(tokens, index);
    if (end === undefined) {
      return undefined;
    }
    rangeParts.push(renderTokens(tokens.slice(index, end + 1)));
    index = end + 1;
  }

  const declaratorTokens = tokens.slice(index);
  if (declaratorTokens.length === 0) {
    return undefined;
  }
  // Split declarators on top-level commas but keep the assignment expression
  // attached to its own declarator.
  const parts: string[] = [];
  let current: Token[] = [];
  let depth = 0;
  for (const token of declaratorTokens) {
    if (token.text === "(" || token.text === "[" || token.text === "{") {
      depth += 1;
    } else if (token.text === ")" || token.text === "]" || token.text === "}") {
      depth = Math.max(0, depth - 1);
    }
    if (depth === 0 && token.kind === "punct" && token.text === ",") {
      if (current.length === 0) {
        return undefined;
      }
      parts.push(renderDeclarator(current));
      current = [];
      continue;
    }
    current.push(token);
  }
  if (current.length === 0) {
    return undefined;
  }
  parts.push(renderDeclarator(current));

  return {
    type: renderTokens(typeTokens),
    signed,
    range: rangeParts.join(" "),
    name: parts.join(", "),
  };
}

function renderDeclarator(tokens: readonly Token[]): string {
  let index = 0;
  if (tokens[index]?.kind !== "word" && tokens[index]?.kind !== "escaped") {
    return renderTokens(tokens);
  }
  const escapedName = tokens[index].kind === "escaped";
  let name = tokens[index].text;
  index += 1;
  let dimensions = "";
  while (isPunct(tokens, index, "[")) {
    const end = findMatching(tokens, index);
    if (end === undefined) {
      break;
    }
    dimensions += renderTokens(tokens.slice(index, end + 1));
    index = end + 1;
  }
  name = escapedName ? `${name} ${dimensions}` : `${name}${dimensions}`;
  if (isPunct(tokens, index, "=")) {
    const value = renderTokens(tokens.slice(index + 1));
    return value.length > 0 ? `${name} = ${value}` : name;
  }
  if (index !== tokens.length) {
    // Unexpected tokens; fall back to a safe render of the whole declarator.
    return renderTokens(tokens);
  }
  return name;
}

function parseParameterEntry(
  tokens: readonly Token[],
  allowMissingKeyword: boolean,
): ParameterFields | undefined {
  let index = 0;
  let keyword = "";
  if (isKeyword(tokens, index, new Set(["parameter", "localparam"]))) {
    keyword = tokens[index].text;
    index += 1;
  } else if (!allowMissingKeyword) {
    return undefined;
  }

  let equals = -1;
  let depth = 0;
  for (let cursor = index; cursor < tokens.length; cursor += 1) {
    const token = tokens[cursor];
    if (token.text === "(" || token.text === "[" || token.text === "{") {
      depth += 1;
    } else if (token.text === ")" || token.text === "]" || token.text === "}") {
      depth = Math.max(0, depth - 1);
    } else if (depth === 0 && token.kind === "punct" && token.text === "=") {
      equals = cursor;
      break;
    } else if (depth === 0 && token.kind === "punct" && token.text === ",") {
      // A parameter statement with several assignments is not rewritten; the
      // name/value pair would otherwise need continuation-line semantics.
      return undefined;
    }
  }
  if (equals <= index) {
    return undefined;
  }
  const before = tokens.slice(index, equals);
  const valueTokens = tokens.slice(equals + 1);
  if (valueTokens.length === 0 || hasTopLevelComma(valueTokens)) {
    return undefined;
  }
  const last = before[before.length - 1];
  if (last.kind !== "word" && last.kind !== "escaped") {
    return undefined;
  }
  const name = last.text;
  const type = renderTokens(before.slice(0, -1));
  const value = renderTokens(valueTokens);
  if (value.length === 0) {
    return undefined;
  }
  return {
    keyword,
    type,
    name,
    value,
    comma: false,
  };
}

/* ------------------------------------------------------------------------- */
/* Table rendering                                                           */
/* ------------------------------------------------------------------------- */

interface TableRow {
  readonly cells: readonly string[];
  readonly suffix: string;
  readonly padLast: boolean;
  readonly comment?: string;
}

function renderTable(rows: readonly TableRow[], indent: string): string[] {
  const columnCount = rows.reduce((maximum, row) => Math.max(maximum, row.cells.length), 0);
  const widths = Array.from({ length: columnCount }, () => 0);
  for (const row of rows) {
    row.cells.forEach((cell, index) => {
      widths[index] = Math.max(widths[index], widthOf(cell));
    });
  }
  return rows.map((row) => {
    let line = indent;
    const lastIndex = row.cells.length - 1;
    row.cells.forEach((cell, index) => {
      const width = widths[index] ?? 0;
      if (width === 0) {
        return;
      }
      if (index === lastIndex) {
        line += row.padLast ? padTo(cell, width) : cell;
      } else {
        line += `${padTo(cell, width)} `;
      }
    });
    line += row.suffix;
    if (row.comment !== undefined) {
      line += ` ${row.comment}`;
    }
    return line;
  });
}

function renderPortRows(
  rows: readonly PortFields[],
  indent: string,
  terminator: "comma" | "semicolon",
): string[] {
  return renderTable(
    rows.map((row) => ({
      cells: [row.direction, row.type, row.signed, row.range, row.name],
      suffix: terminator === "semicolon" ? ";" : row.comma ? "," : "",
      padLast: false,
      ...(row.comment === undefined ? {} : { comment: row.comment }),
    })),
    indent,
  );
}

function renderSignalRows(rows: readonly SignalFields[], indent: string): string[] {
  return renderTable(
    rows.map((row) => {
      const assignment = row.name.includes(" = ");
      return {
        cells: [row.type, row.signed, row.range, row.name],
        suffix: ";",
        padLast: assignment,
        ...(row.comment === undefined ? {} : { comment: row.comment }),
      };
    }),
    indent,
  );
}

function renderParameterRows(
  rows: readonly ParameterFields[],
  indent: string,
  terminator: "comma" | "semicolon",
): string[] {
  return renderTable(
    rows.map((row) => ({
      cells: [row.keyword, row.type, row.name],
      suffix: ` = ${row.value}${terminator === "semicolon" ? ";" : row.comma ? "," : ""}`,
      padLast: true,
      ...(row.comment === undefined ? {} : { comment: row.comment }),
    })),
    indent,
  );
}

/* ------------------------------------------------------------------------- */
/* Stage 1: split same-line lists                                            */
/* ------------------------------------------------------------------------- */

interface ListRange {
  readonly openIndex: number;
  readonly closeIndex: number;
}

function findHeaderPortRange(tokens: readonly Token[]): ListRange | undefined {
  if (!isKeyword(tokens, 0, new Set(["interface", "macromodule", "module"]))) {
    return undefined;
  }
  if (tokens[1]?.kind !== "word" && tokens[1]?.kind !== "escaped") {
    return undefined;
  }
  for (let index = 2; index < tokens.length; index += 1) {
    if (isPunct(tokens, index, "#")) {
      if (!isPunct(tokens, index + 1, "(")) {
        return undefined;
      }
      const parameterEnd = findMatching(tokens, index + 1);
      if (parameterEnd === undefined) {
        return undefined;
      }
      index = parameterEnd;
      continue;
    }
    if (isPunct(tokens, index, "(")) {
      const closeIndex = findMatching(tokens, index);
      if (closeIndex === undefined) {
        return undefined;
      }
      if (!tokens.slice(closeIndex + 1).some((token) => token.kind === "punct" && token.text === ";")) {
        return undefined;
      }
      return { openIndex: index, closeIndex };
    }
    return undefined;
  }
  return undefined;
}

function findInstancePortRange(tokens: readonly Token[]): ListRange | undefined {
  if (tokens[0]?.kind !== "word" || RESERVED_NON_INSTANCE_KEYWORDS.has(tokens[0].text)) {
    return undefined;
  }
  let index = 1;
  if (isPunct(tokens, index, "#")) {
    if (!isPunct(tokens, index + 1, "(")) {
      return undefined;
    }
    const parameterEnd = findMatching(tokens, index + 1);
    if (parameterEnd === undefined) {
      return undefined;
    }
    index = parameterEnd + 1;
  }
  if (tokens[index]?.kind !== "word" && tokens[index]?.kind !== "escaped") {
    return undefined;
  }
  index += 1;
  while (isPunct(tokens, index, "[")) {
    const end = findMatching(tokens, index);
    if (end === undefined) {
      return undefined;
    }
    index = end + 1;
  }
  if (!isPunct(tokens, index, "(")) {
    return undefined;
  }
  const closeIndex = findMatching(tokens, index);
  if (closeIndex === undefined) {
    return undefined;
  }
  let cursor = closeIndex + 1;
  if (!isPunct(tokens, cursor, ";")) {
    return undefined;
  }
  cursor += 1;
  if (cursor !== tokens.length) {
    return undefined;
  }
  return { openIndex: index, closeIndex };
}

function isNamedMappingRange(tokens: readonly Token[], range: ListRange): boolean {
  const entries = splitTopLevelCommas(tokens.slice(range.openIndex + 1, range.closeIndex));
  return entries.every(
    (entry) =>
      entry.tokens[0]?.kind === "punct"
      && entry.tokens[0].text === "."
      && entry.tokens[1] !== undefined
      && (entry.tokens[1].kind === "word" || entry.tokens[1].kind === "escaped"),
  );
}

function stageSplitSameLineLists(text: string, context: StageContext): string {
  if (!context.options.splitSameLineLists) {
    return text;
  }
  const lines = text.split("\n");
  const protection = analyzeLines(lines);
  const output: string[] = [];
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex];
    if (protection[lineIndex].opaque || isBlankLine(line)) {
      output.push(line);
      continue;
    }
    const scanned = scanCodeLine(line);
    if (scanned.opaque || scanned.tokens.length === 0 || scanned.comment !== undefined) {
      output.push(line);
      continue;
    }
    const headerRange = findHeaderPortRange(scanned.tokens);
    const instanceRange = headerRange === undefined
      ? findInstancePortRange(scanned.tokens)
      : undefined;
    const range = headerRange ?? instanceRange;
    if (range === undefined) {
      output.push(line);
      continue;
    }
    if (instanceRange !== undefined && !isNamedMappingRange(scanned.tokens, instanceRange)) {
      output.push(line);
      continue;
    }
    const commaIndexes: number[] = [];
    let depth = 0;
    for (let index = range.openIndex + 1; index < range.closeIndex; index += 1) {
      const token = scanned.tokens[index];
      if (token.text === "(" || token.text === "[" || token.text === "{") {
        depth += 1;
      } else if (token.text === ")" || token.text === "]" || token.text === "}") {
        depth = Math.max(0, depth - 1);
      } else if (depth === 0 && token.kind === "punct" && token.text === ",") {
        commaIndexes.push(index);
      }
    }
    if (commaIndexes.length === 0) {
      output.push(line);
      continue;
    }
    const indent = `${leadingWhitespace(line)}${context.indentUnit}`;
    const splitSet = new Set(commaIndexes);
    let rebuilt = "";
    let cursor = 0;
    for (let index = 0; index < scanned.tokens.length; index += 1) {
      const token = scanned.tokens[index];
      rebuilt += line.slice(cursor, token.start);
      rebuilt += token.text;
      cursor = token.end;
      if (splitSet.has(index)) {
        rebuilt += `\n${indent}`;
        while (cursor < line.length && (line[cursor] === " " || line[cursor] === "\t")) {
          cursor += 1;
        }
      }
    }
    rebuilt += line.slice(cursor);
    output.push(rebuilt);
    context.edits += commaIndexes.length;
  }
  return output.join("\n");
}

/* ------------------------------------------------------------------------- */
/* Stage 2: align port declarations                                          */
/* ------------------------------------------------------------------------- */

interface CollectedStatement {
  readonly endLine: number;
  readonly tokens: readonly Token[];
  readonly comment?: string;
}

function collectStatement(
  lines: readonly string[],
  protection: readonly LineProtection[],
  startLine: number,
): CollectedStatement | undefined {
  const tokens: Token[] = [];
  let depth = 0;
  let trailingComment: string | undefined;
  for (
    let lineIndex = startLine;
    lineIndex < lines.length && lineIndex - startLine <= MAX_STATEMENT_LINES;
    lineIndex += 1
  ) {
    if (protection[lineIndex].opaque) {
      return undefined;
    }
    const scanned = scanCodeLine(lines[lineIndex]);
    if (scanned.opaque) {
      return undefined;
    }
    if (scanned.tokens.length === 0) {
      if (tokens.length === 0) {
        return undefined;
      }
      continue;
    }
    let terminated = false;
    for (const token of scanned.tokens) {
      if (token.text === "(" || token.text === "[" || token.text === "{") {
        depth += 1;
      } else if (token.text === ")" || token.text === "]" || token.text === "}") {
        depth = Math.max(0, depth - 1);
      }
      tokens.push(token);
      if (depth === 0 && token.kind === "punct" && token.text === ";") {
        terminated = true;
        break;
      }
    }
    if (terminated) {
      if (scanned.comment !== undefined) {
        trailingComment = scanned.comment;
      }
      // Reject extra code after the terminator; the replacement would drop it.
      const terminatorEnd = tokens[tokens.length - 1].end;
      const remainder = lines[lineIndex].slice(terminatorEnd);
      if (scanned.comment === undefined && remainder.trim().length > 0) {
        return undefined;
      }
      return {
        endLine: lineIndex,
        tokens,
        ...(trailingComment === undefined ? {} : { comment: trailingComment }),
      };
    }
    if (scanned.comment !== undefined) {
      // A comment in the middle of a multi-line statement cannot be safely
      // re-flowed; leave the statement unchanged.
      return undefined;
    }
  }
  return undefined;
}

interface HeaderModel {
  readonly keyword: string;
  readonly name: string;
  readonly parameters?: readonly ParameterFields[];
  readonly ports?: readonly PortFields[];
  readonly comment?: string;
}

function parseHeader(model: CollectedStatement): HeaderModel | undefined {
  const tokens = model.tokens;
  if (!isKeyword(tokens, 0, new Set(["interface", "macromodule", "module"]))) {
    return undefined;
  }
  if (tokens[1]?.kind !== "word" && tokens[1]?.kind !== "escaped") {
    return undefined;
  }
  const keyword = tokens[0].text;
  const name = tokens[1].text;
  let index = 2;
  let parameters: ParameterFields[] | undefined;
  let ports: PortFields[] | undefined;
  if (isPunct(tokens, index, "#")) {
    if (!isPunct(tokens, index + 1, "(")) {
      return undefined;
    }
    const end = findMatching(tokens, index + 1);
    if (end === undefined) {
      return undefined;
    }
    const entries = splitTopLevelCommas(tokens.slice(index + 2, end));
    const parsed: ParameterFields[] = [];
    for (const entry of entries) {
      if (entry.tokens.length === 0) {
        return undefined;
      }
      const fields = parseParameterEntry(entry.tokens, true);
      if (fields === undefined) {
        return undefined;
      }
      parsed.push({ ...fields, comma: entry.comma });
    }
    parameters = parsed;
    index = end + 1;
  }
  if (isPunct(tokens, index, "(")) {
    const end = findMatching(tokens, index);
    if (end === undefined) {
      return undefined;
    }
    const entries = splitTopLevelCommas(tokens.slice(index + 1, end));
    const parsed: PortFields[] = [];
    for (const entry of entries) {
      if (entry.tokens.length === 0) {
        return undefined;
      }
      const fields = parsePortEntry(entry.tokens, false);
      if (fields === undefined) {
        return undefined;
      }
      parsed.push({ ...fields, comma: entry.comma });
    }
    ports = parsed;
    index = end + 1;
  }
  if (!isPunct(tokens, index, ";")) {
    return undefined;
  }
  index += 1;
  if (index !== tokens.length) {
    return undefined;
  }
  return {
    keyword,
    name,
    ...(parameters === undefined ? {} : { parameters }),
    ...(ports === undefined ? {} : { ports }),
    ...(model.comment === undefined ? {} : { comment: model.comment }),
  };
}

function renderHeader(
  model: HeaderModel,
  indent: string,
  context: StageContext,
): string[] | undefined {
  const header = `${indent}${model.keyword} ${model.name}`;
  const lines: string[] = [];
  const parameters = model.parameters;
  const ports = model.ports;
  const hasParameters = parameters !== undefined;
  const hasPorts = ports !== undefined;
  const emptyPorts = ports !== undefined && ports.length === 0;
  if (!hasParameters && !hasPorts) {
    lines.push(`${header};`);
  } else if (!hasParameters && emptyPorts) {
    lines.push(`${header} ();`);
  } else {
    if (hasParameters) {
      lines.push(`${header} #(`);
      lines.push(
        ...renderParameterRows(
          parameters ?? [],
          `${indent}${context.indentUnit}`,
          "comma",
        ),
      );
      if (!hasPorts) {
        lines.push(`${indent});`);
      } else if (emptyPorts) {
        lines.push(`${indent}) ();`);
      } else {
        lines.push(`${indent}) (`);
      }
    } else if (hasPorts) {
      lines.push(`${header} (`);
    }
    if (hasPorts && !emptyPorts) {
      lines.push(
        ...renderPortRows(
          ports ?? [],
          `${indent}${context.indentUnit}`,
          "comma",
        ),
      );
      lines.push(`${indent});`);
    }
  }
  if (model.comment !== undefined) {
    const last = lines[lines.length - 1];
    lines[lines.length - 1] = `${last} ${model.comment}`;
  }
  return lines;
}

function stageAlignPorts(text: string, context: StageContext): string {
  if (!context.options.alignPorts) {
    return text;
  }
  const lines = text.split("\n");
  const protection = analyzeLines(lines);
  const output: string[] = [];
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex];
    if (protection[lineIndex].opaque || isBlankLine(line)) {
      output.push(line);
      continue;
    }
    const scanned = scanCodeLine(line);
    if (scanned.tokens.length === 0) {
      output.push(line);
      continue;
    }
    if (!isKeyword(scanned.tokens, 0, new Set(["interface", "macromodule", "module"]))) {
      output.push(line);
      continue;
    }
    const statement = collectStatement(lines, protection, lineIndex);
    if (statement === undefined) {
      reportDiagnostic(
        context,
        "warning",
        "Module/interface header was not reformatted because it contains a comment, attribute, macro or unsupported construct.",
        lineIndex + 1,
      );
      output.push(line);
      continue;
    }
    const header = parseHeader(statement);
    if (header === undefined) {
      reportDiagnostic(
        context,
        "warning",
        "Module/interface header was not reformatted because its port or parameter list is ambiguous.",
        lineIndex + 1,
      );
      output.push(line);
      continue;
    }
    const rendered = renderHeader(
      header,
      "",
      context,
    );
    if (rendered === undefined) {
      reportDiagnostic(
        context,
        "warning",
        "Module/interface header was left unchanged.",
        lineIndex + 1,
      );
      output.push(line);
      continue;
    }
    output.push(...rendered);
    context.edits += 1;
    // Skip the remaining lines of the statement; unused source comments would
    // already have caused collectStatement to fail.
    lineIndex = statement.endLine;
  }

  // Align runs of non-ANSI port declarations such as:
  //   input wire clk;
  //   output reg [7:0] data;
  const alignedLines = output;
  const finalLines: string[] = [];
  for (let lineIndex = 0; lineIndex < alignedLines.length; lineIndex += 1) {
    const line = alignedLines[lineIndex];
    const parsed = parsePortDeclarationLine(line);
    if (parsed === undefined || parsed.fields === undefined) {
      finalLines.push(line);
      continue;
    }
    const baseIndent = leadingWhitespace(line);
    const group: { fields: PortFields; comment?: string }[] = [
      { fields: parsed.fields, ...(parsed.comment === undefined ? {} : { comment: parsed.comment }) },
    ];
    let end = lineIndex;
    while (end + 1 < alignedLines.length) {
      const next = parsePortDeclarationLine(alignedLines[end + 1]);
      if (
        next === undefined
        || next.fields === undefined
        || leadingWhitespace(alignedLines[end + 1]) !== baseIndent
      ) {
        break;
      }
      group.push({
        fields: next.fields,
        ...(next.comment === undefined ? {} : { comment: next.comment }),
      });
      end += 1;
    }
    const rows: PortFields[] = group.map((entry) => ({ ...entry.fields, comment: entry.comment }));
    finalLines.push(...renderPortRows(rows, baseIndent, "semicolon"));
    context.edits += group.length;
    lineIndex = end;
  }
  return finalLines.join("\n");
}

function parsePortDeclarationLine(
  line: string,
): { readonly fields: PortFields; readonly comment?: string } | undefined {
  const scanned = scanCodeLine(line);
  if (scanned.opaque || scanned.tokens.length === 0) {
    return undefined;
  }
  if (!isKeyword(scanned.tokens, 0, PORT_DIRECTION_KEYWORDS)) {
    return undefined;
  }
  const tokens = scanned.tokens;
  if (!isPunct(tokens, tokens.length - 1, ";")) {
    return undefined;
  }
  const body = tokens.slice(0, -1);
  const parsed = parsePortEntry(body, true);
  if (parsed === undefined) {
    return undefined;
  }
  // Non-ANSI declarations do not carry a leading comma; the trailing semicolon
  // is appended while rendering.
  return {
    fields: { ...parsed, comma: false },
    ...(scanned.comment === undefined ? {} : { comment: scanned.comment }),
  };
}

/* ------------------------------------------------------------------------- */
/* Stage 3: align signal declarations                                        */
/* ------------------------------------------------------------------------- */

function stageAlignSignals(text: string, context: StageContext): string {
  if (!context.options.alignSignals) {
    return text;
  }
  const lines = text.split("\n");
  const protection = analyzeLines(lines);
  const output: string[] = [];
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex];
    if (protection[lineIndex].opaque || isBlankLine(line)) {
      output.push(line);
      continue;
    }
    const parsed = parseSignalDeclarationLine(line);
    if (parsed === undefined || parsed.fields === undefined) {
      output.push(line);
      continue;
    }
    const baseIndent = leadingWhitespace(line);
    const rows: SignalFields[] = [
      { ...parsed.fields, ...(parsed.comment === undefined ? {} : { comment: parsed.comment }) },
    ];
    let end = lineIndex;
    while (end + 1 < lines.length) {
      if (protection[end + 1].opaque) {
        break;
      }
      const next = parseSignalDeclarationLine(lines[end + 1]);
      if (
        next === undefined
        || next.fields === undefined
        || leadingWhitespace(lines[end + 1]) !== baseIndent
      ) {
        break;
      }
      rows.push({
        ...next.fields,
        ...(next.comment === undefined ? {} : { comment: next.comment }),
      });
      end += 1;
    }
    output.push(...renderSignalRows(rows, baseIndent));
    context.edits += rows.length;
    lineIndex = end;
  }
  return output.join("\n");
}

function parseSignalDeclarationLine(
  line: string,
): { readonly fields: SignalFields; readonly comment?: string } | undefined {
  const scanned = scanCodeLine(line);
  if (scanned.opaque || scanned.tokens.length === 0) {
    return undefined;
  }
  const tokens = scanned.tokens;
  if (!isPunct(tokens, tokens.length - 1, ";") || countTokenText(tokens, ";") !== 1) {
    return undefined;
  }
  const parsed = parseSignalEntry(tokens.slice(0, -1));
  if (parsed === undefined) {
    return undefined;
  }
  return {
    fields: parsed,
    ...(scanned.comment === undefined ? {} : { comment: scanned.comment }),
  };
}

/* ------------------------------------------------------------------------- */
/* Stage 4: align parameter declarations                                     */
/* ------------------------------------------------------------------------- */

function stageAlignParameters(text: string, context: StageContext): string {
  if (!context.options.alignParameters) {
    return text;
  }
  const lines = text.split("\n");
  const protection = analyzeLines(lines);
  const output: string[] = [];
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex];
    if (protection[lineIndex].opaque || isBlankLine(line)) {
      output.push(line);
      continue;
    }
    const parsed = parseParameterDeclarationLine(line);
    if (parsed === undefined || parsed.fields === undefined) {
      const scanned = scanCodeLine(line);
      if (
        isKeyword(scanned.tokens, 0, new Set(["parameter", "localparam"]))
        && scanned.tokens[scanned.tokens.length - 1]?.text === ";"
        && hasTopLevelComma(scanned.tokens)
      ) {
        reportDiagnostic(
          context,
          "warning",
          "Parameter declaration with multiple assignments was left unchanged.",
          lineIndex + 1,
        );
      }
      output.push(line);
      continue;
    }
    const baseIndent = leadingWhitespace(line);
    const rows: ParameterFields[] = [
      { ...parsed.fields, ...(parsed.comment === undefined ? {} : { comment: parsed.comment }) },
    ];
    let end = lineIndex;
    while (end + 1 < lines.length) {
      if (protection[end + 1].opaque) {
        break;
      }
      const next = parseParameterDeclarationLine(lines[end + 1]);
      if (
        next === undefined
        || next.fields === undefined
        || leadingWhitespace(lines[end + 1]) !== baseIndent
      ) {
        break;
      }
      rows.push({
        ...next.fields,
        ...(next.comment === undefined ? {} : { comment: next.comment }),
      });
      end += 1;
    }
    output.push(...renderParameterRows(rows, baseIndent, "semicolon"));
    context.edits += rows.length;
    lineIndex = end;
  }
  return output.join("\n");
}

function parseParameterDeclarationLine(
  line: string,
): { readonly fields: ParameterFields; readonly comment?: string } | undefined {
  const scanned = scanCodeLine(line);
  if (scanned.opaque || scanned.tokens.length === 0) {
    return undefined;
  }
  const tokens = scanned.tokens;
  if (!isPunct(tokens, tokens.length - 1, ";") || countTokenText(tokens, ";") !== 1) {
    return undefined;
  }
  const parsed = parseParameterEntry(tokens.slice(0, -1), false);
  if (parsed === undefined) {
    return undefined;
  }
  return {
    fields: parsed,
    ...(scanned.comment === undefined ? {} : { comment: scanned.comment }),
  };
}

/* ------------------------------------------------------------------------- */
/* Stage 5: indent blocks                                                    */
/* ------------------------------------------------------------------------- */

function countDelimiters(tokens: readonly Token[], open: string, close: string): number {
  let depth = 0;
  for (const token of tokens) {
    if (token.text === open) {
      depth += 1;
    } else if (token.text === close) {
      depth -= 1;
    }
  }
  return depth;
}

function stageIndentBlocks(text: string, context: StageContext): string {
  if (!context.options.indentBlocks) {
    return text;
  }
  const lines = text.split("\n");
  const protection = analyzeLines(lines);
  const output: string[] = [];
  let blockDepth = 0;
  let delimiterDepth = 0;
  let headerActive = false;
  let headerDepth = 0;
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex];
    if (isBlankLine(line)) {
      output.push(line);
      continue;
    }
    if (protection[lineIndex].opaque) {
      output.push(line);
      continue;
    }
    const scanned = scanCodeLine(line);
    if (scanned.opaque) {
      output.push(line);
      continue;
    }
    if (scanned.tokens.length === 0) {
      if (scanned.comment !== undefined) {
        const lineIndent = headerActive
          ? context.indentUnit
          : " ".repeat(blockDepth * context.indentWidth);
        output.push(`${lineIndent}${line.trimStart()}`);
      } else {
        output.push(line);
      }
      continue;
    }
    const tokens = scanned.tokens;
    const startsWithCloser = isPunct(tokens, 0, ")");

    if (headerActive) {
      const lineIndent = startsWithCloser ? "" : context.indentUnit;
      const rebuilt = `${lineIndent}${line.trimStart()}`;
      if (rebuilt !== line) {
        context.edits += 1;
      }
      output.push(rebuilt);
      headerDepth += countDelimiters(tokens, "(", ")");
      headerDepth += countDelimiters(tokens, "[", "]");
      headerDepth += countDelimiters(tokens, "{", "}");
      if (headerDepth <= 0 && tokens.some((token) => token.kind === "punct" && token.text === ";")) {
        headerActive = false;
      }
      continue;
    }

    if (delimiterDepth > 0) {
      // Continuation of an unsupported multi-line statement.  Keep the
      // original indentation; only blocks we fully understand are reindented.
      output.push(line);
      delimiterDepth += countDelimiters(tokens, "(", ")");
      delimiterDepth += countDelimiters(tokens, "[", "]");
      delimiterDepth += countDelimiters(tokens, "{", "}");
      delimiterDepth = Math.max(0, delimiterDepth);
      continue;
    }

    const structuralStart = isKeyword(tokens, 0, STRUCTURAL_START_KEYWORDS);
    const structuralEnd = isKeyword(tokens, 0, STRUCTURAL_END_KEYWORDS);

    let depth = blockDepth;
    let leading = true;
    let lineDepth = blockDepth;
    for (const token of tokens) {
      if (token.kind !== "word") {
        if (leading) {
          leading = false;
        }
        continue;
      }
      if (BLOCK_CLOSE_KEYWORDS.has(token.text)) {
        depth = Math.max(0, depth - 1);
        if (leading) {
          lineDepth = depth;
        }
      } else if (BLOCK_OPEN_KEYWORDS.has(token.text)) {
        depth += 1;
        leading = false;
      } else {
        leading = false;
      }
    }
    blockDepth = depth;

    let lineIndent = " ".repeat(lineDepth * context.indentWidth);
    if (structuralStart || structuralEnd) {
      lineIndent = "";
    }
    const rebuilt = `${lineIndent}${line.trimStart()}`;
    if (rebuilt !== line) {
      context.edits += 1;
    }
    output.push(rebuilt);

    if (
      structuralStart
      && !tokens.some((token) => token.kind === "punct" && token.text === ";")
    ) {
      headerActive = true;
      headerDepth = 0;
      headerDepth += countDelimiters(tokens, "(", ")");
      headerDepth += countDelimiters(tokens, "[", "]");
      headerDepth += countDelimiters(tokens, "{", "}");
    } else {
      delimiterDepth = 0;
      delimiterDepth += countDelimiters(tokens, "(", ")");
      delimiterDepth += countDelimiters(tokens, "[", "]");
      delimiterDepth += countDelimiters(tokens, "{", "}");
      delimiterDepth = Math.max(0, delimiterDepth);
    }
  }
  return output.join("\n");
}

/* ------------------------------------------------------------------------- */
/* Stage 6: align named instance mappings                                    */
/* ------------------------------------------------------------------------- */

interface MappingFields {
  readonly name: string;
  readonly expression: string;
  readonly comma: boolean;
}

interface InstanceModel {
  readonly moduleName: string;
  readonly instanceName: string;
  readonly parameters?: readonly MappingFields[];
  readonly ports?: readonly MappingFields[];
  readonly comment?: string;
}

function parseMappings(
  tokens: readonly Token[],
): readonly MappingFields[] | undefined {
  const items = splitTopLevelCommas(tokens);
  const mappings: MappingFields[] = [];
  for (const item of items) {
    if (item.tokens.length === 0) {
      return undefined;
    }
    if (!isPunct(item.tokens, 0, ".")) {
      return undefined;
    }
    const nameToken = item.tokens[1];
    if (nameToken === undefined || (nameToken.kind !== "word" && nameToken.kind !== "escaped")) {
      return undefined;
    }
    if (!isPunct(item.tokens, 2, "(")) {
      return undefined;
    }
    const end = findMatching(item.tokens, 2);
    if (end === undefined || end !== item.tokens.length - 1) {
      return undefined;
    }
    const expression = renderTokens(item.tokens.slice(3, end));
    mappings.push({
      name: nameToken.kind === "escaped" ? `.${nameToken.text} ` : `.${nameToken.text}`,
      expression,
      comma: item.comma,
    });
  }
  return mappings;
}

function parseInstance(model: CollectedStatement): InstanceModel | undefined {
  const tokens = model.tokens;
  if (tokens[0]?.kind !== "word" || RESERVED_NON_INSTANCE_KEYWORDS.has(tokens[0].text)) {
    return undefined;
  }
  const moduleName = tokens[0].text;
  let index = 1;
  let parameters: readonly MappingFields[] | undefined;
  if (isPunct(tokens, index, "#")) {
    if (!isPunct(tokens, index + 1, "(")) {
      return undefined;
    }
    const end = findMatching(tokens, index + 1);
    if (end === undefined) {
      return undefined;
    }
    const parsed = parseMappings(tokens.slice(index + 2, end));
    if (parsed === undefined) {
      return undefined;
    }
    parameters = parsed;
    index = end + 1;
  }
  if (tokens[index]?.kind !== "word" && tokens[index]?.kind !== "escaped") {
    return undefined;
  }
  let instanceName = tokens[index].text;
  index += 1;
  while (isPunct(tokens, index, "[")) {
    const end = findMatching(tokens, index);
    if (end === undefined) {
      return undefined;
    }
    instanceName += renderTokens(tokens.slice(index, end + 1));
    index = end + 1;
  }
  if (!isPunct(tokens, index, "(")) {
    return undefined;
  }
  const portEnd = findMatching(tokens, index);
  if (portEnd === undefined) {
    return undefined;
  }
  const ports = parseMappings(tokens.slice(index + 1, portEnd));
  if (ports === undefined) {
    return undefined;
  }
  index = portEnd + 1;
  if (!isPunct(tokens, index, ";")) {
    return undefined;
  }
  index += 1;
  if (index !== tokens.length) {
    return undefined;
  }
  return {
    moduleName,
    instanceName,
    ...(parameters === undefined ? {} : { parameters }),
    ports,
    ...(model.comment === undefined ? {} : { comment: model.comment }),
  };
}

function renderMappings(
  mappings: readonly MappingFields[],
  indent: string,
): string[] {
  const width = mappings.reduce(
    (maximum, mapping) => Math.max(maximum, widthOf(mapping.name)),
    0,
  );
  return mappings.map((mapping) => {
    const name = padTo(mapping.name, width);
    return `${indent}${name}(${mapping.expression})${mapping.comma ? "," : ""}`;
  });
}

function renderInstance(model: InstanceModel, indent: string, context: StageContext): string[] {
  const lines: string[] = [];
  const mappingIndent = `${indent}${context.indentUnit}`;
  if (model.parameters !== undefined) {
    lines.push(`${indent}${model.moduleName} #(`);
    lines.push(...renderMappings(model.parameters, mappingIndent));
    lines.push(`${indent}) ${model.instanceName} (`);
  } else {
    lines.push(`${indent}${model.moduleName} ${model.instanceName} (`);
  }
  if (model.ports !== undefined && model.ports.length > 0) {
    lines.push(...renderMappings(model.ports, mappingIndent));
  }
  // Close the port list.  An empty list is rendered on one line.
  if (model.ports !== undefined && model.ports.length === 0) {
    lines[lines.length - 1] = `${lines[lines.length - 1].replace(/ \($/u, " (")});`;
  } else {
    lines.push(`${indent});`);
  }
  if (model.comment !== undefined) {
    lines[lines.length - 1] = `${lines[lines.length - 1]} ${model.comment}`;
  }
  return lines;
}

function looksLikeInstantiationStart(tokens: readonly Token[]): boolean {
  if (tokens[0]?.kind !== "word" || RESERVED_NON_INSTANCE_KEYWORDS.has(tokens[0].text)) {
    return false;
  }
  let index = 1;
  if (isPunct(tokens, index, "#")) {
    if (!isPunct(tokens, index + 1, "(")) {
      return false;
    }
    const end = findMatching(tokens, index + 1);
    if (end === undefined) {
      return false;
    }
    index = end + 1;
  }
  if (tokens[index]?.kind !== "word" && tokens[index]?.kind !== "escaped") {
    return false;
  }
  index += 1;
  while (isPunct(tokens, index, "[")) {
    const end = findMatching(tokens, index);
    if (end === undefined) {
      return false;
    }
    index = end + 1;
  }
  return isPunct(tokens, index, "(");
}

function stageAlignInstances(text: string, context: StageContext): string {
  if (!context.options.alignInstances) {
    return text;
  }
  const lines = text.split("\n");
  const protection = analyzeLines(lines);
  const output: string[] = [];
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex];
    if (protection[lineIndex].opaque || isBlankLine(line)) {
      output.push(line);
      continue;
    }
    const scanned = scanCodeLine(line);
    if (scanned.tokens.length === 0) {
      output.push(line);
      continue;
    }
    if (
      scanned.tokens[0].kind !== "word"
      || RESERVED_NON_INSTANCE_KEYWORDS.has(scanned.tokens[0].text)
    ) {
      output.push(line);
      continue;
    }
    // Only attempt statements that look like a named instantiation.
    if (!looksLikeInstantiationStart(scanned.tokens)) {
      output.push(line);
      continue;
    }
    const statement = collectStatement(lines, protection, lineIndex);
    if (statement === undefined) {
      output.push(line);
      continue;
    }
    if (statement.tokens.some((token) => token.text === ".") === false) {
      output.push(line);
      continue;
    }
    const instance = parseInstance(statement);
    if (instance === undefined) {
      // Positional or otherwise unsupported instantiation.  Leave it untouched
      // but tell the caller why the stage did not align it.
      reportDiagnostic(
        context,
        "warning",
        "Instance was not reformatted because only simple named parameter and port mappings are supported.",
        lineIndex + 1,
      );
      output.push(line);
      continue;
    }
    output.push(...renderInstance(instance, leadingWhitespace(line), context));
    context.edits += 1;
    lineIndex = statement.endLine;
  }
  return output.join("\n");
}

/* ------------------------------------------------------------------------- */
/* Stage 7: separate top-level blocks                                        */
/* ------------------------------------------------------------------------- */

function isTopLevelStructuralStart(line: string): boolean {
  const scanned = scanCodeLine(line);
  if (scanned.tokens.length === 0) {
    return false;
  }
  return isKeyword(scanned.tokens, 0, STRUCTURAL_START_KEYWORDS);
}

function isTopLevelStructuralEnd(line: string): boolean {
  const scanned = scanCodeLine(line);
  if (scanned.tokens.length === 0) {
    return false;
  }
  return isKeyword(scanned.tokens, 0, STRUCTURAL_END_KEYWORDS);
}

function stageSeparateTopLevelBlocks(text: string, context: StageContext): string {
  if (!context.options.separateTopLevelBlocks) {
    return text;
  }
  const lines = text.split("\n");
  const protection = analyzeLines(lines);
  const collapsed: string[] = [];
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    collapsed.push(lines[lineIndex]);
    if (isBlankLine(lines[lineIndex]) && protection[lineIndex].opaque === false) {
      // Collapse runs of blank lines to at most one.
      while (
        lineIndex + 1 < lines.length
        && isBlankLine(lines[lineIndex + 1])
        && protection[lineIndex + 1].opaque === false
      ) {
        lineIndex += 1;
        context.edits += 1;
      }
    }
  }
  while (collapsed.length > 0 && isBlankLine(collapsed[0])) {
    collapsed.shift();
    context.edits += 1;
  }
  while (collapsed.length > 0 && isBlankLine(collapsed[collapsed.length - 1])) {
    collapsed.pop();
    context.edits += 1;
  }

  const finalProtection = analyzeLines(collapsed);
  const result: string[] = [];
  let structuralDepth = 0;
  for (let lineIndex = 0; lineIndex < collapsed.length; lineIndex += 1) {
    const protectedLine = finalProtection[lineIndex].opaque;
    const start = !protectedLine && isTopLevelStructuralStart(collapsed[lineIndex]);
    const end = !protectedLine && isTopLevelStructuralEnd(collapsed[lineIndex]);
    if (start && structuralDepth === 0 && result.length > 0) {
      let insertAt = result.length;
      while (
        insertAt > 0
        && (
          finalProtection[insertAt - 1]?.opaque === true
          || isLineCommentLine(result[insertAt - 1])
        )
      ) {
        insertAt -= 1;
      }
      let blankCount = 0;
      let cursor = insertAt - 1;
      while (cursor >= 0 && isBlankLine(collapsed[cursor])) {
        blankCount += 1;
        cursor -= 1;
      }
      if (blankCount === 0) {
        if (insertAt > 0) {
          result.splice(insertAt, 0, "");
          context.edits += 1;
        }
      } else if (blankCount > 1) {
        result.splice(insertAt - blankCount, blankCount - 1);
        context.edits += 1;
      }
    }
    let line = collapsed[lineIndex];
    if (
      (start && structuralDepth === 0)
      || (end && structuralDepth === 1)
    ) {
      line = line.trimStart();
    }
    result.push(line);
    if (start) {
      structuralDepth += 1;
    } else if (end) {
      structuralDepth = Math.max(0, structuralDepth - 1);
    }
  }
  return result.join("\n");
}

/* ------------------------------------------------------------------------- */
/* Public entry point                                                        */
/* ------------------------------------------------------------------------- */

interface StageDefinition {
  readonly id: SevenStageId;
  readonly name: string;
  readonly run: (text: string, context: StageContext) => string;
}

const STAGES: readonly StageDefinition[] = [
  { id: 1, name: STAGE_NAMES[0], run: stageSplitSameLineLists },
  { id: 2, name: STAGE_NAMES[1], run: stageAlignPorts },
  { id: 3, name: STAGE_NAMES[2], run: stageAlignSignals },
  { id: 4, name: STAGE_NAMES[3], run: stageAlignParameters },
  { id: 5, name: STAGE_NAMES[4], run: stageIndentBlocks },
  { id: 6, name: STAGE_NAMES[5], run: stageAlignInstances },
  { id: 7, name: STAGE_NAMES[6], run: stageSeparateTopLevelBlocks },
];

/**
 * Formats Verilog/SystemVerilog text with the deterministic seven-stage
 * pipeline described at the top of this module.
 */
export function formatSevenStage(
  text: string,
  options: SevenStageFormatOptions = {},
): SevenStageFormatResult {
  if (text.trim().length === 0) {
    return {
      text,
      changed: false,
      diagnostics: [],
      stages: STAGES.map((stage) => ({
        stage: stage.id,
        name: stage.name,
        changed: false,
        edits: 0,
      })),
    };
  }

  const indentWidth = normalizeIndentWidth(options.indentWidth);
  const context: StageContext = {
    indentWidth,
    indentUnit: " ".repeat(indentWidth),
    options: {
      splitSameLineLists: options.splitSameLineLists ?? true,
      alignPorts: options.alignPorts ?? true,
      alignSignals: options.alignSignals ?? true,
      alignParameters: options.alignParameters ?? true,
      indentBlocks: options.indentBlocks ?? true,
      alignInstances: options.alignInstances ?? true,
      separateTopLevelBlocks: options.separateTopLevelBlocks ?? true,
    },
    diagnostics: [],
    stage: 1,
    edits: 0,
  };

  const hadFinalNewline = text.endsWith("\n") || text.endsWith("\r");
  let current = normalizeLineEndings(text);
  if (hadFinalNewline) {
    current = current.replace(/\n+$/u, "");
  }

  const stageResults: SevenStageStageResult[] = [];
  for (const stage of STAGES) {
    const before = current;
    context.stage = stage.id;
    context.edits = 0;
    try {
      current = stage.run(current, context);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      reportDiagnostic(
        context,
        "error",
        `Stage ${String(stage.id)} failed; earlier stages were kept (${detail}).`,
      );
    }
    stageResults.push({
      stage: stage.id,
      name: stage.name,
      changed: current !== before,
      edits: context.edits,
    });
  }

  if (hadFinalNewline) {
    current += "\n";
  }

  const lineEnding = options.lineEnding ?? detectLineEnding(text);
  const finalText = applyLineEnding(current, lineEnding);
  if (stripWhitespace(finalText) !== stripWhitespace(text)) {
    context.diagnostics.push({
      stage: 7,
      stageName: STAGE_NAMES[6],
      severity: "error",
      message:
        "Token-preservation self-check failed; the original text was returned unchanged.",
    });
    return {
      text,
      changed: false,
      diagnostics: context.diagnostics,
      stages: stageResults.map((stage) => ({ ...stage, changed: false })),
    };
  }
  return {
    text: finalText,
    changed: finalText !== text,
    diagnostics: context.diagnostics,
    stages: stageResults,
  };
}
