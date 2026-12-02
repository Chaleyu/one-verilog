import type { HdlCompletion, HdlCompletionKind } from "./HdlCompletion";
import { resolveNavigationSymbol } from "./NavigationIndex";
import {
  normalizeName, scopeAt,
  type NavigationSource, type SourceScope, type SourceSymbol, type SymbolTarget,
} from "./SourceModel";

const MAX_COMPLETIONS = 200;
const BASIC_IDENTIFIER = /^[A-Za-z][A-Za-z0-9_]*$/u;
const VHDL_KINDS: Readonly<Record<string, HdlCompletionKind>> = {
  entity: "module",
  architecture: "module",
  package: "package",
  packageBody: "package",
  component: "interface",
  port: "port",
  parameter: "parameter",
  signal: "signal",
  variable: "variable",
  constant: "constant",
  type: "type",
  subtype: "type",
  function: "function",
  procedure: "task",
  process: "task",
  instance: "instance",
  field: "signal",
  enumMember: "constant",
};

type CompletionContext =
  | { readonly qualifier: "plain"; readonly prefix: string }
  | { readonly qualifier: "member"; readonly qualifierIndex: number; readonly prefix: string };

/**
 * VHDL source-index completion: enclosing interface/local declarations, design
 * units visible through `work`, package members and imported `use` members.
 * It never elaborates architectures, configurations or component bindings.
 */
export function completeVhdl(source: NavigationSource, offset: number, project: readonly NavigationSource[]): readonly HdlCompletion[] {
  if (source.language !== "vhdl") return [];
  if (!Number.isInteger(offset) || offset < 0 || offset > source.text.length) return [];
  const context = completionContext(source, offset);
  if (context === undefined) return [];
  const results = context.qualifier === "plain"
    ? [...localCompletions(source, offset, context.prefix, project), ...importedCompletions(source, offset, context.prefix, project),
      ...globalCompletions(source, project, context.prefix)]
    : memberCompletions(source, context.qualifierIndex, context.prefix, project);
  return dedupeAndLimit(results);
}

function completionContext(source: NavigationSource, offset: number): CompletionContext | undefined {
  const tokens = source.tokens;
  const wordIndex = tokens.findIndex(token => token.identifier && token.start < offset && offset <= token.end);
  if (wordIndex >= 0) {
    const token = tokens[wordIndex];
    const prefix = source.text.slice(token.start, offset);
    if (!BASIC_IDENTIFIER.test(token.text) || !BASIC_IDENTIFIER.test(prefix)) return undefined;
    if (tokens[wordIndex - 1]?.text === ".") {
      const qualifierIndex = wordIndex - 2;
      if (tokens[qualifierIndex]?.text === ".") return undefined;
      return tokens[qualifierIndex]?.identifier
        ? { qualifier: "member", qualifierIndex, prefix }
        : undefined;
    }
    return { qualifier: "plain", prefix };
  }
  let lastIndex = -1;
  for (let index = tokens.length - 1; index >= 0; index -= 1) {
    if (tokens[index].end <= offset) { lastIndex = index; break; }
  }
  const last = tokens[lastIndex];
  if (last?.text !== "." || source.text.slice(last.end, offset).trim().length > 0) return undefined;
  const qualifierIndex = lastIndex - 1;
  if (!tokens[qualifierIndex]?.identifier) return undefined;
  return { qualifier: "member", qualifierIndex, prefix: "" };
}

function localCompletions(source: NavigationSource, offset: number, prefix: string, project: readonly NavigationSource[]): HdlCompletion[] {
  const results: HdlCompletion[] = [];
  const visited = new Set<number>();
  let scope: SourceScope | undefined = scopeAt(source, offset);
  while (scope !== undefined && !visited.has(scope.id)) {
    visited.add(scope.id);
    for (const symbol of source.symbols.filter(item => item.scope === scope!.id)) addSymbol(results, source, symbol, prefix);
    if (scope.linkedType !== undefined) {
      for (const owner of globalTargets(project, scope.linkedType)) {
        const bodyScope = owner.symbol.bodyScope;
        if (bodyScope === undefined) continue;
        for (const symbol of scopeSymbols(owner, bodyScope)) addSymbol(results, owner.source, symbol, prefix);
        results.push(...importsForScope(source, project, bodyScope, offset, prefix));
      }
    }
    scope = scope.parent === undefined ? undefined : source.scopes[scope.parent];
  }
  return results;
}

/** Members imported by `use work.pkg.all;` before the completion position. */
function importedCompletions(source: NavigationSource, offset: number, prefix: string, project: readonly NavigationSource[]): HdlCompletion[] {
  const results: HdlCompletion[] = [];
  const visited = new Set<number>();
  let scope: SourceScope | undefined = scopeAt(source, offset);
  while (scope !== undefined && !visited.has(scope.id)) {
    visited.add(scope.id);
    results.push(...importsForScope(source, project, scope.id, offset, prefix));
    scope = scope.parent === undefined ? undefined : source.scopes[scope.parent];
  }
  return results;
}

function importsForScope(source: NavigationSource, project: readonly NavigationSource[], scopeId: number, offset: number, prefix: string): HdlCompletion[] {
  const found: HdlCompletion[] = [];
  for (const entry of source.imports ?? []) {
    if (entry.scope !== scopeId || entry.offset > offset) continue;
    if (entry.member !== "all" && entry.member !== "*") continue;
    for (const owner of packageTargets(project, entry.packageName)) {
      for (const symbol of scopeSymbols(owner, owner.symbol.bodyScope)) {
        addSymbol(found, owner.source, symbol, prefix);
      }
    }
  }
  return found;
}

function globalCompletions(_source: NavigationSource, project: readonly NavigationSource[], prefix: string): HdlCompletion[] {
  const results: HdlCompletion[] = [];
  for (const file of project) {
    if (file.language !== "vhdl") continue;
    for (const symbol of file.symbols) {
      if (symbol.scope !== 0) continue;
      if (!["entity", "component", "package"].includes(symbol.kind)) continue;
      if (!matchesPrefix(symbol.name, prefix)) continue;
      const kind = VHDL_KINDS[symbol.kind];
      if (kind !== undefined) results.push({ target: { source: file, symbol }, kind });
    }
  }
  return results;
}

function memberCompletions(source: NavigationSource, qualifierIndex: number, prefix: string, project: readonly NavigationSource[]): HdlCompletion[] {
  const qualifier = source.tokens[qualifierIndex];
  if (!qualifier?.identifier) return [];
  const library = ["work", "defaultlib"].includes(qualifier.text.toLowerCase());
  const results: HdlCompletion[] = [];
  if (library) {
    for (const file of project) {
      if (file.language !== "vhdl") continue;
      for (const symbol of file.symbols) {
        if (symbol.scope !== 0 || !["entity", "component", "package"].includes(symbol.kind)) continue;
        if (!matchesPrefix(symbol.name, prefix)) continue;
        const kind = VHDL_KINDS[symbol.kind];
        if (kind !== undefined) results.push({ target: { source: file, symbol }, kind });
      }
    }
    return results;
  }
  for (const referenced of resolveNavigationSymbol(source, qualifier.start, project)) {
    for (const owner of memberOwners(referenced, project)) {
      const bodyScope = owner.symbol.bodyScope;
      if (bodyScope === undefined) continue;
      for (const symbol of scopeSymbols(owner, bodyScope)) addSymbol(results, owner.source, symbol, prefix);
    }
  }
  return results;
}

/** Resolve the declaration body behind a referenced package, type, port or instance. */
function memberOwners(target: SymbolTarget, project: readonly NavigationSource[]): readonly SymbolTarget[] {
  if (target.symbol.bodyScope !== undefined) return [target];
  const typeName = target.symbol.typeName;
  if (typeName === undefined) return [];
  return globalTargets(project, typeName, ["type", "subtype", "entity", "component"]);
}

function globalTargets(project: readonly NavigationSource[], name: string, kinds = ["entity", "component", "package", "architecture", "type", "subtype"]): SymbolTarget[] {
  const parts = name.split(".").filter(part => part.length > 0
    && !["work", "defaultlib"].includes(part.toLowerCase()));
  const targetName = parts.at(-1) ?? name;
  const packageName = parts.length > 1 ? parts[0] : undefined;
  const results: SymbolTarget[] = [];
  for (const file of project) {
    if (file.language !== "vhdl") continue;
    for (const symbol of file.symbols) {
      if (!kinds.includes(symbol.kind) || !nameMatches(symbol.name, targetName)) continue;
      if (packageName !== undefined) {
        const inPackage = symbol.scope !== 0
          && file.scopes[symbol.scope] !== undefined;
        if (!inPackage) continue;
      } else if (symbol.scope !== 0 && symbol.kind !== "field") {
        continue;
      }
      results.push({ source: file, symbol });
    }
  }
  return results;
}

function packageTargets(project: readonly NavigationSource[], name: string): SymbolTarget[] {
  const target = normalizeName(name, "vhdl");
  const results: SymbolTarget[] = [];
  for (const file of project) {
    if (file.language !== "vhdl") continue;
    for (const symbol of file.symbols) {
      if (symbol.kind === "package" && symbol.scope === 0
        && normalizeName(symbol.name, "vhdl") === target) results.push({ source: file, symbol });
    }
  }
  return results;
}

function scopeSymbols(owner: SymbolTarget, scopeId: number | undefined): readonly SourceSymbol[] {
  if (scopeId === undefined) return [];
  return owner.source.symbols.filter(symbol => symbol.scope === scopeId)
    .concat(owner.source.scopes[scopeId]?.members ?? []);
}

function addSymbol(results: HdlCompletion[], source: NavigationSource, symbol: SourceSymbol, prefix: string): void {
  const kind = VHDL_KINDS[symbol.kind];
  if (kind === undefined || !matchesPrefix(symbol.name, prefix)) return;
  results.push({ target: { source, symbol }, kind });
}

function matchesPrefix(name: string, prefix: string): boolean {
  if (!BASIC_IDENTIFIER.test(name)) return false;
  return normalizeName(name, "vhdl").startsWith(normalizeName(prefix, "vhdl"));
}

function nameMatches(name: string, target: string): boolean {
  return normalizeName(name, "vhdl") === normalizeName(target, "vhdl");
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
