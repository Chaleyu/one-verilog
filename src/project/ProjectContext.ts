/**
 * Pure renderer for the `one_verilog_project_context` language model tool.
 *
 * This module intentionally has no VS Code imports. It performs no I/O, starts
 * no process, and reads no clock or locale state, so the same input always
 * yields byte-identical text. All rendering is bounded: the declaration count,
 * per-declaration details, hierarchy nodes, filelist entries, diagnostics, and
 * the final text length have deterministic caps.
 */

export const PROJECT_CONTEXT_DEFAULT_DECLARATIONS = 60;
export const PROJECT_CONTEXT_MIN_DECLARATIONS = 1;
export const PROJECT_CONTEXT_MAX_DECLARATIONS = 200;
export const PROJECT_CONTEXT_MAX_TEXT_LENGTH = 20_000;

const MAX_PORTS = 12;
const MAX_PARAMETERS = 12;
const MAX_INSTANCES = 12;
const MAX_HIERARCHY_NODES = 120;
const MAX_HIERARCHY_DEPTH = 32;
const MAX_FILELIST_FILES = 30;
const MAX_LIST_VALUES = 20;
const MAX_DIAGNOSTICS = 20;
const MAX_VALUE_LENGTH = 240;
const MAX_MESSAGE_LENGTH = 320;

export interface ProjectContextRequest {
  /** Optional resource (absolute path or URI) that selected the project root. */
  readonly resource?: string;
  /** Maximum declarations to render; default 60, clamped to 1..200. */
  readonly maxDeclarations?: number;
  /** Include warnings and informational diagnostics in addition to errors. */
  readonly includeDiagnostics?: boolean;
}

export interface ProjectContextPort {
  readonly name: string;
  readonly direction?: string;
  readonly typeText?: string;
}

export interface ProjectContextParameter {
  readonly name: string;
  readonly kind?: string;
  readonly defaultValue?: string;
}

export interface ProjectContextInstance {
  readonly name: string;
  readonly typeName: string;
}

export interface ProjectContextDeclaration {
  readonly kind: string;
  readonly name: string;
  readonly filePath: string;
  readonly ports?: readonly ProjectContextPort[];
  readonly parameters?: readonly ProjectContextParameter[];
  readonly instances?: readonly ProjectContextInstance[];
}

export interface ProjectContextHierarchyNode {
  readonly label: string;
  readonly state?: string;
  readonly detail?: string;
  readonly children?: readonly ProjectContextHierarchyNode[];
}

export interface ProjectContextDiagnostic {
  readonly severity: string;
  readonly code?: string;
  readonly message: string;
  readonly filePath?: string;
}

export interface ProjectContextFilelist {
  readonly path: string;
  readonly files: readonly string[];
  readonly includeDirectories?: readonly string[];
  readonly defines?: readonly string[];
  readonly diagnostics?: readonly ProjectContextDiagnostic[];
}

export interface ProjectContextCompilation {
  readonly filelists?: readonly ProjectContextFilelist[];
  readonly defines?: readonly string[];
  readonly includeDirectories?: readonly string[];
  readonly diagnostics?: readonly ProjectContextDiagnostic[];
}

export interface ProjectContextTopDeclaration {
  readonly kind: string;
  readonly name: string;
  readonly filePath?: string;
}

export interface ProjectContextSnapshot {
  readonly root: string;
  readonly name: string;
  readonly status: string;
  readonly sourceCount: number;
  readonly declarationCount: number;
  readonly diagnosticCount?: number;
  readonly topDeclaration?: ProjectContextTopDeclaration;
  readonly declarations?: readonly ProjectContextDeclaration[];
  readonly hierarchy?: readonly ProjectContextHierarchyNode[];
  readonly compilation?: ProjectContextCompilation;
}

export interface ProjectContextRootSummary {
  readonly root: string;
  readonly name: string;
  readonly status: string;
}

export interface ProjectContextInput extends ProjectContextRequest {
  /** Selected project root snapshot; absent when no single root could be selected. */
  readonly project?: ProjectContextSnapshot;
  /** Roots that were available when no single project root could be selected. */
  readonly availableRoots?: readonly ProjectContextRootSummary[];
}

export function clampMaxDeclarations(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return PROJECT_CONTEXT_DEFAULT_DECLARATIONS;
  }
  return Math.min(
    PROJECT_CONTEXT_MAX_DECLARATIONS,
    Math.max(PROJECT_CONTEXT_MIN_DECLARATIONS, Math.trunc(value)),
  );
}

export function buildProjectContextText(input: ProjectContextInput): string {
  const request: ProjectContextRequest = {
    ...(input.resource === undefined ? {} : { resource: input.resource }),
    maxDeclarations: clampMaxDeclarations(input.maxDeclarations),
    includeDiagnostics: input.includeDiagnostics === true,
  };
  const project = input.project;
  if (project === undefined) return renderUnavailable(input, request);
  return renderProject(project, request);
}

function renderUnavailable(
  input: ProjectContextInput,
  request: ProjectContextRequest,
): string {
  const roots = [...(input.availableRoots ?? [])].sort(compareRoots);
  const lines: string[] = ["# One Verilog project context", ""];
  if (request.resource !== undefined && roots.length > 0) {
    lines.push(
      `The requested resource is not inside a known One Verilog HDL project root: ${oneLine(request.resource)}`,
      "",
    );
  } else if (roots.length > 1) {
    lines.push(
      "Multiple One Verilog HDL project roots are available. Pass `resource` with a file or folder inside one of them, or open an HDL file inside the intended root.",
      "",
    );
  } else {
    lines.push(
      "No One Verilog HDL project root is available for this request.",
      "",
    );
  }
  if (request.resource !== undefined) {
    lines.push(`- requested resource: ${oneLine(request.resource)}`);
  }
  if (roots.length === 0) {
    lines.push("- workspace project roots: 0");
  } else {
    lines.push("", "## Available roots");
    for (const root of roots) {
      lines.push(
        `- ${oneLine(root.name)} - ${oneLine(root.status)} - ${oneLine(root.root)}`,
      );
    }
  }
  lines.push(
    "",
    "Open a Verilog, SystemVerilog, or VHDL file inside a VS Code workspace folder to index One Verilog project context. The tool is read-only and never runs external processes.",
  );
  return finish(lines);
}

function renderProject(
  project: ProjectContextSnapshot,
  request: ProjectContextRequest,
): string {
  const declarations = project.declarations ?? [];
  const maxDeclarations = request.maxDeclarations ?? PROJECT_CONTEXT_DEFAULT_DECLARATIONS;
  const visibleDeclarations = declarations.slice(0, maxDeclarations);
  const lines: string[] = [
    "# One Verilog project context",
    "",
    `- project: ${oneLine(project.name)}`,
    `- root: ${oneLine(project.root)}`,
    `- status: ${oneLine(project.status)}`,
  ];
  if (request.resource !== undefined) {
    lines.push(`- requested resource: ${oneLine(request.resource)}`);
  }
  lines.push(
    `- source files: ${formatCount(project.sourceCount)}`,
    `- declarations indexed: ${formatCount(Math.max(project.declarationCount, declarations.length))}`,
    `- top declaration: ${formatTopDeclaration(project.topDeclaration)}`,
  );
  if (project.diagnosticCount !== undefined) {
    lines.push(`- diagnostics: ${formatCount(project.diagnosticCount)}`);
  }

  lines.push("", "## Declarations");
  if (declarations.length === 0) {
    lines.push(`- none exposed (status: ${oneLine(project.status)})`);
  } else {
    lines.push(
      `- showing ${formatCount(visibleDeclarations.length)} of ${formatCount(declarations.length)}`,
    );
    for (const declaration of visibleDeclarations) {
      lines.push("", ...formatDeclaration(declaration));
    }
  }

  lines.push("", "## Hierarchy");
  const hierarchy = flattenHierarchy(project.hierarchy ?? []);
  if (hierarchy.rows.length === 0) {
    lines.push("- no static hierarchy nodes (save a top declaration to build the hierarchy)");
  } else {
    for (const row of hierarchy.rows) {
      lines.push(`${"  ".repeat(row.depth)}- ${formatHierarchyRow(row)}`);
    }
    if (hierarchy.truncated) {
      lines.push(`- ... (hierarchy truncated after ${String(hierarchy.rows.length)} nodes)`);
    }
  }

  lines.push("", "## Compilation");
  if (project.compilation === undefined) {
    lines.push(`- not available (status: ${oneLine(project.status)})`);
  } else {
    lines.push(...formatCompilation(project.compilation));
  }

  lines.push("", "## Diagnostics");
  lines.push(...formatDiagnostics(project.compilation, request.includeDiagnostics === true));
  return finish(lines);
}

function formatDeclaration(declaration: ProjectContextDeclaration): readonly string[] {
  const heading = `${oneLine(declaration.kind)} ${oneLine(declaration.name)}`;
  const file = oneLine(declaration.filePath);
  const lines: string[] = [`### ${file === "" ? heading : `${heading} (${file})`}`];
  const ports = declaration.ports ?? [];
  if (ports.length > 0) {
    lines.push(`- ports (${formatCount(ports.length)}): ${formatBoundedList(ports, MAX_PORTS, formatPort)}`);
  }
  const parameters = declaration.parameters ?? [];
  if (parameters.length > 0) {
    lines.push(
      `- parameters (${formatCount(parameters.length)}): ${formatBoundedList(parameters, MAX_PARAMETERS, formatParameter)}`,
    );
  }
  const instances = declaration.instances ?? [];
  if (instances.length > 0) {
    lines.push(
      `- instances (${formatCount(instances.length)}): ${formatBoundedList(instances, MAX_INSTANCES, formatInstance)}`,
    );
  }
  return lines;
}

function formatPort(port: ProjectContextPort): string {
  const name = oneLine(port.name);
  const type = oneLine(port.typeText);
  const direction = oneLine(port.direction);
  const detail = [direction, type].filter((part) => part !== "").join(" ");
  return detail === "" ? name : `${name} (${detail})`;
}

function formatParameter(parameter: ProjectContextParameter): string {
  const name = oneLine(parameter.name);
  const kind = oneLine(parameter.kind);
  const value = oneLine(parameter.defaultValue);
  const detail = [kind, value === "" ? "" : `= ${value}`].filter((part) => part !== "").join(" ");
  return detail === "" ? name : `${name} (${detail})`;
}

function formatInstance(instance: ProjectContextInstance): string {
  const typeName = oneLine(instance.typeName);
  return `${oneLine(instance.name)} : ${typeName === "" ? "?" : typeName}`;
}

function formatTopDeclaration(top: ProjectContextTopDeclaration | undefined): string {
  if (top === undefined) return "none (no static hierarchy top is saved)";
  const file = oneLine(top.filePath);
  const name = `${oneLine(top.kind)} ${oneLine(top.name)}`.trim();
  return file === "" ? name : `${name} (${file})`;
}

interface HierarchyRow {
  readonly depth: number;
  readonly label: string;
  readonly state: string;
  readonly detail: string;
}

interface FlattenedHierarchy {
  readonly rows: readonly HierarchyRow[];
  readonly truncated: boolean;
}

function flattenHierarchy(
  nodes: readonly ProjectContextHierarchyNode[],
): FlattenedHierarchy {
  const rows: HierarchyRow[] = [];
  const stack: { readonly node: ProjectContextHierarchyNode; readonly depth: number }[] = [];
  for (let index = nodes.length - 1; index >= 0; index -= 1) {
    stack.push({ node: nodes[index]!, depth: 0 });
  }
  let truncated = false;
  while (stack.length > 0) {
    const entry = stack.pop()!;
    if (rows.length >= MAX_HIERARCHY_NODES) {
      truncated = true;
      break;
    }
    rows.push({
      depth: entry.depth,
      label: oneLine(entry.node.label),
      state: oneLine(entry.node.state),
      detail: oneLine(entry.node.detail, 120),
    });
    if (entry.depth >= MAX_HIERARCHY_DEPTH) {
      if ((entry.node.children ?? []).length > 0) truncated = true;
      continue;
    }
    const children = entry.node.children ?? [];
    for (let index = children.length - 1; index >= 0; index -= 1) {
      stack.push({ node: children[index]!, depth: entry.depth + 1 });
    }
  }
  return { rows, truncated };
}

function formatHierarchyRow(row: HierarchyRow): string {
  const state = row.state === "" ? "" : ` [${row.state}]`;
  const detail = row.state === "resolved" || row.state === "cycle" || row.detail === ""
    ? ""
    : ` - ${row.detail}`;
  return `${row.label}${state}${detail}`;
}

function formatCompilation(compilation: ProjectContextCompilation): readonly string[] {
  const lines: string[] = [];
  const filelists = compilation.filelists ?? [];
  lines.push(`- filelists: ${formatCount(filelists.length)}`);
  lines.push(`- defines: ${formatBoundedList(compilation.defines ?? [], MAX_LIST_VALUES, (value) => oneLine(value))}`);
  lines.push(
    `- include dirs: ${formatBoundedList(compilation.includeDirectories ?? [], MAX_LIST_VALUES, (value) => oneLine(value))}`,
  );
  for (const filelist of filelists) {
    lines.push("", `### Filelist ${oneLine(filelist.path)}`);
    lines.push(
      `- source files (${formatCount(filelist.files.length)}): ${formatBoundedList(filelist.files, MAX_FILELIST_FILES, (value) => oneLine(value))}`,
    );
    if ((filelist.defines ?? []).length > 0) {
      lines.push(`- defines: ${formatBoundedList(filelist.defines ?? [], MAX_LIST_VALUES, (value) => oneLine(value))}`);
    }
    if ((filelist.includeDirectories ?? []).length > 0) {
      lines.push(
        `- include dirs: ${formatBoundedList(filelist.includeDirectories ?? [], MAX_LIST_VALUES, (value) => oneLine(value))}`,
      );
    }
  }
  return lines;
}

function formatDiagnostics(
  compilation: ProjectContextCompilation | undefined,
  includeDiagnostics: boolean,
): readonly string[] {
  const diagnostics = collectDiagnostics(compilation);
  const selected = includeDiagnostics
    ? diagnostics
    : diagnostics.filter((diagnostic) => diagnostic.severity === "error");
  if (selected.length === 0) {
    return [includeDiagnostics || diagnostics.length === 0
      ? "- none"
      : "- no error diagnostics; warnings and informational diagnostics were omitted (set includeDiagnostics to include them)"];
  }
  const lines = selected
    .slice(0, MAX_DIAGNOSTICS)
    .map((diagnostic) => formatDiagnostic(diagnostic));
  const remaining = selected.length - lines.length;
  if (remaining > 0) lines.push(`- ... (+${String(remaining)} more diagnostics)`);
  return lines;
}

function collectDiagnostics(
  compilation: ProjectContextCompilation | undefined,
): readonly ProjectContextDiagnostic[] {
  if (compilation === undefined) return [];
  return [
    ...(compilation.diagnostics ?? []),
    ...(compilation.filelists ?? []).flatMap((filelist) => filelist.diagnostics ?? []),
  ];
}

function formatDiagnostic(diagnostic: ProjectContextDiagnostic): string {
  const severity = oneLine(diagnostic.severity);
  const code = oneLine(diagnostic.code);
  const location = oneLine(diagnostic.filePath);
  const prefix = [severity === "" ? "" : `[${severity}]`, code].filter((part) => part !== "").join(" ");
  const message = oneLine(diagnostic.message, MAX_MESSAGE_LENGTH);
  return `- ${[prefix, message].filter((part) => part !== "").join(" ")}${location === "" ? "" : ` (${location})`}`;
}

function compareRoots(left: ProjectContextRootSummary, right: ProjectContextRootSummary): number {
  if (left.root !== right.root) return left.root < right.root ? -1 : 1;
  if (left.name !== right.name) return left.name < right.name ? -1 : 1;
  if (left.status === right.status) return 0;
  return left.status < right.status ? -1 : 1;
}

function formatCount(value: number): string {
  return Number.isFinite(value) ? String(Math.max(0, Math.trunc(value))) : "0";
}

function formatBoundedList<T>(
  values: readonly T[],
  limit: number,
  format: (value: T) => string,
): string {
  const visible = values.slice(0, limit).map(format).filter((value) => value !== "");
  if (visible.length === 0) return "none";
  const remaining = values.length - Math.min(values.length, limit);
  return remaining > 0
    ? `${visible.join(", ")}, ... (+${String(remaining)} more)`
    : visible.join(", ");
}

function oneLine(value: unknown, maxLength = MAX_VALUE_LENGTH): string {
  if (typeof value !== "string") return "";
  const normalized = value.replace(/\s+/gu, " ").trim();
  if (normalized.length <= maxLength) return normalized;
  return `${normalized.slice(0, Math.max(0, maxLength - 3))}...`;
}

function finish(lines: readonly string[]): string {
  const text = `${lines.join("\n").replace(/\n{3,}/gu, "\n\n").trimEnd()}\n`;
  if (text.length <= PROJECT_CONTEXT_MAX_TEXT_LENGTH) return text;
  const suffix = "\n\n... (project context truncated)\n";
  return `${text.slice(0, PROJECT_CONTEXT_MAX_TEXT_LENGTH - suffix.length).trimEnd()}${suffix}`;
}
