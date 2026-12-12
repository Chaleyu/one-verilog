/**
 * Pure model for the Vivado-style project tree.
 *
 * With an .xpr model the tree mirrors Vivado's design/constraints/simulation
 * groups and places the static source hierarchy underneath the top file. Without
 * an .xpr model the static hierarchy is rendered directly, which is the fallback
 * required for ordinary folder workspaces. This module performs no VS Code or
 * filesystem access and never invents hierarchy for IP or block-design internals.
 */

import * as path from "node:path";

import { canonicalPath } from "./PathUtils";
import type {
  HierarchyNode,
  ProjectSnapshot,
  StaticDeclaration,
} from "./ProjectTypes";
import type {
  VivadoProjectModel,
  VivadoProjectSource,
} from "./VivadoProject";

export type ProjectTreeModelKind =
  | "section"
  | "group"
  | "file"
  | "instance"
  | "artifact";

export type ProjectTreeSection = "design" | "constraints" | "simulation";

export interface ProjectTreeModelNode {
  readonly kind: ProjectTreeModelKind;
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly path?: string;
  readonly language?: string;
  readonly hierarchy?: HierarchyNode;
  /** IP or block-design uses an opaque leaf; its internals are not elaborated. */
  readonly artifact?: "IP" | "Block Design" | "Netlist";
  readonly children: readonly ProjectTreeModelNode[];
}

export interface VivadoProjectTreeInput {
  readonly root: string;
  readonly snapshot: ProjectSnapshot;
  readonly hierarchy: readonly HierarchyNode[];
  readonly project?: VivadoProjectModel;
}

const HEADER_EXTENSIONS = new Set([".vh", ".svh"]);
const CONSTRAINT_EXTENSIONS = new Set([".xdc", ".sdc", ".ucf"]);

export function buildProjectTree(
  input: VivadoProjectTreeInput,
): readonly ProjectTreeModelNode[] {
  const project = input.project;
  if (project === undefined) {
    // No .xpr: the requested fallback is the source instance hierarchy itself.
    return hierarchyNodes(input.hierarchy);
  }
  const sections = buildVivadoSections(input.snapshot, input.hierarchy, project);
  return sections.length === 0 ? [] : sections;
}

function buildVivadoSections(
  snapshot: ProjectSnapshot,
  hierarchy: readonly HierarchyNode[],
  project: VivadoProjectModel,
): readonly ProjectTreeModelNode[] {
  const declarations = new Map(snapshot.declarations.map((declaration) => [
    declaration.id,
    declaration,
  ]));
  const sources = project.sources.map((source) => ({
    ...source,
    key: canonicalPath(source.path),
  }));
  const headerSources = sources.filter(source => isHeaderSource(source) && !isSimulationSource(source));
  const simulationSources = sources.filter((source) => isSimulationSource(source));
  const constraintSources = sources.filter((source) => isConstraintSource(source));
  const designSources = sources.filter((source) =>
    !isHeaderSource(source)
    && !isSimulationSource(source)
    && !isConstraintSource(source));

  const designChildren: ProjectTreeModelNode[] = [];
  if (headerSources.length > 0) {
    designChildren.push(group(
      "design.headers",
      "Verilog Header",
      headerSources
        .sort(compareSources)
        .map((source) => fileNode(source, undefined)),
      "Header files from the Vivado project",
    ));
  }

  const simulationKeys = new Set(simulationSources.map(source => source.key));
  for (const source of designSources) simulationKeys.delete(source.key);
  const simulationOnly = (declaration: StaticDeclaration | undefined) =>
    declaration !== undefined && simulationKeys.has(canonicalPath(declaration.filePath));
  const selected = declarations.get(snapshot.topDeclarationId ?? "");
  const topDeclaration = simulationOnly(selected) ? undefined : selected;
  const designRoots = hierarchy.filter(node =>
    !simulationOnly(declarations.get(node.declarationId ?? "")));
  const hierarchyRoots = selectHierarchyRoots(designRoots, topDeclaration);
  const usedFiles = new Set<string>();
  // Every module/entity represented by an instance node is already visible as
  // that node (with its file in the description), so do not duplicate it as a
  // flat Design Sources file.
  const markHierarchyFiles = (nodes: readonly HierarchyNode[]): void => {
    for (const node of nodes) {
      const declaration = node.declarationId === undefined
        ? undefined
        : declarations.get(node.declarationId);
      if (declaration !== undefined) usedFiles.add(canonicalPath(declaration.filePath));
      if (node.instance !== undefined) usedFiles.add(canonicalPath(node.instance.filePath));
      markHierarchyFiles(node.children);
    }
  };
  markHierarchyFiles(hierarchyRoots);
  for (const hierarchyRoot of hierarchyRoots) {
    const declaration = hierarchyRoot.declarationId === undefined
      ? undefined
      : declarations.get(hierarchyRoot.declarationId);
    const sourcePath = declaration?.filePath
      ?? hierarchyRoot.instance?.filePath
      ?? (topDeclaration !== undefined && hierarchyRoot.declarationId === topDeclaration.id
        ? topDeclaration.filePath
        : undefined);
    const source = sourcePath === undefined
      ? undefined
      : sources.find((candidate) => candidate.key === canonicalPath(sourcePath));
    if (source !== undefined) usedFiles.add(source.key);
    designChildren.push({
      ...fileNode(source, declaration ?? topDeclaration, hierarchyRootChildren(hierarchyRoot, project), sourcePath),
      id: "top:" + hierarchyRoot.key,
      hierarchy: hierarchyRoot,
    });
  }

  // A top declaration can be known even when the static hierarchy is empty (for
  // example a source with a missing tool). Keep its file visible.
  if (topDeclaration !== undefined && ![...usedFiles].some((file) =>
    file === canonicalPath(topDeclaration.filePath))) {
    const source = sources.find((candidate) =>
      candidate.key === canonicalPath(topDeclaration.filePath));
    if (source !== undefined) {
      usedFiles.add(source.key);
      designChildren.push(fileNode(source, topDeclaration, []));
    }
  }

  for (const source of designSources
    .filter((candidate) => !usedFiles.has(candidate.key))) {
    designChildren.push(fileNode(source, undefined));
  }

  const artifacts = unrepresentedArtifacts(project, hierarchy);
  for (const artifact of artifacts) {
    designChildren.push(artifactNode(artifact));
  }

  const constraintFiles = [...new Set([
    ...project.constraintFiles,
    ...constraintSources.map((source) => source.path),
  ])].sort((left, right) => left.localeCompare(right));
  const constraints = constraintFiles.map((filePath) => ({
    path: filePath,
    language: languageForExtension(filePath),
  }));

  const simulationGroups = groupSimulationSources(simulationSources);
  const sections: ProjectTreeModelNode[] = [];
  if (designChildren.length > 0) {
    sections.push(section(
      "design",
      "Design Sources",
      designChildren,
    ));
  }
  if (constraints.length > 0) {
    sections.push(section(
      "constraints",
      "Constraints",
      constraints.map((file) => fileModel(
        `constraints:${canonicalPath(file.path)}`,
        path.basename(file.path),
        file.path,
        file.language,
        undefined,
        "Vivado constraints",
      )),
    ));
  }
  if (simulationGroups.length > 0) {
    sections.push(section(
      "simulation",
      "Simulation Sources",
      simulationGroups.map((groupValue) => groupNode(
        `simulation:${groupValue.name}`,
        groupValue.name,
        groupValue.sources.map(source => ({
          ...fileNode(source, undefined),
          id: "simulation:" + groupValue.name + ":" + source.key,
        })),
        "Simulation source set",
      )),
    ));
  }
  return sections;
}

function selectHierarchyRoots(
  hierarchy: readonly HierarchyNode[],
  topDeclaration: StaticDeclaration | undefined,
): readonly HierarchyNode[] {
  if (topDeclaration === undefined) return hierarchy;
  const matching = hierarchy.filter((node) => node.declarationId === topDeclaration.id);
  return matching.length > 0 ? matching : hierarchy;
}

function hierarchyRootChildren(
  node: HierarchyNode,
  project: VivadoProjectModel,
): readonly ProjectTreeModelNode[] {
  const artifacts = artifactNames(project);
  return node.children.map((child) => hierarchyNode(child, artifacts));
}

function hierarchyNode(
  node: HierarchyNode,
  artifacts: ReadonlyMap<string, "IP" | "Block Design" | "Netlist">,
): ProjectTreeModelNode {
  const typeName = node.instance?.typeName ?? "";
  const artifact = artifacts.get(typeName)
    ?? artifacts.get(node.instance?.name ?? "")
    ?? undefined;
  if (artifact !== undefined) {
    const label = node.instance === undefined
      ? `${node.label} (${artifact})`
      : `${node.instance.name} : ${typeName} (${artifact})`;
    return {
      kind: "artifact",
      id: `instance:${node.key}`,
      label,
      description: artifact === "IP"
        ? "IP source; internals are not statically elaborated"
        : artifact === "Netlist"
          ? "Netlist source; internals are not statically elaborated"
          : "Block design; internals are not statically elaborated",
      ...(node.instance === undefined ? {} : { hierarchy: node }),
      artifact,
      children: [],
    };
  }
  return {
    kind: "instance",
    id: `instance:${node.key}`,
    label: node.label,
    ...(node.detail === undefined ? {} : { description: node.detail }),
    hierarchy: node,
    children: node.children.map((child) => hierarchyNode(child, artifacts)),
  };
}

function hierarchyNodes(
  nodes: readonly HierarchyNode[],
): readonly ProjectTreeModelNode[] {
  return nodes.map((node) => hierarchyNode(node, new Map()));
}

function artifactNames(
  project: VivadoProjectModel,
): ReadonlyMap<string, "IP" | "Block Design" | "Netlist"> {
  const result = new Map<string, "IP" | "Block Design" | "Netlist">();
  for (const artifact of project.ipFiles ?? []) {
    const name = path.basename(artifact.path, path.extname(artifact.path));
    if (name !== "") result.set(name, "IP");
  }
  for (const artifact of project.blockDesignFiles ?? []) {
    const name = path.basename(artifact.path, path.extname(artifact.path));
    if (name !== "") result.set(name, "Block Design");
  }
  for (const artifact of project.netlistFiles ?? []) {
    const name = path.basename(artifact.path, path.extname(artifact.path));
    if (name !== "") result.set(name, "Netlist");
  }
  return result;
}

function unrepresentedArtifacts(
  project: VivadoProjectModel,
  hierarchy: readonly HierarchyNode[],
): readonly { path: string; kind: "IP" | "Block Design" | "Netlist" }[] {
  const represented = new Set<string>();
  const visit = (nodes: readonly HierarchyNode[]): void => {
    for (const node of nodes) {
      if (node.instance !== undefined) represented.add(node.instance.typeName);
      visit(node.children);
    }
  };
  visit(hierarchy);
  const result: { path: string; kind: "IP" | "Block Design" | "Netlist" }[] = [];
  for (const artifact of project.ipFiles ?? []) {
    const name = path.basename(artifact.path, path.extname(artifact.path));
    if (!represented.has(name)) result.push({ path: artifact.path, kind: "IP" });
  }
  for (const artifact of project.blockDesignFiles ?? []) {
    const name = path.basename(artifact.path, path.extname(artifact.path));
    if (!represented.has(name)) result.push({ path: artifact.path, kind: "Block Design" });
  }
  for (const artifact of project.netlistFiles ?? []) {
    const name = path.basename(artifact.path, path.extname(artifact.path));
    if (!represented.has(name)) result.push({ path: artifact.path, kind: "Netlist" });
  }
  const rank = (kind: "IP" | "Block Design" | "Netlist"): number =>
    kind === "IP" ? 0 : kind === "Netlist" ? 1 : 2;
  return result.sort((left, right) => rank(left.kind) - rank(right.kind)
    || left.path.localeCompare(right.path));
}

function fileNode(
  source: VivadoProjectSource & { readonly key?: string } | undefined,
  declaration: StaticDeclaration | undefined,
  children: readonly ProjectTreeModelNode[] = [],
  explicitPath?: string,
): ProjectTreeModelNode {
  const filePath = source?.path ?? explicitPath;
  if (filePath === undefined) {
    return {
      kind: "file",
      id: `file:${declaration?.id ?? "unknown"}`,
      label: declaration?.name ?? "Unknown source",
      children,
    };
  }
  const name = declaration?.name ?? path.basename(filePath);
  const filename = path.basename(filePath);
  const label = declaration === undefined || name === filename
    ? name
    : `${name} (${filename})`;
  return fileModel(
    `file:${canonicalPath(filePath)}`,
    label,
    filePath,
    source?.language ?? declaration?.language,
    children,
    source?.fileSet,
    source?.generated === true,
  );
}

function fileModel(
  id: string,
  label: string,
  filePath: string,
  language: string | undefined,
  children: readonly ProjectTreeModelNode[] | undefined,
  description?: string,
  generated = false,
): ProjectTreeModelNode {
  return {
    kind: "file",
    id,
    label,
    path: filePath,
    ...(language === undefined ? {} : { language }),
    ...(description === undefined ? {} : { description }),
    ...(generated ? { description: `${description ?? ""}${description ? " · " : ""}generated` } : {}),
    children: children ?? [],
  };
}

function artifactNode(
  artifact: { readonly path: string; readonly kind: "IP" | "Block Design" | "Netlist" },
): ProjectTreeModelNode {
  return {
    kind: "artifact",
    id: `artifact:${canonicalPath(artifact.path)}`,
    label: `${path.basename(artifact.path)} (${artifact.kind})`,
    path: artifact.path,
    description: artifact.kind === "IP"
      ? "IP source; internals are not statically elaborated"
      : artifact.kind === "Netlist"
        ? "Netlist source; internals are not statically elaborated"
        : "Block design; internals are not statically elaborated",
    artifact: artifact.kind,
    children: [],
  };
}

function section(
  id: string,
  label: string,
  children: readonly ProjectTreeModelNode[],
): ProjectTreeModelNode {
  return { kind: "section", id: `section:${id}`, label, children };
}

function group(
  id: string,
  label: string,
  children: readonly ProjectTreeModelNode[],
  description?: string,
): ProjectTreeModelNode {
  return groupNode(id, label, children, description);
}

function groupNode(
  id: string,
  label: string,
  children: readonly ProjectTreeModelNode[],
  description?: string,
): ProjectTreeModelNode {
  return {
    kind: "group",
    id: id.startsWith("group:") || id.startsWith("simulation:")
      ? id
      : `group:${id}`,
    label,
    ...(description === undefined ? {} : { description }),
    children,
  };
}

function groupSimulationSources(
  sources: readonly (VivadoProjectSource & { readonly key: string })[],
): readonly { readonly name: string; readonly sources: readonly (VivadoProjectSource & { readonly key: string })[] }[] {
  const groups = new Map<string, (VivadoProjectSource & { readonly key: string })[]>();
  for (const source of sources) {
    const name = source.fileSet.trim() || "sim_1";
    const values = groups.get(name) ?? [];
    values.push(source);
    groups.set(name, values);
  }
  return [...groups.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([name, values]) => ({ name, sources: values }));
}

function compareSources(
  left: VivadoProjectSource & { readonly key?: string },
  right: VivadoProjectSource & { readonly key?: string },
): number {
  const leftSet = left.fileSet ?? "";
  const rightSet = right.fileSet ?? "";
  return leftSet === rightSet
    ? left.path.localeCompare(right.path)
    : leftSet.localeCompare(rightSet);
}

function isHeaderSource(source: VivadoProjectSource): boolean {
  return HEADER_EXTENSIONS.has(path.extname(source.path).toLowerCase())
    || /header/iu.test(source.fileSetType ?? "");
}

function isSimulationSource(source: VivadoProjectSource): boolean {
  return /sim/iu.test(source.fileSetType ?? "")
    || /^sim(?:ulation)?(?:_|$)/iu.test(source.fileSet);
}

function isConstraintSource(source: VivadoProjectSource): boolean {
  return /constr/iu.test(source.fileSetType ?? "")
    || /constr/iu.test(source.fileSet)
    || CONSTRAINT_EXTENSIONS.has(path.extname(source.path).toLowerCase());
}

function languageForExtension(filePath: string): string | undefined {
  const extension = path.extname(filePath).toLowerCase();
  if (extension === ".v" || extension === ".vh" || extension === ".vl") return "verilog";
  if (extension === ".sv" || extension === ".svh") return "systemverilog";
  if (extension === ".vhd" || extension === ".vhdl") return "vhdl";
  return undefined;
}
