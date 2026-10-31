export interface SourcePosition {
  /** Zero-based UTF-16 offset into the source text. */
  readonly offset: number;
  /** One-based source line. */
  readonly line: number;
  /** One-based UTF-16 column. */
  readonly column: number;
}

export interface SourceSpan {
  readonly start: SourcePosition;
  readonly end: SourcePosition;
}

export type UcfTokenKind = "word" | "string" | "equals" | "pipe";

export interface UcfToken {
  readonly kind: UcfTokenKind;
  /** Decoded value for strings, source text for other token kinds. */
  readonly value: string;
  readonly raw: string;
  readonly span: SourceSpan;
}

export interface UcfAttribute {
  readonly name: string;
  readonly normalizedName: string;
  readonly hasEquals: boolean;
  readonly valueTokens: readonly UcfToken[];
  /** Decoded values joined with spaces for display and explicit parsing. */
  readonly valueText: string;
  readonly raw: string;
  readonly span: SourceSpan;
}

interface UcfStatementBase {
  readonly index: number;
  readonly keyword: string;
  readonly normalizedKeyword: string;
  readonly tokens: readonly UcfToken[];
  readonly raw: string;
  readonly span: SourceSpan;
}

export interface UcfNetStatement extends UcfStatementBase {
  readonly kind: "net";
  readonly net: UcfToken;
  readonly attributes: readonly UcfAttribute[];
}

export interface UcfTimespecStatement extends UcfStatementBase {
  readonly kind: "timespec";
  readonly name?: UcfToken;
  readonly definitionTokens: readonly UcfToken[];
  readonly definitionText: string;
}

export interface UcfOtherStatement extends UcfStatementBase {
  readonly kind: "other";
}

export type UcfStatement =
  | UcfNetStatement
  | UcfTimespecStatement
  | UcfOtherStatement;

export type UcfParseIssueCode =
  | "comment"
  | "quote"
  | "syntax"
  | "empty-statement";

export interface UcfParseIssue {
  readonly code: UcfParseIssueCode;
  readonly message: string;
  readonly span: SourceSpan;
  readonly statementIndex?: number;
  readonly raw?: string;
}

export interface UcfDocument {
  readonly sourceUri: string;
  readonly sourceText: string;
  readonly statements: readonly UcfStatement[];
  readonly issues: readonly UcfParseIssue[];
}

export type ConstraintPortDirection =
  | "input"
  | "output"
  | "inout"
  | "unknown";

export type ConstraintPortShape =
  | { readonly kind: "scalar" }
  | {
    readonly kind: "vector";
    readonly range: {
      readonly left: number;
      readonly right: number;
    };
  }
  | {
    readonly kind: "ambiguous";
    readonly reason: string;
  };

export interface ConstraintTopPort {
  readonly name: string;
  readonly direction: ConstraintPortDirection;
  readonly shape: ConstraintPortShape;
  readonly typeText?: string;
  readonly dimensions: readonly string[];
}

export interface ConstraintConversionOptions {
  /**
   * Exact top-level port names from an explicit project/top selection.
   * Without this list, NET pin/property statements remain manual.
   */
  readonly knownTopPorts?: readonly ConstraintTopPort[];
  /**
   * Enables the intentionally narrow OFFSET IN ... BEFORE and
   * OFFSET OUT ... AFTER mapping when a recorded period clock exists.
   */
  readonly convertSimpleIoDelay?: boolean;
}

export type ConstraintStatementDisposition =
  | "converted"
  | "partial"
  | "manual";

export type ConstraintConversionStatus =
  | "complete"
  | "partial"
  | "manual"
  | "failed";

export interface ConstraintConversionItem {
  readonly statementIndex: number;
  readonly keyword: string;
  readonly raw: string;
  readonly span: SourceSpan;
  readonly disposition: ConstraintStatementDisposition;
  readonly xdc: readonly string[];
  readonly conflicts?: readonly ConstraintConflict[];
  readonly reason?: string;
}

export interface ConstraintConflict {
  readonly kind: "pin-reuse" | "property-reuse" | "pull-mode";
  readonly message: string;
  readonly otherStatementIndex: number;
  readonly otherSpan: SourceSpan;
  readonly otherRaw: string;
}

export interface ConstraintConversionReport {
  readonly sourceUri: string;
  readonly status: ConstraintConversionStatus;
  readonly statementCount: number;
  readonly convertedCount: number;
  readonly partialCount: number;
  readonly manualCount: number;
  readonly issues: readonly UcfParseIssue[];
  readonly items: readonly ConstraintConversionItem[];
}

export interface ConstraintConversionResult {
  readonly xdc: string;
  readonly report: ConstraintConversionReport;
  readonly reportMarkdown: string;
}

export interface ConstraintPreview {
  readonly conversion: ConstraintConversionResult;
  readonly sourceVersion: number;
  readonly xdcDocumentUri: string;
  readonly xdcDocumentVersion: number;
  readonly reportDocumentUri: string;
  readonly reportDocumentVersion: number;
}

export type ConstraintPreviewOutcome =
  | {
      readonly state: "preview";
      readonly preview: ConstraintPreview;
    }
  | {
      readonly state: "cancelled" | "stale" | "invalid-source";
      readonly message: string;
    };

export type ConstraintSaveOutcome =
  | {
      readonly state: "saved";
      readonly targetUri: string;
      readonly conversion: ConstraintConversionResult;
    }
  | {
      readonly state:
        | "cancelled"
        | "stale"
        | "existing"
        | "invalid-target";
      readonly message: string;
    };
