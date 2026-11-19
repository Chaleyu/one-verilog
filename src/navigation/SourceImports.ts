import type { NavigationLanguage, SourceImport, SourceScope, SourceToken } from "./SourceModel";

/** Closing keywords that may legally terminate a design unit before a new clause starts. */
const CLAUSE_TERMINATORS = new Set([
  "endmodule", "endinterface", "endpackage", "endclass", "endprogram",
  "endfunction", "endtask", "end", "endgenerate", "endcase", "endgroup",
]);

/** Import/export directives are statements, not arbitrary words inside expressions or macros. */
function clauseStart(tokens: readonly SourceToken[], index: number): boolean {
  const previous = tokens[index - 1];
  if (!previous) return true;
  if ([";", "{", "}"].includes(previous.text) || CLAUSE_TERMINATORS.has(previous.text)) return true;
  // `(* attribute *) import ...` — a leading attribute does not change the clause.
  return previous.text === ")" && tokens[index - 2]?.text === "*";
}

/**
 * Record explicit import/export clauses (explicit and wildcard) for their enclosing scope.
 * VHDL use clauses keep the original behavior and never get a Verilog kind.
 */
export function parseSourceImports(tokens: readonly SourceToken[], scopes: readonly SourceScope[], language: NavigationLanguage): SourceImport[] {
  const imports: SourceImport[] = [];
  const vhdl = language === "vhdl";
  for (let index = 0; index < tokens.length; index += 1) {
    const word = tokens[index].text.toLowerCase();
    if (vhdl ? word !== "use" : word !== "import" && word !== "export") continue;
    if (!vhdl && !clauseStart(tokens, index)) continue;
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
      if (valid) imports.push({
        scope: scope.id,
        offset: tokens[index].start,
        packageName: parts[last - 2].text,
        member: parts[last].text,
        ...(vhdl ? {} : { kind: word === "export" ? "export" : "import" }),
      });
      if (tokens[end].text === ";") { index = end; break; }
      start = end + 1;
    }
  }
  return imports;
}
