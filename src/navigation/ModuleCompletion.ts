import type { NavigationSource, SymbolTarget } from "./SourceModel";

/**
 * Source-index suggestions, not semantic elaboration or instance generation.
 * Besides module/interface/program names this offers package members after `pkg::`.
 */
export function completeModuleNames(source: NavigationSource, offset: number, project: readonly NavigationSource[]): readonly SymbolTarget[] {
  if (source.language === "vhdl") return [];
  const tokenIndex = source.tokens.findIndex(item => item.identifier && item.start < offset && offset <= item.end);
  if (tokenIndex < 0) return [];
  const token = source.tokens[tokenIndex];
  if (!token || !/^[A-Za-z_][A-Za-z0-9_$]*$/u.test(token.text)) return [];
  const prefix = source.text.slice(token.start, offset);
  if (source.tokens[tokenIndex - 1]?.text === "::") {
    return completePackageMembers(source, tokenIndex, prefix, project);
  }
  // Offer module names only at the beginning of a statement/line, never a
  // member access, string, comment, macro directive or declaration name.
  const before = source.text.slice(source.text.lastIndexOf("\n", token.start - 1) + 1, token.start);
  if (!/^\s*$/u.test(before)) return [];
  const results: SymbolTarget[] = [];
  const seen = new Set<string>();
  for (const file of project) {
    if (file.language === "vhdl") continue;
    for (const symbol of file.symbols) {
      if (!["module", "interface", "program"].includes(symbol.kind) || !symbol.name.startsWith(prefix)) continue;
      if (!/^[A-Za-z_][A-Za-z0-9_$]*$/u.test(symbol.name)) continue;
      const key = `${file.uri}:${symbol.start}`;
      if (!seen.has(key)) { seen.add(key); results.push({ source: file, symbol }); }
    }
  }
  return results;
}

/** Package member suggestions for `pkg::prefix`, following export re-exports. */
function completePackageMembers(source: NavigationSource, tokenIndex: number, prefix: string, project: readonly NavigationSource[]): readonly SymbolTarget[] {
  const qualifier = source.tokens[tokenIndex - 2];
  if (!qualifier?.identifier) return [];
  const packages = project.filter(file => file.language !== "vhdl").flatMap(file => file.symbols
    .filter(symbol => symbol.kind === "package" && symbol.scope === 0 && symbol.name === qualifier.text)
    .map(symbol => ({ source: file, symbol })));
  const results: SymbolTarget[] = [];
  const seen = new Set<string>();
  const visited = new Set<string>();
  const collect = (owner: SymbolTarget): void => {
    const bodyScope = owner.symbol.bodyScope;
    if (bodyScope === undefined) return;
    const key = `${owner.source.uri}:${bodyScope}`;
    if (visited.has(key)) return;
    visited.add(key);
    for (const symbol of owner.source.symbols) {
      if (symbol.scope !== bodyScope || !symbol.name.startsWith(prefix)) continue;
      if (!/^[A-Za-z_][A-Za-z0-9_$]*$/u.test(symbol.name)) continue;
      const symbolKey = `${owner.source.uri}:${symbol.start}`;
      if (seen.has(symbolKey)) continue;
      seen.add(symbolKey);
      results.push({ source: owner.source, symbol });
    }
    for (const entry of owner.source.imports ?? []) {
      if (entry.scope !== bodyScope || entry.kind !== "export") continue;
      for (const file of project) {
        if (file.language === "vhdl") continue;
        for (const symbol of file.symbols) {
          if (symbol.kind !== "package" || symbol.scope !== 0 || symbol.name !== entry.packageName) continue;
          collect({ source: file, symbol });
        }
      }
    }
  };
  for (const owner of packages) collect(owner);
  return results;
}
