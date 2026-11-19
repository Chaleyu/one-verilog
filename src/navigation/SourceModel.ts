export type NavigationLanguage = "verilog" | "systemverilog" | "vhdl";

export interface SourceToken {
  readonly text: string;
  readonly start: number;
  readonly end: number;
  readonly identifier: boolean;
}

export interface SourceScope {
  readonly id: number;
  readonly parent: number | undefined;
  readonly start: number;
  end: number;
  readonly name?: string;
  /** File/container kinds plus the source-level "modport" member scope. */
  readonly kind: string;
  readonly linkedType?: string;
  /**
   * Members indexed for this scope but deliberately kept out of the file-level symbol list.
   * Modport scopes use this for "modportMember" symbols so their direction lists never leak
   * into interface ports, instances or wildcard imports.
   */
  readonly members?: readonly SourceSymbol[];
}

export interface SourceSymbol {
  readonly name: string;
  readonly start: number;
  readonly end: number;
  readonly scope: number;
  readonly declarationStart: number;
  readonly declarationEnd: number;
  /**
   * Declaration kind. In addition to module-level kinds this may be
   * "modportMember" (member of a modport scope), "interfacePort" (a port whose
   * type is an interface declared in the same file) or "virtualInterface".
   */
  readonly kind: string;
  readonly declaration: string;
  readonly documentation: string;
  readonly typeName?: string;
  readonly bodyScope?: number;
}

export interface NavigationSource {
  readonly uri: string;
  readonly language: NavigationLanguage;
  readonly text: string;
  readonly tokens: readonly SourceToken[];
  readonly scopes: readonly SourceScope[];
  readonly symbols: readonly SourceSymbol[];
  readonly imports?: readonly SourceImport[];
}

export interface SourceImport {
  readonly scope: number;
  readonly offset: number;
  readonly packageName: string;
  readonly member: string;
  /** Verilog/SystemVerilog direction of the clause; omitted for VHDL use clauses. */
  readonly kind?: "import" | "export";
}

export interface SymbolTarget {
  readonly source: NavigationSource;
  readonly symbol: SourceSymbol;
}

/** Lex source positions without treating comments, strings or numbers as names. */
export function tokenizeSource(text: string, language: NavigationLanguage): SourceToken[] {
  const tokens: SourceToken[] = [];
  const vhdl = language === "vhdl";
  let offset = 0;
  while (offset < text.length) {
    const start = offset;
    const char = text[offset];
    if (/\s/u.test(char)) { offset += 1; continue; }
    if (text.startsWith(vhdl ? "--" : "//", offset)) {
      const newline = text.indexOf("\n", offset);
      offset = newline < 0 ? text.length : newline;
      continue;
    }
    if (text.startsWith("/*", offset)) {
      const end = text.indexOf("*/", offset + 2);
      offset = end < 0 ? text.length : end + 2;
      continue;
    }
    if (char === '"') {
      offset += 1;
      while (offset < text.length) {
        if (!vhdl && text[offset] === "\\") { offset += 2; continue; }
        if (text[offset++] !== '"') continue;
        if (vhdl && text[offset] === '"') { offset += 1; continue; }
        break;
      }
      tokens.push({ text: text.slice(start, offset), start, end: offset, identifier: false });
      continue;
    }
    if (vhdl && char === "'" && text[offset + 2] === "'") {
      offset += 3;
      tokens.push({ text: text.slice(start, offset), start, end: offset, identifier: false });
      continue;
    }
    if (char === "\\") {
      offset += 1;
      if (vhdl) {
        while (offset < text.length && text[offset] !== "\\") offset += 1;
        if (text[offset] === "\\") offset += 1;
      } else while (offset < text.length && !/\s/u.test(text[offset])) offset += 1;
      tokens.push({ text: text.slice(start, offset), start, end: offset, identifier: true });
      continue;
    }
    if (/[A-Za-z_$]/u.test(char)) {
      offset += 1;
      while (offset < text.length && /[A-Za-z0-9_$]/u.test(text[offset])) offset += 1;
      tokens.push({ text: text.slice(start, offset), start, end: offset, identifier: true });
      continue;
    }
    if (/[0-9]/u.test(char) || (!vhdl && char === "'" && /[01xXzZsSbBoOdDhH]/u.test(text[offset + 1] ?? ""))) {
      offset += 1;
      while (offset < text.length && /[A-Za-z0-9_'?.]/u.test(text[offset])) offset += 1;
      tokens.push({ text: text.slice(start, offset), start, end: offset, identifier: false });
      continue;
    }
    const operator = ["::", "=>", ":=", "<=", ">=", "==", "!=", "&&", "||"].find(value => text.startsWith(value, offset));
    offset += operator?.length ?? 1;
    tokens.push({ text: text.slice(start, offset), start, end: offset, identifier: false });
  }
  return tokens;
}

export function precedingDocumentation(text: string, offset: number): string {
  const lineStart = text.lastIndexOf("\n", offset - 1) + 1;
  const result: string[] = [];
  let end = lineStart - 1;
  while (end >= 0 && result.length < 12) {
    const start = text.lastIndexOf("\n", end - 1) + 1;
    const match = /^\s*(?:\/\/|--)\s?(.*)$/u.exec(text.slice(start, end).replace(/\r$/u, ""));
    if (!match) break;
    result.unshift(match[1]);
    end = start - 1;
  }
  return result.join("\n");
}

export function scopeAt(source: NavigationSource, offset: number): SourceScope {
  return [...source.scopes].reverse().find(scope => scope.start <= offset && offset < scope.end) ?? source.scopes[0];
}

export function normalizeName(name: string, language: NavigationLanguage): string {
  return language === "vhdl" && !name.startsWith("\\") ? name.toLowerCase() : name;
}
