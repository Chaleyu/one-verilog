import type { SourceScope, SourceSymbol, SourceToken } from "./SourceModel";
import { vhdlTypeName } from "./VhdlTypes";

type AddDeclaration = (name: string, kind: string, scope: number, start: number, end: number,
  extra?: Partial<Pick<SourceSymbol, "bodyScope" | "typeName">>) => void;

/** Extend design-unit spans with lexical scopes; no binding or elaboration is inferred. */
export function addVhdlLexicalScopes(
  tokens: readonly SourceToken[], scopes: SourceScope[], textLength: number, add: AddDeclaration,
): void {
  const word = (index: number): string => tokens[index]?.text.toLowerCase() ?? "";
  const ownerAt = (offset: number): number => [...scopes].reverse()
    .find(scope => scope.start <= offset && offset < scope.end)?.id ?? 0;
  const stack: number[] = [];
  const kinds = new Set(["package", "function", "procedure", "process"]);

  for (let index = 0; index < tokens.length; index += 1) {
    const kind = word(index);
    if (kind === "end") {
      const current = scopes[stack.at(-1) ?? -1];
      const closing = word(index + 1);
      if (current && (closing === ";" || closing === current.kind
        || closing === current.name?.toLowerCase())) {
        let end = index + 1;
        while (end < tokens.length && word(end) !== ";") end += 1;
        current.end = tokens[end]?.end ?? textLength;
        stack.pop();
      }
      // End clauses are never opening declarations (including "end package body").
      while (index + 1 < tokens.length && word(index + 1) !== ";") index += 1;
      continue;
    }
    if (!kinds.has(kind)) continue;
    const packageBody = kind === "package" && word(index + 1) === "body";
    const nameIndex = index + (packageBody ? 2 : 1);
    const name = kind === "process"
      ? (word(index - 1) === ":" ? tokens[index - 2] : undefined) : tokens[nameIndex];
    if (kind !== "process" && !name?.identifier) continue;
    let boundary = index + 1;
    let depth = 0;
    for (; boundary < tokens.length; boundary += 1) {
      const next = word(boundary);
      if (depth === 0 && ["is", ";", "begin"].includes(next)) break;
      if (next === "(") depth += 1;
      if (next === ")") depth -= 1;
    }
    // A package instantiation has no local body to scan.
    if (kind === "package" && word(boundary + 1) === "new") continue;
    const prototype = word(boundary) === ";";
    const id = scopes.length;
    const owner = ownerAt(tokens[index].start);
    scopes.push({ id, parent: owner, start: tokens[index].start,
      end: prototype ? tokens[boundary].end : textLength + 1,
      kind, name: name?.text, ...(packageBody ? { linkedType: name!.text } : {}) });
    if (name) add(name.text, packageBody ? "packageBody" : kind, owner,
      kind === "process" ? name.start : tokens[index].start,
      tokens[boundary]?.end ?? textLength, { bodyScope: id });
    if (!prototype) stack.push(id);
    if (kind === "function" || kind === "procedure") {
      addParameters(tokens, nameIndex + 1, boundary, id, add);
    }
  }
}

function addParameters(tokens: readonly SourceToken[], start: number, end: number, owner: number, add: AddDeclaration): void {
  if (tokens[start]?.text !== "(") return;
  let segment = start + 1;
  let depth = 1;
  for (let index = start + 1; index < end; index += 1) {
    const word = tokens[index].text;
    if (word === "(") depth += 1;
    if (word === ")") depth -= 1;
    if (!((word === ";" && depth === 1) || depth === 0)) continue;
    const colon = tokens.findIndex((token, candidate) => candidate >= segment && candidate < index && token.text === ":");
    if (colon >= 0) {
      for (const name of tokens.slice(segment, colon)) {
        if (!name.identifier || ["constant", "signal", "variable", "file"].includes(name.text.toLowerCase())) continue;
        add(name.text, "parameter", owner, tokens[segment].start, tokens[index - 1].end, { typeName: vhdlTypeName(tokens, colon + 1) });
      }
    }
    segment = index + 1;
    if (depth === 0) break;
  }
}
