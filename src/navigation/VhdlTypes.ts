import type { SourceScope, SourceSymbol, SourceToken } from "./SourceModel";

type AddDeclaration = (name: string, kind: string, scope: number, start: number, end: number,
  extra?: Partial<Pick<SourceSymbol, "bodyScope" | "typeName">>) => void;

export function vhdlTypeName(tokens: readonly SourceToken[], start: number): string | undefined {
  let index = start;
  if (["in", "out", "inout", "buffer", "linkage"].includes(tokens[index]?.text.toLowerCase())) index += 1;
  if (!tokens[index]?.identifier) return undefined;
  const parts = [tokens[index].text];
  while (tokens[index + 1]?.text === "." && tokens[index + 2]?.identifier) {
    parts.push(tokens[index + 2].text);
    index += 2;
  }
  if (parts[0].toLowerCase() === "work") parts.shift();
  return parts.join(".");
}

export function addVhdlTypeMembers(tokens: readonly SourceToken[], scopes: SourceScope[], add: AddDeclaration): void {
  const word = (index: number): string => tokens[index]?.text.toLowerCase() ?? "";
  for (let index = 0; index < tokens.length; index += 1) {
    if (word(index) !== "type" || !tokens[index + 1]?.identifier || word(index + 2) !== "is") continue;
    const name = tokens[index + 1];
    const owner = [...scopes].reverse().find(scope => scope.start <= name.start && name.start < scope.end)?.id ?? 0;
    if (word(index + 3) === "(") {
      let end = index + 4;
      while (end < tokens.length && ![")", ";"].includes(word(end))) end += 1;
      for (let member = index + 4; member < end; member += 1) {
        if (tokens[member].identifier && ["(", ","].includes(word(member - 1))) {
          add(tokens[member].text, "enumMember", owner, tokens[index].start, tokens[end]?.end ?? tokens[member].end);
        }
      }
    }
    if (word(index + 3) !== "record") continue;
    let end = index + 4;
    while (end < tokens.length && !(word(end) === "end" && word(end + 1) === "record")) end += 1;
    if (end >= tokens.length) continue;
    let terminator = end + 2;
    while (terminator < tokens.length && word(terminator) !== ";") terminator += 1;
    const id = scopes.length;
    scopes.push({ id, parent: owner, start: tokens[index + 3].start, end: tokens[end].end, kind: "record", name: name.text });
    add(name.text, "type", owner, tokens[index].start, tokens[terminator]?.end ?? tokens[end + 1].end, { bodyScope: id });
    let segment = index + 4;
    for (let boundary = segment; boundary < end; boundary += 1) {
      if (word(boundary) !== ";") continue;
      let colon = segment;
      while (colon < boundary && word(colon) !== ":") colon += 1;
      if (colon < boundary) for (const field of tokens.slice(segment, colon)) {
        if (!field.identifier) continue;
        add(field.text, "field", id, tokens[segment].start, tokens[boundary].end,
          { typeName: vhdlTypeName(tokens, colon + 1) });
      }
      segment = boundary + 1;
    }
  }
}
