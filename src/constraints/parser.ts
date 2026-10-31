import type {
  SourcePosition,
  SourceSpan,
  UcfAttribute,
  UcfDocument,
  UcfNetStatement,
  UcfOtherStatement,
  UcfParseIssue,
  UcfStatement,
  UcfTimespecStatement,
  UcfToken,
} from "./types";

const NET_ATTRIBUTE_NAMES = new Set([
  "LOC",
  "IOSTANDARD",
  "DRIVE",
  "SLEW",
  "PULLUP",
  "PULLDOWN",
  "TNM_NET",
  "OFFSET",
]);

class SourceTracker {
  private readonly starts: readonly number[];

  public constructor(source: string) {
    const starts = [0];
    for (let index = 0; index < source.length; index += 1) {
      if (source[index] === "\n") starts.push(index + 1);
    }
    this.starts = starts;
  }

  public position(offset: number): SourcePosition {
    let low = 0;
    let high = this.starts.length - 1;
    while (low <= high) {
      const middle = Math.floor((low + high) / 2);
      if (this.starts[middle] <= offset) low = middle + 1;
      else high = middle - 1;
    }
    const lineIndex = Math.max(0, high);
    return {
      offset,
      line: lineIndex + 1,
      column: offset - this.starts[lineIndex] + 1,
    };
  }

  public span(start: number, end: number): SourceSpan {
    return {
      start: this.position(start),
      end: this.position(end),
    };
  }

  public blank(offset: number): SourceSpan {
    return this.span(offset, offset);
  }
}

interface LogicalStatement {
  readonly start: number;
  readonly end: number;
  readonly raw: string;
}

function splitStatements(
  source: string,
  tracker: SourceTracker,
): { readonly statements: readonly LogicalStatement[]; readonly issues: readonly UcfParseIssue[] } {
  const statements: LogicalStatement[] = [];
  const issues: UcfParseIssue[] = [];
  let statementStart = -1;
  let lastContentEnd = -1;
  let quote: "\"" | "'" | undefined;
  let blockCommentStart: number | undefined;

  const complete = (end: number): void => {
    if (statementStart < 0) return;
    let trimmedEnd = Math.max(statementStart, end);
    while (
      trimmedEnd > statementStart
      && /\s/u.test(source[trimmedEnd - 1] ?? "")
    ) {
      trimmedEnd -= 1;
    }
    const raw = source.slice(statementStart, trimmedEnd);
    if (raw.trim()) {
      statements.push({ start: statementStart, end: trimmedEnd, raw });
    }
    statementStart = -1;
    lastContentEnd = -1;
  };

  for (let index = 0; index < source.length; index += 1) {
    const character = source[index]!;
    if (blockCommentStart !== undefined) {
      if (character === "*" && source[index + 1] === "/") {
        blockCommentStart = undefined;
        index += 1;
      }
      continue;
    }
    if (quote !== undefined) {
      if (character === "\\" && index + 1 < source.length) {
        index += 1;
      } else if (character === quote) {
        quote = undefined;
      }
      lastContentEnd = index + 1;
      continue;
    }
    if (character === "/" && source[index + 1] === "*") {
      blockCommentStart = index;
      index += 1;
      continue;
    }
    if (character === "#") {
      while (index + 1 < source.length && source[index + 1] !== "\n") {
        index += 1;
      }
      continue;
    }
    if (character === "\"" || character === "'") {
      if (statementStart < 0) statementStart = index;
      quote = character;
      lastContentEnd = index + 1;
      continue;
    }
    if (character === ";") {
      complete(lastContentEnd < 0 ? index : lastContentEnd);
      continue;
    }
    if (character === "\n") {
      if (statementStart >= 0 && lastContentEnd >= 0) {
        const current = source.slice(statementStart, lastContentEnd).trimEnd();
        if (!/[|=,\\]$/u.test(current)) {
          complete(lastContentEnd);
        }
      }
      continue;
    }
    if (!/\s/u.test(character) && statementStart < 0) {
      statementStart = index;
    }
    if (!/\s/u.test(character)) lastContentEnd = index + 1;
  }

  if (blockCommentStart !== undefined) {
    issues.push({
      code: "comment",
      message: "Unterminated block comment.",
      span: tracker.span(blockCommentStart, source.length),
    });
  }
  if (quote !== undefined) {
    issues.push({
      code: "quote",
      message: "Unterminated quoted string.",
      span: tracker.blank(Math.min(source.length, lastContentEnd)),
    });
  }
  complete(Math.max(lastContentEnd, statementStart));
  return { statements, issues };
}

function tokenizeStatement(
  statement: LogicalStatement,
  tracker: SourceTracker,
  statementIndex: number,
): { readonly tokens: readonly UcfToken[]; readonly issues: readonly UcfParseIssue[] } {
  const tokens: UcfToken[] = [];
  const issues: UcfParseIssue[] = [];
  const source = statement.raw;
  let index = 0;
  while (index < source.length) {
    const character = source[index]!;
    if (/\s/u.test(character)) {
      index += 1;
      continue;
    }
    if (character === "#") {
      while (index < source.length && source[index] !== "\n") index += 1;
      continue;
    }
    if (character === "/" && source[index + 1] === "*") {
      const end = source.indexOf("*/", index + 2);
      index = end < 0 ? source.length : end + 2;
      continue;
    }
    const absoluteStart = statement.start + index;
    if (character === "=" || character === "|") {
      tokens.push({
        kind: character === "=" ? "equals" : "pipe",
        value: character,
        raw: character,
        span: tracker.span(absoluteStart, absoluteStart + 1),
      });
      index += 1;
      continue;
    }
    if (character === "\"" || character === "'") {
      const quote = character;
      let value = "";
      let cursor = index + 1;
      let closed = false;
      while (cursor < source.length) {
        const next = source[cursor]!;
        if (next === "\\" && cursor + 1 < source.length) {
          const escaped = source[cursor + 1]!;
          value += escaped === "n"
            ? "\n"
            : escaped === "r"
              ? "\r"
              : escaped === "t"
                ? "\t"
                : escaped;
          cursor += 2;
          continue;
        }
        if (next === quote) {
          closed = true;
          cursor += 1;
          break;
        }
        value += next;
        cursor += 1;
      }
      if (!closed) {
        issues.push({
          code: "quote",
          message: "Unterminated quoted token.",
          statementIndex,
          raw: statement.raw,
          span: tracker.span(absoluteStart, statement.end),
        });
      }
      const absoluteEnd = statement.start + cursor;
      tokens.push({
        kind: "string",
        value,
        raw: source.slice(index, cursor),
        span: tracker.span(absoluteStart, absoluteEnd),
      });
      index = cursor;
      continue;
    }
    let cursor = index;
    while (
      cursor < source.length
      && !/\s/u.test(source[cursor]!)
      && source[cursor] !== "="
      && source[cursor] !== "|"
      && source[cursor] !== "#"
    ) {
      cursor += 1;
    }
    const raw = source.slice(index, cursor);
    tokens.push({
      kind: "word",
      value: raw,
      raw,
      span: tracker.span(statement.start + index, statement.start + cursor),
    });
    index = cursor;
  }
  return { tokens, issues };
}

function tokenText(tokens: readonly UcfToken[]): string {
  return tokens.map((token) => token.kind === "string" ? token.value : token.raw)
    .join(" ");
}

function parseAttributes(
  tokens: readonly UcfToken[],
  statement: LogicalStatement,
  tracker: SourceTracker,
): readonly UcfAttribute[] {
  const attributes: UcfAttribute[] = [];
  let index = 0;
  while (index < tokens.length) {
    if (tokens[index]?.kind === "pipe") {
      index += 1;
      continue;
    }
    const nameToken = tokens[index];
    if (!nameToken || nameToken.kind !== "word") break;
    const attributeStart = index;
    index += 1;
    const hasEquals = tokens[index]?.kind === "equals";
    if (hasEquals) index += 1;
    const values: UcfToken[] = [];
    if (
      !hasEquals
      && (
        nameToken.value.toUpperCase() === "PULLUP"
        || nameToken.value.toUpperCase() === "PULLDOWN"
      )
    ) {
      const raw = nameToken.raw;
      attributes.push({
        name: nameToken.value,
        normalizedName: nameToken.value.toUpperCase(),
        hasEquals: false,
        valueTokens: [],
        valueText: "",
        raw,
        span: nameToken.span,
      });
      continue;
    }
    while (index < tokens.length) {
      const token = tokens[index]!;
      if (token.kind === "pipe") break;
      const next = tokens[index + 1];
      const nextLooksLikeAttribute = token.kind === "word"
        && (
          NET_ATTRIBUTE_NAMES.has(token.value.toUpperCase())
          || next?.kind === "equals"
        );
      if (values.length > 0 && nextLooksLikeAttribute) break;
      values.push(token);
      index += 1;
    }
    const endToken = values.at(-1) ?? tokens[attributeStart]!;
    const raw = statement.raw.slice(
      nameToken.span.start.offset - statement.start,
      endToken.span.end.offset - statement.start,
    );
    attributes.push({
      name: nameToken.value,
      normalizedName: nameToken.value.toUpperCase(),
      hasEquals,
      valueTokens: values,
      valueText: tokenText(values),
      raw,
      span: tracker.span(nameToken.span.start.offset, endToken.span.end.offset),
    });
  }
  return attributes;
}

export function parseUcf(source: string, sourceUri = "untitled:Ucf.ucf"): UcfDocument {
  const tracker = new SourceTracker(source);
  const split = splitStatements(source, tracker);
  const statements: UcfStatement[] = [];
  const issues = [...split.issues];
  for (const logical of split.statements) {
    const statementIndex = statements.length;
    const tokenized = tokenizeStatement(logical, tracker, statementIndex);
    issues.push(...tokenized.issues);
    const tokens = tokenized.tokens;
    const keyword = tokens[0];
    if (!keyword || keyword.kind !== "word") {
      issues.push({
        code: "syntax",
        message: "UCF statement has no keyword.",
        statementIndex,
        raw: logical.raw,
        span: tracker.span(logical.start, logical.end),
      });
      continue;
    }
    const common = {
      index: statementIndex,
      keyword: keyword.value,
      normalizedKeyword: keyword.value.toUpperCase(),
      tokens,
      raw: logical.raw,
      span: tracker.span(logical.start, logical.end),
    };
    if (common.normalizedKeyword === "NET") {
      const net = tokens[1];
      if (!net || (net.kind !== "string" && net.kind !== "word")) {
        issues.push({
          code: "syntax",
          message: "NET statement requires a net or port name.",
          statementIndex,
          raw: logical.raw,
          span: common.span,
        });
        statements.push({ ...common, kind: "other" } satisfies UcfOtherStatement);
        continue;
      }
      statements.push({
        ...common,
        kind: "net",
        net,
        attributes: parseAttributes(tokens.slice(2), logical, tracker),
      } satisfies UcfNetStatement);
      continue;
    }
    if (common.normalizedKeyword === "TIMESPEC") {
      let index = 1;
      const name = tokens[index];
      if (name && (name.kind === "word" || name.kind === "string")) index += 1;
      if (tokens[index]?.kind === "equals") index += 1;
      const definitionTokens = tokens.slice(index);
      statements.push({
        ...common,
        kind: "timespec",
        ...(name ? { name } : {}),
        definitionTokens,
        definitionText: tokenText(definitionTokens),
      } satisfies UcfTimespecStatement);
      continue;
    }
    statements.push({ ...common, kind: "other" } satisfies UcfOtherStatement);
  }
  return {
    sourceUri,
    sourceText: source,
    statements,
    issues,
  };
}
