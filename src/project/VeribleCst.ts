/**
 * A deliberately static view of Verible's parse tree.
 *
 * This module extracts declarations and source-level relationships. It does
 * not preprocess macros, elaborate generate constructs, or infer widths.
 */

export interface VeribleCstNode {
  readonly tag?: string;
  readonly start?: number;
  readonly end?: number;
  readonly text?: string;
  readonly children?: readonly (VeribleCstNode | null)[];
}

export interface VeribleCstFile {
  readonly tree: VeribleCstNode;
}

export interface VeribleCstExport {
  readonly [filePath: string]: VeribleCstFile;
}

export type VeribleCstJson = string | VeribleCstExport;

export interface CstSourceLocation {
  /** UTF-16 offset, suitable for JavaScript strings and VS Code positions. */
  readonly offset: number;
  /** UTF-8 offset reported by Verible. */
  readonly byteOffset: number;
  /** Zero-based line number. */
  readonly line: number;
  /** Zero-based UTF-16 column. */
  readonly column: number;
}

export interface CstSourceSpan {
  readonly start: CstSourceLocation;
  readonly end: CstSourceLocation;
}

export interface CstPositionedText extends CstSourceSpan {
  readonly text: string;
}

export interface CstDimension extends CstPositionedText {
  /** Exact source expressions inside the dimension brackets, in source order. */
  readonly expressions: readonly CstPositionedText[];
}

export type CstPortDirection = "input" | "output" | "inout" | "ref";

export interface CstPort {
  readonly name: string;
  readonly nameSpan: CstSourceSpan;
  readonly direction?: CstPortDirection;
  readonly directionSpan?: CstSourceSpan;
  readonly netType?: string;
  /** The source text between direction and name, including dimensions. */
  readonly typeText?: string;
  readonly packedDimensions: readonly CstDimension[];
  readonly unpackedDimensions: readonly CstDimension[];
  readonly defaultValue?: CstPositionedText;
  /** Exact port declaration text; for an inherited port, this is just its name. */
  readonly declarationText: string;
  readonly declarationSpan: CstSourceSpan;
  /** True for a following name such as the `b` in `input logic a, b`. */
  readonly inherited: boolean;
}

export type CstParameterKind = "parameter" | "localparam" | "type";

export interface CstParameter {
  readonly name: string;
  readonly nameSpan: CstSourceSpan;
  readonly kind: CstParameterKind;
  readonly typeText?: string;
  readonly packedDimensions: readonly CstDimension[];
  readonly unpackedDimensions: readonly CstDimension[];
  readonly defaultValue?: CstPositionedText;
  readonly declarationText: string;
  readonly declarationSpan: CstSourceSpan;
}

export type CstActualKind = "named" | "positional";

export interface CstParameterBinding {
  readonly kind: CstActualKind;
  readonly position: number;
  readonly name?: string;
  readonly nameSpan?: CstSourceSpan;
  /** Original override expression or type text, without surrounding whitespace. */
  readonly expression: CstPositionedText;
  readonly span: CstSourceSpan;
}

export interface CstPortConnection {
  readonly kind: CstActualKind;
  readonly position: number;
  readonly portName?: string;
  readonly portNameSpan?: CstSourceSpan;
  /** Original connection expression; an empty string represents `.port()`. */
  readonly expression: CstPositionedText;
  readonly span: CstSourceSpan;
}

export type CstUnresolvedCode =
  | "generate"
  | "conditional-generate"
  | "macro-call"
  | "macro-definition"
  | "non-ansi-header-port"
  | "non-ansi-port-list-unresolved"
  | "unresolved-instance-type";

export interface CstUnresolvedItem {
  readonly code: CstUnresolvedCode;
  readonly message: string;
  readonly span?: CstSourceSpan;
}

export type CstInstanceOrigin = "explicit" | "generate";

export interface CstModuleInstance {
  /** Explicit module or interface type, without actual parameter arguments. */
  readonly typeName: string;
  readonly typeSpan: CstSourceSpan;
  readonly typeText: string;
  readonly name: string;
  readonly nameSpan: CstSourceSpan;
  readonly declarationSpan: CstSourceSpan;
  readonly parameterBindings: readonly CstParameterBinding[];
  readonly connections: readonly CstPortConnection[];
  readonly origin: CstInstanceOrigin;
  /**
   * Source-level presence only. `conditional` means this is a generated CST
   * candidate and must not be presented as an elaborated instance.
   */
  readonly elaboration: "explicit" | "conditional";
  readonly unresolved: readonly CstUnresolvedItem[];
}

export interface CstModule {
  readonly kind?: "module" | "interface";
  readonly name: string;
  readonly nameSpan: CstSourceSpan;
  readonly headerSpan: CstSourceSpan;
  readonly declarationSpan: CstSourceSpan;
  readonly parameters: readonly CstParameter[];
  readonly ports: readonly CstPort[];
  readonly instances: readonly CstModuleInstance[];
  readonly unresolved: readonly CstUnresolvedItem[];
}

export interface VeribleCstParseResult {
  readonly filePath: string;
  readonly modules: readonly CstModule[];
  readonly interfaces: readonly CstModule[];
  readonly unresolved: readonly CstUnresolvedItem[];
}

export type VeribleCstErrorCode =
  | "invalid-json"
  | "invalid-export"
  | "invalid-source"
  | "file-not-found"
  | "ambiguous-file"
  | "invalid-tree"
  | "invalid-offset";

export class VeribleCstError extends Error {
  public readonly name = "VeribleCstError";

  public constructor(
    public readonly code: VeribleCstErrorCode,
    message: string,
  ) {
    super(message);
  }
}

interface ByteRange {
  readonly start: number;
  readonly end: number;
}

interface ParsedModule {
  readonly module: CstModule;
  readonly unresolved: readonly CstUnresolvedItem[];
}

const NET_TYPES = new Set([
  "wire",
  "tri",
  "tri0",
  "tri1",
  "wand",
  "wor",
  "uwire",
  "supply0",
  "supply1",
]);

function nodeChildren(node: VeribleCstNode): readonly VeribleCstNode[] {
  return (node.children ?? []).filter(
    (child): child is VeribleCstNode => child !== null,
  );
}

function directChildren(node: VeribleCstNode, tag: string): readonly VeribleCstNode[] {
  return nodeChildren(node).filter((child) => child.tag === tag);
}

function directChild(node: VeribleCstNode, tag: string): VeribleCstNode | undefined {
  return directChildren(node, tag)[0];
}

function findAll(
  root: VeribleCstNode,
  predicate: (node: VeribleCstNode) => boolean,
): CstNodeWithPath[] {
  const result: CstNodeWithPath[] = [];
  const visit = (
    node: VeribleCstNode,
    ancestors: readonly VeribleCstNode[],
  ): void => {
    if (predicate(node)) {
      result.push({ node, ancestors });
    }
    for (const child of nodeChildren(node)) {
      visit(child, [...ancestors, node]);
    }
  };
  visit(root, []);
  return result;
}

interface CstNodeWithPath {
  readonly node: VeribleCstNode;
  readonly ancestors: readonly VeribleCstNode[];
}

function findFirst(
  root: VeribleCstNode,
  predicate: (node: VeribleCstNode) => boolean,
): VeribleCstNode | undefined {
  if (predicate(root)) return root;
  for (const child of nodeChildren(root)) {
    const found = findFirst(child, predicate);
    if (found) return found;
  }
  return undefined;
}

function findFirstTag(root: VeribleCstNode, tag: string): VeribleCstNode | undefined {
  return findFirst(root, (node) => node.tag === tag);
}

function numericRange(root: VeribleCstNode): ByteRange | undefined {
  let start = Number.POSITIVE_INFINITY;
  let end = Number.NEGATIVE_INFINITY;
  const visit = (node: VeribleCstNode): void => {
    if (isByteOffset(node.start) && isByteOffset(node.end)) {
      start = Math.min(start, node.start);
      end = Math.max(end, node.end);
    }
    for (const child of nodeChildren(node)) visit(child);
  };
  visit(root);
  return Number.isFinite(start) && end >= start ? { start, end } : undefined;
}

function isByteOffset(value: unknown): value is number {
  return typeof value === "number"
    && Number.isSafeInteger(value)
    && value >= 0;
}

function collectRequestedByteOffsets(root: VeribleCstNode): ReadonlySet<number> {
  const offsets = new Set<number>([0]);
  const visit = (node: VeribleCstNode): void => {
    if (isByteOffset(node.start)) offsets.add(node.start);
    if (isByteOffset(node.end)) offsets.add(node.end);
    for (const child of nodeChildren(node)) visit(child);
  };
  visit(root);
  return offsets;
}

class SourceLocator {
  private readonly sourceByteOffsets: Uint32Array;
  private readonly lineStarts: readonly number[] = [];

  public constructor(
    private readonly source: string,
    root: VeribleCstNode,
  ) {
    const requested = collectRequestedByteOffsets(root);
    const byteOffsets = new Uint32Array(source.length + 1);
    let byteOffset = 0;
    let utf16Index = 0;
    for (const character of source) {
      byteOffset += Buffer.byteLength(character, "utf8");
      utf16Index += character.length;
      byteOffsets[utf16Index] = byteOffset;
    }
    this.sourceByteOffsets = byteOffsets;

    for (const requestedOffset of requested) {
      if (requestedOffset > byteOffset) {
        throw new VeribleCstError(
          "invalid-offset",
          `Verible CST offset ${String(requestedOffset)} exceeds the ${String(byteOffset)}-byte source.`,
        );
      }
      if (this.utf16OffsetForByte(requestedOffset) === undefined) {
        throw new VeribleCstError(
          "invalid-offset",
          `Verible CST offset ${String(requestedOffset)} is not a UTF-8 code-point boundary.`,
        );
      }
    }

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

  public location(byteOffset: number): CstSourceLocation {
    const utf16Offset = this.utf16OffsetForByte(byteOffset);
    if (utf16Offset === undefined) {
      throw new VeribleCstError(
        "invalid-offset",
        `Verible CST offset ${String(byteOffset)} is not a valid token boundary.`,
      );
    }
    let low = 0;
    let high = this.lineStarts.length;
    while (low + 1 < high) {
      const middle = Math.floor((low + high) / 2);
      if (this.lineStarts[middle] <= utf16Offset) {
        low = middle;
      } else {
        high = middle;
      }
    }
    return {
      offset: utf16Offset,
      byteOffset,
      line: low,
      column: utf16Offset - this.lineStarts[low],
    };
  }

  private utf16OffsetForByte(byteOffset: number): number | undefined {
    let low = 0;
    let high = this.sourceByteOffsets.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (this.sourceByteOffsets[middle] < byteOffset) {
        low = middle + 1;
      } else {
        high = middle;
      }
    }
    return low < this.sourceByteOffsets.length
      && this.sourceByteOffsets[low] === byteOffset
      ? low
      : undefined;
  }

  public span(range: ByteRange): CstSourceSpan {
    return {
      start: this.location(range.start),
      end: this.location(range.end),
    };
  }

  public spanOf(node: VeribleCstNode): CstSourceSpan | undefined {
    const range = numericRange(node);
    return range ? this.span(range) : undefined;
  }

  public text(range: ByteRange): string {
    const start = this.location(range.start).offset;
    const end = this.location(range.end).offset;
    return this.source.slice(start, end);
  }

  public positionedText(range: ByteRange): CstPositionedText {
    const startOffset = this.location(range.start).offset;
    const endOffset = this.location(range.end).offset;
    const raw = this.source.slice(startOffset, endOffset);
    const leading = raw.length - raw.trimStart().length;
    const trailing = raw.length - raw.trimEnd().length;
    const trimmedStart = raw.slice(0, leading);
    const trimmedEnd = raw.slice(raw.length - trailing);
    const startByte = range.start + Buffer.byteLength(trimmedStart, "utf8");
    const endByte = range.end - Buffer.byteLength(trimmedEnd, "utf8");
    return {
      ...this.span({ start: startByte, end: endByte }),
      text: raw.slice(leading, raw.length - trailing),
    };
  }

  public positionedNode(node: VeribleCstNode): CstPositionedText | undefined {
    const range = numericRange(node);
    return range ? this.positionedText(range) : undefined;
  }

  public identifierText(node: VeribleCstNode): string {
    const range = numericRange(node);
    if (!range) return node.text ?? "";
    const raw = this.text(range);
    if (node.tag !== "EscapedIdentifier") return raw;
    // Verible excludes the grammar-required whitespace from the token span.
    const terminator = this.source[this.location(range.end).offset];
    return terminator && /\s/u.test(terminator) ? `${raw} ` : raw;
  }
}

function requireSpan(
  locator: SourceLocator,
  node: VeribleCstNode,
  description: string,
): CstSourceSpan {
  const span = locator.spanOf(node);
  if (!span) {
    throw new VeribleCstError(
      "invalid-tree",
      `Verible CST ${description} has no source tokens.`,
    );
  }
  return span;
}

function isIdentifierNode(node: VeribleCstNode): boolean {
  return node.tag === "SymbolIdentifier" || node.tag === "EscapedIdentifier";
}

function firstIdentifier(node: VeribleCstNode): VeribleCstNode | undefined {
  return findFirst(node, isIdentifierNode);
}

function directIdentifier(node: VeribleCstNode): VeribleCstNode | undefined {
  return nodeChildren(node).find(isIdentifierNode);
}

function portSymbol(node: VeribleCstNode): VeribleCstNode | undefined {
  const identifier = directChild(node, "kUnqualifiedId");
  if (identifier) return firstIdentifier(identifier);
  const reference = directChild(node, "kPortReference");
  return reference ? firstIdentifier(reference) : undefined;
}

function identifierName(
  locator: SourceLocator,
  identifier: VeribleCstNode,
  description: string,
): string {
  const name = locator.identifierText(identifier);
  if (!name) {
    throw new VeribleCstError(
      "invalid-tree",
      `Verible CST ${description} has no identifier text.`,
    );
  }
  return name;
}

function symbolSpan(
  locator: SourceLocator,
  symbol: VeribleCstNode,
  description: string,
): CstSourceSpan {
  return requireSpan(locator, symbol, description);
}

function dimensions(
  locator: SourceLocator,
  root: VeribleCstNode | undefined,
): readonly CstDimension[] {
  if (!root) return [];
  return findAll(
    root,
    (node) => node.tag === "kDeclarationDimensions",
  ).map(({ node }) => {
    const text = locator.positionedNode(node);
    if (!text) {
      throw new VeribleCstError(
        "invalid-tree",
        "A CST declaration dimension has no source tokens.",
      );
    }
    return {
      ...text,
      expressions: findAll(
        node,
        (candidate) => candidate.tag === "kExpression",
      )
        .map(({ node: expression }) => locator.positionedNode(expression))
        .filter(
          (expression): expression is CstPositionedText =>
            expression !== undefined,
        ),
    };
  });
}

function directDimensions(
  locator: SourceLocator,
  node: VeribleCstNode | undefined,
): readonly CstDimension[] {
  if (!node) return [];
  return dimensions(locator, node);
}

function parameterKind(node: VeribleCstNode): CstParameterKind {
  if (directChild(node, "localparam")) return "localparam";
  const parameterType = directChild(node, "kParamType");
  if (parameterType && directChild(parameterType, "type")) return "type";
  return "parameter";
}

function textBeforeSymbol(
  locator: SourceLocator,
  node: VeribleCstNode,
  symbol: VeribleCstNode,
): string | undefined {
  const range = numericRange(node);
  if (!range || !isByteOffset(symbol.start)) return undefined;
  if (symbol.start <= range.start) return undefined;
  const text = locator.text({ start: range.start, end: symbol.start }).trim();
  return text || undefined;
}

function parameterSymbol(
  parameterType: VeribleCstNode,
): VeribleCstNode | undefined {
  const identifier = directChild(parameterType, "kUnqualifiedId");
  return directIdentifier(parameterType)
    ?? (identifier ? firstIdentifier(identifier) : undefined);
}

function parseParameters(
  locator: SourceLocator,
  header: VeribleCstNode,
): readonly CstParameter[] {
  const parameterList = findFirstTag(header, "kFormalParameterList");
  if (!parameterList) return [];
  const result: CstParameter[] = [];
  for (const node of nodeChildren(parameterList)) {
    if (node.tag !== "kParamDeclaration") continue;
    const parameterType = directChild(node, "kParamType");
    const symbol = parameterType ? parameterSymbol(parameterType) : undefined;
    if (!symbol) continue;
    const name = identifierName(locator, symbol, "parameter");
    const packedRoot = parameterType
      ? directChild(parameterType, "kPackedDimensions")
      : undefined;
    const unpackedRoot = parameterType
      ? directChild(parameterType, "kUnpackedDimensions")
      : undefined;
    const ownTypeText = parameterType
      ? textBeforeSymbol(locator, parameterType, symbol)
      : undefined;
    const packedDimensions = directDimensions(locator, packedRoot);
    const unpackedDimensions = directDimensions(locator, unpackedRoot);
    const hasExplicitKeyword = nodeChildren(node).some(
      (child) =>
        child.tag === "parameter"
        || child.tag === "localparam",
    );
    const previous = result.at(-1);
    const inheritsType = !hasExplicitKeyword
      && ownTypeText === undefined
      && packedDimensions.length === 0
      && unpackedDimensions.length === 0
      && previous !== undefined;
    const defaultExpression = findFirst(
      directChild(node, "kTrailingAssign") ?? node,
      (candidate) => candidate.tag === "kExpression",
    );
    const declarationText = locator.positionedNode(node);
    if (!declarationText) {
      throw new VeribleCstError(
        "invalid-tree",
        `Parameter ${name} has no source tokens.`,
      );
    }
    result.push({
      name,
      nameSpan: symbolSpan(locator, symbol, `parameter ${name}`),
      kind: inheritsType ? previous.kind : parameterKind(node),
      typeText: inheritsType ? previous.typeText : ownTypeText,
      packedDimensions: inheritsType
        ? previous.packedDimensions
        : packedDimensions,
      unpackedDimensions: inheritsType
        ? previous.unpackedDimensions
        : unpackedDimensions,
      defaultValue: defaultExpression
        ? locator.positionedNode(defaultExpression)
        : undefined,
      declarationText: declarationText.text,
      declarationSpan: declarationText,
    });
  }
  return result;
}

function portDirection(tag: string | undefined): CstPortDirection | undefined {
  return tag === "input"
    || tag === "output"
    || tag === "inout"
    || tag === "ref"
    ? tag
    : undefined;
}

interface PortFields {
  readonly direction?: CstPortDirection;
  readonly directionSpan?: CstSourceSpan;
  readonly netType?: string;
  readonly typeText?: string;
  readonly packedDimensions: readonly CstDimension[];
  readonly unpackedDimensions: readonly CstDimension[];
  readonly defaultValue?: CstPositionedText;
}

function parsePortFields(
  locator: SourceLocator,
  node: VeribleCstNode,
  symbol: VeribleCstNode,
): PortFields {
  const directionNode = nodeChildren(node).find(
    (child) =>
      child.tag === "input"
      || child.tag === "output"
      || child.tag === "inout"
      || child.tag === "ref",
  );
  const direction = portDirection(directionNode?.tag);
  const dataType = directChild(node, "kDataType");
  const netNode = nodeChildren(node).find(
    (child) => typeof child.tag === "string" && NET_TYPES.has(child.tag),
  );
  const typeBoundary = directionNode && isByteOffset(directionNode.end)
    ? directionNode.end
    : numericRange(node)?.start;
  let typeText: string | undefined;
  if (typeBoundary !== undefined && isByteOffset(symbol.start) && symbol.start > typeBoundary) {
    typeText = locator.text({ start: typeBoundary, end: symbol.start }).trim()
      || undefined;
  }
  const defaultExpression = findFirst(
    directChild(node, "kTrailingAssign") ?? node,
    (candidate) => candidate.tag === "kExpression",
  );
  return {
    direction,
    directionSpan: directionNode
      ? locator.spanOf(directionNode)
      : undefined,
    netType: netNode?.tag,
    typeText,
    packedDimensions: directDimensions(
      locator,
      dataType ? directChild(dataType, "kPackedDimensions") : undefined,
    ),
    unpackedDimensions: directDimensions(
      locator,
      directChild(node, "kUnpackedDimensions"),
    ),
    defaultValue: defaultExpression
      ? locator.positionedNode(defaultExpression)
      : undefined,
  };
}

function clonePortFields(fields: PortFields): PortFields {
  return {
    ...fields,
    packedDimensions: [...fields.packedDimensions],
    unpackedDimensions: [...fields.unpackedDimensions],
  };
}

function parsePorts(
  locator: SourceLocator,
  header: VeribleCstNode,
): readonly CstPort[] {
  const list = findFirstTag(header, "kPortDeclarationList");
  if (!list) return [];
  const ports: CstPort[] = [];
  let inheritedFields: PortFields | undefined;
  for (const node of nodeChildren(list)) {
    if (node.tag !== "kPortDeclaration" && node.tag !== "kPort") continue;
    const symbol = portSymbol(node);
    if (!symbol) continue;
    const name = identifierName(locator, symbol, "port");
    const ownFields = node.tag === "kPortDeclaration"
      ? parsePortFields(locator, node, symbol)
      : undefined;
    if (ownFields) {
      inheritedFields = ownFields;
    }
    const fields = ownFields
      ?? (inheritedFields ? clonePortFields(inheritedFields) : undefined);
    const declaration = locator.positionedNode(node);
    if (!declaration) {
      throw new VeribleCstError(
        "invalid-tree",
        `Port ${name} has no source tokens.`,
      );
    }
    ports.push({
      name,
      nameSpan: symbolSpan(locator, symbol, `port ${name}`),
      direction: fields?.direction,
      directionSpan: fields?.directionSpan,
      netType: fields?.netType,
      typeText: fields?.typeText,
      packedDimensions: fields?.packedDimensions ?? [],
      unpackedDimensions: fields?.unpackedDimensions ?? [],
      defaultValue: fields?.defaultValue,
      declarationText: declaration.text,
      declarationSpan: declaration,
      inherited: node.tag === "kPort",
    });
  }
  return ports;
}

function parenthesizedText(
  locator: SourceLocator,
  node: VeribleCstNode,
): CstPositionedText | undefined {
  const paren = directChild(node, "kParenGroup")
    ?? findFirstTag(node, "kParenGroup");
  if (!paren) return undefined;
  const children = nodeChildren(paren);
  const open = children.find((child) => child.tag === "(");
  const close = [...children].reverse().find((child) => child.tag === ")");
  if (!open || !close) return undefined;
  if (!isByteOffset(open.end) || !isByteOffset(close.start)) return undefined;
  return locator.positionedText({ start: open.end, end: close.start });
}

function actualFromNode(
  locator: SourceLocator,
  node: VeribleCstNode,
): CstPositionedText | undefined {
  const expression = findFirstTag(node, "kExpression");
  return expression
    ? locator.positionedNode(expression)
    : locator.positionedNode(node);
}

function parsePositionalActuals(
  locator: SourceLocator,
  list: VeribleCstNode,
): readonly CstPositionedText[] {
  const result: CstPositionedText[] = [];
  for (const child of nodeChildren(list)) {
    if (child.tag === ",") continue;
    const actual = actualFromNode(locator, child);
    if (actual) result.push(actual);
  }
  return result;
}

function parameterBindings(
  locator: SourceLocator,
  typeNode: VeribleCstNode,
): readonly CstParameterBinding[] {
  const actualList = findFirstTag(typeNode, "kActualParameterList");
  if (!actualList) return [];
  const namedList = findFirstTag(actualList, "kActualParameterByNameList");
  if (namedList) {
    const result: CstParameterBinding[] = [];
    for (const node of nodeChildren(namedList)) {
      if (node.tag !== "kParamByName") continue;
      const symbol = directIdentifier(node);
      const expression = parenthesizedText(locator, node);
      if (!symbol || !expression) continue;
      const name = identifierName(locator, symbol, "parameter override");
      const span = locator.spanOf(node);
      if (!span) continue;
      result.push({
        kind: "named",
        position: result.length,
        name,
        nameSpan: symbolSpan(locator, symbol, `parameter override ${name}`),
        expression,
        span,
      });
    }
    return result;
  }

  const positionalList = findFirstTag(actualList, "kActualParameterPositionalList");
  if (!positionalList) return [];
  return parsePositionalActuals(locator, positionalList).map(
    (expression, position) => ({
      kind: "positional",
      position,
      expression,
      span: expression,
    }),
  );
}

function portConnections(
  locator: SourceLocator,
  instance: VeribleCstNode,
): readonly CstPortConnection[] {
  const actualList = findFirstTag(instance, "kPortActualList");
  if (!actualList) return [];
  const result: CstPortConnection[] = [];
  for (const node of nodeChildren(actualList)) {
    if (node.tag === ",") continue;
    const span = locator.spanOf(node);
    if (!span) continue;
    if (node.tag === "kActualNamedPort") {
      const symbol = directIdentifier(node);
      const expression = parenthesizedText(locator, node);
      if (!symbol || !expression) continue;
      const portName = identifierName(locator, symbol, "port connection");
      result.push({
        kind: "named",
        position: result.length,
        portName,
        portNameSpan: symbolSpan(
          locator,
          symbol,
          `port connection ${portName}`,
        ),
        expression,
        span,
      });
      continue;
    }
    if (node.tag === "kActualPositionalPort") {
      const expression = actualFromNode(locator, node);
      if (!expression) continue;
      result.push({
        kind: "positional",
        position: result.length,
        expression,
        span,
      });
    }
  }
  return result;
}

function qualifiedTypeName(
  locator: SourceLocator,
  typeNode: VeribleCstNode,
  dataType: VeribleCstNode,
): string | undefined {
  const actualParameterList = findFirstTag(typeNode, "kActualParameterList");
  const actualRange = actualParameterList
    ? numericRange(actualParameterList)
    : undefined;
  const symbols = findAll(
    dataType,
    isIdentifierNode,
  ).filter(({ node }) => {
    if (!isByteOffset(node.start) || !actualRange) {
      return true;
    }
    return node.start < actualRange.start || node.start >= actualRange.end;
  });
  if (symbols.length === 0) return undefined;
  return symbols
    .map(({ node }) => identifierName(locator, node, "instance type"))
    .join("::");
}

function typeText(
  locator: SourceLocator,
  typeNode: VeribleCstNode,
  dataType: VeribleCstNode,
): string {
  const range = numericRange(dataType);
  if (!range) return "";
  const parameterList = findFirstTag(typeNode, "kActualParameterList");
  const parameterRange = parameterList
    ? numericRange(parameterList)
    : undefined;
  const end = parameterRange
    && parameterRange.start >= range.start
    && parameterRange.start <= range.end
    ? parameterRange.start
    : range.end;
  return locator.text({ start: range.start, end }).trim();
}

function instanceUnresolved(
  code: "generate" | "conditional-generate",
  span: CstSourceSpan,
): readonly CstUnresolvedItem[] {
  return [{
    code,
    message: code === "conditional-generate"
      ? "This instance is a static candidate in a conditional generate construct; its elaborated presence is unknown."
      : "This instance is inside a generate region; its hierarchical elaboration is not inferred.",
    span,
  }];
}

function parseInstances(
  locator: SourceLocator,
  moduleItemList: VeribleCstNode,
): readonly CstModuleInstance[] {
  const instances: CstModuleInstance[] = [];
  const visit = (
    node: VeribleCstNode,
    ancestors: readonly VeribleCstNode[],
  ): void => {
    if (node.tag === "kInstantiationBase") {
      const typeNode = directChild(node, "kInstantiationType");
      const dataType = typeNode ? findFirstTag(typeNode, "kDataType") : undefined;
      const typeName = typeNode && dataType
        ? qualifiedTypeName(locator, typeNode, dataType)
        : undefined;
      const hasConditionalGenerate = ancestors.some(
        (ancestor) => ancestor.tag === "kConditionalGenerateConstruct",
      );
      const hasGenerate = hasConditionalGenerate || ancestors.some(
        (ancestor) =>
          ancestor.tag === "kGenerateRegion"
          || ancestor.tag === "kGenerateItemList",
      );
      const gates = findAll(
        node,
        (candidate) => candidate.tag === "kGateInstance",
      );
      for (const { node: gate } of gates) {
        const symbol = directIdentifier(gate);
        if (!symbol) continue;
        const instanceName = identifierName(locator, symbol, "instance");
        const declarationRange = numericRange(node);
        const gateRange = numericRange(gate);
        if (!declarationRange || !gateRange) continue;
        const declarationSpan = locator.span(
          { start: declarationRange.start, end: gateRange.end },
        );
        const typeSpan = dataType
          ? requireSpan(locator, dataType, `instance type for ${instanceName}`)
          : symbolSpan(locator, symbol, `instance ${instanceName}`);
        const unresolved: CstUnresolvedItem[] = typeName
          ? []
          : [{
            code: "unresolved-instance-type" as const,
            message: `The explicit type of instance ${instanceName} could not be read from the CST.`,
            span: typeSpan,
          }];
        if (hasGenerate) {
          unresolved.push(...instanceUnresolved(
            hasConditionalGenerate ? "conditional-generate" : "generate",
            declarationSpan,
          ));
        }
        instances.push({
          typeName: typeName ?? "",
          typeSpan,
          typeText: typeNode && dataType
            ? typeText(locator, typeNode, dataType)
            : "",
          name: instanceName,
          nameSpan: symbolSpan(locator, symbol, `instance ${instanceName}`),
          declarationSpan,
          parameterBindings: typeNode
            ? parameterBindings(locator, typeNode)
            : [],
          connections: portConnections(locator, gate),
          origin: hasGenerate ? "generate" : "explicit",
          elaboration: hasGenerate ? "conditional" : "explicit",
          unresolved,
        });
      }
      return;
    }
    for (const child of nodeChildren(node)) {
      visit(child, [...ancestors, node]);
    }
  };
  visit(moduleItemList, []);
  return instances;
}

function unresolvedForGenerate(
  locator: SourceLocator,
  root: VeribleCstNode,
): readonly CstUnresolvedItem[] {
  const result: CstUnresolvedItem[] = [];
  for (const { node } of findAll(
    root,
    (candidate) => candidate.tag === "kGenerateRegion",
  )) {
    const span = locator.spanOf(node);
    if (!span) continue;
    result.push({
      code: "generate",
      message: "Generate regions are represented as source-level CST candidates; conditions and hierarchy are not elaborated.",
      span,
    });
  }
  for (const { node, ancestors } of findAll(
    root,
    (candidate) => candidate.tag === "kConditionalGenerateConstruct",
  )) {
    if (ancestors.some((ancestor) => ancestor.tag === "kGenerateRegion")) {
      continue;
    }
    const span = locator.spanOf(node);
    if (!span) continue;
    result.push({
      code: "conditional-generate",
      message: "This conditional generate construct is represented as a static CST candidate; its elaborated branch is unknown.",
      span,
    });
  }
  return result;
}

function unresolvedForMacros(
  locator: SourceLocator,
  root: VeribleCstNode,
  documentLevelOnly = false,
): readonly CstUnresolvedItem[] {
  const result: CstUnresolvedItem[] = [];
  for (const { node, ancestors } of findAll(
    root,
    (candidate) =>
      candidate.tag === "kMacroCall"
      || candidate.tag === "MacroIdentifier"
      || candidate.tag === "kPreprocessorDefine",
  )) {
    if (
      documentLevelOnly
      && ancestors.some((ancestor) => ancestor.tag === "kModuleDeclaration")
    ) {
      continue;
    }
    if (
      node.tag === "MacroIdentifier"
      && ancestors.some((ancestor) => ancestor.tag === "kMacroCall")
    ) {
      continue;
    }
    const span = locator.spanOf(node);
    if (!span) continue;
    if (node.tag === "kMacroCall" || node.tag === "MacroIdentifier") {
      result.push({
        code: "macro-call",
        message: "The macro call is preserved as unresolved; its expanded declarations and instances are not inferred.",
        span,
      });
    } else {
      result.push({
        code: "macro-definition",
        message: "The macro definition is preserved as unresolved; this parser does not preprocess it.",
        span,
      });
    }
  }
  return result;
}

function unresolvedForPortList(
  locator: SourceLocator,
  header: VeribleCstNode,
): readonly CstUnresolvedItem[] {
  const list = findFirstTag(header, "kPortDeclarationList");
  if (!list) return [];
  const result: CstUnresolvedItem[] = [];
  for (const node of directChildren(list, "kPort").concat(
    directChildren(list, "kPortDeclaration"),
  )) {
    if (findFirstTag(node, "MacroIdentifier")) continue;
    const explicitExpression = node.tag === "kPort"
      && directChild(node, ".") !== undefined;
    if (!explicitExpression && portSymbol(node)) continue;
    const span = locator.spanOf(node);
    if (!span) continue;
    result.push({
      code: "non-ansi-port-list-unresolved",
      message: explicitExpression
        ? "A port-list expression in the non-ANSI module header is preserved as unresolved; its formal interface cannot be inferred without elaborating the body declarations."
        : "An incomplete or unsupported item in the module header port list is preserved as unresolved.",
      span,
    });
  }
  return result;
}

function unresolvedForIncompletePorts(
  module: CstModule,
): readonly CstUnresolvedItem[] {
  return module.ports
    .filter((port) => port.direction === undefined)
    .map((port) => ({
      code: "non-ansi-header-port" as const,
      message: `Port ${port.name} has no direction in the module header; non-ANSI body declarations are not used to infer it.`,
      span: port.nameSpan,
    }));
}

function parseModule(
  locator: SourceLocator,
  declaration: VeribleCstNode,
  kind: "module" | "interface" = "module",
): ParsedModule | undefined {
  const header = directChild(declaration, "kModuleHeader");
  if (!header) return undefined;
  const nameNode = directIdentifier(header);
  if (!nameNode) return undefined;
  const moduleName = identifierName(locator, nameNode, "module");
  const itemList = directChild(declaration, "kModuleItemList");
  const instances = itemList ? parseInstances(locator, itemList) : [];
  const allUnresolved = [
    ...(itemList ? unresolvedForGenerate(locator, itemList) : []),
    ...unresolvedForMacros(locator, declaration),
    ...unresolvedForPortList(locator, header),
  ];
  const module: CstModule = {
    kind,
    name: moduleName,
    nameSpan: symbolSpan(locator, nameNode, `${kind} ${moduleName}`),
    headerSpan: requireSpan(locator, header, `header for ${kind} ${moduleName}`),
    declarationSpan: requireSpan(
      locator,
      declaration,
      `declaration of ${kind} ${moduleName}`,
    ),
    parameters: parseParameters(locator, header),
    ports: parsePorts(locator, header),
    instances,
    unresolved: allUnresolved,
  };
  const incompletePorts = unresolvedForIncompletePorts(module);
  if (incompletePorts.length === 0) return { module, unresolved: allUnresolved };
  const completeUnresolved = [...allUnresolved, ...incompletePorts];
  return {
    module: { ...module, unresolved: completeUnresolved },
    unresolved: completeUnresolved,
  };
}

function normalizePath(filePath: string): string {
  const normalized = filePath
    .replace(/\\/g, "/")
    .replace(/\/+/g, "/")
    .replace(/^\.\//, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function resolveTree(
  input: VeribleCstJson,
  filePath: string,
): VeribleCstNode {
  let parsed: unknown;
  if (typeof input === "string") {
    try {
      parsed = JSON.parse(input);
    } catch (error) {
      const detail = error instanceof Error ? `: ${error.message}` : "";
      throw new VeribleCstError(
        "invalid-json",
        `Verible CST JSON is invalid${detail}`,
      );
    }
  } else {
    parsed = input;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new VeribleCstError(
      "invalid-export",
      "Verible CST JSON must be an object keyed by source file.",
    );
  }

  const entries = Object.entries(parsed as Record<string, unknown>);
  const wanted = normalizePath(filePath);
  const matches = entries.filter(([key]) => normalizePath(key) === wanted);
  if (matches.length === 0) {
    throw new VeribleCstError(
      "file-not-found",
      `Verible CST JSON has no entry for ${JSON.stringify(filePath)}.`,
    );
  }
  if (matches.length > 1) {
    throw new VeribleCstError(
      "ambiguous-file",
      `Verible CST JSON has multiple entries matching ${JSON.stringify(filePath)}.`,
    );
  }
  const entry = matches[0][1];
  if (!entry || typeof entry !== "object" || !("tree" in entry)) {
    throw new VeribleCstError(
      "invalid-export",
      "The selected Verible CST entry does not contain a tree.",
    );
  }
  const tree = (entry as { readonly tree?: unknown }).tree;
  if (!tree || typeof tree !== "object" || Array.isArray(tree)) {
    throw new VeribleCstError(
      "invalid-tree",
      "The selected Verible CST tree is not an object.",
    );
  }
  return tree as VeribleCstNode;
}

/**
 * Parse real output from:
 *
 * verible-verilog-syntax --export_json --printtree <file>
 *
 * The source must be the exact original text supplied to Verible. Positions
 * expose both Verible's UTF-8 offsets and JavaScript UTF-16 offsets.
 */
export function parseVeribleCst(
  json: VeribleCstJson,
  source: string,
  filePath: string,
): VeribleCstParseResult {
  if (typeof source !== "string") {
    throw new VeribleCstError(
      "invalid-source",
      "The original Verilog source must be a string.",
    );
  }
  if (typeof filePath !== "string" || filePath.length === 0) {
    throw new VeribleCstError(
      "invalid-source",
      "The source file path must be a non-empty string.",
    );
  }
  const tree = resolveTree(json, filePath);
  if (tree.tag !== "kDescriptionList") {
    throw new VeribleCstError(
      "invalid-tree",
      `Expected a kDescriptionList root, received ${JSON.stringify(tree.tag)}.`,
    );
  }
  const locator = new SourceLocator(source, tree);
  const modules: CstModule[] = [];
  const interfaces: CstModule[] = [];
  const unresolved: CstUnresolvedItem[] = [
    ...unresolvedForMacros(locator, tree, true),
  ];

  for (const { node } of findAll(
    tree,
    (candidate) =>
      candidate.tag === "kModuleDeclaration" || candidate.tag === "kInterfaceDeclaration",
  )) {
    const kind = node.tag === "kInterfaceDeclaration" ? "interface" : "module";
    const parsed = parseModule(locator, node, kind);
    if (!parsed) continue;
    (kind === "interface" ? interfaces : modules).push(parsed.module);
    unresolved.push(...parsed.unresolved);
  }

  return {
    filePath,
    modules,
    interfaces,
    unresolved,
  };
}
