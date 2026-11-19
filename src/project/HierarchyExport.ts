/**
 * Deterministic documentation exporters for the static hierarchy and ports.
 *
 * This module is a pure renderer: it does not import `vscode`, touch the file
 * system, or consult time/random state. The same arguments produce
 * byte-identical output, so exported documents can be diffed and regenerated.
 *
 * The hierarchy is source-level only. Unresolved, ambiguous, and cycle
 * relationships are annotated as such; they are never presented as elaborated
 * or expanded into resolved children.
 */
import * as path from "node:path";

import type {
  HierarchyNode,
  HierarchyResolveState,
  StaticDeclaration,
} from "./ProjectTypes";
import type { CstPort } from "./VeribleCst";

export interface HierarchyExportOptions {
  /** Title for the Markdown document and the diagram header. */
  readonly title?: string;
  /**
   * Deepest rendered level; root nodes are level 1. `0` (the default) renders
   * the complete static tree.
   */
  readonly maxDepth?: number;
  /** Include the port table in `renderHierarchyMarkdown` (default `true`). */
  readonly includePorts?: boolean;
  /**
   * Render source paths exactly as recorded (absolute in project snapshots)
   * instead of relative to `root`.
   */
  readonly absolutePaths?: boolean;
  /** Workspace root used to build relative source paths. */
  readonly root?: string;
}

/** Node styling documented by both exporters and reused as Mermaid classes. */
const MERMAID_CLASS_DEFINITIONS: readonly string[] = [
  "classDef resolved fill:#e8f5e9,stroke:#2e7d32,color:#1b5e20",
  "classDef unresolved fill:#ffebee,stroke:#c62828,color:#b71c1c",
  "classDef ambiguous fill:#fff8e1,stroke:#f9a825,color:#8d6e00",
  "classDef cycle fill:#fce4ec,stroke:#ad1457,color:#880e4f",
];

const DOT_NON_RESOLVED_ATTRIBUTES: Readonly<
  Record<Exclude<HierarchyResolveState, "resolved">, string>
> = {
  unresolved: ', style="dashed", color="#c62828", fontcolor="#c62828"',
  ambiguous: ', style="dashed", color="#f9a825", fontcolor="#8d6e00"',
  cycle: ', style="bold", color="#ad1457", fontcolor="#880e4f"',
};

interface RenderedHierarchyNode {
  readonly nodeId: string;
  readonly node: HierarchyNode;
  readonly depth: number;
  readonly parentId?: string;
}

interface HierarchyStateCounts {
  readonly resolved: number;
  readonly unresolved: number;
  readonly ambiguous: number;
  readonly cycle: number;
}

/**
 * Pre-order list of the nodes that are actually rendered.
 *
 * Ids are assigned from this order, so diagrams only depend on the input tree.
 * Descendants of non-resolved nodes are skipped: a node whose relationship is
 * unknown or cyclic has no trustworthy children to expand.
 */
function collectRenderedNodes(
  nodes: readonly HierarchyNode[],
  maxDepth: number | undefined,
): readonly RenderedHierarchyNode[] {
  const rendered: RenderedHierarchyNode[] = [];
  const depthLimit = normalizedMaxDepth(maxDepth);
  const walk = (
    node: HierarchyNode,
    depth: number,
    parentId: string | undefined,
  ): void => {
    const nodeId = `n${String(rendered.length)}`;
    rendered.push({ nodeId, node, depth, parentId });
    if (node.state !== "resolved") return;
    if (depthLimit !== 0 && depth >= depthLimit) return;
    for (const child of node.children) {
      walk(child, depth + 1, nodeId);
    }
  };
  for (const node of nodes) {
    walk(node, 1, undefined);
  }
  return rendered;
}

function normalizedMaxDepth(maxDepth: number | undefined): number {
  if (maxDepth === undefined || !Number.isFinite(maxDepth) || maxDepth <= 0) {
    return 0;
  }
  return Math.floor(maxDepth);
}

function normalizedTitle(title: string | undefined): string | undefined {
  const trimmed = title?.trim();
  return trimmed === undefined || trimmed === "" ? undefined : trimmed;
}

function countStates(
  rendered: readonly RenderedHierarchyNode[],
): HierarchyStateCounts {
  const counts = {
    resolved: 0,
    unresolved: 0,
    ambiguous: 0,
    cycle: 0,
  } satisfies Record<HierarchyResolveState, number>;
  for (const item of rendered) {
    counts[item.node.state] += 1;
  }
  return counts;
}

function nodeLabel(node: HierarchyNode): string {
  return node.label.trim() === "" ? "(unnamed)" : node.label;
}

/**
 * Mermaid labels live inside double quotes; `&`, quotes, angle brackets, `#`,
 * and newlines must be escaped so the diagram stays parseable.
 */
function escapeMermaidLabel(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("\"", "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("#", "&num;")
    .replace(/\r\n|\r|\n/g, " ")
    .replace(/\t/g, " ");
}

/** Graphviz quoted labels escape backslash, quotes, and line breaks. */
function escapeDotLabel(value: string): string {
  return value
    .replaceAll("\\", "\\\\")
    .replaceAll("\"", "\\\"")
    .replace(/\r\n|\r|\n/g, "\\n")
    .replace(/\t/g, " ");
}

function normalizeSlashes(value: string): string {
  return value.replaceAll("\\", "/");
}

/**
 * Source path in the selected style. Relative paths need `root`; without a
 * root the recorded path is kept unchanged.
 */
function sourcePath(
  filePath: string,
  options: HierarchyExportOptions,
): string {
  if (options.absolutePaths === true) return normalizeSlashes(filePath);
  const root = options.root;
  if (root === undefined || root === "") return normalizeSlashes(filePath);
  const relative = path.relative(root, filePath);
  return normalizeSlashes(relative === "" ? path.basename(filePath) : relative);
}

/** ANSI type text plus any dimensions absent from the recorded type text. */
function portTypeText(port: CstPort): string {
  const explicit = port.typeText?.trim();
  if (explicit !== undefined && explicit !== "") return explicit;
  const parts: string[] = [];
  const netType = port.netType?.trim();
  if (netType !== undefined && netType !== "") parts.push(netType);
  for (const dimension of [
    ...port.packedDimensions,
    ...port.unpackedDimensions,
  ]) {
    const dimensionText = dimension.text.trim();
    parts.push(
      dimensionText.startsWith("[") ? dimensionText : `[${dimensionText}]`,
    );
  }
  return parts.join(" ");
}

function escapeTableCell(value: string): string {
  return value
    .replaceAll("|", "\\|")
    .replace(/\r\n|\r|\n/g, " ")
    .trim();
}

function tableCell(value: string): string {
  const escaped = escapeTableCell(value);
  return escaped === "" ? "—" : escaped;
}

/** Markdown Mermaid diagram for the static hierarchy. */
export function renderMermaid(
  nodes: readonly HierarchyNode[],
  options: HierarchyExportOptions = {},
): string {
  const rendered = collectRenderedNodes(nodes, options.maxDepth);
  const lines: string[] = ["flowchart TD"];
  const title = normalizedTitle(options.title);
  if (title !== undefined) {
    lines.push(`  %% title: ${title.replace(/\r\n|\r|\n/g, " ")}`);
  }
  if (rendered.length === 0) {
    lines.push("  %% No hierarchy nodes were exported.");
  }
  for (const definition of MERMAID_CLASS_DEFINITIONS) {
    lines.push(`  ${definition}`);
  }
  for (const item of rendered) {
    lines.push(
      `  ${item.nodeId}["${escapeMermaidLabel(nodeLabel(item.node))}"]`,
    );
  }
  for (const item of rendered) {
    if (item.parentId !== undefined) {
      lines.push(`  ${item.parentId} --> ${item.nodeId}`);
    }
  }
  for (const item of rendered) {
    lines.push(`  class ${item.nodeId} ${item.node.state}`);
  }
  return `${lines.join("\n")}\n`;
}

/** Graphviz DOT digraph for the static hierarchy. */
export function renderDot(
  nodes: readonly HierarchyNode[],
  options: HierarchyExportOptions = {},
): string {
  const rendered = collectRenderedNodes(nodes, options.maxDepth);
  const title = normalizedTitle(options.title);
  const lines: string[] = ["digraph hierarchy {"];
  lines.push(
    title === undefined
      ? '  graph [fontname="Helvetica", rankdir="TB"];'
      : `  graph [fontname="Helvetica", label="${escapeDotLabel(title)}", labelloc="t", rankdir="TB"];`,
  );
  lines.push('  node [fontname="Helvetica", shape="box", style="rounded"];');
  lines.push('  edge [color="#555555"];');
  lines.push(
    "  // Node styling: unresolved=dashed red, ambiguous=dashed amber, cycle=bold magenta.",
  );
  if (rendered.length === 0) {
    lines.push("  // No hierarchy nodes were exported.");
  }
  for (const item of rendered) {
    const stateAttributes = item.node.state === "resolved"
      ? ""
      : DOT_NON_RESOLVED_ATTRIBUTES[item.node.state];
    lines.push(
      `  ${item.nodeId} [label="${escapeDotLabel(nodeLabel(item.node))}"${stateAttributes}];`,
    );
  }
  for (const item of rendered) {
    if (item.parentId !== undefined) {
      lines.push(`  ${item.parentId} -> ${item.nodeId};`);
    }
  }
  lines.push("}");
  return `${lines.join("\n")}\n`;
}

/** Markdown port table, one row per declared port. */
export function renderPortTable(
  declarations: readonly StaticDeclaration[],
  options: HierarchyExportOptions = {},
): string {
  const lines: string[] = [
    "| Module / Entity | Direction | Name | Type / Width | Language | Source |",
    "| --- | --- | --- | --- | --- | --- |",
  ];
  for (const declaration of declarations) {
    for (const port of declaration.ports) {
      lines.push(
        `| ${tableCell(declaration.name)}`
        + ` | ${tableCell(port.direction ?? "")}`
        + ` | ${tableCell(port.name)}`
        + ` | ${tableCell(portTypeText(port))}`
        + ` | ${tableCell(declaration.language)}`
        + ` | ${tableCell(sourcePath(declaration.filePath, options))} |`,
      );
    }
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Complete Markdown interface document: summary counts, Mermaid hierarchy,
 * and (unless disabled) the port table. Counts cover the rendered hierarchy,
 * so a depth-limited document reports exactly what the diagram shows.
 */
export function renderHierarchyMarkdown(
  nodes: readonly HierarchyNode[],
  declarations: readonly StaticDeclaration[],
  options: HierarchyExportOptions = {},
): string {
  const rendered = collectRenderedNodes(nodes, options.maxDepth);
  const counts = countStates(rendered);
  const title = normalizedTitle(options.title) ?? "Design Hierarchy";
  const portCount = declarations.reduce(
    (total, declaration) => total + declaration.ports.length,
    0,
  );
  const diagram = renderMermaid(nodes, { ...options, title: undefined }).trimEnd();
  const lines: string[] = [
    `# ${title}`,
    "",
    "> Static source-level hierarchy. Unresolved, ambiguous, and cycle relationships are reported as such and are not elaborated.",
    "",
    "## Summary",
    "",
    "| Metric | Count |",
    "| --- | --- |",
    `| Nodes | ${String(rendered.length)} |`,
    `| Resolved | ${String(counts.resolved)} |`,
    `| Unresolved | ${String(counts.unresolved)} |`,
    `| Ambiguous | ${String(counts.ambiguous)} |`,
    `| Cycle | ${String(counts.cycle)} |`,
    `| Declarations | ${String(declarations.length)} |`,
    `| Ports | ${String(portCount)} |`,
    "",
    "## Hierarchy",
    "",
    "```mermaid",
    diagram,
    "```",
  ];
  if (options.includePorts !== false) {
    lines.push("", "## Ports", "");
    lines.push(
      portCount === 0
        ? "No ports were found in the supplied declarations."
        : renderPortTable(declarations, options).trimEnd(),
    );
  }
  return `${lines.join("\n")}\n`;
}
