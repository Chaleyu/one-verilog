import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { parentPort, workerData } from "node:worker_threads";

interface WorkerRequest {
  readonly text: string;
  readonly tabSize: number;
  readonly insertSpaces: boolean;
}

type TokenKind =
  | "identifier"
  | "numeric"
  | "symbol"
  | "line-comment"
  | "block-comment"
  | "string"
  | "character"
  | "extended-identifier";

interface LexToken {
  readonly kind: TokenKind;
  readonly text: string;
  readonly start: number;
  readonly end: number;
}

interface ProtectedToken {
  readonly placeholder: string;
  readonly original: string;
}

interface TokenProtection {
  readonly text: string;
  readonly tokens: readonly ProtectedToken[];
  readonly prefix: string;
  readonly suffixWidth: number;
}

interface NewLineSettings {
  newLineAfter: string[];
  noNewLineAfter: string[];
}

interface UpstreamFormatter {
  readonly BeautifierSettings: new (
    removeComments: boolean,
    removeAsserts: boolean,
    checkAlias: boolean,
    signAlignSettings: unknown,
    keywordCase: string,
    typeNameCase: string,
    indentation: string,
    newLineSettings: NewLineSettings,
    endOfLine: string,
    addNewLine: boolean,
  ) => unknown;
  readonly NewLineSettings: new () => NewLineSettings;
  readonly beautify: (text: string, settings: unknown) => string;
}

type WorkerErrorCode = "format" | "safety" | "output-too-large";
type WorkerMessage =
  | { readonly type: "result"; readonly text: string }
  | {
      readonly type: "error";
      readonly code: WorkerErrorCode;
      readonly message: string;
    };

const MAX_OUTPUT_BYTES = 32 * 1024 * 1024;
const UPSTREAM_FORMATTER = join(
  __dirname,
  "..",
  "..",
  "third_party",
  "vhdl-formatter",
  "upstream",
  "VHDLFormatter.js",
);
const MULTI_CHARACTER_SYMBOLS = [
  "?/=",
  "?<=",
  "?>=",
  "=>",
  "<=",
  ">=",
  ":=",
  "/=",
  "<>",
  "**",
  "?=",
  "?<",
  "?>",
] as const;

class SafetyCheckError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "SafetyCheckError";
  }
}

class VhdlSyntaxError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "VhdlSyntaxError";
  }
}

if (parentPort === null) {
  throw new Error("The VHDL formatter worker must be started by Node.js.");
}

try {
  const request = parseWorkerRequest(workerData);
  const result = formatInIsolation(request);
  const message: WorkerMessage = { type: "result", text: result };
  parentPort.postMessage(message);
} catch (error) {
  const message: WorkerMessage = {
    type: "error",
    code: classifyWorkerError(error),
    message: error instanceof Error ? error.message : String(error),
  };
  parentPort.postMessage(message);
}

function parseWorkerRequest(value: unknown): WorkerRequest {
  if (typeof value !== "object" || value === null) {
    throw new TypeError("Invalid VHDL formatter worker request.");
  }
  const request = value as Partial<WorkerRequest>;
  const tabSize = request.tabSize;
  if (
    typeof request.text !== "string"
    || !Number.isSafeInteger(tabSize)
    || tabSize === undefined
    || tabSize < 1
    || typeof request.insertSpaces !== "boolean"
  ) {
    throw new TypeError("Invalid VHDL formatter worker request.");
  }
  return {
    text: request.text,
    tabSize,
    insertSpaces: request.insertSpaces,
  };
}

function classifyWorkerError(error: unknown): WorkerErrorCode {
  if (error instanceof SafetyCheckError) {
    return "safety";
  }
  if (
    error instanceof RangeError
    && error.message.includes("32 MiB")
  ) {
    return "output-too-large";
  }
  return "format";
}

function formatInIsolation(request: WorkerRequest): string {
  const normalizedInput = request.text.replace(/\r\n|\r/g, "\n");
  const inputTokens = tokenizeVhdl(normalizedInput);
  const protection = protectSensitiveTokens(normalizedInput, inputTokens);
  const upstream = require(UPSTREAM_FORMATTER) as UpstreamFormatter;
  const newLineSettings = new upstream.NewLineSettings();
  newLineSettings.newLineAfter = ["then", ";"];
  newLineSettings.noNewLineAfter = ["generic"];
  const settings = new upstream.BeautifierSettings(
    false,
    false,
    false,
    null,
    "uppercase",
    "uppercase",
    request.insertSpaces ? " ".repeat(request.tabSize) : "\t",
    newLineSettings,
    "\n",
    false,
  );

  const upstreamOutput = upstream.beautify(protection.text, settings);
  if (typeof upstreamOutput !== "string") {
    throw new Error("The upstream VHDL formatter returned a non-string result.");
  }
  const restoredOutput = restoreSensitiveTokens(
    upstreamOutput,
    protection,
  );
  const originalCaseOutput = restoreIdentifierCase(
    inputTokens,
    restoredOutput,
  );
  if (Buffer.byteLength(originalCaseOutput, "utf8") > MAX_OUTPUT_BYTES) {
    throw new RangeError("The VHDL formatter output exceeded the 32 MiB limit.");
  }
  return originalCaseOutput;
}

function protectSensitiveTokens(
  text: string,
  tokens: readonly LexToken[],
): TokenProtection {
  const prefix = createPlaceholderPrefix(text);
  const protectedTokenCount = tokens.reduce(
    (count, token) => count + (isSensitiveToken(token.kind) ? 1 : 0),
    0,
  );
  const suffixWidth = Math.max(
    1,
    Math.max(0, protectedTokenCount - 1).toString(36).length,
  );
  const pieces: string[] = [];
  const protectedTokens: ProtectedToken[] = [];
  let cursor = 0;
  let index = 0;

  for (const token of tokens) {
    if (!isSensitiveToken(token.kind)) {
      continue;
    }
    pieces.push(text.slice(cursor, token.start));
    const suffix = index
      .toString(36)
      .toUpperCase()
      .padStart(suffixWidth, "0");
    let placeholder: string;
    switch (token.kind) {
      case "string":
        placeholder = `"${prefix}S${suffix}"`;
        break;
      case "line-comment":
        placeholder = `--${prefix}L${suffix};`;
        break;
      case "block-comment":
        placeholder = `/*${prefix}B${suffix}*/`;
        break;
      case "character":
        placeholder = `${prefix}C${suffix}`;
        break;
      case "extended-identifier":
        placeholder = `${prefix}E${suffix}`;
        break;
      default:
        throw new SafetyCheckError(
          `Unexpected protected VHDL token kind: ${token.kind}`,
        );
    }
    pieces.push(placeholder);
    protectedTokens.push({ placeholder, original: token.text });
    cursor = token.end;
    index += 1;
  }
  pieces.push(text.slice(cursor));
  return {
    text: pieces.join(""),
    tokens: protectedTokens,
    prefix,
    suffixWidth,
  };
}

function createPlaceholderPrefix(text: string): string {
  for (;;) {
    const prefix = `VHDLFMT${randomBytes(8).toString("hex").toUpperCase()}`;
    if (!text.includes(prefix)) {
      return prefix;
    }
  }
}

function restoreSensitiveTokens(
  text: string,
  protection: TokenProtection,
): string {
  const tokensByPlaceholder = new Map(
    protection.tokens.map((token) => [token.placeholder, token] as const),
  );
  if (tokensByPlaceholder.size !== protection.tokens.length) {
    throw new SafetyCheckError(
      "The VHDL protection placeholders are not unique; output was rejected.",
    );
  }

  const occurrenceCounts = new Map<string, number>(
    protection.tokens.map((token) => [token.placeholder, 0] as const),
  );
  const placeholderPattern = createPlaceholderPattern(protection);
  const pieces: string[] = [];
  let cursor = 0;
  for (const match of text.matchAll(placeholderPattern)) {
    const placeholder = match[0];
    const start = match.index;
    const token = tokensByPlaceholder.get(placeholder);
    if (token === undefined || start === undefined) {
      throw new SafetyCheckError(
        "The formatter produced an unexpected protected VHDL token placeholder; output was rejected.",
      );
    }
    const occurrences = (occurrenceCounts.get(placeholder) ?? 0) + 1;
    occurrenceCounts.set(placeholder, occurrences);
    if (occurrences !== 1) {
      throw new SafetyCheckError(
        "The formatter changed or lost a protected VHDL token (2 occurrences).",
      );
    }
    pieces.push(text.slice(cursor, start), token.original);
    cursor = start + placeholder.length;
  }

  for (const token of protection.tokens) {
    if (occurrenceCounts.get(token.placeholder) !== 1) {
      throw new SafetyCheckError(
        "The formatter changed or lost a protected VHDL token (0 occurrences).",
      );
    }
  }
  pieces.push(text.slice(cursor));
  return pieces.join("");
}

function createPlaceholderPattern(
  protection: TokenProtection,
): RegExp {
  const escapedPrefix = escapeRegExp(protection.prefix);
  const core = `${escapedPrefix}[SLBCE][0-9A-Z]{${protection.suffixWidth}}`;
  return new RegExp(
    `(?:"${core}"|--${core};(?=\\n|$)|/\\*${core}\\*/|${core})`,
    "gu",
  );
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function restoreIdentifierCase(
  originalTokens: readonly LexToken[],
  formatted: string,
): string {
  const formattedTokens = tokenizeVhdl(formatted);
  if (originalTokens.length !== formattedTokens.length) {
    throw new SafetyCheckError(
      "The formatter changed the VHDL token count; output was rejected.",
    );
  }

  const replacements: Array<{
    readonly start: number;
    readonly end: number;
    readonly text: string;
  }> = [];
  for (let index = 0; index < originalTokens.length; index += 1) {
    const before = originalTokens[index];
    const after = formattedTokens[index];
    if (before === undefined || after === undefined || before.kind !== after.kind) {
      throw new SafetyCheckError(
        "The formatter changed the VHDL token structure; output was rejected.",
      );
    }
    if (before.kind === "identifier") {
      if (before.text.toLowerCase() !== after.text.toLowerCase()) {
        throw new SafetyCheckError(
          "The formatter changed a VHDL identifier; output was rejected.",
        );
      }
      if (before.text !== after.text) {
        replacements.push({
          start: after.start,
          end: after.end,
          text: before.text,
        });
      }
      continue;
    }
    if (before.text !== after.text) {
      throw new SafetyCheckError(
        `The formatter changed a protected ${before.kind} token; output was rejected.`,
      );
    }
  }

  if (replacements.length === 0) {
    return formatted;
  }
  // Apply every validated replacement in one pass. Rebuilding the full output
  // once per identifier is quadratic on documents with thousands of symbols.
  const pieces: string[] = [];
  let cursor = 0;
  for (const replacement of replacements) {
    if (replacement.start < cursor) {
      throw new SafetyCheckError(
        "The formatter produced overlapping VHDL identifier replacements; output was rejected.",
      );
    }
    pieces.push(
      formatted.slice(cursor, replacement.start),
      replacement.text,
    );
    cursor = replacement.end;
  }
  pieces.push(formatted.slice(cursor));
  return pieces.join("");
}

function tokenizeVhdl(text: string): LexToken[] {
  const tokens: LexToken[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    const character = text[cursor];
    if (character === undefined) {
      break;
    }
    if (isWhitespace(character)) {
      cursor += 1;
      continue;
    }
    if (text.startsWith("--", cursor)) {
      const end = scanLineComment(text, cursor);
      tokens.push(createToken("line-comment", text, cursor, end));
      cursor = end;
      continue;
    }
    if (text.startsWith("/*", cursor)) {
      const end = scanBlockComment(text, cursor);
      tokens.push(createToken("block-comment", text, cursor, end));
      cursor = end;
      continue;
    }
    if (character === '"') {
      const end = scanStringLiteral(text, cursor);
      tokens.push(createToken("string", text, cursor, end));
      cursor = end;
      continue;
    }
    if (character === "\\") {
      const end = scanExtendedIdentifier(text, cursor);
      tokens.push(createToken("extended-identifier", text, cursor, end));
      cursor = end;
      continue;
    }
    if (character === "'" && isCharacterLiteral(text, cursor)) {
      const end = scanCharacterLiteral(text, cursor);
      tokens.push(createToken("character", text, cursor, end));
      cursor = end;
      continue;
    }
    if (isIdentifierStart(character)) {
      let end = cursor + 1;
      while (
        end < text.length
        && isIdentifierPart(text[end] ?? "")
      ) {
        end += 1;
      }
      tokens.push(createToken("identifier", text, cursor, end));
      cursor = end;
      continue;
    }
    if (isDecimalDigit(character)) {
      let end = cursor + 1;
      while (
        end < text.length
        && /[A-Za-z0-9_#.]/.test(text[end] ?? "")
      ) {
        end += 1;
      }
      tokens.push(createToken("numeric", text, cursor, end));
      cursor = end;
      continue;
    }

    const symbol = MULTI_CHARACTER_SYMBOLS.find((candidate) =>
      text.startsWith(candidate, cursor)
    );
    const end = cursor + (symbol?.length ?? 1);
    tokens.push(createToken("symbol", text, cursor, end));
    cursor = end;
  }
  return tokens;
}

function createToken(
  kind: TokenKind,
  text: string,
  start: number,
  end: number,
): LexToken {
  return { kind, text: text.slice(start, end), start, end };
}

function scanLineComment(text: string, start: number): number {
  let cursor = start + 2;
  while (
    cursor < text.length
    && text[cursor] !== "\n"
    && text[cursor] !== "\r"
  ) {
    cursor += 1;
  }
  return cursor;
}

function scanBlockComment(text: string, start: number): number {
  const end = text.indexOf("*/", start + 2);
  if (end < 0) {
    throw new VhdlSyntaxError("Unterminated VHDL block comment.");
  }
  return end + 2;
}

function scanStringLiteral(text: string, start: number): number {
  let cursor = start + 1;
  while (cursor < text.length) {
    const character = text[cursor];
    if (character === "\n" || character === "\r") {
      throw new VhdlSyntaxError("Unterminated VHDL string literal.");
    }
    if (character === '"') {
      if (text[cursor + 1] === '"') {
        cursor += 2;
        continue;
      }
      return cursor + 1;
    }
    cursor += 1;
  }
  throw new VhdlSyntaxError("Unterminated VHDL string literal.");
}

function scanExtendedIdentifier(text: string, start: number): number {
  let cursor = start + 1;
  while (cursor < text.length) {
    const character = text[cursor];
    if (character === "\n" || character === "\r") {
      break;
    }
    if (character === "\\") {
      return cursor + 1;
    }
    cursor += 1;
  }
  throw new VhdlSyntaxError("Unterminated VHDL extended identifier.");
}

function isCharacterLiteral(text: string, start: number): boolean {
  if (
    text[start + 1] === "'"
    && text[start + 2] === "'"
    && text[start + 3] === "'"
  ) {
    return true;
  }
  const character = text[start + 1];
  return character !== undefined
    && character !== "\n"
    && character !== "\r"
    && text[start + 2] === "'";
}

function scanCharacterLiteral(text: string, start: number): number {
  if (
    text[start + 1] === "'"
    && text[start + 2] === "'"
    && text[start + 3] === "'"
  ) {
    return start + 4;
  }
  return start + 3;
}

function isSensitiveToken(kind: TokenKind): boolean {
  return kind === "string"
    || kind === "line-comment"
    || kind === "block-comment"
    || kind === "character"
    || kind === "extended-identifier";
}

function isWhitespace(character: string): boolean {
  return /\s/u.test(character);
}

function isIdentifierStart(character: string): boolean {
  return /[\p{L}\p{Nl}]/u.test(character);
}

function isIdentifierPart(character: string): boolean {
  return /[\p{L}\p{Nl}\p{Mn}\p{Mc}\p{Nd}_]/u.test(character);
}

function isDecimalDigit(character: string): boolean {
  return /[0-9]/u.test(character);
}
