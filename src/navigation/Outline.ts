import type { NavigationSource, SourceSymbol } from "./SourceModel";

/** Host-neutral outline kinds; the VS Code layer maps these to SymbolKind. */
export type OutlineKind =
  | "module"
  | "class"
  | "namespace"
  | "interface"
  | "field"
  | "constant"
  | "variable"
  | "type"
  | "function"
  | "method"
  | "enumMember"
  | "object";

export interface OutlineSymbol {
  readonly name: string;
  readonly detail?: string;
  readonly kind: OutlineKind;
  /** Declaration range in UTF-16 offsets, including the closing terminator. */
  readonly start: number;
  readonly end: number;
  /** Identifier range used for selection and reveal. */
  readonly selectionStart: number;
  readonly selectionEnd: number;
  readonly children: readonly OutlineSymbol[];
}

const OUTLINE_KINDS: Readonly<Record<string, OutlineKind>> = {
  entity: "module",
  architecture: "class",
  package: "namespace",
  packageBody: "namespace",
  component: "interface",
  port: "field",
  parameter: "constant",
  signal: "variable",
  variable: "variable",
  constant: "constant",
  type: "type",
  subtype: "type",
  function: "function",
  procedure: "method",
  process: "method",
  field: "field",
  enumMember: "enumMember",
  instance: "object",
};

const OUTLINE_ORDER: Readonly<Record<string, number>> = {
  package: 0,
  packageBody: 1,
  entity: 2,
  architecture: 3,
  component: 4,
  port: 5,
  parameter: 6,
  signal: 7,
  constant: 8,
  variable: 9,
  type: 10,
  subtype: 11,
  function: 12,
  procedure: 13,
  process: 14,
  field: 15,
  enumMember: 16,
  instance: 17,
};

interface OutlineNode extends OutlineSymbol {
  readonly symbol: SourceSymbol;
  children: OutlineSymbol[];
}

/**
 * Build a nested outline from the static source index. Ranges are declaration
 * spans and scopes are attached through their owning declaration's bodyScope;
 * no elaboration or language-server information is used.
 */
export function buildOutlineSymbols(source: NavigationSource): readonly OutlineSymbol[] {
  const nodes = new Map<number, OutlineNode>();
  for (const symbol of source.symbols) {
    const kind = OUTLINE_KINDS[symbol.kind];
    if (kind === undefined) continue;
    const start = clampOffset(source.text, symbol.declarationStart);
    const end = Math.max(start, clampOffset(source.text, symbol.declarationEnd));
    if (symbol.start < start || symbol.end > end || symbol.end <= symbol.start) continue;
    nodes.set(symbol.start, {
      symbol,
      name: symbol.name,
      ...(symbol.typeName === undefined ? {} : { detail: symbol.typeName }),
      kind,
      start,
      end,
      selectionStart: symbol.start,
      selectionEnd: symbol.end,
      children: [],
    });
  }
  const ownerByScope = new Map<number, OutlineNode>();
  for (const node of nodes.values()) {
    if (node.symbol.bodyScope !== undefined) ownerByScope.set(node.symbol.bodyScope, node);
  }
  const roots: OutlineNode[] = [];
  for (const node of nodes.values()) {
    const parentScope = source.scopes[node.symbol.scope];
    const owner = parentScope === undefined ? undefined : ownerByScope.get(parentScope.id);
    if (owner !== undefined && owner !== node) owner.children.push(node);
    else roots.push(node);
  }
  const order = (node: OutlineSymbol): number => OUTLINE_ORDER[
    (node as OutlineNode).symbol.kind
  ] ?? 99;
  const clean = (node: OutlineNode): OutlineSymbol => {
    const children = [...node.children]
      .sort((left, right) => left.selectionStart - right.selectionStart
        || order(left) - order(right))
      .map((child) => clean(child as OutlineNode));
    return {
      name: node.name,
      ...(node.detail === undefined ? {} : { detail: node.detail }),
      kind: node.kind,
      start: node.start,
      end: node.end,
      selectionStart: node.selectionStart,
      selectionEnd: node.selectionEnd,
      children,
    };
  };
  return roots
    .sort((left, right) => left.selectionStart - right.selectionStart
      || order(left) - order(right))
    .map((node) => clean(node));
}

function clampOffset(text: string, offset: number): number {
  return Math.max(0, Math.min(text.length, offset));
}
