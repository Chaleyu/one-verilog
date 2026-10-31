export function pointerSegment(value: string | number): string {
  return String(value)
    .replaceAll("~", "~0")
    .replaceAll("/", "~1");
}

export function pointerJoin(
  parent: string,
  segment: string | number,
): string {
  return `${parent}/${pointerSegment(segment)}`;
}

export function sourceSpan(
  text: string,
  start: number,
  end: number,
): {
  readonly start: number;
  readonly end: number;
  readonly startLine: number;
  readonly startColumn: number;
  readonly endLine: number;
  readonly endColumn: number;
} {
  const safeStart = Math.max(0, Math.min(text.length, start));
  const safeEnd = Math.max(safeStart, Math.min(text.length, end));
  const startPosition = positionAt(text, safeStart);
  const endPosition = positionAt(text, safeEnd);
  return {
    start: safeStart,
    end: safeEnd,
    startLine: startPosition.line,
    startColumn: startPosition.column,
    endLine: endPosition.line,
    endColumn: endPosition.column,
  };
}

function positionAt(
  text: string,
  offset: number,
): { readonly line: number; readonly column: number } {
  let line = 0;
  let lineStart = 0;
  for (let index = 0; index < offset; index += 1) {
    const character = text[index];
    if (character === "\r") {
      if (text[index + 1] === "\n") index += 1;
      line += 1;
      lineStart = index + 1;
    } else if (character === "\n") {
      line += 1;
      lineStart = index + 1;
    }
  }
  return { line, column: offset - lineStart };
}

export function jsonPointerFromPath(path: readonly (string | number)[]): string {
  return path.reduce<string>(
    (pointer, segment) => pointerJoin(pointer, segment),
    "",
  );
}
