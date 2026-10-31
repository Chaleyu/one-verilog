import * as path from "node:path";
import type { ProjectSourceFile } from "./ProjectTypes";

export interface ProjectFileTreeDirectoryNode {
  readonly kind: "directory";
  readonly name: string;
  readonly relativePath: string;
  readonly children: readonly ProjectFileTreeNode[];
}

export interface ProjectFileTreeSourceNode {
  readonly kind: "source";
  readonly name: string;
  readonly relativePath: string;
  readonly source: ProjectSourceFile;
}

export type ProjectFileTreeNode =
  | ProjectFileTreeDirectoryNode
  | ProjectFileTreeSourceNode;

interface DirectoryBuilder {
  readonly name: string;
  readonly relativePath: string;
  readonly children: (ProjectFileTreeNode | DirectoryBuilder)[];
}

function isDirectoryBuilder(
  node: ProjectFileTreeNode | DirectoryBuilder,
): node is DirectoryBuilder {
  return "children" in node && !("kind" in node);
}

function sourcePathSegments(root: string, source: ProjectSourceFile): readonly string[] {
  const relative = path.relative(root, source.path);
  if (!relative) return [path.basename(source.path)];
  const segments = relative.split(path.sep).filter(Boolean);
  return segments.length > 0 ? segments : [path.basename(source.path)];
}

function finalizeDirectory(
  directory: DirectoryBuilder,
): ProjectFileTreeDirectoryNode {
  return {
    kind: "directory",
    name: directory.name,
    relativePath: directory.relativePath,
    children: directory.children.map((child) =>
      isDirectoryBuilder(child) ? finalizeDirectory(child) : child),
  };
}

/**
 * Build a deterministic tree from the project context's ordered source list.
 * No filesystem discovery or include expansion occurs here.
 */
export function buildProjectFileTree(
  root: string,
  sources: readonly ProjectSourceFile[],
): readonly ProjectFileTreeNode[] {
  const result: (ProjectFileTreeNode | DirectoryBuilder)[] = [];
  for (const source of sources) {
    const segments = sourcePathSegments(root, source);
    let children = result;
    let relativePath = "";
    for (const segment of segments.slice(0, -1)) {
      relativePath = relativePath ? path.join(relativePath, segment) : segment;
      let directory = children.find((candidate): candidate is DirectoryBuilder =>
        isDirectoryBuilder(candidate)
        && candidate.name === segment
        && candidate.relativePath === relativePath);
      if (!directory) {
        directory = { name: segment, relativePath, children: [] };
        children.push(directory);
      }
      children = directory.children;
    }
    const fileName = segments.at(-1) ?? path.basename(source.path);
    children.push({
      kind: "source",
      name: fileName,
      relativePath: segments.join(path.sep),
      source,
    });
  }
  return result.map((node) =>
    isDirectoryBuilder(node) ? finalizeDirectory(node) : node);
}
