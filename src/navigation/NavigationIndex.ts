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
  const local = (query: string): SymbolTarget[] => {
    let scope = scopeAt(source, offset);
    for (;;) {
      const matches = source.symbols.filter(symbol => symbol.scope === scope.id && normalizeName(symbol.name, source.language) === normalizeName(query, source.language));
      if (matches.length) return matches.map(symbol => target(source, symbol));
      const imports = imported(source, scope.id, query, offset);
      if (imports.length) return imports;
      if (scope.linkedType) {
        const linked = globals(scope.linkedType).flatMap(owner => owner.source.symbols
          .filter(symbol => symbol.scope === owner.symbol.bodyScope && normalizeName(symbol.name, source.language) === normalizeName(query, source.language))
          .map(symbol => target(owner.source, symbol))
          .concat(owner.symbol.bodyScope === undefined ? [] : imported(owner.source, owner.symbol.bodyScope, query, owner.source.text.length)));
        if (linked.length) return linked;
      }
      if (scope.parent === undefined) return [];
      scope = source.scopes[scope.parent];
    }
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
    const qualifier = source.tokens[tokenIndex - 2];
    if (!qualifier?.identifier) {
      // Named module port/parameter connection: find its enclosing instance.
      const instances = source.symbols.filter(symbol => symbol.kind === "instance" && symbol.declarationStart < token.start
        && symbol.declarationEnd >= token.end && symbol.typeName);
      return instances.flatMap(instance => globals(instance.typeName!).flatMap(owner => owner.source.symbols
        .filter(symbol => symbol.scope === owner.symbol.bodyScope && sameName(symbol))
        .map(symbol => target(owner.source, symbol))));
    }
    if (source.language === "vhdl" && ["work", "defaultlib"].includes(qualifier.text.toLowerCase())) return globals(token.text);
    const qualifiers = [...local(qualifier.text), ...globals(qualifier.text)];
    return qualifiers.flatMap(qualified => {
      const owners = qualified.symbol.typeName ? globals(qualified.symbol.typeName) : [qualified];
      return owners.flatMap(owner => owner.source.symbols
        .filter(symbol => owner.symbol.bodyScope !== undefined && symbol.scope === owner.symbol.bodyScope && sameName(symbol))
        .map(symbol => target(owner.source, symbol)));
    });
  }
  const nearby = local(token.text);
  if (nearby.length) return nearby;
  return globals(token.text);
}
