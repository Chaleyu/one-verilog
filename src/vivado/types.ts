export const VIVADO_SUPPORTED_VERSIONS = ["2024.2"] as const;

export type VivadoVersion = (typeof VIVADO_SUPPORTED_VERSIONS)[number];
export type VivadoLanguage = "tcl" | "xdc" | "sdc";
export type VivadoHelpLanguage = "en" | "zh-cn";
export type VivadoHelpLanguagePreference =
  | "auto"
  | VivadoHelpLanguage;

export interface TextSpan {
  readonly start: number;
  readonly end: number;
}

export interface VivadoSourceProvenance {
  readonly repository: string;
  readonly commit: string;
  readonly packageVersion: string;
  readonly archiveSha256: string;
  readonly license: "MIT";
  readonly copyright: string;
  readonly dataVersion: VivadoVersion;
  readonly dataFile: string;
}

export interface VivadoArgument {
  readonly flag: string;
  readonly description: string;
}

export interface VivadoCommand {
  readonly name: string;
  readonly versions: readonly VivadoVersion[];
  readonly shortDescription: string;
  readonly arguments: readonly VivadoArgument[];
  readonly categories: readonly string[];
  readonly seeAlso: readonly string[];
  readonly translationLanguages: readonly VivadoHelpLanguage[];
}

export interface VivadoVersionCatalog {
  readonly schemaVersion: 1;
  readonly version: VivadoVersion;
  readonly source: VivadoSourceProvenance;
  readonly commands: readonly VivadoCommand[];
}

export type VivadoHelpDocuments = ReadonlyMap<
  string,
  Readonly<Partial<Record<VivadoHelpLanguage, string>>>
>;

export type TclWordKind = "bare" | "braced" | "quoted";

export interface TclWord {
  readonly text: string;
  readonly value: string;
  readonly start: number;
  readonly end: number;
  readonly kind: TclWordKind;
}

export interface TclCommand {
  readonly words: readonly TclWord[];
  readonly start: number;
  readonly end: number;
  readonly bracketDepth: number;
}

export interface TclComment {
  readonly start: number;
  readonly end: number;
}

export interface TclLiteral {
  readonly start: number;
  readonly end: number;
  readonly kind: Exclude<TclWordKind, "bare">;
}

export interface TclAnalysis {
  readonly commands: readonly TclCommand[];
  readonly commandStarts: readonly number[];
  readonly comments: readonly TclComment[];
  readonly literals: readonly TclLiteral[];
}

export type VivadoContextKind =
  | "command"
  | "option"
  | "comment"
  | "literal";

export interface VivadoContext {
  readonly language: VivadoLanguage;
  readonly kind: VivadoContextKind;
  readonly offset: number;
  readonly command?: TclCommand;
  readonly currentWord?: TclWord;
  readonly replacement: TextSpan;
  readonly prefix: string;
}

export interface VivadoCompletionRequest {
  readonly text: string;
  readonly offset: number;
  readonly language: VivadoLanguage;
}

export interface VivadoCompletion {
  readonly kind: "command" | "option";
  readonly label: string;
  readonly insertText: string;
  readonly detail: string;
  readonly documentation: string;
  readonly replacement: TextSpan;
  readonly commandName: string;
}

export interface VivadoHoverRequest extends VivadoCompletionRequest {}

export interface VivadoHover {
  readonly kind: "command" | "option";
  readonly title: string;
  readonly description: string;
  readonly commandName: string;
  readonly version: VivadoVersion;
  readonly span: TextSpan;
}

export interface VivadoHelpEntry {
  readonly command: VivadoCommand;
  readonly language: VivadoHelpLanguage;
  readonly text: string;
  readonly translationAvailable: boolean;
  readonly requestedLanguage: VivadoHelpLanguagePreference;
}
