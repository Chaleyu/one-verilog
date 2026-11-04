import { parseVhdlSource } from "../project/VhdlSource";
import {
  normalizeName, precedingDocumentation, tokenizeSource,
  type NavigationSource, type SourceScope, type SourceSymbol, type SourceToken,
} from "./SourceModel";

export function parseVhdlNavigation(uri: string, text: string): NavigationSource {
  const tokens = tokenizeSource(text, "vhdl");
  const model = parseVhdlSource(text, uri);
  const scopes: SourceScope[] = [{ id: 0, parent: undefined, start: 0, end: text.length + 1, kind: "file" }];
  const symbols: SourceSymbol[] = [];
  const normalize = (name: string): string => normalizeName(name, "vhdl");
  const tokenFor = (name: string, start: number, end: number): SourceToken | undefined => tokens.find(token =>
    token.identifier && normalize(token.text) === normalize(name) && token.start >= start && token.end <= end);
  const add = (name: string, kind: string, scope: number, start: number, end: number, extra: Partial<Pick<SourceSymbol, "bodyScope" | "typeName">> = {}): void => {
    const token = tokenFor(name, start, end);
    if (!token || symbols.some(symbol => symbol.start === token.start)) return;
    symbols.push({ name: token.text, start: token.start, end: token.end, scope, kind,
      declarationStart: start, declarationEnd: end,
      declaration: text.slice(start, end).trim(), documentation: precedingDocumentation(text, start), ...extra });
  };
  for (const entity of model.entities) {
    const id = scopes.length;
    scopes.push({ id, parent: 0, start: entity.span.start.offset, end: entity.span.end.offset, name: entity.name, kind: "entity" });
    add(entity.name, "entity", 0, entity.span.start.offset, entity.span.end.offset, { bodyScope: id });
    for (const port of entity.ports) add(port.name, "port", id, port.span.start.offset, port.span.end.offset);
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
  const ownerAt = (offset: number): number => [...scopes].reverse().find(scope => scope.start <= offset && offset < scope.end)?.id ?? 0;
  for (let index = 0; index < tokens.length; index += 1) {
    const word = tokens[index].text.toLowerCase();
    if (!["signal", "variable", "constant", "type", "subtype", "alias"].includes(word)) continue;
    let end = index + 1;
    while (end < tokens.length && tokens[end].text !== ";") end += 1;
    const boundary = tokens.findIndex((token, candidate) => candidate > index && candidate < end && [":", "is"].includes(token.text.toLowerCase()));
    if (boundary < 0) continue;
    for (const token of tokens.slice(index + 1, boundary)) {
      if (!token.identifier) continue;
      add(token.text, ["type", "subtype"].includes(word) ? "type" : "variable", ownerAt(token.start), tokens[index].start, tokens[end]?.end ?? text.length);
    }
  }
  return { uri, language: "vhdl", text, tokens, scopes, symbols };
}
