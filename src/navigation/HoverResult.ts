import type { Hover, ProviderResult } from "vscode";

/** Prefer native documentation, but an empty hover must not hide source documentation. */
export function resolveHoverResult(
  native: Hover | null | undefined,
  cancelled: boolean,
  fallback: () => ProviderResult<Hover>,
): ProviderResult<Hover> {
  if (cancelled) return undefined;
  const hasContent = native?.contents.some((content) =>
    (typeof content === "string" ? content : content.value).trim().length > 0);
  return hasContent ? native : fallback();
}
