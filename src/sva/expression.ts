import type {
  SvaDiagnostic,
  SvaGuardInput,
  SvaSourceRef,
} from "./types";

type ComparisonOperator =
  | "||"
  | "&&"
  | "|"
  | "^"
  | "&"
  | "=="
  | "!="
  | "==="
  | "!=="
  | "<"
  | "<="
  | ">"
  | ">=";

type UnaryOperator = "!" | "~";

type ExpressionNode =
  | {
      readonly kind: "identifier";
      readonly value: string;
    }
  | {
      readonly kind: "literal";
      readonly value: string;
    }
  | {
      readonly kind: "unary";
      readonly operator: UnaryOperator;
      readonly operand: ExpressionNode;
    }
  | {
      readonly kind: "binary";
      readonly operator: ComparisonOperator;
      readonly left: ExpressionNode;
      readonly right: ExpressionNode;
    };

interface Token {
  readonly kind: "identifier" | "literal" | "operator" | "left" | "right";
  readonly text: string;
  readonly offset: number;
}

export interface ParsedSvaExpression {
  readonly ok: boolean;
  readonly expression?: string;
  readonly identifiers: readonly string[];
  readonly diagnostic?: SvaDiagnostic;
}

export interface ParsedSvaGuards {
  readonly guards: SvaGuardInput;
  readonly diagnostics: readonly SvaDiagnostic[];
}

const KEYWORDS = new Set([
  "accept_on",
  "alias",
  "always",
  "always_comb",
  "always_ff",
  "always_latch",
  "and",
  "assert",
  "assign",
  "assume",
  "automatic",
  "before",
  "begin",
  "bind",
  "bins",
  "binsof",
  "bit",
  "break",
  "buf",
  "bufif0",
  "bufif1",
  "byte",
  "case",
  "casex",
  "casez",
  "cell",
  "chandle",
  "checker",
  "class",
  "clocking",
  "cmos",
  "config",
  "const",
  "constraint",
  "context",
  "continue",
  "cover",
  "covergroup",
  "coverpoint",
  "cross",
  "deassign",
  "default",
  "defparam",
  "design",
  "disable",
  "dist",
  "do",
  "edge",
  "else",
  "end",
  "endcase",
  "endchecker",
  "endclass",
  "endclocking",
  "endconfig",
  "endfunction",
  "endgenerate",
  "endgroup",
  "endinterface",
  "endmodule",
  "endpackage",
  "endprimitive",
  "endprogram",
  "endproperty",
  "endsequence",
  "endspecify",
  "endtable",
  "endtask",
  "enum",
  "event",
  "eventually",
  "expect",
  "export",
  "extends",
  "extern",
  "final",
  "first_match",
  "for",
  "foreach",
  "force",
  "forever",
  "fork",
  "forkjoin",
  "function",
  "generate",
  "genvar",
  "global",
  "highz0",
  "highz1",
  "if",
  "iff",
  "ifnone",
  "ignore_bins",
  "illegal_bins",
  "implements",
  "implies",
  "import",
  "incdir",
  "include",
  "initial",
  "inout",
  "input",
  "inside",
  "instance",
  "int",
  "integer",
  "interconnect",
  "interface",
  "intersect",
  "join",
  "join_any",
  "join_none",
  "large",
  "let",
  "liblist",
  "library",
  "local",
  "localparam",
  "logic",
  "longint",
  "macromodule",
  "matches",
  "medium",
  "modport",
  "module",
  "nand",
  "negedge",
  "nettype",
  "new",
  "nexttime",
  "nmos",
  "nor",
  "noshowcancelled",
  "not",
  "notif0",
  "notif1",
  "null",
  "or",
  "output",
  "package",
  "packed",
  "parameter",
  "pmos",
  "posedge",
  "property",
  "protected",
  "pull0",
  "pull1",
  "pulldown",
  "pullup",
  "pulsestyle_ondetect",
  "pulsestyle_onevent",
  "pure",
  "rand",
  "randc",
  "randcase",
  "randsequence",
  "rcmos",
  "real",
  "realtime",
  "ref",
  "reg",
  "reject_on",
  "release",
  "repeat",
  "restrict",
  "return",
  "rnmos",
  "rpmos",
  "rtran",
  "rtranif0",
  "rtranif1",
  "s_always",
  "s_eventually",
  "s_nexttime",
  "s_until",
  "s_until_with",
  "scalared",
  "sequence",
  "shortint",
  "shortreal",
  "showcancelled",
  "signed",
  "small",
  "solve",
  "specify",
  "specparam",
  "static",
  "string",
  "strong",
  "strong0",
  "strong1",
  "struct",
  "super",
  "supply0",
  "supply1",
  "sync_accept_on",
  "sync_reject_on",
  "table",
  "tagged",
  "task",
  "this",
  "throughout",
  "time",
  "timeprecision",
  "timeunit",
  "tran",
  "tranif0",
  "tranif1",
  "tri",
  "tri0",
  "tri1",
  "triand",
  "trior",
  "trireg",
  "type",
  "typedef",
  "union",
  "unique",
  "unique0",
  "unsigned",
  "until",
  "until_with",
  "untyped",
  "use",
  "uwire",
  "var",
  "vectored",
  "virtual",
  "void",
  "wait",
  "wait_order",
  "wand",
  "weak",
  "weak0",
  "weak1",
  "while",
  "wildcard",
  "wire",
  "with",
  "within",
  "wor",
  "xnor",
  "xor",
]);

const BINARY_OPERATORS = new Set<ComparisonOperator>([
  "||",
  "&&",
  "|",
  "^",
  "&",
  "==",
  "!=",
  "===",
  "!==",
  "<",
  "<=",
  ">",
  ">=",
]);

const PRECEDENCE = new Map<ComparisonOperator, number>([
  ["||", 1],
  ["&&", 2],
  ["|", 3],
  ["^", 4],
  ["&", 5],
  ["==", 6],
  ["!=", 6],
  ["===", 6],
  ["!==", 6],
  ["<", 7],
  ["<=", 7],
  [">", 7],
  [">=", 7],
]);

const MULTI_CHAR_OPERATORS = [
  "!==",
  "===",
  "&&",
  "||",
  "==",
  "!=",
  "<=",
  ">=",
] as const;

const SINGLE_CHAR_OPERATORS = new Set([
  "!",
  "~",
  "|",
  "^",
  "&",
  "<",
  ">",
]);

const UNSIZED_DECIMAL = /^[0-9][0-9_]*$/u;
const SIZED_LITERAL =
  /^[0-9][0-9_]*'[sS]?[bBoOdDhH][0-9a-fA-F_xXzZ?]+$/u;
const FILL_LITERAL = /^'(?:0|1|x|z)$/u;

export function isSystemVerilogIdentifier(value: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_$]*$/u.test(value)
    && !KEYWORDS.has(value);
}

function expressionDiagnostic(message: string, source?: SvaSourceRef): SvaDiagnostic {
  return {
    code: "invalid-guard",
    severity: "error",
    message,
    ...(source === undefined ? {} : { source }),
  };
}

function tokenize(text: string): {
  readonly tokens: readonly Token[];
  readonly diagnostic?: SvaDiagnostic;
} {
  const tokens: Token[] = [];
  let offset = 0;
  while (offset < text.length) {
    const character = text[offset]!;
    if (/\s/u.test(character)) {
      offset += 1;
      continue;
    }
    if (character === "(") {
      tokens.push({ kind: "left", text: character, offset });
      offset += 1;
      continue;
    }
    if (character === ")") {
      tokens.push({ kind: "right", text: character, offset });
      offset += 1;
      continue;
    }
    const multi = MULTI_CHAR_OPERATORS.find((operator) =>
      text.startsWith(operator, offset));
    if (multi !== undefined) {
      tokens.push({ kind: "operator", text: multi, offset });
      offset += multi.length;
      continue;
    }
    if (SINGLE_CHAR_OPERATORS.has(character)) {
      tokens.push({ kind: "operator", text: character, offset });
      offset += 1;
      continue;
    }
    const remaining = text.slice(offset);
    const identifier = /^[A-Za-z_][A-Za-z0-9_$]*/u.exec(remaining)?.[0];
    if (identifier !== undefined) {
      if (KEYWORDS.has(identifier)) {
        return {
          tokens,
          diagnostic: expressionDiagnostic(
            `Guard keyword ${identifier} is outside the finite expression subset.`,
          ),
        };
      }
      tokens.push({ kind: "identifier", text: identifier, offset });
      offset += identifier.length;
      continue;
    }
    const literal =
      /^(?:[0-9][0-9_]*'[sS]?[bBoOdDhH][0-9a-fA-F_xXzZ?]+|'(?:0|1|x|z)|[0-9][0-9_]*)/u
        .exec(remaining)?.[0];
    if (literal !== undefined) {
      tokens.push({ kind: "literal", text: literal, offset });
      offset += literal.length;
      continue;
    }
    return {
      tokens,
      diagnostic: expressionDiagnostic(
        `Unsupported character ${JSON.stringify(character)} in guard at offset ${String(offset)}.`,
      ),
    };
  }
  return { tokens };
}

function literalIsValid(value: string): boolean {
  return UNSIZED_DECIMAL.test(value)
    || SIZED_LITERAL.test(value)
    || FILL_LITERAL.test(value);
}

function render(node: ExpressionNode): string {
  switch (node.kind) {
    case "identifier":
    case "literal":
      return node.value;
    case "unary":
      return `${node.operator}(${render(node.operand)})`;
    case "binary":
      return `(${render(node.left)} ${node.operator} ${render(node.right)})`;
  }
}

class Parser {
  private index = 0;

  public constructor(
    private readonly tokens: readonly Token[],
  ) {}

  public parse(): ExpressionNode | undefined {
    const expression = this.parseBinary(1);
    if (expression === undefined || this.index !== this.tokens.length) {
      return undefined;
    }
    return expression;
  }

  private parseBinary(minimumPrecedence: number): ExpressionNode | undefined {
    let left = this.parseUnary();
    if (left === undefined) return undefined;
    while (true) {
      const token = this.tokens[this.index];
      if (
        token?.kind !== "operator"
        || !BINARY_OPERATORS.has(token.text as ComparisonOperator)
      ) {
        break;
      }
      const operator = token.text as ComparisonOperator;
      const precedence = PRECEDENCE.get(operator)!;
      if (precedence < minimumPrecedence) break;
      this.index += 1;
      const right = this.parseBinary(precedence + 1);
      if (right === undefined) return undefined;
      left = { kind: "binary", operator, left, right };
    }
    return left;
  }

  private parseUnary(): ExpressionNode | undefined {
    const token = this.tokens[this.index];
    if (token?.kind === "operator" && (token.text === "!" || token.text === "~")) {
      this.index += 1;
      const operand = this.parseUnary();
      return operand === undefined
        ? undefined
        : {
            kind: "unary",
            operator: token.text as UnaryOperator,
            operand,
          };
    }
    return this.parsePrimary();
  }

  private parsePrimary(): ExpressionNode | undefined {
    const token = this.tokens[this.index];
    if (token === undefined) return undefined;
    if (token.kind === "identifier") {
      if (!isSystemVerilogIdentifier(token.text)) return undefined;
      this.index += 1;
      return { kind: "identifier", value: token.text };
    }
    if (token.kind === "literal") {
      if (!literalIsValid(token.text)) return undefined;
      this.index += 1;
      return { kind: "literal", value: token.text };
    }
    if (token.kind !== "left") return undefined;
    this.index += 1;
    const nested = this.parseBinary(1);
    if (nested === undefined || this.tokens[this.index]?.kind !== "right") {
      return undefined;
    }
    this.index += 1;
    return nested;
  }
}

function collectIdentifiers(
  node: ExpressionNode,
  output: Set<string>,
): void {
  switch (node.kind) {
    case "identifier":
      output.add(node.value);
      return;
    case "literal":
      return;
    case "unary":
      collectIdentifiers(node.operand, output);
      return;
    case "binary":
      collectIdentifiers(node.left, output);
      collectIdentifiers(node.right, output);
      return;
  }
}

export function parseSvaExpression(
  text: string,
  source?: SvaSourceRef,
): ParsedSvaExpression {
  if (text.trim() === "") {
    return {
      ok: false,
      identifiers: [],
      diagnostic: expressionDiagnostic("Guard expression must not be empty.", source),
    };
  }
  const tokenized = tokenize(text);
  if (tokenized.diagnostic !== undefined) {
    return {
      ok: false,
      identifiers: [],
      diagnostic: { ...tokenized.diagnostic, ...(source === undefined ? {} : { source }) },
    };
  }
  const parsed = new Parser(tokenized.tokens).parse();
  if (parsed === undefined) {
    return {
      ok: false,
      identifiers: [],
      diagnostic: expressionDiagnostic(
        "Guard is not a supported finite boolean SystemVerilog expression.",
        source,
      ),
    };
  }
  const identifiers = new Set<string>();
  collectIdentifiers(parsed, identifiers);
  return {
    ok: true,
    expression: render(parsed),
    identifiers: [...identifiers].sort(),
  };
}

function findMatchingParenthesis(
  text: string,
  openOffset: number,
): number | undefined {
  let depth = 0;
  for (let offset = openOffset; offset < text.length; offset += 1) {
    if (text[offset] === "(") depth += 1;
    if (text[offset] === ")") {
      depth -= 1;
      if (depth === 0) return offset;
    }
  }
  return undefined;
}

/**
 * Reads only the two annotation forms with defined SVA placement:
 * `$iff (expr)$` and `$disable_iff (expr)$`. Arbitrary text is ignored.
 */
export function parseSvaGuardAnnotations(
  text: string,
  source?: SvaSourceRef,
): ParsedSvaGuards {
  const iff: string[] = [];
  const disableIff: string[] = [];
  const diagnostics: SvaDiagnostic[] = [];
  const pattern = /\$(iff|disable_iff)\b/giu;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    const keyword = match[1]!.toLowerCase();
    const keywordEnd = pattern.lastIndex;
    let cursor = keywordEnd;
    while (cursor < text.length && /\s/u.test(text[cursor]!)) cursor += 1;
    if (text[cursor] !== "(") {
      diagnostics.push(expressionDiagnostic(
        `$${keyword} annotation must use parentheses.`,
        source,
      ));
      continue;
    }
    const close = findMatchingParenthesis(text, cursor);
    if (close === undefined) {
      diagnostics.push(expressionDiagnostic(
        `$${keyword} annotation has an unclosed expression.`,
        source,
      ));
      break;
    }
    let trailing = close + 1;
    while (trailing < text.length && /\s/u.test(text[trailing]!)) trailing += 1;
    let wellFormed = true;
    if (text[trailing] !== "$") {
      wellFormed = false;
      diagnostics.push(expressionDiagnostic(
        `$${keyword} annotation must end with $.`,
        source,
      ));
    }
    const parsed = parseSvaExpression(text.slice(cursor + 1, close), source);
    if (!parsed.ok || parsed.expression === undefined) {
      diagnostics.push(
        parsed.diagnostic
        ?? expressionDiagnostic(`Invalid $${keyword} annotation.`, source),
      );
    } else if (!wellFormed) {
      continue;
    } else if (keyword === "iff") {
      iff.push(parsed.expression);
    } else {
      disableIff.push(parsed.expression);
    }
    pattern.lastIndex = trailing + 1;
  }
  const annotationKeyword = /\$([^$\r\n]+)\$/gu;
  while ((match = annotationKeyword.exec(text)) !== null) {
    const content = match[1]!.trim();
    const keyword = /^([A-Za-z_][A-Za-z0-9_]*)/u.exec(content)?.[1]?.toLowerCase();
    if (keyword !== "iff" && keyword !== "disable_iff") {
      diagnostics.push(expressionDiagnostic(
        `Unsupported dollar annotation ${JSON.stringify(content)}; use validated $iff or $disable_iff guards.`,
        source,
      ));
    }
  }
  return {
    guards: {
      ...(iff.length === 0 ? {} : { iff }),
      ...(disableIff.length === 0 ? {} : { disableIff }),
    },
    diagnostics,
  };
}
