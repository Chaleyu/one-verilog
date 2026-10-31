export interface TextReplacement {
  readonly startOffset: number;
  readonly endOffset: number;
  readonly newText: string;
}

export interface InclusiveLineRange {
  readonly startLine: number;
  readonly endLine: number;
}

export function detectLineEnding(text: string): "\r" | "\r\n" | "\n" {
  const crlfCount = (text.match(/\r\n/g) ?? []).length;
  const bareLfCount = (text.match(/(?<!\r)\n/g) ?? []).length;
  const bareCrCount = (text.match(/\r(?!\n)/g) ?? []).length;
  if (crlfCount > 0 && crlfCount >= bareLfCount && crlfCount >= bareCrCount) {
    return "\r\n";
  }
  if (bareLfCount > 0) {
    return "\n";
  }
  if (bareCrCount > 0) {
    return "\r";
  }
  return "\n";
}

export function normalizeLineEndings(
  text: string,
  lineEnding: "\r" | "\r\n" | "\n",
): string {
  return text.replace(/\r\n|\r|\n/g, lineEnding);
}

export function createMinimalReplacement(
  original: string,
  formatted: string,
): TextReplacement | undefined {
  if (original === formatted) {
    return undefined;
  }

  let startOffset = 0;
  const shortestLength = Math.min(original.length, formatted.length);
  while (
    startOffset < shortestLength
    && original.charCodeAt(startOffset) === formatted.charCodeAt(startOffset)
  ) {
    startOffset += 1;
  }

  let originalEnd = original.length;
  let formattedEnd = formatted.length;
  while (
    originalEnd > startOffset
    && formattedEnd > startOffset
    && original.charCodeAt(originalEnd - 1) === formatted.charCodeAt(formattedEnd - 1)
  ) {
    originalEnd -= 1;
    formattedEnd -= 1;
  }

  return {
    startOffset,
    endOffset: originalEnd,
    newText: formatted.slice(startOffset, formattedEnd),
  };
}

export function toInclusiveLineRange(
  startLine: number,
  startCharacter: number,
  endLine: number,
  endCharacter: number,
): InclusiveLineRange | undefined {
  if (
    startLine < 0
    || endLine < 0
    || startCharacter < 0
    || endCharacter < 0
    || endLine < startLine
  ) {
    return undefined;
  }

  const endLineToFormat =
    endLine > startLine && endCharacter === 0 ? endLine - 1 : endLine;
  if (endLineToFormat < startLine) {
    return undefined;
  }
  return { startLine, endLine: endLineToFormat };
}

export function lineStartOffsets(text: string): number[] {
  const offsets = [0];
  const lineBreak = /\r\n|\r|\n/g;
  let match: RegExpExecArray | null;
  while ((match = lineBreak.exec(text)) !== null) {
    offsets.push(match.index + match[0].length);
  }
  return offsets;
}

export function isolateSelectedLines(
  text: string,
  range: InclusiveLineRange,
): {
  readonly prefix: string;
  readonly selected: string;
  readonly suffix: string;
} | undefined {
  const offsets = lineStartOffsets(text);
  if (
    range.startLine < 0
    || range.endLine < range.startLine
    || range.startLine >= offsets.length
    || range.endLine >= offsets.length
  ) {
    return undefined;
  }
  const startOffset = offsets[range.startLine];
  const endOffset =
    range.endLine + 1 < offsets.length ? offsets[range.endLine + 1] : text.length;
  return {
    prefix: text.slice(0, startOffset),
    selected: text.slice(startOffset, endOffset),
    suffix: text.slice(endOffset),
  };
}
