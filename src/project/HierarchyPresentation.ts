import * as path from "node:path";

import type { HierarchyNode } from "./ProjectTypes";

/** Formats the secondary tree text: semantic detail first, then the source file. */
export function hierarchyTreeDescription(
  state: HierarchyNode["state"],
  detail: string | undefined,
  sourcePath: string | undefined,
): string {
  return [
    state === "resolved" ? detail : state,
    sourcePath === undefined ? undefined : path.basename(sourcePath),
  ].filter((part): part is string => part !== undefined && part !== "").join(" · ");
}
