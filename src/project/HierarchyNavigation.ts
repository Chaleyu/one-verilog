/**
 * Pure, source-level parent/child navigation over static HDL declarations.
 *
 * The module consumes the same declaration/instance shape that
 * `StaticProjectIndex` produces (`nameSpan`/`declarationSpan` positions plus
 * explicit instance types), but keeps its own narrow input types so it never
 * imports VS Code and can be reused by read-only commands and tests.
 *
 * Resolution is deliberately static. Instance types bind by name within one
 * language family (`module` for Verilog/SystemVerilog, `entity` for VHDL).
 * Duplicate declarations stay visible as deterministic `ambiguous` targets;
 * unresolved instances are omitted instead of being guessed. Generate branches
 * are not elaborated, VHDL configurations/architectures are not selected, and
 * VHDL library filtering only honours an explicit non-`work` instance library.
 *
 * Cycles are handled two ways: `parentTargets`/`childTargets` suppress the
 * current declaration and any `visited` declaration by default (so a caller can
 * walk repeatedly without looping), and `cycleTarget` returns the deterministic
 * first target that would close such a cycle.
 */
import { canonicalPath } from "./PathUtils";
import type { DeclarationKind, HdlLanguage } from "./ProjectTypes";

/** Zero-based source location; the shape matches `CstSourceLocation`. */
export interface HierarchySourceLocation {
  /** UTF-16 offset, suitable for JavaScript strings and VS Code positions. */
  readonly offset: number;
  /** Zero-based line number. */
  readonly line: number;
  /** Zero-based UTF-16 column. */
  readonly column: number;
}

export interface HierarchySourceSpan {
  readonly start: HierarchySourceLocation;
  readonly end: HierarchySourceLocation;
}

/** Narrow instance input; a `StaticInstance` satisfies this shape. */
export interface HierarchyNavigationInstance {
  readonly name: string;
  readonly typeName: string;
  /** File containing the instance; defaults to the owning declaration's file. */
  readonly filePath?: string;
  readonly nameSpan?: HierarchySourceSpan;
  readonly declarationSpan?: HierarchySourceSpan;
  /** VHDL instance library; only explicit non-`work` values filter candidates. */
  readonly library?: string;
}

/** Narrow declaration input; a `StaticDeclaration` satisfies this shape. */
export interface HierarchyNavigationDeclaration {
  readonly id: string;
  readonly name: string;
  readonly kind: DeclarationKind;
  readonly language: HdlLanguage;
  readonly filePath: string;
  readonly nameSpan?: HierarchySourceSpan;
  /** Full declaration span, used to find the enclosing declaration from a cursor. */
  readonly declarationSpan?: HierarchySourceSpan;
  readonly entityName?: string;
  readonly libraryNames?: readonly string[];
  readonly instances?: readonly HierarchyNavigationInstance[];
}

export type HierarchyDirection = "parent" | "child";

export interface HierarchyTargetOptions {
  /**
   * Declaration ids already on the navigation path. Their targets are omitted
   * unless {@link includeCycles} is true.
   */
  readonly visited?: readonly string[];
  /** Include self/visited targets instead of suppressing them. Default false. */
  readonly includeCycles?: boolean;
}

/** One navigable declaration, with the instance that links it to the query. */
export interface HierarchyNavigationTarget {
  readonly direction: HierarchyDirection;
  readonly declarationId: string;
  readonly declarationName: string;
  readonly declarationKind: DeclarationKind;
  readonly language: HdlLanguage;
  /** File of `declarationName`; jump target for the command. */
  readonly filePath: string;
  /** Zero-based line of the declaration name; use directly with VS Code. */
  readonly line: number;
  /** Zero-based UTF-16 column of the declaration name. */
  readonly column: number;
  /** Instance name in the parent block (the current block for child targets). */
  readonly instanceName: string;
  /** Type name written on the instance. */
  readonly typeName: string;
  /** File containing the linking instance. */
  readonly instanceFilePath: string;
  /** Zero-based line of the linking instance name, when a span is available. */
  readonly instanceLine?: number;
  /** Zero-based UTF-16 column of the linking instance name. */
  readonly instanceColumn?: number;
  /** `ambiguous` when the type name matches more than one declaration. */
  readonly outcome: "resolved" | "ambiguous";
}

type LanguageFamily = "verilog" | "vhdl";

const CANDIDATE_KINDS: Readonly<Record<LanguageFamily, DeclarationKind>> = {
  verilog: "module",
  vhdl: "entity",
};

function languageFamily(language: HdlLanguage): LanguageFamily {
  return language === "vhdl" ? "vhdl" : "verilog";
}

/** VHDL basic identifiers are case-insensitive; extended identifiers are not. */
function identifierKey(family: LanguageFamily, name: string): string {
  if (family !== "vhdl") return `exact\0${name}`;
  return name.length >= 2 && name.startsWith("\\") && name.endsWith("\\")
    ? `extended\0${name}`
    : `basic\0${name.toLowerCase()}`;
}

function nameKey(family: LanguageFamily, name: string): string {
  return `${family}\0${identifierKey(family, name.trim())}`;
}

function compareNumbers(left: number, right: number): number {
  return left === right ? 0 : left < right ? -1 : 1;
}

function compareStrings(left: string, right: string): number {
  return left === right ? 0 : left < right ? -1 : 1;
}

function uniqueDeclarations(
  input: readonly HierarchyNavigationDeclaration[],
): readonly HierarchyNavigationDeclaration[] {
  const seen = new Set<string>();
  const declarations: HierarchyNavigationDeclaration[] = [];
  for (const declaration of input) {
    if (seen.has(declaration.id)) continue;
    seen.add(declaration.id);
    declarations.push(declaration);
  }
  return declarations;
}

function declarationNamePosition(
  declaration: HierarchyNavigationDeclaration,
): { readonly line: number; readonly column: number } {
  const span = declaration.nameSpan ?? declaration.declarationSpan;
  return span === undefined
    ? { line: 0, column: 0 }
    : { line: span.start.line, column: span.start.column };
}

function compareDeclarations(
  left: HierarchyNavigationDeclaration,
  right: HierarchyNavigationDeclaration,
): number {
  const leftPosition = declarationNamePosition(left);
  const rightPosition = declarationNamePosition(right);
  return compareStrings(canonicalPath(left.filePath), canonicalPath(right.filePath))
    || compareNumbers(leftPosition.line, rightPosition.line)
    || compareNumbers(leftPosition.column, rightPosition.column)
    || compareStrings(left.id, right.id);
}

function compareTargets(
  left: HierarchyNavigationTarget,
  right: HierarchyNavigationTarget,
): number {
  return compareNumbers(left.instanceLine ?? -1, right.instanceLine ?? -1)
    || compareNumbers(left.instanceColumn ?? -1, right.instanceColumn ?? -1)
    || compareStrings(canonicalPath(left.filePath), canonicalPath(right.filePath))
    || compareNumbers(left.line, right.line)
    || compareNumbers(left.column, right.column)
    || compareStrings(left.declarationId, right.declarationId)
    || compareStrings(left.instanceName, right.instanceName);
}

function targetKey(target: HierarchyNavigationTarget): string {
  return [
    target.direction,
    target.declarationId,
    target.instanceName,
    target.instanceFilePath,
    target.instanceLine ?? "",
    target.instanceColumn ?? "",
  ].join("\u0000");
}

function containingSpanLength(
  span: HierarchySourceSpan | undefined,
  offset: number,
): number | undefined {
  if (span === undefined) return undefined;
  return span.start.offset <= offset && offset <= span.end.offset
    ? span.end.offset - span.start.offset
    : undefined;
}

/**
 * Find the declaration enclosing a cursor position in one file. A full
 * `declarationSpan` lets a cursor anywhere in the module body resolve; when only
 * a name span is supplied, the cursor must be on the declaration name. The most
 * specific (smallest) containing span wins, and ties break by source order and
 * id so duplicate inputs remain deterministic.
 */
export function findCurrentDeclaration(
  declarations: readonly HierarchyNavigationDeclaration[],
  filePath: string,
  offset: number,
): HierarchyNavigationDeclaration | undefined {
  if (!Number.isFinite(offset) || offset < 0) return undefined;
  const normalized = canonicalPath(filePath);
  const matches: { readonly declaration: HierarchyNavigationDeclaration; readonly spanLength: number }[] = [];
  for (const declaration of uniqueDeclarations(declarations)) {
    if (canonicalPath(declaration.filePath) !== normalized) continue;
    const nameLength = containingSpanLength(declaration.nameSpan, offset);
    const bodyLength = containingSpanLength(declaration.declarationSpan, offset);
    const spanLength = nameLength === undefined
      ? bodyLength
      : bodyLength === undefined
        ? nameLength
        : Math.min(nameLength, bodyLength);
    if (spanLength === undefined) continue;
    matches.push({ declaration, spanLength });
  }
  matches.sort((left, right) =>
    compareNumbers(left.spanLength, right.spanLength)
    || compareDeclarations(left.declaration, right.declaration));
  return matches[0]?.declaration;
}

function makeTarget(
  direction: HierarchyDirection,
  declaration: HierarchyNavigationDeclaration,
  instance: HierarchyNavigationInstance,
  instanceOwnerFilePath: string,
  outcome: HierarchyNavigationTarget["outcome"],
): HierarchyNavigationTarget {
  const namePosition = declarationNamePosition(declaration);
  const instanceSpan = instance.nameSpan ?? instance.declarationSpan;
  return {
    direction,
    declarationId: declaration.id,
    declarationName: declaration.name,
    declarationKind: declaration.kind,
    language: declaration.language,
    filePath: declaration.filePath,
    line: namePosition.line,
    column: namePosition.column,
    instanceName: instance.name,
    typeName: instance.typeName.trim(),
    instanceFilePath: instance.filePath ?? instanceOwnerFilePath,
    ...(instanceSpan === undefined
      ? {}
      : { instanceLine: instanceSpan.start.line, instanceColumn: instanceSpan.start.column }),
    outcome,
  };
}

/**
 * Index-backed hierarchy navigation. Build once per project snapshot, then
 * query the same declarations repeatedly. Construction deduplicates ids and
 * sorts candidate buckets so every result is independent of input order.
 */
export class HierarchyNavigationIndex {
  public readonly declarations: readonly HierarchyNavigationDeclaration[];
  private readonly byId: ReadonlyMap<string, HierarchyNavigationDeclaration>;
  private readonly candidatesByKey: ReadonlyMap<string, readonly HierarchyNavigationDeclaration[]>;

  public constructor(input: readonly HierarchyNavigationDeclaration[]) {
    this.declarations = uniqueDeclarations(input);
    const byId = new Map<string, HierarchyNavigationDeclaration>();
    const candidates = new Map<string, HierarchyNavigationDeclaration[]>();
    for (const declaration of this.declarations) {
      byId.set(declaration.id, declaration);
      const family = languageFamily(declaration.language);
      if (declaration.kind !== CANDIDATE_KINDS[family]) continue;
      const key = nameKey(family, declaration.name);
      const bucket = candidates.get(key) ?? [];
      bucket.push(declaration);
      candidates.set(key, bucket);
    }
    for (const bucket of candidates.values()) bucket.sort(compareDeclarations);
    this.byId = byId;
    this.candidatesByKey = candidates;
  }

  public declarationById(declarationId: string): HierarchyNavigationDeclaration | undefined {
    return this.byId.get(declarationId);
  }

  /** Convenience wrapper for {@link findCurrentDeclaration}. */
  public declarationAt(filePath: string, offset: number): HierarchyNavigationDeclaration | undefined {
    return findCurrentDeclaration(this.declarations, filePath, offset);
  }

  /**
   * Declarations that directly instantiate `current`. Each parent instance is a
   * separate target so multiple call sites remain navigable. Self/visited
   * declarations are suppressed unless `includeCycles` is true.
   */
  public parentTargets(
    current: HierarchyNavigationDeclaration,
    options: HierarchyTargetOptions = {},
  ): readonly HierarchyNavigationTarget[] {
    const targets: HierarchyNavigationTarget[] = [];
    const keys = new Set<string>();
    const visited = new Set(options.visited ?? []);
    for (const declaration of this.declarations) {
      for (const instance of declaration.instances ?? []) {
        if (instance.typeName.trim() === "") continue;
        const candidates = this.candidatesFor(instance, declaration);
        if (!this.bindsCurrent(candidates, current, declaration)) continue;
        const target = makeTarget(
          "parent",
          declaration,
          instance,
          declaration.filePath,
          candidates.length > 1 ? "ambiguous" : "resolved",
        );
        this.retain(target, targets, keys, current, options, visited);
      }
    }
    return targets.sort(compareTargets);
  }

  /**
   * Declarations instantiated by `current`. A type with multiple matching
   * declarations yields one deterministic `ambiguous` target per candidate;
   * unresolved instances produce no target because there is nowhere to jump.
   */
  public childTargets(
    current: HierarchyNavigationDeclaration,
    options: HierarchyTargetOptions = {},
  ): readonly HierarchyNavigationTarget[] {
    const targets: HierarchyNavigationTarget[] = [];
    const keys = new Set<string>();
    const visited = new Set(options.visited ?? []);
    for (const instance of current.instances ?? []) {
      if (instance.typeName.trim() === "") continue;
      const candidates = this.candidatesFor(instance, current);
      for (const candidate of candidates) {
        const target = makeTarget(
          "child",
          candidate,
          instance,
          current.filePath,
          candidates.length > 1 ? "ambiguous" : "resolved",
        );
        this.retain(target, targets, keys, current, options, visited);
      }
    }
    return targets.sort(compareTargets);
  }

  /**
   * Deterministic first target that closes a navigation cycle.
   *
   * With an explicit `visited` path this returns the first direct target whose
   * declaration is the current one or is already on the path. Without a path it
   * searches the requested direction for a cycle that returns to `current`
   * (for example A instantiates B and B instantiates A) and returns the first
   * direct step on that cycle. A self-instance always qualifies. Returns
   * `undefined` when no cycle through the current declaration exists.
   */
  public cycleTarget(
    current: HierarchyNavigationDeclaration,
    direction: HierarchyDirection,
    options: HierarchyTargetOptions = {},
  ): HierarchyNavigationTarget | undefined {
    const targets = direction === "parent"
      ? this.parentTargets(current, { ...options, includeCycles: true })
      : this.childTargets(current, { ...options, includeCycles: true });
    const visited = new Set(options.visited ?? []);
    if (visited.size > 0) {
      return targets.find((target) =>
        target.declarationId === current.id || visited.has(target.declarationId));
    }
    for (const target of targets) {
      if (target.declarationId === current.id) return target;
      const declaration = this.byId.get(target.declarationId);
      if (declaration === undefined) continue;
      if (this.reachesDeclaration(declaration, current.id, direction, new Set([current.id]))) {
        return target;
      }
    }
    return undefined;
  }

  private reachesDeclaration(
    from: HierarchyNavigationDeclaration,
    targetId: string,
    direction: HierarchyDirection,
    visited: Set<string>,
  ): boolean {
    if (visited.has(from.id)) return false;
    visited.add(from.id);
    const next = direction === "parent"
      ? this.parentTargets(from, { includeCycles: true })
      : this.childTargets(from, { includeCycles: true });
    for (const target of next) {
      if (target.declarationId === targetId) return true;
      const declaration = this.byId.get(target.declarationId);
      if (declaration === undefined) continue;
      if (this.reachesDeclaration(declaration, targetId, direction, visited)) return true;
    }
    return false;
  }

  private candidatesFor(
    instance: HierarchyNavigationInstance,
    owner: HierarchyNavigationDeclaration,
  ): readonly HierarchyNavigationDeclaration[] {
    const family = languageFamily(owner.language);
    const candidates = this.candidatesByKey.get(nameKey(family, instance.typeName)) ?? [];
    if (family !== "vhdl") return candidates;
    const library = instance.library?.trim();
    if (library === undefined || library === "" || library.toLowerCase() === "work") return candidates;
    const requested = library.toLowerCase();
    return candidates.filter((candidate) =>
      (candidate.libraryNames ?? []).some((name) => name.trim().toLowerCase() === requested));
  }

  private bindsCurrent(
    candidates: readonly HierarchyNavigationDeclaration[],
    current: HierarchyNavigationDeclaration,
    parent: HierarchyNavigationDeclaration,
  ): boolean {
    if (candidates.some((candidate) => candidate.id === current.id)) return true;
    // When the queried declaration is not part of the indexed snapshot, fall
    // back to a same-family name match; an indexed id is never re-bound by name.
    if (this.byId.has(current.id)) return false;
    const family = languageFamily(parent.language);
    if (languageFamily(current.language) !== family) return false;
    const currentKey = identifierKey(family, current.name);
    return candidates.some((candidate) =>
      languageFamily(candidate.language) === family
      && identifierKey(family, candidate.name) === currentKey);
  }

  private retain(
    target: HierarchyNavigationTarget,
    targets: HierarchyNavigationTarget[],
    keys: Set<string>,
    current: HierarchyNavigationDeclaration,
    options: HierarchyTargetOptions,
    visited: ReadonlySet<string>,
  ): void {
    if (
      options.includeCycles !== true
      && (target.declarationId === current.id || visited.has(target.declarationId))
    ) {
      return;
    }
    const key = targetKey(target);
    if (keys.has(key)) return;
    keys.add(key);
    targets.push(target);
  }
}

/** Build an index for repeated navigation queries. */
export function buildHierarchyNavigation(
  declarations: readonly HierarchyNavigationDeclaration[],
): HierarchyNavigationIndex {
  return new HierarchyNavigationIndex(declarations);
}

/** One-shot {@link HierarchyNavigationIndex.parentTargets}. */
export function parentTargets(
  declarations: readonly HierarchyNavigationDeclaration[],
  current: HierarchyNavigationDeclaration,
  options: HierarchyTargetOptions = {},
): readonly HierarchyNavigationTarget[] {
  return buildHierarchyNavigation(declarations).parentTargets(current, options);
}

/** One-shot {@link HierarchyNavigationIndex.childTargets}. */
export function childTargets(
  declarations: readonly HierarchyNavigationDeclaration[],
  current: HierarchyNavigationDeclaration,
  options: HierarchyTargetOptions = {},
): readonly HierarchyNavigationTarget[] {
  return buildHierarchyNavigation(declarations).childTargets(current, options);
}

/** One-shot {@link HierarchyNavigationIndex.cycleTarget}. */
export function cycleTarget(
  declarations: readonly HierarchyNavigationDeclaration[],
  current: HierarchyNavigationDeclaration,
  direction: HierarchyDirection,
  options: HierarchyTargetOptions = {},
): HierarchyNavigationTarget | undefined {
  return buildHierarchyNavigation(declarations).cycleTarget(current, direction, options);
}
