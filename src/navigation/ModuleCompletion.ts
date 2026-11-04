import type { NavigationSource, SymbolTarget } from "./SourceModel";

/** Source-index suggestions, not semantic elaboration or instance generation. */
export function completeModuleNames(source: NavigationSource, offset: number, project: readonly NavigationSource[]): readonly SymbolTarget[] {
  if (source.language === "vhdl") return [];
  const token = source.tokens.find(item => item.identifier && item.start < offset && offset <= item.end);
  if (!token || !/^[A-Za-z_][A-Za-z0-9_$]*$/u.test(token.text)) return [];
  // Offer module names only at the beginning of a statement/line, never a
  // member access, string, comment, macro directive or declaration name.
  const before = source.text.slice(source.text.lastIndexOf("\n", token.start - 1) + 1, token.start);
  if (!/^\s*$/u.test(before)) return [];
  const prefix = source.text.slice(token.start, offset);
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
