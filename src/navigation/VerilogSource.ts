import {
  precedingDocumentation, tokenizeSource,
  type NavigationSource, type NavigationLanguage, type SourceScope, type SourceSymbol, type SourceToken,
} from "./SourceModel";
import { parseSourceImports } from "./SourceImports";

const CONTAINERS = new Map([
  ["module", "endmodule"], ["interface", "endinterface"], ["package", "endpackage"],
  ["class", "endclass"], ["program", "endprogram"], ["function", "endfunction"],
  ["task", "endtask"], ["begin", "end"], ["fork", "join"],
]);
const DECLARATIONS = new Set([
  "input", "output", "inout", "ref", "parameter", "localparam", "wire", "tri", "reg", "logic",
  "bit", "byte", "shortint", "int", "longint", "integer", "time", "real", "shortreal",
  "realtime", "string", "event", "genvar", "typedef", "const",
]);
const KEYWORDS = new Set([
  ...CONTAINERS.keys(), ...CONTAINERS.values(), ...DECLARATIONS,
  "automatic", "static", "signed", "unsigned", "var", "void", "struct", "union", "enum",
  "packed", "type", "virtual", "local", "protected", "rand", "randc", "assign", "return",
  "always", "always_ff", "always_comb", "always_latch", "initial", "if", "else", "for",
  "foreach", "while", "case", "casex", "casez", "endcase", "generate", "endgenerate",
  "import", "export", "extends", "implements", "new", "modport", "assert", "property",
  "endproperty", "sequence", "endsequence", "cover", "covergroup", "endgroup", "disable",
  "wait", "repeat", "do", "posedge", "negedge", "or", "and", "not", "buf", "xor",
]);

function matching(tokens: readonly SourceToken[], index: number): number {
  const closer: Record<string, string> = { "(": ")", "[": "]", "{": "}" };
  const end = closer[tokens[index]?.text];
  if (!end) return index;
  let depth = 1;
  for (let cursor = index + 1; cursor < tokens.length; cursor += 1) {
    if (tokens[cursor].text === tokens[index].text) depth += 1;
    if (tokens[cursor].text === end && --depth === 0) return cursor;
  }
  return tokens.length - 1;
}

function statementEnd(tokens: readonly SourceToken[], start: number): number {
  for (let index = start; index < tokens.length; index += 1) {
    const word = tokens[index].text;
    if ([";", ")"].includes(word) || [...CONTAINERS.values()].includes(word)) return index;
    if (["(", "[", "{"].includes(word)) index = matching(tokens, index);
  }
  return tokens.length;
}

export function parseVerilogNavigation(uri: string, text: string, language: NavigationLanguage): NavigationSource {
  const tokens = tokenizeSource(text, language);
  const scopes: SourceScope[] = [{ id: 0, parent: undefined, start: 0, end: text.length + 1, kind: "file" }];
  const symbols: SourceSymbol[] = [];
  const stack: { scope: number; close: string }[] = [];
  const positions = new Map<number, number>();
  const scope = (): number => stack.at(-1)?.scope ?? 0;
  const add = (token: SourceToken, kind: string, owner: number, start: number, end: number, extra: Partial<Pick<SourceSymbol, "bodyScope" | "typeName">> = {}): void => {
    if (!token.identifier || KEYWORDS.has(token.text) || positions.has(token.start)) return;
    positions.set(token.start, symbols.length);
    symbols.push({ name: token.text, start: token.start, end: token.end, scope: owner, kind,
      declarationStart: start, declarationEnd: end,
      declaration: text.slice(start, end).trim(), documentation: precedingDocumentation(text, start), ...extra });
  };
  const parseVariables = (start: number, end: number, owner: number): void => {
    let segmentStart = start;
    let inheritedType = "";
    for (let cursor = start; cursor <= end; cursor += 1) {
      if (cursor < end && ["(", "[", "{"].includes(tokens[cursor].text)) { cursor = matching(tokens, cursor); continue; }
      if (cursor < end && tokens[cursor].text !== ",") continue;
      const identifiers: SourceToken[] = [];
      for (let item = segmentStart; item < cursor; item += 1) {
        if (tokens[item].text === "=") break;
        if (["(", "[", "{"].includes(tokens[item].text)) { item = matching(tokens, item); continue; }
        if (tokens[item].identifier && !KEYWORDS.has(tokens[item].text)) identifiers.push(tokens[item]);
      }
      const name = identifiers.at(-1);
      if (name) {
        const prefix = text.slice(tokens[segmentStart].start, name.start).trim();
        if (prefix) inheritedType = prefix;
        const kind = tokens[start].text === "typedef" ? "type"
          : ["parameter", "localparam"].includes(tokens[start].text) ? "parameter"
            : ["input", "output", "inout", "ref"].includes(tokens[start].text) ? "port" : "variable";
        add(name, kind, owner, tokens[segmentStart].start, tokens[cursor - 1]?.end ?? name.end,
          identifiers.length > 1 ? { typeName: identifiers[0].text } : {});
        const index = positions.get(name.start);
        if (index !== undefined && !prefix && inheritedType) {
          const symbol = symbols[index];
          symbols[index] = { ...symbol, declaration: `${inheritedType} ${symbol.declaration}` };
        }
      }
      segmentStart = cursor + 1;
    }
  };

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    const word = token.text;
    let closing = stack.length - 1;
    while (closing >= 0 && !(stack[closing].close === word || (stack[closing].close === "join" && ["join_any", "join_none"].includes(word)))) closing -= 1;
    if (closing >= 0) {
      for (const entry of stack.splice(closing)) scopes[entry.scope].end = token.end;
      continue;
    }
    if (word === "`" && tokens[index + 1]?.text === "define") {
      const name = tokens[index + 2];
      if (name) {
        let lineEnd = text.indexOf("\n", name.end);
        while (lineEnd >= 0 && text.slice(token.start, lineEnd).trimEnd().endsWith("\\")) {
          lineEnd = text.indexOf("\n", lineEnd + 1);
        }
        add(name, "macro", 0, token.start, lineEnd < 0 ? text.length : lineEnd);
        while (tokens[index + 1] && tokens[index + 1].start < (lineEnd < 0 ? text.length : lineEnd)) index += 1;
      }
      continue;
    }
    const close = CONTAINERS.get(word);
    if (close) {
      const owner = scope();
      let name: SourceToken | undefined;
      let headerEnd = index + 1;
      if (["function", "task"].includes(word)) {
        while (headerEnd < tokens.length && !["(", ";"].includes(tokens[headerEnd].text)) headerEnd += 1;
        name = tokens.slice(index + 1, headerEnd).filter(value => value.identifier && !KEYWORDS.has(value.text)).at(-1);
      } else if (["begin", "fork"].includes(word)) {
        name = tokens[index + 1]?.text === ":" ? tokens[index + 2] : undefined;
      } else {
        name = tokens[index + 1];
        if (["automatic", "static"].includes(name?.text)) name = tokens[index + 2];
      }
      const id = scopes.length;
      scopes.push({ id, parent: owner, start: token.start, end: text.length + 1, name: name?.text, kind: word });
      stack.push({ scope: id, close });
      if (name) {
        headerEnd = statementEnd(tokens, index + 1);
        add(name, word, owner, token.start, tokens[headerEnd]?.end ?? name.end, { bodyScope: id });
      }
      continue;
    }
    if (DECLARATIONS.has(word)) {
      parseVariables(index, statementEnd(tokens, index), scope());
      continue;
    }
    // User-defined type declarations and module/interface instances.
    if (!token.identifier || KEYWORDS.has(word) || positions.has(token.start)) continue;
    if (![undefined, ";", "(", "begin", ":"].includes(tokens[index - 1]?.text)) continue;
    let next = index + 1;
    if (tokens[next]?.text === "#" && tokens[next + 1]?.text === "(") next = matching(tokens, next + 1) + 1;
    const name = tokens[next];
    if (!name?.identifier || KEYWORDS.has(name.text)) continue;
    const after = tokens[next + 1]?.text;
    if (after === "(") {
      const end = matching(tokens, next + 1);
      add(name, "instance", scope(), token.start, tokens[end]?.end ?? name.end, { typeName: word });
    } else if ([";", "=", "[", ","].includes(after)) {
      parseVariables(index, statementEnd(tokens, index), scope());
    }
  }
  return { uri, language, text, tokens, scopes, symbols, imports: parseSourceImports(tokens, scopes, language) };
}
