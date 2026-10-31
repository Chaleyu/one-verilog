/**
 * A static, token-based view of VHDL source declarations.
 *
 * This parser intentionally stops at source structure. It does not elaborate
 * generate constructs, apply configurations, or select a default architecture.
 */

export interface VhdlSourceLocation {
  /** Zero-based UTF-16 offset. */
  readonly offset: number;
  /** Zero-based line number. */
  readonly line: number;
  /** Zero-based UTF-16 column. */
  readonly column: number;
}

export interface VhdlSourceSpan {
  readonly start: VhdlSourceLocation;
  readonly end: VhdlSourceLocation;
}

export type VhdlPortDirection =
  | "in"
  | "out"
  | "inout"
  | "buffer"
  | "linkage";

export interface VhdlEntityPort {
  readonly name: string;
  readonly direction: VhdlPortDirection;
  /** Exact subtype indication text, including dimensions and whitespace. */
  readonly typeText: string;
  /** Exact default expression text without surrounding whitespace. */
  readonly defaultValue?: string;
  /** The interface declaration, excluding its terminating semicolon. */
  readonly span: VhdlSourceSpan;
}

export interface VhdlEntityGeneric {
  readonly name: string;
  /** Exact subtype indication text, including dimensions and whitespace. */
  readonly typeText: string;
  /** Exact default expression text without surrounding whitespace. */
  readonly defaultValue?: string;
  /** The interface declaration, excluding its terminating semicolon. */
  readonly span: VhdlSourceSpan;
}

export interface VhdlSourceEntity {
  readonly name: string;
  /** The complete entity declaration, including its terminating semicolon. */
  readonly span: VhdlSourceSpan;
  readonly ports: readonly VhdlEntityPort[];
  readonly generics: readonly VhdlEntityGeneric[];
}

export interface VhdlSourceInstance {
  readonly name: string;
  readonly typeName: string;
  readonly library?: string;
  readonly architecture?: string;
  /** The complete explicit entity instantiation statement. */
  readonly span: VhdlSourceSpan;
  /**
   * True when the instance is a source-level candidate inside a generate
   * construct. It does not imply that the candidate is elaborated.
   */
  readonly conditional: boolean;
}

export interface VhdlSourceArchitecture {
  readonly name: string;
  readonly entityName: string;
  /** The complete architecture declaration, including its final semicolon. */
  readonly span: VhdlSourceSpan;
  readonly instances: readonly VhdlSourceInstance[];
}

export interface VhdlUnresolved {
  readonly message: string;
  readonly span?: VhdlSourceSpan;
}

export interface VhdlSourceModel {
  readonly filePath: string;
  readonly entities: readonly VhdlSourceEntity[];
  readonly architectures: readonly VhdlSourceArchitecture[];
  readonly unresolved: readonly VhdlUnresolved[];
}

type TokenKind =
  | "identifier"
  | "extended-identifier"
  | "numeric"
  | "symbol"
  | "line-comment"
  | "block-comment"
  | "string"
  | "character";

interface VhdlToken {
  readonly kind: TokenKind;
  readonly text: string;
  readonly start: number;
  readonly end: number;
}

interface OffsetSpan {
  readonly start: number;
  readonly end: number;
}

interface DeferredUnresolved {
  readonly message: string;
  readonly span?: OffsetSpan;
}

interface GenerateRegion {
  readonly open: number;
  readonly close: number;
  readonly span: OffsetSpan;
}

interface DeclaredComponent {
  readonly name: string;
  readonly key: string;
  readonly span: VhdlSourceSpan;
}

interface ParsedInterface {
  readonly names: readonly string[];
  readonly direction: VhdlPortDirection;
  readonly typeText: string;
  readonly defaultValue?: string;
  readonly span: VhdlSourceSpan;
}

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

const PORT_DIRECTIONS = new Set<VhdlPortDirection>([
  "in",
  "out",
  "inout",
  "buffer",
  "linkage",
]);

const INTERFACE_OBJECT_CLASSES = new Set([
  "constant",
  "file",
  "signal",
  "variable",
]);

const STATEMENT_KEYWORDS = new Set([
  "assert",
  "block",
  "case",
  "for",
  "if",
  "process",
  "while",
]);

class SourceLocator {
  private readonly lineStarts: readonly number[];

  public constructor(source: string) {
    const starts = [0];
    for (let index = 0; index < source.length; index += 1) {
      if (source[index] === "\r") {
        if (source[index + 1] === "\n") index += 1;
        starts.push(index + 1);
      } else if (source[index] === "\n") {
        starts.push(index + 1);
      }
    }
    this.lineStarts = starts;
  }

  public span(span: OffsetSpan): VhdlSourceSpan {
    return {
      start: this.location(span.start),
      end: this.location(span.end),
    };
  }

  private location(offset: number): VhdlSourceLocation {
    let low = 0;
    let high = this.lineStarts.length;
    while (low + 1 < high) {
      const middle = Math.floor((low + high) / 2);
      if ((this.lineStarts[middle] ?? 0) <= offset) {
        low = middle;
      } else {
        high = middle;
      }
    }
    return {
      offset,
      line: low,
      column: offset - (this.lineStarts[low] ?? 0),
    };
  }
}

function isComment(token: VhdlToken): boolean {
  return token.kind === "line-comment" || token.kind === "block-comment";
}

function isNameToken(token: VhdlToken | undefined): token is VhdlToken {
  return token?.kind === "identifier"
    || token?.kind === "extended-identifier";
}

function isBasicKeyword(token: VhdlToken | undefined, keyword: string): boolean {
  return token?.kind === "identifier"
    && token.text.toLowerCase() === keyword;
}

function nameKey(name: string): string {
  if (name.startsWith("\\") && name.endsWith("\\")) {
    return `extended:${name}`;
  }
  return `basic:${name.toLowerCase()}`;
}

function namesMatch(left: string, right: string): boolean {
  return nameKey(left) === nameKey(right);
}

function scanLineComment(source: string, start: number): number {
  let cursor = start + 2;
  while (
    cursor < source.length
    && source[cursor] !== "\n"
    && source[cursor] !== "\r"
  ) {
    cursor += 1;
  }
  return cursor;
}

function scanStringLiteral(
  source: string,
  start: number,
): { readonly end: number; readonly unterminated: boolean } {
  let cursor = start + 1;
  while (cursor < source.length) {
    const character = source[cursor];
    if (character === "\n" || character === "\r") {
      return { end: cursor, unterminated: true };
    }
    if (character === '"') {
      if (source[cursor + 1] === '"') {
        cursor += 2;
        continue;
      }
      return { end: cursor + 1, unterminated: false };
    }
    cursor += 1;
  }
  return { end: source.length, unterminated: true };
}

function scanExtendedIdentifier(
  source: string,
  start: number,
): { readonly end: number; readonly unterminated: boolean } {
  let cursor = start + 1;
  while (cursor < source.length) {
    const character = source[cursor];
    if (character === "\n" || character === "\r") {
      return { end: cursor, unterminated: true };
    }
    if (character === "\\") {
      return { end: cursor + 1, unterminated: false };
    }
    cursor += 1;
  }
  return { end: source.length, unterminated: true };
}

function scanCharacterLiteral(
  source: string,
  start: number,
): number | undefined {
  if (
    source[start + 1] === "'"
    && source[start + 2] === "'"
    && source[start + 3] === "'"
  ) {
    return start + 4;
  }
  const character = source[start + 1];
  if (
    character !== undefined
    && character !== "\n"
    && character !== "\r"
    && source[start + 2] === "'"
  ) {
    return start + 3;
  }
  return undefined;
}

function isIdentifierStartAt(source: string, offset: number): boolean {
  const codePoint = source.codePointAt(offset);
  if (codePoint === undefined) return false;
  return /[\p{L}\p{Nl}]/u.test(String.fromCodePoint(codePoint));
}

function identifierEnd(source: string, start: number): number {
  let cursor = start;
  while (cursor < source.length) {
    const codePoint = source.codePointAt(cursor);
    if (codePoint === undefined) break;
    const character = String.fromCodePoint(codePoint);
    if (!/[\p{L}\p{Nl}\p{Mn}\p{Mc}\p{Nd}_]/u.test(character)) {
      break;
    }
    cursor += character.length;
  }
  return cursor;
}

function isDecimalDigit(character: string | undefined): boolean {
  return character !== undefined && /[0-9]/u.test(character);
}

function scanNumericLiteral(source: string, start: number): number {
  let cursor = start + 1;
  while (cursor < source.length) {
    const character = source[cursor] ?? "";
    if (/[A-Za-z0-9_#.]/u.test(character)) {
      cursor += 1;
      if (
        (character === "e" || character === "E")
        && (source[cursor] === "+" || source[cursor] === "-")
      ) {
        cursor += 1;
      }
      continue;
    }
    break;
  }
  return cursor;
}

function lexVhdl(
  source: string,
): {
  readonly tokens: readonly VhdlToken[];
  readonly unresolved: readonly DeferredUnresolved[];
} {
  const tokens: VhdlToken[] = [];
  const unresolved: DeferredUnresolved[] = [];
  let cursor = 0;

  const push = (
    kind: TokenKind,
    start: number,
    end: number,
  ): void => {
    tokens.push({
      kind,
      text: source.slice(start, end),
      start,
      end,
    });
  };

  while (cursor < source.length) {
    const character = source[cursor];
    if (character === undefined) break;
    if (/\s/u.test(character)) {
      cursor += 1;
      continue;
    }
    if (source.startsWith("--", cursor)) {
      const end = scanLineComment(source, cursor);
      push("line-comment", cursor, end);
      cursor = end;
      continue;
    }
    if (source.startsWith("/*", cursor)) {
      const close = source.indexOf("*/", cursor + 2);
      const end = close < 0 ? source.length : close + 2;
      push("block-comment", cursor, end);
      if (close < 0) {
        unresolved.push({
          message: "Unterminated VHDL block comment.",
          span: { start: cursor, end },
        });
      }
      cursor = end;
      continue;
    }
    if (character === '"') {
      const scanned = scanStringLiteral(source, cursor);
      push("string", cursor, scanned.end);
      if (scanned.unterminated) {
        unresolved.push({
          message: "Unterminated VHDL string literal.",
          span: { start: cursor, end: scanned.end },
        });
      }
      cursor = scanned.end;
      continue;
    }
    if (character === "\\") {
      const scanned = scanExtendedIdentifier(source, cursor);
      push("extended-identifier", cursor, scanned.end);
      if (scanned.unterminated) {
        unresolved.push({
          message: "Unterminated VHDL extended identifier.",
          span: { start: cursor, end: scanned.end },
        });
      }
      cursor = scanned.end;
      continue;
    }
    if (character === "'") {
      const end = scanCharacterLiteral(source, cursor);
      if (end !== undefined) {
        push("character", cursor, end);
        cursor = end;
        continue;
      }
    }
    if (isIdentifierStartAt(source, cursor)) {
      const end = identifierEnd(source, cursor);
      push("identifier", cursor, end);
      cursor = end;
      continue;
    }
    if (isDecimalDigit(character)) {
      const end = scanNumericLiteral(source, cursor);
      push("numeric", cursor, end);
      cursor = end;
      continue;
    }
    const symbol = MULTI_CHARACTER_SYMBOLS.find((candidate) =>
      source.startsWith(candidate, cursor)
    );
    const end = cursor + (symbol?.length ?? 1);
    push("symbol", cursor, end);
    cursor = end;
  }

  return { tokens, unresolved };
}

class VhdlSourceParser {
  private readonly tokens: readonly VhdlToken[];
  private readonly locator: SourceLocator;
  private readonly unresolved: DeferredUnresolved[];
  private readonly componentNames = new Set<string>();

  public constructor(
    private readonly source: string,
    private readonly filePath: string,
  ) {
    const lexed = lexVhdl(source);
    this.tokens = lexed.tokens.filter((token) => !isComment(token));
    this.locator = new SourceLocator(source);
    this.unresolved = [...lexed.unresolved];
  }

  public parse(): VhdlSourceModel {
    const entities = this.parseEntities();
    const components = this.parseComponentDeclarations();
    for (const component of components) {
      this.componentNames.add(component.key);
      this.unresolved.push({
        message:
          `Component ${component.name} is recorded as unresolved; component bindings are not inferred.`,
        span: this.toOffsetSpan(component.span),
      });
    }
    this.parseConfigurationDeclarations();
    this.parseConfigurationSpecifications();
    const architectures = this.parseArchitectures();
    this.markAmbiguousArchitectures(architectures);

    this.unresolved.sort((left, right) =>
      (left.span?.start ?? Number.POSITIVE_INFINITY)
      - (right.span?.start ?? Number.POSITIVE_INFINITY)
    );

    return {
      filePath: this.filePath,
      entities,
      architectures,
      unresolved: this.unresolved.map((item) => ({
        message: item.message,
        span: item.span ? this.locator.span(item.span) : undefined,
      })),
    };
  }

  private parseEntities(): readonly VhdlSourceEntity[] {
    const entities: VhdlSourceEntity[] = [];
    for (let index = 0; index < this.tokens.length; index += 1) {
      if (
        !isBasicKeyword(this.tokens[index], "entity")
        || !isNameToken(this.tokens[index + 1])
        || !isBasicKeyword(this.tokens[index + 2], "is")
      ) {
        continue;
      }
      const nameToken = this.tokens[index + 1];
      const end = this.findConstructEnd(index, "entity", nameToken.text);
      const terminator = this.terminatorIndex(end);
      const generics: VhdlEntityGeneric[] = [];
      const ports: VhdlEntityPort[] = [];

      for (let cursor = index + 3; cursor < end; cursor += 1) {
        const clauseIsGeneric = isBasicKeyword(
          this.tokens[cursor],
          "generic",
        );
        const clauseIsPort = isBasicKeyword(this.tokens[cursor], "port");
        if ((!clauseIsGeneric && !clauseIsPort)
          || this.tokens[cursor + 1]?.text !== "(") {
          continue;
        }
        const close = this.matchingParenthesis(cursor + 1, end);
        if (close === undefined) {
          this.unresolved.push({
            message:
              `The ${clauseIsGeneric ? "generic" : "port"} clause of entity ${nameToken.text} has no closing parenthesis.`,
            span: {
              start: this.tokens[cursor].start,
              end: this.tokens[end].end,
            },
          });
          break;
        }
        const parsed = this.parseInterfaceDeclarations(
          cursor + 2,
          close,
          clauseIsGeneric ? "generic" : "port",
        );
        if (clauseIsGeneric) generics.push(...parsed.generics);
        else ports.push(...parsed.ports);
        cursor = close;
      }

      entities.push({
        name: nameToken.text,
        span: this.locator.span({
          start: this.tokens[index].start,
          end: this.tokens[terminator].end,
        }),
        ports,
        generics,
      });
      index = terminator;
    }
    return entities;
  }

  private parseInterfaceDeclarations(
    start: number,
    end: number,
    kind: "generic" | "port",
  ): {
    readonly generics: readonly VhdlEntityGeneric[];
    readonly ports: readonly VhdlEntityPort[];
  } {
    const generics: VhdlEntityGeneric[] = [];
    const ports: VhdlEntityPort[] = [];
    let segmentStart = start;
    let depth = 0;

    for (let index = start; index <= end; index += 1) {
      const token = this.tokens[index];
      if (token?.text === "(" || token?.text === "[") {
        depth += 1;
      } else if (token?.text === ")" || token?.text === "]") {
        depth = Math.max(0, depth - 1);
      }
      if (index !== end && (token?.text !== ";" || depth !== 0)) {
        continue;
      }
      const parsed = this.parseInterfaceSegment(
        segmentStart,
        index,
        kind,
      );
      if (parsed) {
        if (kind === "generic") {
          generics.push(...parsed.names.map((name) => ({
            name,
            typeText: parsed.typeText,
            defaultValue: parsed.defaultValue,
            span: parsed.span,
          })));
        } else {
          ports.push(...parsed.names.map((name) => ({
            name,
            direction: parsed.direction,
            typeText: parsed.typeText,
            defaultValue: parsed.defaultValue,
            span: parsed.span,
          })));
        }
      }
      segmentStart = index + 1;
    }
    return { generics, ports };
  }

  private parseInterfaceSegment(
    start: number,
    endExclusive: number,
    kind: "generic" | "port",
  ): ParsedInterface | undefined {
    if (start >= endExclusive) return undefined;
    let colon = -1;
    let depth = 0;
    for (let index = start; index < endExclusive; index += 1) {
      const token = this.tokens[index];
      if (token.text === "(" || token.text === "[") depth += 1;
      else if (token.text === ")" || token.text === "]") {
        depth = Math.max(0, depth - 1);
      } else if (token.text === ":" && depth === 0) {
        colon = index;
        break;
      }
    }
    if (colon < 0) return undefined;

    let nameStart = start;
    if (
      nameStart < colon
      && this.tokens[nameStart]?.kind === "identifier"
      && INTERFACE_OBJECT_CLASSES.has(
        this.tokens[nameStart]?.text.toLowerCase() ?? "",
      )
    ) {
      nameStart += 1;
    }
    const names: string[] = [];
    for (let index = nameStart; index < colon; index += 1) {
      const token = this.tokens[index];
      if (isNameToken(token)) names.push(token.text);
    }
    if (names.length === 0) return undefined;

    let typeStart = colon + 1;
    let direction: VhdlPortDirection = "in";
    if (kind === "port") {
      const modeToken = this.tokens[typeStart];
      const mode = modeToken?.kind === "identifier"
        ? modeToken.text.toLowerCase()
        : "";
      if (PORT_DIRECTIONS.has(mode as VhdlPortDirection)) {
        direction = mode as VhdlPortDirection;
        typeStart += 1;
      }
    }
    if (
      kind === "port"
      && typeStart < endExclusive
      && this.tokens[typeStart]?.kind === "identifier"
      && INTERFACE_OBJECT_CLASSES.has(
        this.tokens[typeStart]?.text.toLowerCase() ?? "",
      )
    ) {
      typeStart += 1;
    }

    const assignment = this.findTopLevelToken(
      colon + 1,
      endExclusive,
      ":=",
    );
    const typeEnd = assignment < 0 ? endExclusive - 1 : assignment - 1;
    const span: VhdlSourceSpan = this.locator.span({
      start: this.tokens[start].start,
      end: this.tokens[endExclusive - 1].end,
    });
    const typeText = typeStart <= typeEnd
      ? this.source.slice(
        this.tokens[typeStart].start,
        this.tokens[typeEnd].end,
      ).trim()
      : "";
    const defaultValue = assignment >= 0
      && assignment + 1 < endExclusive
      ? this.source.slice(
        this.tokens[assignment + 1].start,
        this.tokens[endExclusive - 1].end,
      ).trim()
      : undefined;

    return {
      names,
      direction,
      typeText,
      defaultValue,
      span,
    };
  }

  private parseComponentDeclarations(): readonly DeclaredComponent[] {
    const components: DeclaredComponent[] = [];
    for (let index = 0; index < this.tokens.length; index += 1) {
      if (
        !isBasicKeyword(this.tokens[index], "component")
        || isBasicKeyword(this.tokens[index - 1], "end")
        || !isNameToken(this.tokens[index + 1])
      ) {
        continue;
      }
      const name = this.tokens[index + 1];
      const end = this.findConstructEnd(index, "component", name.text);
      const terminator = this.terminatorIndex(end);
      components.push({
        name: name.text,
        key: nameKey(name.text),
        span: this.locator.span({
          start: this.tokens[index].start,
          end: this.tokens[terminator].end,
        }),
      });
      index = terminator;
    }
    return components;
  }

  private parseConfigurationDeclarations(): void {
    for (let index = 0; index < this.tokens.length; index += 1) {
      if (
        !isBasicKeyword(this.tokens[index], "configuration")
        || isBasicKeyword(this.tokens[index - 1], "end")
        || !isNameToken(this.tokens[index + 1])
      ) {
        continue;
      }
      const name = this.tokens[index + 1];
      const end = this.findConstructEnd(
        index,
        "configuration",
        name.text,
      );
      const terminator = this.terminatorIndex(end);
      this.unresolved.push({
        message:
          `Configuration ${name.text} is recorded as unresolved; bindings are not applied.`,
        span: {
          start: this.tokens[index].start,
          end: this.tokens[terminator].end,
        },
      });
      index = terminator;
    }
  }

  private parseConfigurationSpecifications(): void {
    for (let index = 0; index < this.tokens.length; index += 1) {
      if (!isBasicKeyword(this.tokens[index], "use")
        || !isBasicKeyword(this.tokens[index + 1], "entity")) {
        continue;
      }
      const statementStart = this.statementStart(index);
      let hasFor = false;
      for (let cursor = statementStart; cursor < index; cursor += 1) {
        if (isBasicKeyword(this.tokens[cursor], "for")) {
          hasFor = true;
          break;
        }
      }
      if (!hasFor) continue;
      const statementEnd = this.statementEnd(index);
      this.unresolved.push({
        message:
          "This configuration specification is recorded as unresolved; it does not select an architecture for the static tree.",
        span: {
          start: this.tokens[statementStart].start,
          end: this.tokens[statementEnd].end,
        },
      });
      index = statementEnd;
    }
  }

  private parseArchitectures(): readonly VhdlSourceArchitecture[] {
    const architectures: VhdlSourceArchitecture[] = [];
    for (let index = 0; index < this.tokens.length; index += 1) {
      if (
        !isBasicKeyword(this.tokens[index], "architecture")
        || !isNameToken(this.tokens[index + 1])
      ) {
        continue;
      }
      const name = this.tokens[index + 1];
      let ofIndex = -1;
      let isIndex = -1;
      for (let cursor = index + 2; cursor < this.tokens.length; cursor += 1) {
        if (this.tokens[cursor].text === ";") break;
        if (isBasicKeyword(this.tokens[cursor], "of")) {
          ofIndex = cursor;
        } else if (ofIndex >= 0 && isBasicKeyword(this.tokens[cursor], "is")) {
          isIndex = cursor;
          break;
        }
      }
      if (ofIndex < 0 || isIndex < 0) continue;

      const entityToken = [...this.tokens.slice(ofIndex + 1, isIndex)]
        .reverse()
        .find(isNameToken);
      if (!entityToken) continue;
      const end = this.findConstructEnd(index, "architecture", name.text);
      const terminator = this.terminatorIndex(end);
      const begin = this.findArchitectureBegin(isIndex + 1, end);
      const instances = begin === undefined
        ? []
        : this.parseArchitectureInstances(begin + 1, end);
      architectures.push({
        name: name.text,
        entityName: entityToken.text,
        span: this.locator.span({
          start: this.tokens[index].start,
          end: this.tokens[terminator].end,
        }),
        instances,
      });
      index = terminator;
    }
    return architectures;
  }

  private findArchitectureBegin(start: number, end: number): number | undefined {
    const subprograms: Array<{
      readonly kind: "function" | "procedure";
      readonly name: string;
    }> = [];
    for (let index = start; index < end; index += 1) {
      const token = this.tokens[index];
      if (
        (isBasicKeyword(token, "function")
          || isBasicKeyword(token, "procedure"))
        && !isBasicKeyword(this.tokens[index - 1], "end")
        && isNameToken(this.tokens[index + 1])
      ) {
        if (this.hasSubprogramBodyBeforeSemicolon(index, end)) {
          subprograms.push({
            kind: token.text.toLowerCase() as "function" | "procedure",
            name: this.tokens[index + 1].text,
          });
        }
        continue;
      }
      if (isBasicKeyword(token, "begin")) {
        if (subprograms.length === 0) return index;
        continue;
      }
      if (!isBasicKeyword(token, "end") || subprograms.length === 0) {
        continue;
      }
      const top = subprograms[subprograms.length - 1];
      if (
        isBasicKeyword(this.tokens[index + 1], top.kind)
        || (isNameToken(this.tokens[index + 1])
          && namesMatch(this.tokens[index + 1].text, top.name))
        || this.tokens[index + 1]?.text === ";"
      ) {
        subprograms.pop();
      }
    }
    return undefined;
  }

  private hasSubprogramBodyBeforeSemicolon(
    start: number,
    end: number,
  ): boolean {
    let depth = 0;
    for (let index = start + 2; index < end; index += 1) {
      const token = this.tokens[index];
      if (token.text === "(") depth += 1;
      else if (token.text === ")") depth = Math.max(0, depth - 1);
      else if (depth === 0 && token.text === ";") return false;
      else if (depth === 0 && isBasicKeyword(token, "is")) return true;
    }
    return false;
  }

  private parseArchitectureInstances(
    begin: number,
    end: number,
  ): readonly VhdlSourceInstance[] {
    const generateRegions = this.findGenerateRegions(begin, end);
    const instances: VhdlSourceInstance[] = [];
    let index = begin;

    while (index < end) {
      if (
        isNameToken(this.tokens[index])
        && this.tokens[index + 1]?.text === ":"
        && isBasicKeyword(this.tokens[index + 2], "entity")
      ) {
        const statementEnd = this.statementEnd(index);
        const instance = this.parseExplicitEntityInstance(
          index,
          statementEnd,
          generateRegions,
        );
        if (instance) {
          instances.push(instance);
          index = statementEnd + 1;
          continue;
        }
      }

      if (
        isNameToken(this.tokens[index])
        && this.tokens[index + 1]?.text === ":"
      ) {
        const candidate = this.tokens[index + 2];
        if (
          isNameToken(candidate)
          && STATEMENT_KEYWORDS.has(candidate.text.toLowerCase())
        ) {
          index += 1;
          continue;
        }
        const statementEnd = this.statementEnd(index);
        this.recordUnresolvedInstantiation(index, statementEnd);
        index = statementEnd + 1;
        continue;
      }
      index += 1;
    }
    return instances;
  }

  private parseExplicitEntityInstance(
    labelIndex: number,
    statementEnd: number,
    generateRegions: readonly GenerateRegion[],
  ): VhdlSourceInstance | undefined {
    const firstTypeToken = this.tokens[labelIndex + 3];
    if (!isNameToken(firstTypeToken)) return undefined;

    let library: string | undefined;
    let typeName = firstTypeToken.text;
    let afterType = labelIndex + 4;
    if (
      this.tokens[afterType]?.text === "."
      && isNameToken(this.tokens[afterType + 1])
    ) {
      library = firstTypeToken.text;
      typeName = this.tokens[afterType + 1].text;
      afterType += 2;
    }

    let architecture: string | undefined;
    if (
      this.tokens[afterType]?.text === "("
      && isNameToken(this.tokens[afterType + 1])
      && this.tokens[afterType + 2]?.text === ")"
    ) {
      architecture = this.tokens[afterType + 1].text;
    }

    const conditional = generateRegions.some(
      (region) =>
        region.open < labelIndex && labelIndex <= region.close,
    );
    return {
      name: this.tokens[labelIndex].text,
      typeName,
      library,
      architecture,
      span: this.locator.span({
        start: this.tokens[labelIndex].start,
        end: this.tokens[statementEnd].end,
      }),
      conditional,
    };
  }

  private recordUnresolvedInstantiation(
    labelIndex: number,
    statementEnd: number,
  ): void {
    if (isBasicKeyword(this.tokens[labelIndex + 2], "entity")) return;
    if (isBasicKeyword(this.tokens[labelIndex + 2], "configuration")) {
      this.unresolved.push({
        message:
          `Configuration instantiation ${this.tokens[labelIndex].text} is recorded as unresolved.`,
        span: {
          start: this.tokens[labelIndex].start,
          end: this.tokens[statementEnd].end,
        },
      });
      return;
    }
    const candidate = this.tokens[labelIndex + 2];
    if (
      !isNameToken(candidate)
      || STATEMENT_KEYWORDS.has(candidate.text.toLowerCase())
    ) {
      return;
    }
    const hasMap = this.tokens
      .slice(labelIndex + 3, statementEnd + 1)
      .some((token, offset, tokens) =>
        (isBasicKeyword(token, "generic") || isBasicKeyword(token, "port"))
        && isBasicKeyword(tokens[offset + 1], "map")
      );
    if (!hasMap && !this.componentNames.has(nameKey(candidate.text))) {
      return;
    }
    this.unresolved.push({
      message:
        `Component instantiation ${this.tokens[labelIndex].text} is recorded as unresolved; its configuration binding is not inferred.`,
      span: {
        start: this.tokens[labelIndex].start,
        end: this.tokens[statementEnd].end,
      },
    });
  }

  private findGenerateRegions(
    start: number,
    end: number,
  ): readonly GenerateRegion[] {
    const regions: GenerateRegion[] = [];
    const open: number[] = [];
    for (let index = start; index < end; index += 1) {
      if (
        isBasicKeyword(this.tokens[index], "generate")
        && !isBasicKeyword(this.tokens[index - 1], "end")
      ) {
        open.push(index);
        continue;
      }
      if (!isBasicKeyword(this.tokens[index], "end")) continue;

      const openIndex = open[open.length - 1];
      if (openIndex === undefined) continue;
      const explicitlyGenerate = isBasicKeyword(
        this.tokens[index + 1],
        "generate",
      );
      const namedEnd = this.tokens[index + 1]?.kind !== "identifier"
        ? false
        : this.namesMatchGenerateLabel(openIndex, this.tokens[index + 1].text);
      if (!explicitlyGenerate && !namedEnd) continue;

      open.pop();
      const statementEnd = this.statementEnd(index);
      const regionStart = this.generateStatementStart(openIndex);
      const span = {
        start: this.tokens[regionStart].start,
        end: this.tokens[statementEnd].end,
      };
      regions.push({ open: openIndex, close: statementEnd, span });
      this.unresolved.push({
        message:
          "Generate construct is represented at source level; branches, loops, and elaborated instances are not inferred.",
        span,
      });
      index = statementEnd;
    }

    for (const openIndex of open) {
      const regionStart = this.generateStatementStart(openIndex);
      const last = Math.max(openIndex, end - 1);
      const span = {
        start: this.tokens[regionStart].start,
        end: this.tokens[last].end,
      };
      regions.push({ open: openIndex, close: last, span });
      this.unresolved.push({
        message:
          "Generate construct is represented at source level; branches, loops, and elaborated instances are not inferred.",
        span,
      });
    }
    return regions;
  }

  private generateStatementStart(generateIndex: number): number {
    for (let index = generateIndex - 1; index >= 0; index -= 1) {
      const token = this.tokens[index];
      if (token.text === ";" || isBasicKeyword(token, "begin")) return index + 1;
      if (token.text === ":" && isNameToken(this.tokens[index - 1])) {
        return index - 1;
      }
    }
    return generateIndex;
  }

  private namesMatchGenerateLabel(
    generateIndex: number,
    endLabel: string,
  ): boolean {
    for (let index = generateIndex - 1; index >= 0; index -= 1) {
      const token = this.tokens[index];
      if (token.text === ";") break;
      if (token.text === ":" && isNameToken(this.tokens[index - 1])) {
        return namesMatch(this.tokens[index - 1].text, endLabel);
      }
    }
    return false;
  }

  private markAmbiguousArchitectures(
    architectures: readonly VhdlSourceArchitecture[],
  ): void {
    const byEntity = new Map<string, VhdlSourceArchitecture[]>();
    for (const architecture of architectures) {
      const key = nameKey(architecture.entityName);
      const existing = byEntity.get(key) ?? [];
      existing.push(architecture);
      byEntity.set(key, existing);
    }
    for (const candidates of byEntity.values()) {
      if (candidates.length < 2) continue;
      for (const architecture of candidates.slice(1)) {
        this.unresolved.push({
          message:
            `Entity ${architecture.entityName} has multiple architectures; no final architecture binding is selected.`,
          span: {
            start: architecture.span.start.offset,
            end: architecture.span.end.offset,
          },
        });
      }
    }
  }

  private findConstructEnd(
    start: number,
    keyword: string,
    name: string,
  ): number {
    for (let index = start + 1; index < this.tokens.length; index += 1) {
      if (!isBasicKeyword(this.tokens[index], "end")) continue;
      const afterEnd = this.tokens[index + 1];
      const matchesKeyword = isBasicKeyword(afterEnd, keyword);
      const matchesName = isNameToken(afterEnd)
        && namesMatch(afterEnd.text, name);
      if (!matchesKeyword && !matchesName) continue;
      return this.statementEnd(index);
    }
    for (let index = start + 1; index < this.tokens.length; index += 1) {
      if (
        isBasicKeyword(this.tokens[index], "end")
        && this.tokens[index + 1]?.text === ";"
      ) {
        return index + 1;
      }
    }
    return Math.max(start, this.tokens.length - 1);
  }

  private terminatorIndex(index: number): number {
    const token = this.tokens[index];
    return token?.text === ";" ? index : Math.max(0, index);
  }

  private matchingParenthesis(start: number, end: number): number | undefined {
    let depth = 0;
    for (let index = start; index < end; index += 1) {
      const token = this.tokens[index];
      if (token.text === "(") depth += 1;
      else if (token.text === ")") {
        depth -= 1;
        if (depth === 0) return index;
      }
    }
    return undefined;
  }

  private findTopLevelToken(
    start: number,
    endExclusive: number,
    text: string,
  ): number {
    let depth = 0;
    for (let index = start; index < endExclusive; index += 1) {
      const token = this.tokens[index];
      if (token.text === "(" || token.text === "[") {
        depth += 1;
      } else if (token.text === ")" || token.text === "]") {
        depth = Math.max(0, depth - 1);
      } else if (token.text === text && depth === 0) {
        return index;
      }
    }
    return -1;
  }

  private statementStart(index: number): number {
    for (let cursor = index; cursor >= 0; cursor -= 1) {
      if (this.tokens[cursor].text === ";") return cursor + 1;
    }
    return 0;
  }

  private statementEnd(start: number): number {
    let depth = 0;
    for (let index = start; index < this.tokens.length; index += 1) {
      const token = this.tokens[index];
      if (token.text === "(" || token.text === "[") depth += 1;
      else if (token.text === ")" || token.text === "]") {
        depth = Math.max(0, depth - 1);
      } else if (token.text === ";" && depth === 0) {
        return index;
      }
    }
    return Math.max(0, this.tokens.length - 1);
  }

  private toOffsetSpan(span: VhdlSourceSpan): OffsetSpan {
    return {
      start: span.start.offset,
      end: span.end.offset,
    };
  }
}

/**
 * Parse the declaration and explicit-instantiation structure of one VHDL file.
 *
 * All locations are zero-based UTF-16 offsets and use CRLF, LF, or CR line
 * endings. Default and type expressions are preserved as source text.
 */
export function parseVhdlSource(
  source: string,
  filePath: string,
): VhdlSourceModel {
  if (typeof source !== "string") {
    throw new TypeError("VHDL source must be a string.");
  }
  if (typeof filePath !== "string" || filePath.length === 0) {
    throw new TypeError("The VHDL source file path must be a non-empty string.");
  }
  return new VhdlSourceParser(source, filePath).parse();
}
