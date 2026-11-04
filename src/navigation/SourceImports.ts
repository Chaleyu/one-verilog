import type { NavigationLanguage, SourceImport, SourceScope, SourceToken } from "./SourceModel";

/** Record explicit package imports without making unrelated design units visible. */
export function parseSourceImports(tokens: readonly SourceToken[], scopes: readonly SourceScope[], language: NavigationLanguage): SourceImport[] {
  const imports: SourceImport[] = [];
  const vhdl = language === "vhdl";
  for (let index = 0; index < tokens.length; index += 1) {
    if (tokens[index].text.toLowerCase() !== (vhdl ? "use" : "import")) continue;
    let scope = [...scopes].reverse().find(candidate => candidate.start <= tokens[index].start && tokens[index].start < candidate.end);
    if (vhdl && scope?.id === 0) {
      scope = scopes.filter(candidate => candidate.parent === 0 && candidate.start > tokens[index].start)
        .sort((left, right) => left.start - right.start)[0];
    }
    if (!scope) continue;
    let start = index + 1;
    for (let end = start; end < tokens.length; end += 1) {
      if (![",", ";"].includes(tokens[end].text)) continue;
      const parts = tokens.slice(start, end);
      const separator = vhdl ? "." : "::";
      const last = parts.length - 1;
      const valid = vhdl
        ? (parts.length === 3 || parts.length === 5) && parts.every((part, position) => position % 2 === 0 ? part.identifier : part.text === separator)
        : parts.length === 3 && parts[0].identifier && parts[1].text === separator && (parts[2].identifier || parts[2].text === "*");
      if (valid) imports.push({ scope: scope.id, offset: tokens[index].start,
        packageName: parts[last - 2].text, member: parts[last].text });
      if (tokens[end].text === ";") { index = end; break; }
      start = end + 1;
    }
  }
  return imports;
}
