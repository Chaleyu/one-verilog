import type {
  CstParameter,
  CstParameterBinding,
  CstPort,
  CstPortConnection,
  CstSourceSpan,
  CstUnresolvedItem,
} from "./VeribleCst";

export type HdlLanguage = "verilog" | "systemverilog" | "vhdl";
export type DeclarationKind = "module" | "interface" | "entity" | "architecture";
export type ProjectDiagnosticSeverity = "error" | "warning" | "info";

export type ProjectDiagnosticCode =
  | "filelist"
  | "compiler-filelist"
  | "vhdl-library"
  | "outside-root"
  | "unsupported-option"
  | "unresolved-include"
  | "macro-unresolved"
  | "missing-tool"
  | "parse-error"
  | "read-error"
  | "duplicate-declaration"
  | "ambiguous-instance"
  | "unresolved-instance"
  | "generate"
  | "cycle"
  | "cancelled"
  | "limit"
  | "vivado-project";

export interface ProjectDiagnostic {
  readonly code: ProjectDiagnosticCode;
  readonly severity: ProjectDiagnosticSeverity;
  readonly message: string;
  readonly filePath?: string;
  readonly span?: CstSourceSpan;
  readonly relatedFiles?: readonly string[];
}

export interface ProjectSourceFile {
  readonly path: string;
  readonly language: HdlLanguage;
  readonly origin: "scan" | "verible-filelist" | "vhdl-library" | "compiler-filelist" | "vivado-project";
  readonly libraryNames?: readonly string[];
  /** Vivado generated-product source (for example a generated IP wrapper). */
  readonly generated?: boolean;
}

export interface StaticInstance {
  readonly name: string;
  readonly typeName: string;
  readonly library?: string;
  readonly architecture?: string;
  readonly filePath: string;
  readonly declarationSpan: CstSourceSpan;
  readonly nameSpan: CstSourceSpan;
  readonly typeSpan: CstSourceSpan;
  readonly parameterBindings: readonly CstParameterBinding[];
  readonly connections: readonly CstPortConnection[];
  readonly elaboration: "explicit" | "conditional";
  readonly origin: "explicit" | "generate";
  readonly unresolved: readonly CstUnresolvedItem[];
  /** Present when this instance is a ghost from an inactive preprocessor branch. */
  readonly inactive?: boolean;
}

export interface StaticDeclaration {
  readonly id: string;
  readonly name: string;
  readonly kind: DeclarationKind;
  readonly language: HdlLanguage;
  readonly filePath: string;
  readonly nameSpan: CstSourceSpan;
  readonly declarationSpan: CstSourceSpan;
  /** Present on VHDL architecture declarations; no configuration is inferred. */
  readonly entityName?: string;
  readonly libraryNames?: readonly string[];
  readonly parameters: readonly CstParameter[];
  readonly ports: readonly CstPort[];
  readonly instances: readonly StaticInstance[];
  /** Raw-source ghosts whose ifdef branch is inactive; never elaborated. */
  readonly inactiveInstances?: readonly StaticInstance[];
  readonly unresolved: readonly CstUnresolvedItem[];
}

export interface ParsedDesignFile {
  readonly filePath: string;
  readonly language: HdlLanguage;
  readonly libraryNames?: readonly string[];
  readonly declarations: readonly StaticDeclaration[];
  readonly diagnostics: readonly ProjectDiagnostic[];
}

export type CompilerFilelistOrderedEntry =
  | {
    readonly kind: "source";
    readonly path: string;
    readonly line: number;
  }
  | {
    readonly kind: "nested-filelist";
    readonly path: string;
    readonly line: number;
    readonly option: "-f" | "-F";
  }
  | {
    readonly kind: "include-directory";
    readonly path: string;
    readonly line: number;
  }
  | {
    readonly kind: "define";
    readonly value: string;
    readonly line: number;
  };

export interface CompilerFilelist {
  readonly path: string;
  readonly orderedEntries: readonly CompilerFilelistOrderedEntry[];
  readonly files: readonly string[];
  readonly nestedFilelists: readonly string[];
  readonly includeDirectories: readonly string[];
  readonly defines: readonly string[];
  readonly diagnostics: readonly ProjectDiagnostic[];
}

export interface VhdlLibrary {
  readonly name: string;
  readonly files: readonly string[];
  readonly dependencies: readonly string[];
}

export interface VhdlProjectConfiguration {
  readonly path: string;
  readonly libraries: readonly VhdlLibrary[];
  readonly diagnostics: readonly ProjectDiagnostic[];
}

export interface ProjectConfiguration {
  readonly root: string;
  readonly veribleFilelist?: string;
  readonly vhdlConfiguration?: string;
  readonly veribleFiles?: readonly string[];
  /** Authoritative sources from a parsed project file, such as a Vivado .xpr. */
  readonly explicitSources?: readonly ProjectSourceFile[];
  readonly includeDirectories?: readonly string[];
  readonly defines?: readonly string[];
  readonly compilerFilelists: readonly CompilerFilelist[];
  readonly vhdlLibraries: readonly VhdlLibrary[];
  readonly diagnostics: readonly ProjectDiagnostic[];
}

export interface ProjectCompilationContext {
  readonly root: string;
  readonly sources: readonly ProjectSourceFile[];
  readonly orderedSources: readonly ProjectSourceFile[];
  readonly compilerFilelists: readonly CompilerFilelist[];
  readonly includeDirectories: readonly string[];
  readonly defines: readonly string[];
  readonly vhdlLibraries: readonly VhdlLibrary[];
  readonly diagnostics: readonly ProjectDiagnostic[];
  readonly truncated: boolean;
}

export type ProjectIndexStatus =
  | "idle"
  | "indexing"
  | "ready"
  | "missing-tool"
  | "cancelled"
  | "failed";

export interface ProjectSnapshot {
  readonly root: string;
  readonly generation: number;
  readonly status: ProjectIndexStatus;
  readonly startedAt?: number;
  readonly completedAt?: number;
  readonly durationMs?: number;
  readonly sources: readonly ProjectSourceFile[];
  readonly declarations: readonly StaticDeclaration[];
  readonly diagnostics: readonly ProjectDiagnostic[];
  readonly topDeclarationId?: string;
  readonly truncated: boolean;
}

export type HierarchyResolveState =
  | "resolved"
  | "unresolved"
  | "ambiguous"
  | "cycle";

export interface HierarchyNode {
  readonly key: string;
  readonly label: string;
  readonly declarationId?: string;
  readonly instance?: StaticInstance;
  readonly state: HierarchyResolveState;
  readonly detail?: string;
  /** Gray preprocessor ghost, not an elaborated/resolved hierarchy node. */
  readonly inactive?: boolean;
  readonly children: readonly HierarchyNode[];
}

export interface ProjectChange {
  readonly kind: "create" | "change" | "delete" | "rename" | "configuration";
  readonly filePath: string;
  readonly oldFilePath?: string;
}
