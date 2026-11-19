import { canonicalPath } from "./PathUtils";
import type { DeclarationKind, HdlLanguage } from "./ProjectTypes";

/**
 * Pure, source-level reverse dependency and test-impact model.
 *
 * The model only follows explicit static instances extracted from the CST (or
 * the VHDL source model). It never expands generate branches, selects VHDL
 * configurations, or claims elaboration/simulation coverage. Unresolved and
 * ambiguous instance bindings are preserved as edges for inspection but never
 * become resolved dependents, so an impact query never pretends to know a
 * binding that the static index cannot prove.
 *
 * This module must stay free of VS Code imports, file-system access, commands,
 * and workspace writes so it can be reused by read-only commands and tests.
 */

export type ImpactLanguageFamily = "verilog" | "vhdl";
export type ImpactEdgeOutcome = "resolved" | "unresolved" | "ambiguous";
export type TestbenchDetectionReason = "name" | "path";

/**
 * Narrow structural instance input. A `StaticInstance` satisfies this shape, so
 * callers can pass project declarations directly without adapting them.
 */
export interface ImpactInstanceInput {
  readonly name: string;
  readonly typeName: string;
  readonly library?: string;
}

/**
 * Narrow structural declaration input. A `StaticDeclaration` satisfies this
 * shape. `entityName` is only read for VHDL architecture ownership linking.
 */
export interface ImpactDeclarationInput {
  readonly id: string;
  readonly name: string;
  readonly kind: DeclarationKind;
  readonly language: HdlLanguage;
  readonly filePath: string;
  readonly entityName?: string;
  readonly libraryNames?: readonly string[];
  readonly instances: readonly ImpactInstanceInput[];
}

/** One source-level instance edge, whether or not the binding resolved. */
export interface ImpactInstanceEdge {
  readonly parentDeclarationId: string;
  readonly parentName: string;
  /** Instance name as written in the parent declaration. */
  readonly instanceName: string;
  /** Type name as written in the parent declaration. */
  readonly typeName: string;
  /** File that contains the parent declaration (and therefore the instance). */
  readonly filePath: string;
  readonly outcome: ImpactEdgeOutcome;
  /** Set only for `resolved` edges. */
  readonly childDeclarationId?: string;
  /** Set only for `resolved` edges. */
  readonly childName?: string;
  /** Sorted candidate declaration ids for `ambiguous` edges. */
  readonly candidateDeclarationIds?: readonly string[];
  /** Human-readable reason for an unresolved or ambiguous binding. */
  readonly detail?: string;
}

/** Static summary for one declaration in the impact model. */
export interface ImpactDeclarationNode {
  readonly declarationId: string;
  readonly name: string;
  readonly kind: DeclarationKind;
  readonly language: HdlLanguage;
  readonly filePath: string;
  /** True when declaration kind and conservative name/path heuristics agree. */
  readonly testbench: boolean;
  /** Which heuristics matched; empty for non-testbench declarations. */
  readonly testbenchReasons: readonly TestbenchDetectionReason[];
  /**
   * True for a module/entity declaration that no instance edge can bind to,
   * including ambiguous candidates. Ambiguous bindings are not proven
   * children, but they stop us from confidently calling a declaration a root.
   */
  readonly root: boolean;
}

/** One declaration in a testbench-to-change chain, ordered from testbench down. */
export interface ImpactPathEntry {
  readonly declarationId: string;
  readonly name: string;
  readonly kind: DeclarationKind;
  readonly filePath: string;
}

/** A testbench that depends (directly or transitively) on a changed target. */
export interface AffectedTestbench {
  readonly declarationId: string;
  readonly name: string;
  readonly filePath: string;
  readonly language: HdlLanguage;
  /** Whether the testbench itself has no instance dependents. */
  readonly root: boolean;
  readonly testbenchReasons: readonly TestbenchDetectionReason[];
  /** Shortest dependency/ownership path from the testbench to the change. */
  readonly chain: readonly ImpactPathEntry[];
  /** `chain` names joined with ` -> ` for display. */
  readonly chainText: string;
}

/** A changed declaration id or changed file path, matched case-canonically. */
export type ImpactChange =
  | { readonly declarationId: string }
  | { readonly filePath: string };

interface TraversalSeed {
  readonly nodeId: string;
  /** Declarations below the seed that complete a chain, such as an architecture. */
  readonly tail: readonly ImpactDeclarationNode[];
}

interface TestbenchDetection {
  readonly node: ImpactDeclarationNode;
  /** True when the traversal reached an architecture owned by the testbench. */
  readonly includeOwner: boolean;
}

const CANDIDATE_KINDS: Readonly<Record<ImpactLanguageFamily, readonly DeclarationKind[]>> = {
  verilog: ["module", "interface"],
  vhdl: ["entity"],
};

const EMPTY_DETAIL_MISSING_TYPE =
  "The static model does not expose an explicit instance type.";

function compareStrings(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function languageFamily(language: HdlLanguage): ImpactLanguageFamily {
  return language === "vhdl" ? "vhdl" : "verilog";
}

/** VHDL basic identifiers compare case-insensitively; extended identifiers do not. */
function vhdlIdentifierKey(name: string): string {
  return name.length >= 2 && name.startsWith("\\") && name.endsWith("\\")
    ? `extended\0${name}`
    : `basic\0${name.toLowerCase()}`;
}

function nameKey(family: ImpactLanguageFamily, name: string): string {
  return family === "vhdl"
    ? `${family}\0${vhdlIdentifierKey(name)}`
    : `${family}\0${name}`;
}

/**
 * Conservative testbench name heuristics: `testbench` substring, `tb_`/`test_`
 * prefixes, and `_tb`/`_test` suffixes. A short bare `tb` or `test` is not
 * enough, which keeps a module named `test` from being reported as a testbench.
 */
function matchesTestbenchName(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.includes("testbench")
    || lower.startsWith("tb_")
    || lower.startsWith("test_")
    || lower.endsWith("_tb")
    || lower.endsWith("_test");
}

/**
 * Conservative path heuristics: the file stem follows testbench name rules, or
 * a directory segment is exactly `testbench`, `testbenches`, or `tb`.
 */
function matchesTestbenchPath(filePath: string): boolean {
  const segments = filePath.split(/[\\/]+/).filter((segment) => segment.length > 0);
  const fileName = segments[segments.length - 1] ?? "";
  const stem = fileName.replace(/\.[^.]*$/, "");
  if (matchesTestbenchName(stem)) return true;
  const directories = segments.slice(0, -1);
  return directories.some((directory) => {
    const lower = directory.toLowerCase();
    return lower === "testbench" || lower === "testbenches" || lower === "tb";
  });
}

function toPathEntry(node: ImpactDeclarationNode): ImpactPathEntry {
  return {
    declarationId: node.declarationId,
    name: node.name,
    kind: node.kind,
    filePath: node.filePath,
  };
}

function compareChains(
  left: readonly ImpactPathEntry[],
  right: readonly ImpactPathEntry[],
): number {
  if (left.length !== right.length) return left.length - right.length;
  for (let index = 0; index < left.length; index += 1) {
    const compared = compareStrings(
      left[index].declarationId,
      right[index].declarationId,
    );
    if (compared !== 0) return compared;
  }
  return 0;
}

function uniqueDeclarations(
  input: readonly ImpactDeclarationInput[],
): readonly ImpactDeclarationInput[] {
  const seen = new Set<string>();
  const declarations: ImpactDeclarationInput[] = [];
  for (const declaration of input) {
    if (seen.has(declaration.id)) continue;
    seen.add(declaration.id);
    declarations.push(declaration);
  }
  return declarations.sort((left, right) => compareStrings(left.id, right.id));
}

function candidateIndex(
  declarations: readonly ImpactDeclarationInput[],
): ReadonlyMap<string, readonly ImpactDeclarationInput[]> {
  const index = new Map<string, ImpactDeclarationInput[]>();
  for (const declaration of declarations) {
    const family = languageFamily(declaration.language);
    if (!CANDIDATE_KINDS[family].includes(declaration.kind)) continue;
    const key = nameKey(family, declaration.name);
    const bucket = index.get(key) ?? [];
    bucket.push(declaration);
    index.set(key, bucket);
  }
  return index;
}

function buildEdges(
  declarations: readonly ImpactDeclarationInput[],
  candidates: ReadonlyMap<string, readonly ImpactDeclarationInput[]>,
): readonly ImpactInstanceEdge[] {
  const edges: ImpactInstanceEdge[] = [];
  for (const declaration of declarations) {
    const family = languageFamily(declaration.language);
    for (const instance of declaration.instances) {
      const typeName = instance.typeName.trim();
      const base = {
        parentDeclarationId: declaration.id,
        parentName: declaration.name,
        instanceName: instance.name,
        typeName,
        filePath: declaration.filePath,
      };
      if (!typeName) {
        edges.push({
          ...base,
          outcome: "unresolved",
          detail: EMPTY_DETAIL_MISSING_TYPE,
        });
        continue;
      }
      const matches = candidates.get(nameKey(family, typeName)) ?? [];
      if (matches.length === 0) {
        edges.push({
          ...base,
          outcome: "unresolved",
          detail: `No ${CANDIDATE_KINDS[family].join("/")} declaration named ${typeName} is visible to ${declaration.name} in this source-level index.`,
        });
        continue;
      }
      if (matches.length > 1) {
        const candidateIds = matches
          .map((candidate) => candidate.id)
          .sort(compareStrings);
        edges.push({
          ...base,
          outcome: "ambiguous",
          candidateDeclarationIds: candidateIds,
          detail: `${typeName} has ${String(matches.length)} candidate declarations: ${candidateIds.join(", ")}.`,
        });
        continue;
      }
      const target = matches[0];
      edges.push({
        ...base,
        outcome: "resolved",
        childDeclarationId: target.id,
        childName: target.name,
      });
    }
  }
  return edges;
}

function buildDependents(
  edges: readonly ImpactInstanceEdge[],
): ReadonlyMap<string, readonly string[]> {
  const sets = new Map<string, Set<string>>();
  for (const edge of edges) {
    if (edge.outcome !== "resolved" || edge.childDeclarationId === undefined) continue;
    const parents = sets.get(edge.childDeclarationId) ?? new Set<string>();
    parents.add(edge.parentDeclarationId);
    sets.set(edge.childDeclarationId, parents);
  }
  const dependents = new Map<string, readonly string[]>();
  for (const childId of [...sets.keys()].sort(compareStrings)) {
    dependents.set(
      childId,
      [...(sets.get(childId) ?? new Set<string>())].sort(compareStrings),
    );
  }
  return dependents;
}

function buildArchitectureOwners(
  declarations: readonly ImpactDeclarationInput[],
): ReadonlyMap<string, string> {
  const entitiesByName = new Map<string, string[]>();
  for (const declaration of declarations) {
    if (declaration.kind !== "entity" || declaration.language !== "vhdl") continue;
    const key = vhdlIdentifierKey(declaration.name);
    const bucket = entitiesByName.get(key) ?? [];
    bucket.push(declaration.id);
    entitiesByName.set(key, bucket);
  }
  const owners = new Map<string, string>();
  for (const declaration of declarations) {
    if (declaration.kind !== "architecture" || declaration.language !== "vhdl") continue;
    const entityName = declaration.entityName?.trim();
    if (!entityName) continue;
    const matches = entitiesByName.get(vhdlIdentifierKey(entityName)) ?? [];
    if (matches.length === 1) owners.set(declaration.id, matches[0]);
  }
  return owners;
}

function compareAffected(left: AffectedTestbench, right: AffectedTestbench): number {
  if (left.root !== right.root) return left.root ? -1 : 1;
  const byFile = compareStrings(
    canonicalPath(left.filePath),
    canonicalPath(right.filePath),
  );
  if (byFile !== 0) return byFile;
  const byName = compareStrings(left.name, right.name);
  if (byName !== 0) return byName;
  return compareStrings(left.declarationId, right.declarationId);
}

/**
 * Immutable reverse-dependency graph over static declarations.
 *
 * Build with {@link ImpactAnalysis.build} (or {@link analyzeImpact}) and use
 * {@link affectedTestbenches} to find the testbenches that should run after a
 * declaration or file changes.
 */
export class ImpactAnalysis {
  private readonly nodesById: ReadonlyMap<string, ImpactDeclarationNode>;
  private readonly architectureOwner: ReadonlyMap<string, string>;

  private constructor(
    public readonly nodes: readonly ImpactDeclarationNode[],
    public readonly edges: readonly ImpactInstanceEdge[],
    public readonly dependents: ReadonlyMap<string, readonly string[]>,
    public readonly roots: readonly ImpactDeclarationNode[],
    public readonly testbenches: readonly ImpactDeclarationNode[],
    nodesById: ReadonlyMap<string, ImpactDeclarationNode>,
    architectureOwner: ReadonlyMap<string, string>,
  ) {
    this.nodesById = nodesById;
    this.architectureOwner = architectureOwner;
  }

  public static build(
    input: readonly ImpactDeclarationInput[],
  ): ImpactAnalysis {
    const declarations = uniqueDeclarations(input);
    const edges = buildEdges(declarations, candidateIndex(declarations));
    const potentialIncoming = new Set<string>();
    for (const edge of edges) {
      if (edge.outcome === "resolved" && edge.childDeclarationId !== undefined) {
        potentialIncoming.add(edge.childDeclarationId);
      } else if (edge.outcome === "ambiguous") {
        for (const candidateId of edge.candidateDeclarationIds ?? []) {
          potentialIncoming.add(candidateId);
        }
      }
    }
    const nodes = declarations.map((declaration): ImpactDeclarationNode => {
      const reasons: TestbenchDetectionReason[] = [];
      if (matchesTestbenchName(declaration.name)) reasons.push("name");
      if (matchesTestbenchPath(declaration.filePath)) reasons.push("path");
      const isTestbench = (
        declaration.kind === "module" || declaration.kind === "entity"
      ) && reasons.length > 0;
      return {
        declarationId: declaration.id,
        name: declaration.name,
        kind: declaration.kind,
        language: declaration.language,
        filePath: declaration.filePath,
        testbench: isTestbench,
        testbenchReasons: isTestbench ? reasons : [],
        root: (
          declaration.kind === "module" || declaration.kind === "entity"
        ) && !potentialIncoming.has(declaration.id),
      };
    });
    const nodesById = new Map<string, ImpactDeclarationNode>(
      nodes.map((node) => [node.declarationId, node]),
    );
    return new ImpactAnalysis(
      nodes,
      edges,
      buildDependents(edges),
      nodes.filter((node) => node.root),
      nodes.filter((node) => node.testbench),
      nodesById,
      buildArchitectureOwners(declarations),
    );
  }

  /** Look up one declaration summary by id. */
  public declaration(declarationId: string): ImpactDeclarationNode | undefined {
    return this.nodesById.get(declarationId);
  }

  /** Declarations whose file matches the path case-canonically. */
  public declarationsInFile(filePath: string): readonly ImpactDeclarationNode[] {
    const normalized = canonicalPath(filePath);
    return this.nodes.filter((node) =>
      canonicalPath(node.filePath) === normalized);
  }

  /** Resolved parent declaration ids for a child declaration, sorted. */
  public dependentsOf(declarationId: string): readonly string[] {
    return this.dependents.get(declarationId) ?? [];
  }

  /** Testbenches affected by a changed declaration id. */
  public affectedTestbenchesByDeclaration(
    declarationId: string,
  ): readonly AffectedTestbench[] {
    return this.affectedTestbenches({ declarationId });
  }

  /** Testbenches affected by a changed file path (all declarations it defines). */
  public affectedTestbenchesByFile(
    filePath: string,
  ): readonly AffectedTestbench[] {
    return this.affectedTestbenches({ filePath });
  }

  /**
   * Return the testbenches that depend on a changed declaration or file.
   *
   * Each result carries the shortest chain from the testbench down to the
   * change. Testbench detection also maps a VHDL architecture to its entity, so
   * an architecture change reports the testbench entity with the architecture
   * at the end of the chain. Unknown ids or files return an empty list because
   * this query is intentionally total and read-only.
   */
  public affectedTestbenches(
    change: ImpactChange,
  ): readonly AffectedTestbench[] {
    const seeds = "declarationId" in change
      ? this.declarationSeeds(change.declarationId)
      : this.fileSeeds(change.filePath);
    if (seeds.length === 0) return [];
    return this.traverse(seeds);
  }

  private declarationSeeds(declarationId: string): readonly TraversalSeed[] {
    const node = this.nodesById.get(declarationId);
    return node === undefined
      ? []
      : this.seedsForNodes([node]);
  }

  private fileSeeds(filePath: string): readonly TraversalSeed[] {
    return this.seedsForNodes(this.declarationsInFile(filePath));
  }

  private seedsForNodes(
    nodes: readonly ImpactDeclarationNode[],
  ): readonly TraversalSeed[] {
    const seeds: TraversalSeed[] = [];
    const seeded = new Set<string>();
    const add = (
      nodeId: string,
      tail: readonly ImpactDeclarationNode[],
    ): void => {
      if (seeded.has(nodeId)) return;
      seeded.add(nodeId);
      seeds.push({ nodeId, tail });
    };
    // Directly changed declarations win over architecture ownership tails, so a
    // file change that includes both an entity and its architecture reports the
    // entity change directly instead of synthesising a redundant tail.
    for (const node of nodes) {
      if (node.kind !== "architecture") add(node.declarationId, []);
    }
    for (const node of nodes) {
      if (node.kind !== "architecture") continue;
      const ownerId = this.architectureOwner.get(node.declarationId);
      if (ownerId !== undefined && this.nodesById.has(ownerId)) {
        add(ownerId, [node]);
      } else {
        add(node.declarationId, []);
      }
    }
    return seeds;
  }

  private traverse(seeds: readonly TraversalSeed[]): readonly AffectedTestbench[] {
    const cameFrom = new Map<string, string | undefined>();
    const seedTails = new Map<string, readonly ImpactDeclarationNode[]>();
    const queue: string[] = [];
    for (const seed of seeds) {
      if (cameFrom.has(seed.nodeId)) continue;
      cameFrom.set(seed.nodeId, undefined);
      seedTails.set(seed.nodeId, seed.tail);
      queue.push(seed.nodeId);
    }
    const affected = new Map<string, AffectedTestbench>();
    for (let index = 0; index < queue.length; index += 1) {
      const current = queue[index];
      const detection = this.testbenchFor(current);
      if (detection !== undefined) {
        const path = this.chainTo(current, cameFrom, seedTails);
        const chain = detection.includeOwner
          ? [toPathEntry(detection.node), ...path]
          : path;
        this.mergeAffected(affected, detection.node, chain);
      }
      for (const neighbor of this.traversalNeighbors(current)) {
        if (cameFrom.has(neighbor)) continue;
        cameFrom.set(neighbor, current);
        queue.push(neighbor);
      }
    }
    return [...affected.values()].sort(compareAffected);
  }

  private traversalNeighbors(nodeId: string): readonly string[] {
    const neighbors = new Set<string>(this.dependentsOf(nodeId));
    const ownerId = this.architectureOwner.get(nodeId);
    if (ownerId !== undefined) neighbors.add(ownerId);
    return [...neighbors].sort(compareStrings);
  }

  private testbenchFor(nodeId: string): TestbenchDetection | undefined {
    const node = this.nodesById.get(nodeId);
    if (node === undefined) return undefined;
    if (node.testbench) return { node, includeOwner: false };
    if (node.kind !== "architecture") return undefined;
    const ownerId = this.architectureOwner.get(node.declarationId);
    const owner = ownerId === undefined ? undefined : this.nodesById.get(ownerId);
    return owner?.testbench ? { node: owner, includeOwner: true } : undefined;
  }

  private chainTo(
    nodeId: string,
    cameFrom: ReadonlyMap<string, string | undefined>,
    seedTails: ReadonlyMap<string, readonly ImpactDeclarationNode[]>,
  ): readonly ImpactPathEntry[] {
    const chainNodes: ImpactDeclarationNode[] = [];
    const visited = new Set<string>();
    let cursor: string | undefined = nodeId;
    while (cursor !== undefined) {
      if (visited.has(cursor)) break;
      visited.add(cursor);
      const node = this.nodesById.get(cursor);
      if (node !== undefined) chainNodes.push(node);
      cursor = cameFrom.get(cursor);
    }
    const terminal = chainNodes[chainNodes.length - 1];
    const tail = terminal === undefined
      ? []
      : seedTails.get(terminal.declarationId) ?? [];
    return [...chainNodes, ...tail].map(toPathEntry);
  }

  private mergeAffected(
    affected: Map<string, AffectedTestbench>,
    node: ImpactDeclarationNode,
    chain: readonly ImpactPathEntry[],
  ): void {
    const existing = affected.get(node.declarationId);
    if (existing !== undefined && compareChains(chain, existing.chain) >= 0) return;
    affected.set(node.declarationId, {
      declarationId: node.declarationId,
      name: node.name,
      filePath: node.filePath,
      language: node.language,
      root: node.root,
      testbenchReasons: node.testbenchReasons,
      chain,
      chainText: chain.map((entry) => entry.name).join(" -> "),
    });
  }
}

/** Convenience wrapper around {@link ImpactAnalysis.build}. */
export function analyzeImpact(
  declarations: readonly ImpactDeclarationInput[],
): ImpactAnalysis {
  return ImpactAnalysis.build(declarations);
}
