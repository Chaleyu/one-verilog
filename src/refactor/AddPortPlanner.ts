import type { NavigationSource, SourceSymbol, SourceToken } from "../navigation/SourceModel";

/** A user-supplied ANSI port declaration, for example `input logic ready`. */
export interface AddPortRequest {
  readonly source: NavigationSource;
  /** Exact module/interface name; omitted selects the only module/interface. */
  readonly declarationName?: string;
  /** Declaration offset may disambiguate same-name declarations. */
  readonly declarationOffset?: number;
  readonly portText: string;
}

export type AddPortRefusalCode =
  | "empty-port"
  | "target-missing"
  | "target-ambiguous"
  | "unsupported-language"
  | "unsupported-kind"
  | "unsupported-non-ansi"
  | "missing-port-list";

export interface AddPortRefusal {
  readonly code: AddPortRefusalCode;
  readonly message: string;
}

export interface AddPortEdit {
  readonly start: number;
  readonly end: number;
  readonly oldText: string;
  readonly newText: string;
}

export interface AddPortPreview {
  readonly declarationName: string;
  readonly portText: string;
  readonly edit: AddPortEdit;
  readonly summary: string;
  /** Instance updates are intentionally not guessed. */
  readonly warnings: readonly string[];
}

export type AddPortPlan =
  | { readonly ok: true; readonly preview: AddPortPreview }
  | { readonly ok: false; readonly refusal: AddPortRefusal };

function matching(tokens: readonly SourceToken[], open: number): number {
  let depth = 0;
  for (let index = open; index < tokens.length; index += 1) {
    if (tokens[index].text === "(") depth += 1;
    if (tokens[index].text === ")" && --depth === 0) return index;
  }
  return -1;
}

/**
 * Plan a conservative ANSI port-list addition to one module/interface.
 *
 * The planner never edits instance connections: the signal/expression that
 * should connect the new port is not derivable from the declaration alone.
 * Only an existing ANSI-style `(...)` header with at least one direction
 * keyword (or an empty header) is accepted; non-ANSI headers are refused.
 */
export function planAddPort(request: AddPortRequest): AddPortPlan {
  const portText = request.portText.trim();
  if (portText === "") {
    return { ok: false, refusal: { code: "empty-port", message: "Port text is empty." } };
  }
  if (request.source.language === "vhdl") {
    return { ok: false, refusal: { code: "unsupported-language", message: "VHDL port addition is not implemented; no edit was proposed." } };
  }
  const candidates: SourceSymbol[] = request.source.symbols.filter((symbol) =>
    symbol.scope === 0
    && (symbol.kind === "module" || symbol.kind === "interface")
    && (request.declarationName === undefined || symbol.name === request.declarationName)
    && (request.declarationOffset === undefined
      || (symbol.start <= request.declarationOffset
        && request.declarationOffset <= symbol.declarationEnd)));
  if (candidates.length === 0) {
    return { ok: false, refusal: { code: "target-missing", message: "No matching module/interface declaration was found." } };
  }
  if (candidates.length > 1) {
    return { ok: false, refusal: { code: "target-ambiguous", message: "More than one module/interface matches; specify the declaration name or offset." } };
  }
  const target = candidates[0];
  if (target.kind !== "module" && target.kind !== "interface") {
    return { ok: false, refusal: { code: "unsupported-kind", message: `Unsupported declaration kind: ${target.kind}.` } };
  }
  const tokens = request.source.tokens;
  const nameIndex = tokens.findIndex((token) => token.start === target.start);
  if (nameIndex < 0) {
    return { ok: false, refusal: { code: "target-missing", message: "The declaration token is no longer present." } };
  }
  let open = -1;
  for (let index = nameIndex + 1; index < tokens.length; index += 1) {
    if (tokens[index].text === ";") break;
    if (tokens[index].text === "(") { open = index; break; }
  }
  if (open < 0) {
    return { ok: false, refusal: { code: "missing-port-list", message: "The declaration has no parenthesized port list." } };
  }
  const close = matching(tokens, open);
  if (close < 0) {
    return { ok: false, refusal: { code: "missing-port-list", message: "The declaration port list is unterminated." } };
  }
  const between = tokens.slice(open + 1, close);
  const empty = between.every((token) => token.text.trim() === "");
  const ansi = empty || between.some((token) =>
    ["input", "output", "inout", "ref"].includes(token.text));
  if (!ansi) {
    return {
      ok: false,
      refusal: {
        code: "unsupported-non-ansi",
        message: "Only ANSI-style port lists are supported; non-ANSI declarations are refused rather than guessed.",
      },
    };
  }
  const closeToken = tokens[close];
  const insertion = empty ? portText : `,\n  ${portText}`;
  const edit: AddPortEdit = {
    start: closeToken.start,
    end: closeToken.start,
    oldText: "",
    newText: insertion,
  };
  return {
    ok: true,
    preview: {
      declarationName: target.name,
      portText,
      edit,
      summary: `Add \`${portText}\` to ${target.kind} \`${target.name}\`. The declaration is edited; instance connections are not guessed.`,
      warnings: [
        "Review every instance of this declaration and connect the new port explicitly.",
      ],
    },
  };
}
