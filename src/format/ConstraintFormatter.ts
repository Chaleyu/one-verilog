/**
 * Conservative XDC / Tcl / SDC formatter.
 *
 * Unlike the Verilog formatter this module does not parse commands.  It only
 * rewrites whitespace:
 *   - `#` comment text is preserved byte-for-byte (only leading indentation
 *     changes),
 *   - multi-line `{ ... }` / `[ ... ]` groups are indented by nesting depth,
 *   - backslash continuation lines are aligned under the first argument,
 *   - multi-line `set_property -dict [list ...]` / `-dict { ... }` rows are
 *     aligned into a key/value table,
 *   - blank lines are normalised.
 *
 * Malformed delimiters are reported and never repaired.  A post-condition
 * verifies that stripping all whitespace from input and output yields the same
 * character sequence; if that check fails the original text is returned.
 */

const DEFAULT_INDENT_WIDTH = 4;
const DEFAULT_BLANK_LINE_LIMIT = 1;

export type ConstraintKind = "xdc" | "tcl" | "sdc";
export type ConstraintDiagnosticSeverity = "warning" | "error";

export interface ConstraintFormatOptions {
  readonly kind: ConstraintKind;
  /** Number of spaces per indentation level. Defaults to 4. */
  readonly indentWidth?: number;
  /**
   * Maximum number of consecutive blank lines kept. Defaults to 1.  Leading
   * and trailing blank lines are always removed.
   */
  readonly blankLineLimit?: number;
  /** Output line ending; defaults to the dominant input line ending. */
  readonly lineEnding?: "\n" | "\r\n";
}

export interface ConstraintDiagnostic {
  readonly severity: ConstraintDiagnosticSeverity;
  readonly message: string;
  /** 1-based line number in the input document. */
  readonly line?: number;
}

export interface ConstraintFormatResult {
  readonly text: string;
  readonly changed: boolean;
  readonly diagnostics: readonly ConstraintDiagnostic[];
  readonly kind: ConstraintKind;
}

interface TclLineScan {
  readonly commentOnly: boolean;
  readonly leadingClosers: number;
  readonly endsWithContinuation: boolean;
  readonly unclosedQuote: boolean;
  readonly opens: number;
  readonly closes: number;
}

interface DelimiterEntry {
  readonly delimiter: "{" | "[";
  readonly line: number;
}

interface DocumentAnalysis {
  readonly levels: readonly number[];
  readonly scans: readonly TclLineScan[];
  readonly diagnostics: readonly ConstraintDiagnostic[];
}

interface DictRow {
  readonly index: number;
  readonly key: string;
  readonly rest: string;
  readonly hadContinuation: boolean;
}

function normalizeIndentWidth(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) {
    return DEFAULT_INDENT_WIDTH;
  }
  return Math.max(1, Math.min(16, Math.floor(value)));
}

function normalizeBlankLineLimit(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) {
    return DEFAULT_BLANK_LINE_LIMIT;
  }
  return Math.max(0, Math.min(8, Math.floor(value)));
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

function isBlankLine(line: string): boolean {
  return line.trim().length === 0;
}

function countTrailingBackslashes(text: string): number {
  let count = 0;
  for (let index = text.length - 1; index >= 0 && text[index] === "\\"; index -= 1) {
    count += 1;
  }
  return count;
}

function scanTclLine(line: string): TclLineScan {
  const trimmed = line.trimStart();
  if (trimmed.startsWith("#")) {
    return {
      commentOnly: true,
      leadingClosers: 0,
      endsWithContinuation: false,
      unclosedQuote: false,
      opens: 0,
      closes: 0,
    };
  }

  let leadingClosers = 0;
  let scanningLeading = true;
  let braceLevel = 0;
  let inQuote = false;
  let opens = 0;
  let closes = 0;
  let index = 0;
  while (index < line.length) {
    const character = line[index];
    if (character === " " || character === "\t" || character === "\r") {
      index += 1;
      continue;
    }
    if (scanningLeading) {
      if (character === "}" || character === "]") {
        leadingClosers += 1;
        index += 1;
        continue;
      }
      scanningLeading = false;
    }
    if (character === "\\") {
      index += 2;
      continue;
    }
    if (inQuote) {
      if (character === "\"") {
        inQuote = false;
      }
      index += 1;
      continue;
    }
    if (braceLevel > 0) {
      if (character === "{") {
        braceLevel += 1;
      } else if (character === "}") {
        braceLevel -= 1;
        closes += 1;
      }
      index += 1;
      continue;
    }
    if (character === "\"") {
      inQuote = true;
      index += 1;
      continue;
    }
    if (character === "{") {
      braceLevel += 1;
      opens += 1;
    } else if (character === "}") {
      closes += 1;
    } else if (character === "[") {
      opens += 1;
    } else if (character === "]") {
      closes += 1;
    }
    index += 1;
  }
  const endsWithContinuation = countTrailingBackslashes(line.trimEnd()) % 2 === 1;
  return {
    commentOnly: false,
    leadingClosers,
    endsWithContinuation,
    unclosedQuote: inQuote,
    opens,
    closes,
  };
}

function analyzeDocument(lines: readonly string[]): DocumentAnalysis {
  const levels: number[] = [];
  const scans: TclLineScan[] = [];
  const diagnostics: ConstraintDiagnostic[] = [];
  const stack: DelimiterEntry[] = [];
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex];
    const scan = scanTclLine(line);
    scans.push(scan);
    if (scan.unclosedQuote) {
      diagnostics.push({
        severity: "warning",
        message: "Unclosed double quote on this line; delimiter tracking is conservative.",
        line: lineIndex + 1,
      });
    }
    const startDepth = stack.length;
    // Leading closing delimiters reduce the indentation of this line only.
    const leading = Math.min(scan.leadingClosers, startDepth);
    levels.push(Math.max(0, startDepth - leading));

    // Walk the line again to match delimiters and report structural problems.
    let braceLevel = 0;
    let inQuote = false;
    let index = 0;
    let leadingRemaining = scan.leadingClosers;
    while (index < line.length) {
      const character = line[index];
      if (character === " " || character === "\t" || character === "\r") {
        index += 1;
        continue;
      }
      if (character === "\\") {
        index += 2;
        continue;
      }
      if (inQuote) {
        if (character === "\"") {
          inQuote = false;
        }
        index += 1;
        continue;
      }
      if (braceLevel > 0) {
        if (character === "{") {
          braceLevel += 1;
          stack.push({ delimiter: "{", line: lineIndex + 1 });
        } else if (character === "}") {
          braceLevel -= 1;
          popDelimiter(stack, "}", lineIndex + 1, diagnostics);
          if (leadingRemaining > 0) {
            leadingRemaining -= 1;
          }
        }
        index += 1;
        continue;
      }
      if (character === "\"") {
        inQuote = true;
        index += 1;
        continue;
      }
      if (character === "{") {
        braceLevel += 1;
        stack.push({ delimiter: "{", line: lineIndex + 1 });
      } else if (character === "[") {
        stack.push({ delimiter: "[", line: lineIndex + 1 });
      } else if (character === "}" || character === "]") {
        popDelimiter(stack, character, lineIndex + 1, diagnostics);
        if (leadingRemaining > 0) {
          leadingRemaining -= 1;
        }
      }
      index += 1;
    }
    if (scan.endsWithContinuation && lineIndex === lines.length - 1) {
      diagnostics.push({
        severity: "warning",
        message: "Line ends with a continuation but no following line exists.",
        line: lineIndex + 1,
      });
    }
  }
  for (const entry of stack) {
    diagnostics.push({
      severity: "error",
      message: `Unclosed '${entry.delimiter}' opened on line ${String(entry.line)}.`,
      line: entry.line,
    });
  }
  return { levels, scans, diagnostics };
}

function popDelimiter(
  stack: DelimiterEntry[],
  closer: string,
  line: number,
  diagnostics: ConstraintDiagnostic[],
): void {
  const expected = closer === "}" ? "{" : "[";
  const top = stack[stack.length - 1];
  if (top === undefined) {
    diagnostics.push({
      severity: "warning",
      message: `Unmatched '${closer}' without a matching opener.`,
      line,
    });
    return;
  }
  if (top.delimiter !== expected) {
    diagnostics.push({
      severity: "warning",
      message:
        `Mismatched '${closer}' for '${top.delimiter}' opened on line ${String(top.line)}.`,
      line,
    });
  }
  stack.pop();
}

function parseDictRow(raw: string): DictRow | undefined {
  let content = raw.trimEnd();
  const hadContinuation = content.endsWith("\\");
  if (hadContinuation) {
    content = content.slice(0, -1).trimEnd();
  }
  if (content.length === 0 || content.trimStart().startsWith("#")) {
    return undefined;
  }
  let depth = 0;
  let inQuote = false;
  let splitAt = -1;
  for (let index = 0; index < content.length; index += 1) {
    const character = content[index];
    if (character === "\\") {
      index += 1;
      continue;
    }
    if (inQuote) {
      if (character === "\"") {
        inQuote = false;
      }
      continue;
    }
    if (character === "\"") {
      inQuote = true;
      continue;
    }
    if (character === "{" || character === "[") {
      depth += 1;
      continue;
    }
    if (character === "}" || character === "]") {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth === 0 && (character === " " || character === "\t")) {
      splitAt = index;
      break;
    }
  }
  if (splitAt < 0) {
    return { index: -1, key: content.trim(), rest: "", hadContinuation };
  }
  return {
    index: -1,
    key: content.slice(0, splitAt).trim(),
    rest: content.slice(splitAt).trim(),
    hadContinuation,
  };
}

function alignDictBlock(
  lines: string[],
  startLine: number,
  closerPrefix: "]" | "}",
): { readonly endLine: number; readonly aligned: boolean; readonly closed: boolean } {
  const rows: DictRow[] = [];
  let lineIndex = startLine + 1;
  let foundCloser = false;
  while (lineIndex < lines.length) {
    const trimmed = lines[lineIndex].trimStart();
    if (trimmed.startsWith(closerPrefix)) {
      foundCloser = true;
      break;
    }
    const parsed = parseDictRow(lines[lineIndex]);
    if (parsed !== undefined && parsed.key.length > 0) {
      rows.push({ ...parsed, index: lineIndex });
    }
    lineIndex += 1;
  }
  if (!foundCloser || rows.length === 0) {
    return { endLine: lineIndex, aligned: false, closed: foundCloser };
  }
  const unsupported = rows.some(
    (row) =>
      row.key.length === 0
      || /[{}[\];\\]/u.test(row.key)
      || row.key.startsWith("-")
      || row.key.startsWith(".")
      || row.key.startsWith("#"),
  );
  if (unsupported) {
    return { endLine: lineIndex, aligned: false, closed: true };
  }
  const width = rows.reduce((maximum, row) => Math.max(maximum, row.key.length), 0);
  for (const row of rows) {
    const key = row.key.padEnd(width);
    const suffix = row.hadContinuation ? " \\" : "";
    lines[row.index] = row.rest.length > 0 ? `${key} ${row.rest}${suffix}` : `${key}${suffix}`;
  }
  return { endLine: lineIndex, aligned: true, closed: true };
}

function alignDictBlocks(
  lines: readonly string[],
  diagnostics: ConstraintDiagnostic[],
): string[] {
  const mutable = [...lines];
  for (let lineIndex = 0; lineIndex < mutable.length; lineIndex += 1) {
    const trimmed = mutable[lineIndex].trim();
    if (trimmed.startsWith("#") || !trimmed.includes("-dict")) {
      continue;
    }
    const isListForm =
      /\[list\b/u.test(trimmed)
      && trimmed.endsWith("\\")
      && /\[list\s*\\$/u.test(trimmed);
    const isBraceForm =
      /\{\s*$/u.test(trimmed)
      && /\s-dict\s+\{\s*$/u.test(trimmed);
    if (!isListForm && !isBraceForm) {
      continue;
    }
    const result = alignDictBlock(
      mutable,
      lineIndex,
      isListForm ? "]" : "}",
    );
    if (!result.closed) {
      diagnostics.push({
        severity: "warning",
        message: "Unterminated set_property -dict block; rows were left unchanged.",
        line: lineIndex + 1,
      });
      continue;
    }
    if (!result.aligned) {
      continue;
    }
    lineIndex = result.endLine;
  }
  return mutable;
}

function commandContinuationColumn(line: string): number | undefined {
  const trimmed = line.trimStart();
  if (!trimmed.endsWith("\\")) {
    return undefined;
  }
  const firstSpace = trimmed.search(/[ \t]/u);
  if (firstSpace <= 0) {
    return undefined;
  }
  return firstSpace + 1;
}

function renderDocument(
  lines: readonly string[],
  analysis: DocumentAnalysis,
  indentWidth: number,
): string[] {
  const indentUnit = " ".repeat(indentWidth);
  const output: string[] = [];
  let previousEndedWithContinuation = false;
  let continuationColumn = 0;
  let continuationBaseLevel = 0;
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex];
    if (isBlankLine(line)) {
      output.push("");
      previousEndedWithContinuation = false;
      continue;
    }
    const scan = analysis.scans[lineIndex];
    if (scan.commentOnly) {
      const prefix = indentUnit.repeat(analysis.levels[lineIndex]);
      output.push(`${prefix}${line.trimStart()}`);
      // A comment interleaved in a backslash continuation does not end the
      // logical command; keep the continuation alignment for the next line.
      continue;
    }
    const level = analysis.levels[lineIndex];
    const startsWithCloser = scan.leadingClosers > 0;
    let prefix: string;
    if (
      previousEndedWithContinuation
      && level <= continuationBaseLevel
      && !startsWithCloser
    ) {
      prefix = " ".repeat(continuationColumn);
    } else {
      prefix = indentUnit.repeat(level);
    }
    const content = line.trimStart().trimEnd();
    output.push(`${prefix}${content}`);
    if (scan.endsWithContinuation) {
      if (!previousEndedWithContinuation) {
        const nextColumn = commandContinuationColumn(line);
        if (nextColumn !== undefined) {
          continuationBaseLevel = analysis.levels[lineIndex];
          continuationColumn =
            nextColumn + analysis.levels[lineIndex] * indentWidth;
        }
      }
      previousEndedWithContinuation = true;
    } else {
      previousEndedWithContinuation = false;
    }
  }
  return output;
}

function normalizeBlankLines(lines: readonly string[], limit: number): string[] {
  const collapsed: string[] = [];
  for (const line of lines) {
    if (isBlankLine(line)) {
      const blankCount = collapsed.reduce(
        (count, existing) => (isBlankLine(existing) ? count + 1 : 0),
        0,
      );
      if (collapsed.length === 0 || blankCount >= limit) {
        continue;
      }
      collapsed.push("");
      continue;
    }
    collapsed.push(line);
  }
  while (collapsed.length > 0 && isBlankLine(collapsed[collapsed.length - 1])) {
    collapsed.pop();
  }
  return collapsed;
}

/**
 * Formats XDC / Tcl / SDC text.  `kind` documents the dialect; the same
 * whitespace-only rules are applied to the Tcl family.
 */
export function formatConstraintText(
  text: string,
  options: ConstraintFormatOptions,
): ConstraintFormatResult {
  const kind = options.kind;
  const diagnostics: ConstraintDiagnostic[] = [];
  if (text.trim().length === 0) {
    return { text, changed: false, diagnostics, kind };
  }
  const hadFinalNewline = text.endsWith("\n") || text.endsWith("\r");
  let body = normalizeLineEndings(text);
  if (hadFinalNewline) {
    body = body.replace(/\n+$/u, "");
  }
  let lines = body.split("\n");
  if (lines.length > 0 && isBlankLine(lines[lines.length - 1])) {
    lines = lines.slice(0, -1);
  }

  lines = alignDictBlocks(lines, diagnostics);
  const analysis = analyzeDocument(lines);
  diagnostics.push(...analysis.diagnostics);
  let rendered = renderDocument(lines, analysis, normalizeIndentWidth(options.indentWidth));
  rendered = normalizeBlankLines(rendered, normalizeBlankLineLimit(options.blankLineLimit));

  let output = rendered.join("\n");
  if (hadFinalNewline && output.length > 0) {
    output += "\n";
  }
  output = applyLineEnding(output, options.lineEnding ?? detectLineEnding(text));

  if (stripWhitespace(output) !== stripWhitespace(text)) {
    diagnostics.push({
      severity: "error",
      message:
        "Token-preservation self-check failed; the original text was returned unchanged.",
    });
    return { text, changed: false, diagnostics, kind };
  }
  return {
    text: output,
    changed: output !== text,
    diagnostics,
    kind,
  };
}
