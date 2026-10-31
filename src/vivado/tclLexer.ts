import type {
  TclAnalysis,
  TclCommand,
  TclComment,
  TclLiteral,
  TclWord,
  TclWordKind,
  VivadoContext,
  VivadoLanguage,
} from "./types";

interface MutableWord {
  readonly start: number;
  end: number;
  readonly kind: TclWordKind;
}

interface Frame {
  readonly bracketDepth: number;
  commandStart: boolean;
  word?: MutableWord;
  quoteStart?: number;
}

function normalizeWord(text: string, kind: TclWordKind): string {
  if (kind === "braced" && text.startsWith("{") && text.endsWith("}")) {
    return text.slice(1, -1);
  }
  if (kind === "quoted" && text.startsWith("\"") && text.endsWith("\"")) {
    return text.slice(1, -1);
  }
  return text;
}

function contains(span: { readonly start: number; readonly end: number },
  offset: number): boolean {
  return offset >= span.start && offset <= span.end;
}

export function analyzeTcl(text: string): TclAnalysis {
  const commands: TclCommand[] = [];
  const commandStarts: number[] = [0];
  const comments: TclComment[] = [];
  const literals: TclLiteral[] = [];
  const frames: Frame[] = [{
    bracketDepth: 0,
    commandStart: true,
  }];
  const commandWords = new Map<Frame, TclWord[]>();
  const commandStartOffsets = new Map<Frame, number>([[frames[0], 0]]);

  const currentFrame = (): Frame => frames[frames.length - 1] as Frame;

  const finalizeWord = (frame: Frame, end: number): void => {
    if (!frame.word) return;
    const boundedEnd = Math.max(frame.word.start, Math.min(end, text.length));
    const raw = text.slice(frame.word.start, boundedEnd);
    const word: TclWord = {
      text: raw,
      value: normalizeWord(raw, frame.word.kind),
      start: frame.word.start,
      end: boundedEnd,
      kind: frame.word.kind,
    };
    const words = commandWords.get(frame);
    if (words) {
      words.push(word);
    } else {
      commandWords.set(frame, [word]);
    }
    frame.word = undefined;
  };

  const finalizeCommand = (frame: Frame, end: number): void => {
    finalizeWord(frame, end);
    const words = commandWords.get(frame);
    if (words && words.length > 0) {
      const first = words[0] as TclWord;
      commands.push({
        words,
        start: first.start,
        end: Math.max(first.end, Math.min(end, text.length)),
        bracketDepth: frame.bracketDepth,
      });
    }
    commandWords.delete(frame);
    frame.commandStart = true;
  };

  const beginWord = (frame: Frame, start: number, kind: TclWordKind): void => {
    if (!frame.word) {
      frame.word = { start, end: start, kind };
    }
    frame.word.end = start;
  };

  let index = 0;
  while (index < text.length) {
    const frame = currentFrame();
    const character = text[index] as string;

    if (character === "\\") {
      if (text[index + 1] === "\n") {
        finalizeWord(frame, index);
        index += 2;
        continue;
      }
      if (text[index + 1] === "\r" && text[index + 2] === "\n") {
        finalizeWord(frame, index);
        index += 3;
        continue;
      }
      beginWord(frame, frame.word?.start ?? index, frame.word?.kind ?? "bare");
      frame.word = {
        start: frame.word?.start ?? index,
        end: Math.min(index + 2, text.length),
        kind: frame.word?.kind ?? "bare",
      };
      frame.commandStart = false;
      index = Math.min(index + 2, text.length);
      continue;
    }

    if (frame.quoteStart !== undefined) {
      if (character === "\"") {
        literals.push({
          start: frame.quoteStart,
          end: index + 1,
          kind: "quoted",
        });
        frame.quoteStart = undefined;
        if (frame.word) frame.word.end = index + 1;
        index += 1;
        continue;
      }
      if (character === "[") {
        beginWord(frame, frame.word?.start ?? index, frame.word?.kind ?? "quoted");
        if (frame.word) frame.word.end = index + 1;
        const nested: Frame = {
          bracketDepth: frame.bracketDepth + 1,
          commandStart: true,
        };
        frames.push(nested);
        commandStartOffsets.set(nested, index + 1);
        commandStarts.push(index + 1);
        index += 1;
        continue;
      }
      if (character === "]") {
        if (frame.bracketDepth > 0) {
          finalizeCommand(frame, index);
          frames.pop();
          const outer = currentFrame();
          beginWord(outer, outer.word?.start ?? index, outer.word?.kind ?? "bare");
          if (outer.word) outer.word.end = index + 1;
        } else if (frame.word) {
          frame.word.end = index + 1;
        }
        index += 1;
        continue;
      }
      beginWord(frame, frame.word?.start ?? index, frame.word?.kind ?? "quoted");
      if (frame.word) frame.word.end = index + 1;
      index += 1;
      continue;
    }

    if (character === "\"") {
      beginWord(frame, frame.word?.start ?? index, frame.word?.kind ?? "quoted");
      if (frame.word) frame.word.end = index + 1;
      frame.quoteStart = index;
      frame.commandStart = false;
      index += 1;
      continue;
    }

    if (character === "{" && !frame.word) {
      const start = index;
      let depth = 1;
      index += 1;
      while (index < text.length) {
        const nested = text[index] as string;
        if (nested === "\\") {
          index = Math.min(index + 2, text.length);
          continue;
        }
        if (nested === "{") {
          depth += 1;
        } else if (nested === "}") {
          depth -= 1;
          if (depth === 0) {
            index += 1;
            break;
          }
        }
        index += 1;
      }
      const word: MutableWord = {
        start,
        end: index,
        kind: "braced",
      };
      frame.word = word;
      finalizeWord(frame, index);
      literals.push({ start, end: index, kind: "braced" });
      frame.commandStart = false;
      continue;
    }

    if (character === "#" && frame.commandStart && !frame.word) {
      const start = index;
      index += 1;
      while (index < text.length && text[index] !== "\n") index += 1;
      comments.push({ start, end: index });
      continue;
    }

    if (character === "[") {
      beginWord(frame, frame.word?.start ?? index, frame.word?.kind ?? "bare");
      if (frame.word) frame.word.end = index + 1;
      const nested: Frame = {
        bracketDepth: frame.bracketDepth + 1,
        commandStart: true,
      };
      frames.push(nested);
      commandStartOffsets.set(nested, index + 1);
      commandStarts.push(index + 1);
      index += 1;
      continue;
    }

    if (character === "]") {
      if (frame.bracketDepth > 0) {
        finalizeCommand(frame, index);
        frames.pop();
        const outer = currentFrame();
        beginWord(outer, outer.word?.start ?? index, outer.word?.kind ?? "bare");
        if (outer.word) outer.word.end = index + 1;
      } else if (frame.word) {
        frame.word.end = index + 1;
      }
      index += 1;
      continue;
    }

    if (character === ";" || character === "\n") {
      finalizeCommand(frame, index);
      const nextStart = index + 1;
      commandStartOffsets.set(frame, nextStart);
      commandStarts.push(nextStart);
      index += 1;
      continue;
    }

    if (character === " " || character === "\t" || character === "\r") {
      finalizeWord(frame, index);
      index += 1;
      continue;
    }

    beginWord(frame, frame.word?.start ?? index, frame.word?.kind ?? "bare");
    if (frame.word) frame.word.end = index + 1;
    frame.commandStart = false;
    index += 1;
  }

  for (let frameIndex = frames.length - 1; frameIndex >= 0; frameIndex -= 1) {
    const frame = frames[frameIndex] as Frame;
    if (frame.quoteStart !== undefined) {
      literals.push({
        start: frame.quoteStart,
        end: text.length,
        kind: "quoted",
      });
    }
    finalizeCommand(frame, text.length);
  }

  commands.sort((left, right) =>
    left.start - right.start
    || left.bracketDepth - right.bracketDepth
    || left.end - right.end);
  commandStarts.sort((left, right) => left - right);

  return {
    commands,
    commandStarts,
    comments,
    literals,
  };
}

function commandAtOffset(
  analysis: TclAnalysis,
  offset: number,
): TclCommand | undefined {
  return [...analysis.commands]
    .filter((command) => contains(command, offset))
    .sort((left, right) =>
      right.bracketDepth - left.bracketDepth
      || left.start - right.start)[0];
}

function protectedContext(
  analysis: TclAnalysis,
  offset: number,
): "comment" | "literal" | undefined {
  if (analysis.comments.some((comment) => contains(comment, offset))) {
    return "comment";
  }
  if (analysis.literals.some((literal) => contains(literal, offset))) {
    return "literal";
  }
  return undefined;
}

export function detectVivadoContext(
  text: string,
  offset: number,
  language: VivadoLanguage,
): VivadoContext {
  const boundedOffset = Math.max(0, Math.min(offset, text.length));
  const analysis = analyzeTcl(text);
  const protectedKind = protectedContext(analysis, boundedOffset);
  if (protectedKind) {
    return {
      language,
      kind: protectedKind,
      offset: boundedOffset,
      replacement: { start: boundedOffset, end: boundedOffset },
      prefix: "",
    };
  }

  const command = commandAtOffset(analysis, boundedOffset);
  if (!command) {
    const atCommandStart = analysis.commandStarts.some((start) =>
      start === boundedOffset
      || (
        start < boundedOffset
        && /^[\t ]*$/.test(text.slice(start, boundedOffset))
      ));
    const replacement = currentBareWord(text, boundedOffset);
    return {
      language,
      kind: atCommandStart ? "command" : "literal",
      offset: boundedOffset,
      replacement,
      prefix: text.slice(replacement.start, boundedOffset),
    };
  }

  const currentWord = command.words.find((word) =>
    contains(word, boundedOffset));
  const name = command.words[0];
  const inName = currentWord !== undefined
    && name !== undefined
    && currentWord.start === name.start
    && boundedOffset <= name.end;
  const replacement = currentWord
    ? { start: currentWord.start, end: currentWord.end }
    : currentBareWord(text, boundedOffset);
  const prefix = text.slice(replacement.start, boundedOffset);

  return {
    language,
    kind: inName ? "command" : "option",
    offset: boundedOffset,
    command,
    ...(currentWord ? { currentWord } : {}),
    replacement,
    prefix,
  };
}

function currentBareWord(
  text: string,
  offset: number,
): { readonly start: number; readonly end: number } {
  let start = offset;
  while (start > 0 && !/[\s;\[]/.test(text[start - 1] as string)) start -= 1;
  let end = offset;
  while (end < text.length && !/[\s;\]]/.test(text[end] as string)) end += 1;
  return { start, end };
}
