import {
  normalizeName, scopeAt,
  type NavigationLanguage, type NavigationSource, type SourceSymbol, type SymbolTarget,
} from "./SourceModel";
import { parseVerilogNavigation } from "./VerilogSource";
import { parseVhdlNavigation } from "./VhdlSource";

export function parseNavigationSource(uri: string, text: string, language: NavigationLanguage): NavigationSource {
  return language === "vhdl" ? parseVhdlNavigation(uri, text) : parseVerilogNavigation(uri, text, language);
}

const GLOBAL_KINDS = new Set(["module", "interface", "package", "class", "program", "entity", "type", "macro"]);

/** Resolve within the caller's already-scoped source set, preserving ambiguity. */
export function resolveNavigationSymbol(source: NavigationSource, offset: number, project: readonly NavigationSource[]): readonly SymbolTarget[] {
  const tokenIndex = source.tokens.findIndex(token => token.identifier && token.start <= offset && offset < token.end);
  if (tokenIndex < 0) return [];
  const token = source.tokens[tokenIndex];
  const name = normalizeName(token.text, source.language);
  const compatible = project.filter(file => (file.language === "vhdl") === (source.language === "vhdl"));
  const sameName = (symbol: SourceSymbol): boolean => normalizeName(symbol.name, source.language) === name;
  const target = (file: NavigationSource, symbol: SourceSymbol): SymbolTarget => ({ source: file, symbol });
  const globals = (query: string): SymbolTarget[] => compatible.flatMap(file => file.symbols
    .filter(symbol => symbol.scope === 0 && GLOBAL_KINDS.has(symbol.kind) && normalizeName(symbol.name, source.language) === normalizeName(query, source.language))
    .map(symbol => target(file, symbol)));
  const imported = (file: NavigationSource, scope: number, query: string, referenceOffset: number): SymbolTarget[] =>
    (file.imports ?? []).filter(entry => entry.scope === scope && entry.offset <= referenceOffset
      && (entry.member === "*" || (file.language === "vhdl" && entry.member.toLowerCase() === "all")
        || normalizeName(entry.member, file.language) === normalizeName(query, file.language)))
      .flatMap(entry => globals(entry.packageName).filter(owner => owner.symbol.kind === "package")
        .flatMap(owner => owner.source.symbols.filter(symbol => symbol.scope === owner.symbol.bodyScope
          && normalizeName(symbol.name, file.language) === normalizeName(query, file.language))
          .map(symbol => target(owner.source, symbol))));
  const local = (query: string, file = source, scopeId = scopeAt(file, offset).id, referenceOffset = offset): SymbolTarget[] => {
    let scope = file.scopes[scopeId];
    for (;;) {
      const matches = file.symbols.filter(symbol => symbol.scope === scope.id && normalizeName(symbol.name, file.language) === normalizeName(query, file.language));
      if (matches.length) return matches.map(symbol => target(file, symbol));
      const imports = imported(file, scope.id, query, referenceOffset);
      if (imports.length) return imports;
      if (scope.linkedType) {
        const linked = globals(scope.linkedType).flatMap(owner => owner.source.symbols
          .filter(symbol => symbol.scope === owner.symbol.bodyScope && normalizeName(symbol.name, source.language) === normalizeName(query, source.language))
          .map(symbol => target(owner.source, symbol))
          .concat(owner.symbol.bodyScope === undefined ? [] : imported(owner.source, owner.symbol.bodyScope, query, owner.source.text.length)));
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
    for (const part of parts.slice(1)) owners = owners.flatMap(owner => owner.source.symbols
      .filter(symbol => symbol.scope === owner.symbol.bodyScope && normalizeName(symbol.name, source.language) === normalizeName(part, source.language))
      .map(symbol => target(owner.source, symbol)));
    return owners;
  };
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
    return qualifiers.flatMap(qualified => {
      const owners = typeOwners(qualified);
      return owners.flatMap(owner => owner.source.symbols
        .filter(symbol => owner.symbol.bodyScope !== undefined && symbol.scope === owner.symbol.bodyScope && sameName(symbol))
        .map(symbol => target(owner.source, symbol)));
    });
  }
  const nearby = local(token.text);
  if (nearby.length) return nearby;
  return globals(token.text);
}
