import { completeModuleNames } from "./ModuleCompletion";
import { resolveNavigationSymbol } from "./NavigationIndex";
import {
  scopeAt,
  type NavigationSource, type SourceScope, type SourceSymbol, type SourceToken, type SymbolTarget,
} from "./SourceModel";

/** Semantic role of a suggestion; the host maps this to its own completion kind. */
export type HdlCompletionKind =
  | "module" | "interface" | "program" | "package"
  | "port" | "signal" | "parameter" | "instance"
  | "modport" | "modportMember" | "type"
  | "function" | "task" | "variable" | "constant" | "unknown";

export interface HdlCompletion {
  readonly target: SymbolTarget;
  readonly kind: HdlCompletionKind;
}

const MAX_COMPLETIONS = 200;
const PLAIN_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_$]*$/u;
/** Kinds that can own a body scope and therefore qualify a `.`/`::` chain. */
const TYPE_OWNER_KINDS = new Set(["module", "interface", "program", "package", "class", "type"]);
/** Declarations suggested as bare names from the enclosing scope chain. */
const LOCAL_KINDS: Readonly<Record<string, HdlCompletionKind>> = {
  port: "port",
  interfacePort: "port",
  virtualInterface: "port",
  variable: "signal",
  parameter: "parameter",
  instance: "instance",
  type: "type",
  function: "function",
  task: "task",
  modport: "modport",
  enumMember: "constant",
};
const SYMBOL_KINDS: Readonly<Record<string, HdlCompletionKind>> = {
  ...LOCAL_KINDS,
  module: "module",
  interface: "interface",
  program: "program",
  package: "package",
  modportMember: "modportMember",
  class: "unknown",
  macro: "unknown",
};

type CompletionContext =
  | { readonly qualifier: "plain"; readonly prefix: string }
  | { readonly qualifier: "member" | "package"; readonly qualifierIndex: number; readonly prefix: string };

/**
 * Local source-index completion: bare names from the enclosing scope chain, module/interface/
 * program names where a statement may start, package members after `::`, and members after `.`.
 * It never guesses: unresolved qualifiers, comments, strings, directives, escaped and numeric
 * tokens produce no suggestions. `completeModuleNames` keeps owning its existing behavior.
 */
export function completeHdl(source: NavigationSource, offset: number, project: readonly NavigationSource[]): readonly HdlCompletion[] {
  if (source.language === "vhdl") return [];
  if (!Number.isInteger(offset) || offset < 0 || offset > source.text.length) return [];
  const context = completionContext(source, offset);
  if (!context) return [];
  const results = context.qualifier === "plain"
    ? [...localCompletions(source, offset, context.prefix), ...moduleCompletions(source, offset, project)]
    : context.qualifier === "member"
      ? memberCompletions(source, context.qualifierIndex, context.prefix, project)
      // `completeModuleNames` already lists package members (including re-exports) for a
      // non-empty prefix; only the empty-prefix trigger case needs the local enumeration.
      : context.prefix.length > 0
        ? moduleCompletions(source, offset, project)
        : packageCompletions(source, context.qualifierIndex, context.prefix, project);
  return dedupeAndLimit(results);
}

/** Which token is being completed, or the punctuation immediately before the cursor. */
function completionContext(source: NavigationSource, offset: number): CompletionContext | undefined {
  if (insideMacroDirectiveLine(source.text, offset)) return undefined;
  const tokens = source.tokens;
  const wordIndex = tokens.findIndex(token => token.identifier && token.start < offset && offset <= token.end);
  if (wordIndex >= 0) {
    const token = tokens[wordIndex];
    if (!isPlainIdentifier(token.text)) return undefined;
    const prefix = source.text.slice(token.start, offset);
    if (!isPlainIdentifier(prefix)) return undefined;
    const punctuationIndex = wordIndex - 1;
    const punctuation = tokens[punctuationIndex]?.text;
    if (punctuation === "." || punctuation === "::") {
      const qualifierIndex = qualifiedQualifierIndex(tokens, punctuationIndex);
      if (qualifierIndex === undefined) return undefined;
      return { qualifier: punctuation === "." ? "member" : "package", qualifierIndex, prefix };
    }
    // A macro invocation such as `` `WIDTH`` is not a local name reference.
    if (punctuation === "`") return undefined;
    return { qualifier: "plain", prefix };
  }
  // The cursor may sit directly after `.`/`::` before any identifier exists. The tokenizer
  // keeps the dot of a number/time literal inside that literal, so `1.` never reaches here.
  let lastIndex = -1;
  for (let index = tokens.length - 1; index >= 0; index -= 1) {
    if (tokens[index].end <= offset) { lastIndex = index; break; }
  }
  if (lastIndex < 0) return undefined;
  const last = tokens[lastIndex];
  if (![".", "::"].includes(last.text)) return undefined;
  if (source.text.slice(last.end, offset).trim().length > 0) return undefined;
  const qualifierIndex = qualifiedQualifierIndex(tokens, lastIndex);
  if (qualifierIndex === undefined) return undefined;
  return { qualifier: last.text === "." ? "member" : "package", qualifierIndex, prefix: "" };
}

/** Directive lines (`\`define`, `\`ifdef`, ...) are preprocessor text, not HDL expressions. */
function insideMacroDirectiveLine(text: string, offset: number): boolean {
  const lineStart = text.lastIndexOf("\n", offset - 1) + 1;
  return /^\s*`/u.test(text.slice(lineStart, offset));
}

/**
 * Index of the qualifier token before the given `.`/`::`. Bracket groups are skipped so
 * `instances[0].` still resolves `instances`; anything else that is not a name qualifier is
 * rejected instead of guessed.
 */
function qualifiedQualifierIndex(tokens: readonly SourceToken[], punctuationIndex: number): number | undefined {
  if (tokens[punctuationIndex]?.text === "::") {
    const qualifierIndex = punctuationIndex - 1;
    return tokens[qualifierIndex]?.identifier ? qualifierIndex : undefined;
  }
  let index = punctuationIndex - 1;
  while (index >= 0 && tokens[index]?.text === "]") {
    let depth = 0;
    while (index >= 0) {
      if (tokens[index].text === "]") depth += 1;
      if (tokens[index].text === "[") {
        depth -= 1;
        if (depth === 0) { index -= 1; break; }
      }
      index -= 1;
    }
  }
  return index >= 0 && tokens[index]?.identifier ? index : undefined;
}

/** Ports, signals, parameters, instances, types, functions and tasks in the scope chain. */
function localCompletions(source: NavigationSource, offset: number, prefix: string): HdlCompletion[] {
  const results: HdlCompletion[] = [];
  const visited = new Set<number>();
  let scope: SourceScope | undefined = scopeAt(source, offset);
  while (scope !== undefined && !visited.has(scope.id)) {
    visited.add(scope.id);
    for (const symbol of scopeSymbols(source, scope.id)) {
      const kind = LOCAL_KINDS[symbol.kind];
      if (kind === undefined || !matchesPrefix(symbol.name, prefix)) continue;
      results.push({ target: { source, symbol }, kind });
    }
    scope = scope.parent === undefined ? undefined : source.scopes[scope.parent];
  }
  return results;
}

/** Statement-start module/interface/program names and package members (existing rules). */
function moduleCompletions(source: NavigationSource, offset: number, project: readonly NavigationSource[]): HdlCompletion[] {
  return completeModuleNames(source, offset, project).map(target => ({ target, kind: completionKind(target.symbol.kind) }));
}

/** Members reached through `.`, resolving interface ports, instances and nested modport chains. */
function memberCompletions(source: NavigationSource, qualifierIndex: number, prefix: string, project: readonly NavigationSource[]): HdlCompletion[] {
  const qualifier = source.tokens[qualifierIndex];
  if (!qualifier?.identifier) return [];
  const results: HdlCompletion[] = [];
  for (const target of resolveNavigationSymbol(source, qualifier.start, project)) {
    for (const owner of memberOwners(target, project)) {
      const bodyScope = owner.symbol.bodyScope;
      if (bodyScope === undefined) continue;
      for (const symbol of scopeSymbols(owner.source, bodyScope)) {
        if (!matchesPrefix(symbol.name, prefix)) continue;
        results.push({ target: { source: owner.source, symbol }, kind: completionKind(symbol.kind) });
      }
    }
  }
  return results;
}

/** Package members after `::` with an empty prefix, following exported re-exports. */
function packageCompletions(source: NavigationSource, qualifierIndex: number, prefix: string, project: readonly NavigationSource[]): HdlCompletion[] {
  const qualifier = source.tokens[qualifierIndex];
  if (!qualifier?.identifier) return [];
  const packages: SymbolTarget[] = [];
  for (const file of project) {
    if (file.language === "vhdl") continue;
    for (const symbol of file.symbols) {
      if (symbol.kind === "package" && symbol.scope === 0 && symbol.name === qualifier.text) packages.push({ source: file, symbol });
    }
  }
  const results: HdlCompletion[] = [];
  const visited = new Set<string>();
  const collect = (owner: SymbolTarget): void => {
    const bodyScope = owner.symbol.bodyScope;
    if (bodyScope === undefined) return;
    const key = `${owner.source.uri}:${bodyScope}`;
    if (visited.has(key)) return;
    visited.add(key);
    for (const symbol of scopeSymbols(owner.source, bodyScope)) {
      if (!matchesPrefix(symbol.name, prefix)) continue;
      results.push({ target: { source: owner.source, symbol }, kind: completionKind(symbol.kind) });
    }
    for (const entry of owner.source.imports ?? []) {
      if (entry.scope !== bodyScope || entry.kind !== "export") continue;
      for (const file of project) {
        if (file.language === "vhdl") continue;
        for (const symbol of file.symbols) {
          if (symbol.kind === "package" && symbol.scope === 0 && symbol.name === entry.packageName) collect({ source: file, symbol });
        }
      }
    }
  };
  for (const owner of packages) collect(owner);
  return results;
}

/** Direct symbols of a body scope plus hidden members such as modport directions. */
function scopeSymbols(source: NavigationSource, scopeId: number): readonly SourceSymbol[] {
  return source.symbols.filter(symbol => symbol.scope === scopeId).concat(source.scopes[scopeId]?.members ?? []);
}

/**
 * Bodies whose members are reachable from a resolved target: a linked body directly, or the
 * declared type for ports/instances whose interface or module lives in another file.
 */
function memberOwners(target: SymbolTarget, project: readonly NavigationSource[]): readonly SymbolTarget[] {
  if (target.symbol.bodyScope !== undefined) return [target];
  const typeName = target.symbol.typeName;
  if (!typeName) return [];
  const parts = typeName.split(/::|\./u).filter(part => part.length > 0);
  if (!parts.length) return [];
  let owners = globalTargets(parts[0], project);
  for (const part of parts.slice(1)) {
    owners = owners.flatMap(owner => {
      const bodyScope = owner.symbol.bodyScope;
      if (bodyScope === undefined) return [];
      return scopeSymbols(owner.source, bodyScope)
        .filter(symbol => symbol.name === part)
        .map(symbol => ({ source: owner.source, symbol }));
    });
  }
  return owners;
}

function globalTargets(name: string, project: readonly NavigationSource[]): SymbolTarget[] {
  const results: SymbolTarget[] = [];
  for (const file of project) {
    if (file.language === "vhdl") continue;
    for (const symbol of file.symbols) {
      if (symbol.scope === 0 && TYPE_OWNER_KINDS.has(symbol.kind) && symbol.name === name) results.push({ source: file, symbol });
    }
  }
  return results;
}

function completionKind(symbolKind: string): HdlCompletionKind {
  return SYMBOL_KINDS[symbolKind] ?? "unknown";
}

function isPlainIdentifier(text: string): boolean {
  return PLAIN_IDENTIFIER.test(text);
}

function matchesPrefix(name: string, prefix: string): boolean {
  return isPlainIdentifier(name) && name.startsWith(prefix);
}

function dedupeAndLimit(results: readonly HdlCompletion[]): readonly HdlCompletion[] {
  const seen = new Set<string>();
  const unique: HdlCompletion[] = [];
  for (const item of results) {
    const key = `${item.target.source.uri}:${item.target.symbol.start}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(item);
    if (unique.length >= MAX_COMPLETIONS) break;
  }
  return unique;
}
