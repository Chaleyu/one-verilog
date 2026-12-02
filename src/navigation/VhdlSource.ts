import { parseVhdlSource } from "../project/VhdlSource";
import { addVhdlLexicalScopes } from "./VhdlScopes";
import { parseSourceImports } from "./SourceImports";
import { addVhdlTypeMembers, vhdlTypeName } from "./VhdlTypes";
import {
  normalizeName, precedingDocumentation, tokenizeSource,
  type NavigationSource, type SourceScope, type SourceSymbol, type SourceToken,
} from "./SourceModel";

export function parseVhdlNavigation(uri: string, text: string): NavigationSource {
  const tokens = tokenizeSource(text, "vhdl");
  const model = parseVhdlSource(text, uri);
  const scopes: SourceScope[] = [{ id: 0, parent: undefined, start: 0, end: text.length + 1, kind: "file" }];
  const symbols: SourceSymbol[] = [];
  const positions = new Set<number>();
  const normalize = (name: string): string => normalizeName(name, "vhdl");
  const names = new Map<string, SourceToken[]>();
  for (const token of tokens) {
    if (!token.identifier) continue;
    const key = normalize(token.text);
    const occurrences = names.get(key) ?? [];
    occurrences.push(token);
    names.set(key, occurrences);
  }
  const tokenFor = (name: string, start: number, end: number): SourceToken | undefined => names.get(normalize(name))
    ?.find(token => token.start >= start && token.end <= end);
  const add = (name: string, kind: string, scope: number, start: number, end: number, extra: Partial<Pick<SourceSymbol, "bodyScope" | "typeName">> = {}): void => {
    const token = tokenFor(name, start, end);
    if (!token || positions.has(token.start)) return;
    positions.add(token.start);
    symbols.push({ name: token.text, start: token.start, end: token.end, scope, kind,
      declarationStart: start, declarationEnd: end,
      declaration: text.slice(start, end).trim(), documentation: precedingDocumentation(text, start), ...extra });
  };
  for (const entity of model.entities) {
    const id = scopes.length;
    scopes.push({ id, parent: 0, start: entity.span.start.offset, end: entity.span.end.offset, name: entity.name, kind: "entity" });
    add(entity.name, "entity", 0, entity.span.start.offset, entity.span.end.offset, { bodyScope: id });
    for (const port of entity.ports) {
      const colon = tokens.findIndex(token => token.start >= port.span.start.offset && token.end <= port.span.end.offset && token.text === ":");
      add(port.name, "port", id, port.span.start.offset, port.span.end.offset,
        colon >= 0 ? { typeName: vhdlTypeName(tokens, colon + 1) } : {});
    }
    for (const generic of entity.generics) add(generic.name, "parameter", id, generic.span.start.offset, generic.span.end.offset);
  }
  for (const architecture of model.architectures) {
    const id = scopes.length;
    scopes.push({ id, parent: 0, start: architecture.span.start.offset, end: architecture.span.end.offset,
      name: architecture.name, kind: "architecture", linkedType: architecture.entityName });
    add(architecture.name, "architecture", 0, architecture.span.start.offset, architecture.span.end.offset, { bodyScope: id });
    for (const instance of architecture.instances) add(instance.name, "instance", id, instance.span.start.offset,
      instance.span.end.offset, { typeName: instance.typeName });
  }
  const word = (index: number): string => tokens[index]?.text.toLowerCase() ?? "";
  /** Component declarations and their generic/port interface clauses. */
  const addInterfaceClause = (start: number, end: number, owner: number, ports: boolean): void => {
    let segment = start;
    while (segment < end) {
      const colonIndex = tokens.findIndex((token, candidate) =>
        candidate >= segment && candidate < end && token.text === ":");
      if (colonIndex < 0) return;
      let boundary = colonIndex + 1;
      let depth = 0;
      for (; boundary < end; boundary += 1) {
        const text = tokens[boundary].text;
        if (text === "(") depth += 1;
        else if (text === ")") depth -= 1;
        else if (text === ";" && depth <= 0) break;
      }
      for (const token of tokens.slice(segment, colonIndex)) {
        if (!token.identifier || ["constant", "file", "signal", "variable"].includes(token.text.toLowerCase())) continue;
        add(token.text, ports ? "port" : "parameter", owner, tokens[segment].start, tokens[boundary]?.end ?? end,
          { typeName: vhdlTypeName(tokens, colonIndex + 1) });
      }
      segment = boundary + 1;
    }
  };
  for (let index = 0; index < tokens.length; index += 1) {
    if (word(index) !== "component" || word(index - 1) === "end" || !tokens[index + 1]?.identifier) continue;
    let close = index + 2;
    while (close < tokens.length) {
      if ((word(close) === "component" && word(close - 1) === "end")
        || (word(close) === "end" && tokens[close + 1]?.text === ";")) break;
      close += 1;
    }
    if (close >= tokens.length) continue;
    let terminator = close;
    while (terminator < tokens.length && tokens[terminator].text !== ";") terminator += 1;
    const declarationEnd = tokens[terminator]?.end ?? text.length;
    const id = scopes.length;
    const owner = [...scopes].reverse()
      .find(scope => scope.start <= tokens[index].start && tokens[index].start < scope.end)?.id ?? 0;
    scopes.push({ id, parent: owner, start: tokens[index].start, end: declarationEnd,
      name: tokens[index + 1].text, kind: "component" });
    add(tokens[index + 1].text, "component", owner, tokens[index].start, declarationEnd, { bodyScope: id });
    for (let cursor = index + 2; cursor < close; cursor += 1) {
      if (!["port", "generic"].includes(word(cursor)) || tokens[cursor + 1]?.text !== "(") continue;
      let endClause = cursor + 2;
      let depth = 1;
      while (endClause < close && depth > 0) {
        if (tokens[endClause].text === "(") depth += 1;
        if (tokens[endClause].text === ")") depth -= 1;
        endClause += 1;
      }
      addInterfaceClause(cursor + 2, endClause - 1, id, word(cursor) === "port");
      cursor = endClause;
    }
    index = terminator;
  }
  addVhdlLexicalScopes(tokens, scopes, text.length, add);
  addVhdlTypeMembers(tokens, scopes, add);
  const ownerAt = (offset: number): number => [...scopes].reverse().find(scope => scope.start <= offset && offset < scope.end)?.id ?? 0;
  for (let index = 0; index < tokens.length; index += 1) {
    const declaration = word(index);
    if (!["signal", "variable", "constant", "alias", "type", "subtype"].includes(declaration)) continue;
    let end = index + 1;
    while (end < tokens.length && tokens[end].text !== ";") end += 1;
    let boundary = index + 1;
    while (boundary < end && ![":", "is"].includes(tokens[boundary].text.toLowerCase())) boundary += 1;
    if (boundary >= end) continue;
    const kind = ["type", "subtype", "alias"].includes(declaration) ? "type" : declaration;
    for (const token of tokens.slice(index + 1, boundary)) {
      if (!token.identifier) continue;
      add(token.text, kind, ownerAt(token.start), tokens[index].start, tokens[end]?.end ?? text.length,
        tokens[boundary].text === ":" ? { typeName: vhdlTypeName(tokens, boundary + 1) } : {});
    }
  }
  return { uri, language: "vhdl", text, tokens, scopes, symbols, imports: parseSourceImports(tokens, scopes, "vhdl") };
}
