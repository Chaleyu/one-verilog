import * as path from "node:path";
import * as vscode from "vscode";
import {
  buildProjectContextText,
  clampMaxDeclarations,
  type ProjectContextCompilation,
  type ProjectContextDeclaration,
  type ProjectContextDiagnostic,
  type ProjectContextHierarchyNode,
  type ProjectContextInput,
  type ProjectContextRootSummary,
  type ProjectContextSnapshot,
} from "../project/ProjectContext";
import type {
  HierarchyNode,
  ProjectCompilationContext,
  ProjectDiagnostic,
  StaticDeclaration,
} from "../project/ProjectTypes";
import type {
  ProjectRootReport,
  ProjectWorkspaceController,
} from "./ProjectWorkspaceController";

export const PROJECT_CONTEXT_TOOL_NAME = "one_verilog_project_context";

const MAX_MAPPED_HIERARCHY_NODES = 400;
const MAX_MAPPED_HIERARCHY_DEPTH = 40;
const CANCELLED_TEXT = "# One Verilog project context\n\nThe project context request was cancelled before project indexing completed.\n";

export interface ProjectContextToolInput {
  readonly resource?: string;
  readonly maxDeclarations?: number;
  readonly includeDiagnostics?: boolean;
}

/**
 * Register the read-only `one_verilog_project_context` language model tool.
 *
 * The tool is contributed in package.json, which makes VS Code generate the
 * `onLanguageModelTool` activation event for it. Hosts without the stable
 * `vscode.lm` tool API stay silent and keep activating: registration returns
 * `undefined` instead of failing extension activation.
 */
export function registerProjectContextTool(
  projects: ProjectWorkspaceController,
): vscode.Disposable | undefined {
  if (!vscode.lm || typeof vscode.lm.registerTool !== "function") return undefined;
  return vscode.lm.registerTool<ProjectContextToolInput>(PROJECT_CONTEXT_TOOL_NAME, {
    invoke: async (options, token) => {
      const input = normalizeToolInput(options.input);
      let text: string;
      try {
        text = await describeProjectContext(projects, input, token);
      } catch (error) {
        // Never throw into chat: an unavailable project context is a result.
        text = unavailableText(error);
      }
      return new vscode.LanguageModelToolResult([
        new vscode.LanguageModelTextPart(text),
      ]);
    },
    prepareInvocation: (options) => {
      const resource = inputLabel(options.input?.resource);
      return {
        invocationMessage: resource === ""
          ? "Reading One Verilog project context"
          : `Reading One Verilog project context for ${resource}`,
      };
    },
  });
}

interface SelectedProject {
  readonly report: ProjectRootReport;
  readonly folder: vscode.WorkspaceFolder;
}

async function describeProjectContext(
  projects: ProjectWorkspaceController,
  input: ProjectContextInput,
  token: vscode.CancellationToken,
): Promise<string> {
  const resourceUri = resolveResourceUri(input.resource);
  const reports = projects.reports();
  const availableRoots = reports.map(toRootSummary);
  const selected = selectReport(reports, resourceUri);
  if (selected === undefined) {
    return buildProjectContextText({ ...input, availableRoots });
  }
  let report = selected.report;
  if (report.status === "idle" || report.status === "indexing") {
    // The project tree starts indexing on activation; wait for this root rather
    // than returning an empty snapshot to the language model.
    if (token.isCancellationRequested) return CANCELLED_TEXT;
    await projects.refresh(selected.folder.uri);
    if (token.isCancellationRequested) return CANCELLED_TEXT;
    report = projects.reports().find((candidate) => candidate.root === report.root) ?? report;
  }
  return buildProjectContextText({
    ...input,
    availableRoots,
    project: projectSnapshot(projects, selected.folder, report),
  });
}

function selectReport(
  reports: readonly ProjectRootReport[],
  resourceUri: vscode.Uri | undefined,
): SelectedProject | undefined {
  const active = resourceUri === undefined
    ? vscode.window.activeTextEditor?.document.uri
    : undefined;
  const anchor = resourceUri ?? active;
  if (anchor !== undefined) {
    const folder = vscode.workspace.getWorkspaceFolder(anchor);
    if (folder !== undefined) {
      const report = reports.find((candidate) => candidate.root === folder.uri.toString());
      if (report !== undefined) return { report, folder };
    }
  }
  // Mirrors ProjectWorkspaceController: one workspace root is the implicit
  // default when no resource can be mapped to a folder.
  if (reports.length !== 1) return undefined;
  const report = reports[0]!;
  const folder = (vscode.workspace.workspaceFolders ?? [])
    .find((candidate) => candidate.uri.toString() === report.root);
  return folder === undefined ? undefined : { report, folder };
}

function projectSnapshot(
  projects: ProjectWorkspaceController,
  folder: vscode.WorkspaceFolder,
  report: ProjectRootReport,
): ProjectContextSnapshot {
  const rootFsPath = folder.uri.fsPath;
  const declarations = projects.declarations(folder.uri);
  const topDeclaration = report.topDeclarationId === undefined
    ? undefined
    : declarations.find((declaration) => declaration.id === report.topDeclarationId);
  const compilation = projects.compilationContext(folder.uri);
  return {
    root: rootFsPath,
    name: report.name,
    status: report.status,
    sourceCount: report.sources,
    declarationCount: report.declarations,
    diagnosticCount: report.diagnostics,
    ...(topDeclaration === undefined
      ? {}
      : {
        topDeclaration: {
          kind: topDeclaration.kind,
          name: topDeclaration.name,
          filePath: displayPath(rootFsPath, topDeclaration.filePath),
        },
      }),
    declarations: declarations.map((declaration) =>
      mapDeclaration(declaration, rootFsPath)),
    hierarchy: mapHierarchy(projects.hierarchy(folder.uri)),
    ...(compilation === undefined
      ? {}
      : { compilation: mapCompilation(compilation, rootFsPath) }),
  };
}

function mapDeclaration(
  declaration: StaticDeclaration,
  root: string,
): ProjectContextDeclaration {
  return {
    kind: declaration.kind,
    name: declaration.name,
    filePath: displayPath(root, declaration.filePath),
    ports: declaration.ports.map((port) => ({
      name: port.name,
      ...(port.direction === undefined ? {} : { direction: port.direction }),
      ...(port.typeText === undefined ? {} : { typeText: port.typeText }),
    })),
    parameters: declaration.parameters.map((parameter) => ({
      name: parameter.name,
      kind: parameter.kind,
      ...(parameter.defaultValue === undefined
        ? {}
        : { defaultValue: parameter.defaultValue.text }),
    })),
    instances: declaration.instances.map((instance) => ({
      name: instance.name,
      typeName: instance.typeName,
    })),
  };
}

function mapHierarchy(
  nodes: readonly HierarchyNode[],
): readonly ProjectContextHierarchyNode[] {
  let budget = MAX_MAPPED_HIERARCHY_NODES;
  const map = (
    items: readonly HierarchyNode[],
    depth: number,
  ): ProjectContextHierarchyNode[] => {
    const mapped: ProjectContextHierarchyNode[] = [];
    for (const node of items) {
      if (budget <= 0) break;
      budget -= 1;
      mapped.push({
        label: node.label,
        state: node.state,
        ...(node.detail === undefined ? {} : { detail: node.detail }),
        children: depth >= MAX_MAPPED_HIERARCHY_DEPTH ? [] : map(node.children, depth + 1),
      });
    }
    return mapped;
  };
  return map(nodes, 0);
}

function mapCompilation(
  compilation: ProjectCompilationContext,
  root: string,
): ProjectContextCompilation {
  return {
    filelists: compilation.compilerFilelists.map((filelist) => ({
      path: displayPath(root, filelist.path),
      files: filelist.files.map((file) => displayPath(root, file)),
      includeDirectories: filelist.includeDirectories.map((directory) =>
        displayPath(root, directory)),
      defines: filelist.defines,
      diagnostics: filelist.diagnostics.map((diagnostic) =>
        mapDiagnostic(diagnostic, root)),
    })),
    defines: compilation.defines,
    includeDirectories: compilation.includeDirectories.map((directory) =>
      displayPath(root, directory)),
    diagnostics: compilation.diagnostics.map((diagnostic) =>
      mapDiagnostic(diagnostic, root)),
  };
}

function mapDiagnostic(
  diagnostic: ProjectDiagnostic,
  root: string,
): ProjectContextDiagnostic {
  return {
    severity: diagnostic.severity,
    code: diagnostic.code,
    message: diagnostic.message,
    ...(diagnostic.filePath === undefined
      ? {}
      : { filePath: displayPath(root, diagnostic.filePath) }),
  };
}

function toRootSummary(report: ProjectRootReport): ProjectContextRootSummary {
  return { root: report.root, name: report.name, status: report.status };
}

function normalizeToolInput(input: ProjectContextToolInput | undefined): ProjectContextInput {
  const resource = typeof input?.resource === "string" && input.resource.trim() !== ""
    ? input.resource.trim()
    : undefined;
  return {
    ...(resource === undefined ? {} : { resource }),
    maxDeclarations: clampMaxDeclarations(input?.maxDeclarations),
    includeDiagnostics: input?.includeDiagnostics === true,
  };
}

function resolveResourceUri(resource: string | undefined): vscode.Uri | undefined {
  if (resource === undefined) return undefined;
  const trimmed = resource.trim();
  if (trimmed === "") return undefined;
  if (/^[a-zA-Z]:[\\/]/u.test(trimmed) || trimmed.startsWith("\\\\")) {
    return vscode.Uri.file(trimmed);
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/u.test(trimmed)) {
    try {
      return vscode.Uri.parse(trimmed);
    } catch {
      return undefined;
    }
  }
  return vscode.Uri.file(path.resolve(trimmed));
}

/** Root-relative POSIX display path; absolute paths outside the root are kept. */
function displayPath(root: string, filePath: string): string {
  if (filePath === "") return "";
  const normalizedRoot = root.replace(/\\/gu, "/").replace(/\/+$/u, "");
  const normalizedFile = filePath.replace(/\\/gu, "/");
  if (normalizedRoot === "") return normalizedFile;
  if (normalizedFile.toLowerCase() === normalizedRoot.toLowerCase()) return ".";
  if (normalizedFile.toLowerCase().startsWith(`${normalizedRoot.toLowerCase()}/`)) {
    return normalizedFile.slice(normalizedRoot.length + 1);
  }
  return normalizedFile;
}

function unavailableText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const safe = message.replace(/\s+/gu, " ").trim().slice(0, 300);
  return `# One Verilog project context\n\nProject context is unavailable: ${safe === "" ? "unknown error" : safe}\n`;
}

function inputLabel(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.replace(/\s+/gu, " ").trim().slice(0, 200);
}
