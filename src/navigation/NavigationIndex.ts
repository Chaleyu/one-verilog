import {
  normalizeName, scopeAt,
  type NavigationLanguage, type NavigationSource, type SourceSymbol, type SymbolTarget,
} from "./SourceModel";
import { parseVerilogNavigation } from "./VerilogSource";
import { parseVhdlNavigation } from "./VhdlSource";

export function parseNavigationSource(uri: string, text: string, language: NavigationLanguage): NavigationSource {
  return language === "vhdl" ? parseVhdlNavigation(uri, text) : parseVerilogNavigation(uri, text, language);
}

const GLOBAL_KINDS = new Set(["module", "interface", "package", "class", "program", "entity", "component", "type", "macro"]);

/** Resolve within the caller's already-scoped source set, preserving ambiguity. */
export function resolveNavigationSymbol(source: NavigationSource, offset: number, project: readonly NavigationSource[]): readonly SymbolTarget[] {
  const tokenIndex = source.tokens.findIndex(token => token.identifier && token.start <= offset && offset < token.end);
  if (tokenIndex < 0) return [];
  const token = source.tokens[tokenIndex];
  const name = normalizeName(token.text, source.language);
  const compatible = project.filter(file => (file.language === "vhdl") === (source.language === "vhdl"));
  const sameName = (symbol: SourceSymbol): boolean => normalizeName(symbol.name, source.language) === name;
  const target = (file: NavigationSource, symbol: SourceSymbol): SymbolTarget => ({ source: file, symbol });
  const dedupeTargets = (items: readonly SymbolTarget[]): SymbolTarget[] => {
    const seen = new Set<string>();
    return items.filter(item => {
      const key = `${item.source.uri}:${item.symbol.start}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  };
  const globals = (query: string): SymbolTarget[] => compatible.flatMap(file => file.symbols
    .filter(symbol => symbol.scope === 0 && GLOBAL_KINDS.has(symbol.kind) && normalizeName(symbol.name, source.language) === normalizeName(query, source.language))
    .map(symbol => target(file, symbol)));
  /** Direct members of a symbol body plus hidden scope members (e.g. modport members). */
  const bodySymbols = (owner: SymbolTarget, scopeId: number): readonly SourceSymbol[] => {
    const scope = owner.source.scopes[scopeId];
    return owner.source.symbols.filter(symbol => symbol.scope === scopeId).concat(scope?.members ?? []);
  };
  /**
   * Members of a package body by name, following `export pkg::...` re-exports when the
   * package does not declare the member itself. Local package declarations always win.
   */
  const packageMembers = (owner: SymbolTarget, query: string, seen = new Set<string>()): SymbolTarget[] => {
    const bodyScope = owner.symbol.bodyScope;
    if (bodyScope === undefined) return [];
    const language = owner.source.language;
    const direct = owner.source.symbols
      .filter(symbol => symbol.scope === bodyScope && normalizeName(symbol.name, language) === normalizeName(query, language))
      .map(symbol => target(owner.source, symbol));
    if (direct.length) return direct;
    const key = `${owner.source.uri}:${bodyScope}`;
    if (seen.has(key)) return [];
    seen.add(key);
    return dedupeTargets((owner.source.imports ?? [])
      .filter(entry => entry.scope === bodyScope && entry.kind === "export"
        && (entry.member === "*" || normalizeName(entry.member, language) === normalizeName(query, language)))
      .flatMap(entry => globals(entry.packageName).filter(owner => owner.symbol.kind === "package")
        .flatMap(reExport => packageMembers(reExport, query, seen))));
  };
  const imported = (file: NavigationSource, scope: number, query: string, referenceOffset: number): SymbolTarget[] =>
    dedupeTargets((file.imports ?? []).filter(entry => entry.scope === scope && entry.offset <= referenceOffset
      && entry.kind !== "export"
      && (entry.member === "*" || (file.language === "vhdl" && entry.member.toLowerCase() === "all")
        || normalizeName(entry.member, file.language) === normalizeName(query, file.language)))
      .flatMap(entry => globals(entry.packageName).filter(owner => owner.symbol.kind === "package")
        .flatMap(owner => file.language === "vhdl"
          ? owner.source.symbols.filter(symbol => symbol.scope === owner.symbol.bodyScope
            && normalizeName(symbol.name, file.language) === normalizeName(query, file.language))
            .map(symbol => target(owner.source, symbol))
          : packageMembers(owner, query))));
  const local = (query: string, file = source, scopeId = scopeAt(file, offset).id, referenceOffset = offset): SymbolTarget[] => {
    let scope = file.scopes[scopeId];
    for (;;) {
      const matches = file.symbols.filter(symbol => symbol.scope === scope.id && normalizeName(symbol.name, file.language) === normalizeName(query, file.language));
      if (matches.length) return matches.map(symbol => target(file, symbol));
      const imports = imported(file, scope.id, query, referenceOffset);
      if (imports.length) return imports;
      if (scope.linkedType) {
        const linked = globals(scope.linkedType).flatMap(owner => owner.symbol.bodyScope === undefined ? [] : bodySymbols(owner, owner.symbol.bodyScope)
          .filter(symbol => normalizeName(symbol.name, source.language) === normalizeName(query, source.language))
          .map(symbol => target(owner.source, symbol))
          .concat(imported(owner.source, owner.symbol.bodyScope, query, owner.source.text.length)));
        if (linked.length) return linked;
      }
      if (scope.parent === undefined) return [];
      scope = file.scopes[scope.parent];
    }
  };
  const typeOwners = (qualified: SymbolTarget): SymbolTarget[] => {
    if (!qualified.symbol.typeName) return [qualified];
    const parts = qualified.symbol.typeName.split(/::|\./u);
    let owners = local(parts[0], qualified.source, qualified.symbol.scope, qualified.symbol.start);
    if (!owners.length) owners = globals(parts[0]);
    for (const part of parts.slice(1)) {
      owners = owners.flatMap(owner => owner.symbol.bodyScope === undefined ? [] : bodySymbols(owner, owner.symbol.bodyScope)
        .filter(symbol => normalizeName(symbol.name, source.language) === normalizeName(part, source.language))
        .map(symbol => target(owner.source, symbol)));
    }
    return owners;
  };
  const hiddenDeclaration = source.scopes.flatMap(scope => scope.members ?? []).find(symbol => symbol.start === token.start);
  const declaration = source.symbols.find(symbol => symbol.start === token.start);
  if (declaration) return [target(source, declaration)];
  const previous = source.tokens[tokenIndex - 1]?.text;
  if (source.language === "vhdl" && source.tokens[tokenIndex + 1]?.text === "=>") {
    const instances = source.symbols.filter(symbol => symbol.kind === "instance" && symbol.start < token.start
      && symbol.declarationEnd >= token.end && symbol.typeName);
    if (instances.length) return instances.flatMap(instance => globals(instance.typeName!).flatMap(owner => owner.source.symbols
      .filter(symbol => symbol.scope === owner.symbol.bodyScope && sameName(symbol))
      .map(symbol => target(owner.source, symbol))));
  }
  if (previous === "." || previous === "::") {
    let qualifierIndex = tokenIndex - 2;
    while (source.tokens[qualifierIndex]?.text === "]") {
      let depth = 1;
      qualifierIndex -= 1;
      while (qualifierIndex >= 0 && depth > 0) {
        if (source.tokens[qualifierIndex].text === "]") depth += 1;
        if (source.tokens[qualifierIndex].text === "[") depth -= 1;
        qualifierIndex -= 1;
      }
    }
    const qualifier = source.tokens[qualifierIndex];
    if (!qualifier?.identifier) {
      // Named module port/parameter connection: find its enclosing instance.
      const instances = source.symbols.filter(symbol => symbol.kind === "instance" && symbol.declarationStart < token.start
        && symbol.declarationEnd >= token.end && symbol.typeName);
      return instances.flatMap(instance => globals(instance.typeName!).flatMap(owner => owner.source.symbols
        .filter(symbol => symbol.scope === owner.symbol.bodyScope && sameName(symbol))
        .map(symbol => target(owner.source, symbol))));
    }
    if (source.language === "vhdl" && ["work", "defaultlib"].includes(qualifier.text.toLowerCase())) return globals(token.text);
    const qualifiers = [".", "::"].includes(source.tokens[qualifierIndex - 1]?.text)
      ? [...resolveNavigationSymbol(source, qualifier.start, compatible)]
      : [...local(qualifier.text), ...globals(qualifier.text)];
    return dedupeTargets(qualifiers.flatMap(qualified => {
      const owners = typeOwners(qualified);
      return owners.flatMap(owner => {
        if (source.language !== "vhdl" && owner.symbol.kind === "package") return packageMembers(owner, token.text);
        return owner.symbol.bodyScope === undefined ? [] : bodySymbols(owner, owner.symbol.bodyScope)
          .filter(symbol => sameName(symbol))
          .map(symbol => target(owner.source, symbol));
      });
    }));
  }
  const nearby = local(token.text);
  if (nearby.length) return nearby;
  // A modport member name that cannot be linked back to an interface signal still
  // navigates to its own modport member entry instead of an unrelated global.
  if (hiddenDeclaration) return [target(source, hiddenDeclaration)];
  return globals(token.text);
}
