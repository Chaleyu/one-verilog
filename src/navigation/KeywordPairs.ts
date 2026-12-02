/**
 * Pure HDL keyword-pair matching for Verilog/SystemVerilog navigation.
 *
 * The matcher works only on the tokens produced by `parseNavigationSource`
 * (`SourceModel.tokenizeSource`), so comments, strings, numbers, and escaped
 * identifiers can never be mistaken for block keywords. It performs a
 * structural stack match: nested pairs of different kinds are handled, while a
 * closer that does not belong to the innermost open pair is treated as a
 * mismatch and reported as unresolved instead of being crossed.
 *
 * Positions are UTF-16 offsets plus zero-based line/column numbers, matching
 * `CstSourceLocation` and VS Code `Position` conventions. The module is free of
 * VS Code imports, file-system access, and mutable global state.
 */
import type { NavigationSource } from "./SourceModel";

export type KeywordPairType =
  | "begin-end"
  | "case-endcase"
  | "module-endmodule"
  | "interface-endinterface"
  | "generate-endgenerate"
  | "function-endfunction"
  | "task-endtask"
  | "fork-join"
  | "class-endclass"
  | "package-endpackage"
  | "program-endprogram"
  | "property-endproperty"
  | "sequence-endsequence"
  | "clocking-endclocking"
  | "covergroup-endgroup"
  | "specify-endspecify"
  | "table-endtable";

export type KeywordRole = "opener" | "closer";

/** Static metadata for one HDL block-keyword pair. */
export interface KeywordPairMetadata {
  readonly type: KeywordPairType;
  readonly opener: string;
  readonly closer: string;
  /** Human-readable label, for example `"begin ... end"`. */
  readonly label: string;
}

/** One keyword occurrence in the source. */
export interface KeywordPosition {
  readonly keyword: string;
  readonly offset: number;
  readonly endOffset: number;
  /** Zero-based line of `offset`. */
  readonly line: number;
  /** Zero-based UTF-16 column of `offset`. */
  readonly column: number;
}

/** Result of {@link keywordAt}: the keyword plus its pair role. */
export interface KeywordAtResult extends KeywordPosition {
  readonly role: KeywordRole;
  readonly pairType: KeywordPairType;
  readonly label: string;
}

/** A resolved opener/closer pair. */
export interface KeywordPairMatch {
  readonly pairType: KeywordPairType;
  readonly label: string;
  /** Keyword token under the query offset (an opener or a closer). */
  readonly keyword: string;
  readonly opener: KeywordPosition;
  readonly closer: KeywordPosition;
}

/**
 * The 17 supported HDL block pairs. `casex`/`casez` are accepted as `case`
 * aliases and `join_any`/`join_none` as `join` aliases; aliases reuse the same
 * pair metadata instead of adding new pair types.
 */
export const KEYWORD_PAIR_DEFINITIONS: readonly KeywordPairMetadata[] = [
  { type: "begin-end", opener: "begin", closer: "end", label: "begin ... end" },
  { type: "case-endcase", opener: "case", closer: "endcase", label: "case ... endcase" },
  { type: "module-endmodule", opener: "module", closer: "endmodule", label: "module ... endmodule" },
  { type: "interface-endinterface", opener: "interface", closer: "endinterface", label: "interface ... endinterface" },
  { type: "generate-endgenerate", opener: "generate", closer: "endgenerate", label: "generate ... endgenerate" },
  { type: "function-endfunction", opener: "function", closer: "endfunction", label: "function ... endfunction" },
  { type: "task-endtask", opener: "task", closer: "endtask", label: "task ... endtask" },
  { type: "fork-join", opener: "fork", closer: "join", label: "fork ... join" },
  { type: "class-endclass", opener: "class", closer: "endclass", label: "class ... endclass" },
  { type: "package-endpackage", opener: "package", closer: "endpackage", label: "package ... endpackage" },
  { type: "program-endprogram", opener: "program", closer: "endprogram", label: "program ... endprogram" },
  { type: "property-endproperty", opener: "property", closer: "endproperty", label: "property ... endproperty" },
  { type: "sequence-endsequence", opener: "sequence", closer: "endsequence", label: "sequence ... endsequence" },
  { type: "clocking-endclocking", opener: "clocking", closer: "endclocking", label: "clocking ... endclocking" },
  { type: "covergroup-endgroup", opener: "covergroup", closer: "endgroup", label: "covergroup ... endgroup" },
  { type: "specify-endspecify", opener: "specify", closer: "endspecify", label: "specify ... endspecify" },
  { type: "table-endtable", opener: "table", closer: "endtable", label: "table ... endtable" },
];

/** Keywords that have the same role and pair type as another spelling. */
const KEYWORD_ALIASES: Readonly<Record<string, string>> = {
  casex: "case",
  casez: "case",
  join_any: "join",
  join_none: "join",
};

interface KeywordRoleInfo {
  readonly pair: KeywordPairMetadata;
  readonly role: KeywordRole;
}

interface KeywordTokenInfo {
  readonly index: number;
  readonly keyword: string;
  readonly start: number;
  readonly end: number;
  readonly role: KeywordRole;
  readonly pair: KeywordPairMetadata;
}

const ROLE_BY_KEYWORD = new Map<string, KeywordRoleInfo>();
for (const pair of KEYWORD_PAIR_DEFINITIONS) {
  ROLE_BY_KEYWORD.set(pair.opener, { pair, role: "opener" });
  ROLE_BY_KEYWORD.set(pair.closer, { pair, role: "closer" });
}
for (const [alias, canonical] of Object.entries(KEYWORD_ALIASES)) {
  const info = ROLE_BY_KEYWORD.get(canonical);
  if (info !== undefined) ROLE_BY_KEYWORD.set(alias, info);
}

/**
 * Pair metadata for a keyword spelling. Both openers and closers are accepted,
 * as are the `casex`/`casez` and `join_any`/`join_none` aliases. Unknown words
 * return `undefined`.
 */
export function pairTypeFor(keyword: string): KeywordPairMetadata | undefined {
  return ROLE_BY_KEYWORD.get(keyword.trim())?.pair;
}

/** Every supported pair, in declaration order (17 entries). */
export function keywordPairTypes(): readonly KeywordPairType[] {
  return KEYWORD_PAIR_DEFINITIONS.map((pair) => pair.type);
}

function lineAndColumn(text: string, offset: number): { readonly line: number; readonly column: number } {
  let line = 0;
  let lineStart = 0;
  const limit = Math.min(offset, text.length);
  for (let index = 0; index < limit; index += 1) {
    if (text[index] === "\n") {
      line += 1;
      lineStart = index + 1;
    }
  }
  return { line, column: offset - lineStart };
}

function keywordPosition(
  text: string,
  info: KeywordTokenInfo,
): KeywordPosition {
  const location = lineAndColumn(text, info.start);
  return {
    keyword: info.keyword,
    offset: info.start,
    endOffset: info.end,
    line: location.line,
    column: location.column,
  };
}

function keywordTokens(source: NavigationSource): KeywordTokenInfo[] {
  if (source.language === "vhdl") return [];
  const infos: KeywordTokenInfo[] = [];
  for (let index = 0; index < source.tokens.length; index += 1) {
    const token = source.tokens[index];
    if (!token.identifier) continue;
    const info = ROLE_BY_KEYWORD.get(token.text);
    if (info === undefined) continue;
    infos.push({
      index,
      keyword: token.text,
      start: token.start,
      end: token.end,
      role: info.role,
      pair: info.pair,
    });
  }
  return infos;
}

/**
 * Keyword token containing `offset`. A cursor immediately after a keyword (for
 * example on the space in `begin end`) also matches that keyword, which mirrors
 * editor word selection without creating ambiguity between adjacent tokens.
 */
function keywordTokenAt(
  infos: readonly KeywordTokenInfo[],
  offset: number,
): KeywordTokenInfo | undefined {
  for (const info of infos) {
    if (info.start > offset) break;
    if (info.start <= offset && offset < info.end) return info;
  }
  for (let index = infos.length - 1; index >= 0; index -= 1) {
    const info = infos[index];
    if (info.end === offset) return info;
    if (info.end < offset) return undefined;
  }
  return undefined;
}

/** Keyword metadata under a source offset; `undefined` for non-pair tokens. */
export function keywordAt(
  source: NavigationSource,
  offset: number,
): KeywordAtResult | undefined {
  const info = keywordTokenAt(keywordTokens(source), offset);
  if (info === undefined) return undefined;
  return {
    ...keywordPosition(source.text, info),
    role: info.role,
    pairType: info.pair.type,
    label: info.pair.label,
  };
}

function buildMatch(
  text: string,
  opener: KeywordTokenInfo,
  closer: KeywordTokenInfo,
  keyword: string,
): KeywordPairMatch {
  return {
    pairType: opener.pair.type,
    label: opener.pair.label,
    keyword,
    opener: keywordPosition(text, opener),
    closer: keywordPosition(text, closer),
  };
}

/**
 * Match the pair for the keyword under `offset`.
 *
 * A cursor on an opener searches forward; a cursor on a closer searches
 * backward. Nested pairs are matched with a stack, so the innermost matching
 * opener/closer is returned. A mismatched closer, an unclosed opener, or an
 * unmatched closer returns `undefined`; the matcher never searches across a
 * different block type to invent a pair.
 */
export function findKeywordPair(
  source: NavigationSource,
  offset: number,
): KeywordPairMatch | undefined {
  const infos = keywordTokens(source);
  const origin = keywordTokenAt(infos, offset);
  if (origin === undefined) return undefined;
  const originIndex = infos.indexOf(origin);

  if (origin.role === "opener") {
    const stack: KeywordTokenInfo[] = [origin];
    for (let index = originIndex + 1; index < infos.length; index += 1) {
      const candidate = infos[index];
      if (candidate.role === "opener") {
        stack.push(candidate);
        continue;
      }
      const top = stack[stack.length - 1];
      if (candidate.pair.type !== top.pair.type) return undefined;
      stack.pop();
      if (stack.length === 0) {
        return buildMatch(source.text, origin, candidate, origin.keyword);
      }
    }
    return undefined;
  }

  const stack: KeywordTokenInfo[] = [origin];
  for (let index = originIndex - 1; index >= 0; index -= 1) {
    const candidate = infos[index];
    if (candidate.role === "closer") {
      stack.push(candidate);
      continue;
    }
    const top = stack[stack.length - 1];
    if (candidate.pair.type !== top.pair.type) return undefined;
    stack.pop();
    if (stack.length === 0) {
      return buildMatch(source.text, candidate, origin, origin.keyword);
    }
  }
  return undefined;
}
