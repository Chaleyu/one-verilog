import {
  errorDiagnostic,
  infoDiagnostic,
} from "./diagnostics";
import { sourceSpan } from "./pointers";
import {
  DEFAULT_JWAVE_LIMITS,
  type JwaveCorrectionEdit,
  type JwaveCorrectionSuggestion,
  type JwaveDiagnostic,
  type JwaveLimits,
  type JwaveParseOptions,
  type JwaveSourceSpan,
} from "./types";

export const JWAVE_EXTENSION = ".jwave";
/**
 * Host controller contract: formatting is delegated to the built-in JSON
 * language provider. This core intentionally contains no formatter.
 */
export const JWAVE_BUILTIN_FORMAT_COMMAND = "vscode.executeFormatDocumentProvider";

interface LexicalScan {
  readonly stack: readonly string[];
  readonly depth: number;
  readonly inString: boolean;
  readonly hasComment: boolean;
  readonly invalidEscape: boolean;
  readonly unexpectedClosers: readonly number[];
  readonly trailingCommas: readonly number[];
  readonly lastSignificant: string | undefined;
}

interface ParsedCorrectionInput {
  readonly result: unknown;
  readonly error?: Error;
}

export function isJwaveFileName(fileName: string): boolean {
  return fileName.toLowerCase().endsWith(JWAVE_EXTENSION);
}

export function resolveJwaveLimits(
  options: JwaveParseOptions = {},
): JwaveLimits {
  const requested = options.limits ?? {};
  const resolved: JwaveLimits = { ...DEFAULT_JWAVE_LIMITS };
  for (const key of Object.keys(DEFAULT_JWAVE_LIMITS) as (keyof JwaveLimits)[]) {
    const value = requested[key];
    if (
      typeof value === "number"
      && Number.isSafeInteger(value)
      && value > 0
    ) {
      Object.defineProperty(resolved, key, {
        value: Math.min(DEFAULT_JWAVE_LIMITS[key], value),
        enumerable: true,
      });
    }
  }
  return resolved;
}

export function scanJsonStructure(text: string): LexicalScan {
  const stack: string[] = [];
  const trailingCommas: number[] = [];
  const unexpectedClosers: number[] = [];
  let inString = false;
  let escaped = false;
  let hasComment = false;
  let invalidEscape = false;
  let lastSignificant: string | undefined;

  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (inString) {
      if (escaped) {
        if (!'"\\/bfnrtu'.includes(character)) invalidEscape = true;
        escaped = false;
      } else if (character === "\\") {
        escaped = true;
      } else if (character === "\"") {
        inString = false;
        lastSignificant = character;
      }
      continue;
    }
    if (character === "\"") {
      inString = true;
      lastSignificant = character;
      continue;
    }
    if (character === "/" && text[index + 1] === "/") {
      hasComment = true;
      while (
        index + 1 < text.length
        && text[index + 1] !== "\n"
        && text[index + 1] !== "\r"
      ) {
        index += 1;
      }
      continue;
    }
    if (character === "/" && text[index + 1] === "*") {
      hasComment = true;
      const close = text.indexOf("*/", index + 2);
      index = close < 0 ? text.length : close + 1;
      continue;
    }
    if (/\s/u.test(character)) continue;
    lastSignificant = character;
    if (character === "{" || character === "[") {
      stack.push(character);
      continue;
    }
    if (character === "}" || character === "]") {
      const expected = character === "}" ? "{" : "[";
      if (stack.at(-1) === expected) {
        stack.pop();
      } else {
        unexpectedClosers.push(index);
      }
      continue;
    }
    if (character !== ",") continue;
    let cursor = index + 1;
    while (cursor < text.length && /\s/u.test(text[cursor] ?? "")) {
      cursor += 1;
    }
    if (text[cursor] === "}" || text[cursor] === "]") {
      trailingCommas.push(index);
    }
  }

  return {
    stack,
    depth: stack.length,
    inString,
    hasComment,
    invalidEscape,
    unexpectedClosers,
    trailingCommas,
    lastSignificant,
  };
}

export function strictJsonDiagnostic(
  text: string,
  error: Error,
): JwaveDiagnostic {
  const offset = jsonErrorOffset(text, error.message);
  return errorDiagnostic(
    "json-syntax",
    "",
    `Strict JSON parse failed: ${error.message}`,
    offset === undefined
      ? undefined
      : sourceSpan(text, offset, Math.min(text.length, offset + 1)),
  );
}

/**
 * Produce only deterministic edits that retain the parsed JSON meaning:
 * a leading BOM, redundant trailing commas, and missing closing delimiters
 * when JSON.parse is otherwise at end-of-input.
 */
export function suggestJwaveCorrections(
  text: string,
): JwaveCorrectionSuggestion {
  if (typeof text !== "string") {
    return {
      originalText: "",
      correctedText: "",
      changed: false,
      edits: [],
      diagnostics: [errorDiagnostic(
        "json-syntax",
        "",
        "The JWave source must be a string.",
      )],
    };
  }

  const edits: JwaveCorrectionEdit[] = [];
  const diagnostics: JwaveDiagnostic[] = [];
  let baseOffset = 0;
  let baseText = text;
  if (baseText.startsWith("\uFEFF")) {
    baseOffset = 1;
    baseText = baseText.slice(1);
    edits.push({
      kind: "remove-bom",
      start: 0,
      end: 1,
      newText: "",
      message: "Remove the UTF-8 BOM that strict JSON does not accept.",
    });
  }

  let scan = scanJsonStructure(baseText);
  for (const comma of scan.trailingCommas) {
    edits.push({
      kind: "remove-trailing-comma",
      start: baseOffset + comma,
      end: baseOffset + comma + 1,
      newText: "",
      message: "Remove a trailing comma before a closing object or array.",
    });
  }
  if (scan.trailingCommas.length > 0) {
    baseText = removeOffsets(baseText, scan.trailingCommas);
    scan = scanJsonStructure(baseText);
  }

  const initial = tryParse(text);
  const currentParse = baseOffset === 0 && edits.length === 0
    ? initial
    : tryParse(baseText);
  const atEnd = currentParse.error !== undefined
    && isEndOfInputError(baseText, currentParse.error);
  if (
    atEnd
    && !scan.inString
    && !scan.hasComment
    && !scan.invalidEscape
    && scan.unexpectedClosers.length === 0
    && scan.stack.length > 0
    && canCloseAtEnd(baseText)
  ) {
    const closers = [...scan.stack].reverse().map((open) =>
      open === "{" ? "}" : "]").join("");
    const start = text.length;
    edits.push({
      kind: "append-closing-delimiter",
      start,
      end: start,
      newText: closers,
      message: `Append the unambiguous missing closing delimiter${closers.length > 1 ? "s" : ""} ${JSON.stringify(closers)}.`,
    });
  }

  const correctedText = applyCorrectionEdits(text, edits);
  for (const edit of edits) {
    diagnostics.push(infoDiagnostic(
      "safe-correction",
      "",
      edit.message,
      sourceSpan(text, edit.start, edit.end),
    ));
  }
  if (edits.length === 0 && initial.error) {
    diagnostics.push(infoDiagnostic(
      "safe-correction",
      "",
      "No deterministic correction was offered. The source is unchanged.",
    ));
  }

  return {
    originalText: text,
    correctedText,
    changed: correctedText !== text,
    edits,
    diagnostics,
  };
}

export function parseStrictJson(text: string): ParsedCorrectionInput {
  return tryParse(text);
}

export function byteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

function tryParse(text: string): ParsedCorrectionInput {
  try {
    const result: unknown = JSON.parse(text);
    return { result };
  } catch (error) {
    return {
      result: undefined,
      error: error instanceof Error ? error : new Error(String(error)),
    };
  }
}

function jsonErrorOffset(
  text: string,
  message: string,
): number | undefined {
  const position = /position\s+(\d+)/i.exec(message);
  if (position) return Number(position[1]);
  const lineColumn = /line\s+(\d+)\s+column\s+(\d+)/i.exec(message);
  if (!lineColumn) return undefined;
  const targetLine = Math.max(0, Number(lineColumn[1]) - 1);
  const targetColumn = Math.max(0, Number(lineColumn[2]) - 1);
  let line = 0;
  let lineStart = 0;
  for (let index = 0; index < text.length && line < targetLine; index += 1) {
    if (text[index] === "\r") {
      if (text[index + 1] === "\n") index += 1;
      line += 1;
      lineStart = index + 1;
    } else if (text[index] === "\n") {
      line += 1;
      lineStart = index + 1;
    }
  }
  return Math.min(text.length, lineStart + targetColumn);
}

function isEndOfInputError(text: string, error: Error): boolean {
  if (/unexpected end|end of json input/i.test(error.message)) return true;
  const offset = jsonErrorOffset(text, error.message);
  return offset !== undefined && offset >= text.trimEnd().length;
}

function canCloseAtEnd(text: string): boolean {
  const trimmed = text.trimEnd();
  if (!trimmed) return false;
  const last = trimmed.at(-1);
  return last === "\""
    || last === "}"
    || last === "]"
    || /[0-9-]/u.test(last ?? "")
    || /(?:true|false|null)$/u.test(trimmed);
}

function removeOffsets(text: string, offsets: readonly number[]): string {
  const removed = new Set(offsets);
  let result = "";
  for (let index = 0; index < text.length; index += 1) {
    if (!removed.has(index)) result += text[index];
  }
  return result;
}

function applyCorrectionEdits(
  text: string,
  edits: readonly JwaveCorrectionEdit[],
): string {
  const ordered = [...edits].sort((left, right) =>
    right.start - left.start || right.end - left.end);
  let result = text;
  for (const edit of ordered) {
    result = `${result.slice(0, edit.start)}${edit.newText}${result.slice(edit.end)}`;
  }
  return result;
}

export function spanAt(
  text: string,
  start: number,
  end = start + 1,
): JwaveSourceSpan {
  return sourceSpan(text, start, end);
}
