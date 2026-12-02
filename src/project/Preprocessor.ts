/**
 * Small, conservative preprocessor model used only to expose inactive ifdef
 * branches as gray project-tree ghosts. It never replaces Verible parsing and
 * never elaborates the inactive branch.
 */

import { Buffer } from "node:buffer";

import type { CstSourceSpan } from "./VeribleCst";
import type { StaticInstance } from "./ProjectTypes";

export interface ConditionalModel {
  /** 1-based source lines whose code is inactive under `defines`. */
  readonly inactiveLines: ReadonlySet<number>;
  /** 1-based lines inside any ifdef/ifndef region, active or inactive. */
  readonly conditionalLines: ReadonlySet<number>;
  readonly defined: ReadonlySet<string>;
}

export interface InactiveSource {
  readonly path: string;
  readonly text: string;
}

export interface InactiveInstanceGhost {
  readonly filePath: string;
  readonly declarationName: string;
  readonly instance: StaticInstance;
}

interface ConditionalFrame {
  readonly parentActive: boolean;
  branchTaken: boolean;
  active: boolean;
  seenElse: boolean;
}

const KEYWORDS = new Set([
  "assign", "always", "always_comb", "always_ff", "always_latch", "initial", "final",
  "function", "task", "generate", "if", "else", "case", "casex", "casez", "for",
  "while", "repeat", "forever", "begin", "end", "import", "export", "typedef",
  "localparam", "parameter", "wire", "reg", "logic", "bit", "byte", "int", "integer",
  "input", "output", "inout", "ref", "module", "interface", "program", "package",
  "class", "endmodule", "endinterface", "endprogram", "endpackage", "endclass",
  "return", "break", "continue", "default", "endcase", "endgenerate", "property",
  "sequence", "covergroup", "assert", "assume", "restrict", "clocking", "modport",
]);

/** Evaluate ifdef/ifndef/elsif/else/endif plus simple defines. */
export function preprocessConditionals(
  text: string,
  initialDefines: readonly string[],
): ConditionalModel {
  const defined = new Set(initialDefines.map((item) => item.split("=", 1)[0]!.trim()).filter(Boolean));
  const inactiveLines = new Set<number>();
  const conditionalLines = new Set<number>();
  const lines = text.split("\n");
  const stack: ConditionalFrame[] = [];
  const active = (): boolean => stack.every((frame) => frame.active);
  for (let index = 0; index < lines.length; index += 1) {
    const lineNumber = index + 1;
    const line = lines[index]!.trim();
    const directive = /^`([A-Za-z_][A-Za-z0-9_$]*)(?:\s+(.*))?$/u.exec(line);
    if (stack.length > 0) conditionalLines.add(lineNumber);
    if (directive === null) {
      if (!active()) inactiveLines.add(lineNumber);
      continue;
    }
    const name = directive[1]!;
    const argument = directive[2]?.trim() ?? "";
    if (name === "ifdef" || name === "ifndef") {
      const parentActive = active();
      const macro = argument.split(/\s+/u, 1)[0] ?? "";
      const condition = name === "ifdef" ? defined.has(macro) : !defined.has(macro);
      stack.push({
        parentActive,
        branchTaken: condition,
        active: parentActive && condition,
        seenElse: false,
      });
      if (!parentActive) inactiveLines.add(lineNumber);
      continue;
    }
    if (name === "elsif") {
      const frame = stack.at(-1);
      const macro = argument.split(/\s+/u, 1)[0] ?? "";
      if (frame === undefined || frame.seenElse) continue;
      const condition = !frame.branchTaken && defined.has(macro);
      frame.active = frame.parentActive && condition;
      frame.branchTaken = frame.branchTaken || condition;
      continue;
    }
    if (name === "else") {
      const frame = stack.at(-1);
      if (frame === undefined || frame.seenElse) continue;
      const condition = !frame.branchTaken;
      frame.active = frame.parentActive && condition;
      frame.branchTaken = true;
      frame.seenElse = true;
      continue;
    }
    if (name === "endif") {
      stack.pop();
      continue;
    }
    if (name === "define") {
      if (active()) {
        const macro = argument.split(/[\s(]/u, 1)[0] ?? "";
        if (macro !== "") defined.add(macro);
      }
      continue;
    }
    if (name === "undef") {
      if (active()) defined.delete(argument.split(/\s+/u, 1)[0] ?? "");
      continue;
    }
    // Other directives (#include, timescale, ...) are not conditionals.
  }
  return { inactiveLines, conditionalLines, defined };
}

/**
 * Find instance-shaped statements inside inactive module bodies. This is a
 * deliberately narrow source-level ghost pass; it does not resolve modules,
 * parameters, connections or generate structure.
 */
export function findInactiveInstances(
  source: InactiveSource,
  defines: readonly string[],
): readonly InactiveInstanceGhost[] {
  return findConditionalInstances(source, defines)
    .filter((ghost) => ghost.instance.inactive === true);
}

/**
 * Find instance-shaped statements in any ifdef/ifndef region. Active results
 * are needed when Verible selects the wrong branch without project defines;
 * inactive results become gray ghosts.
 */
export function findConditionalInstances(
  source: InactiveSource,
  defines: readonly string[],
): readonly InactiveInstanceGhost[] {
  const conditional = preprocessConditionals(source.text, defines);
  const lines = source.text.split("\n");
  const ghosts: InactiveInstanceGhost[] = [];
  const moduleRanges = findModuleRanges(lines);
  for (const range of moduleRanges) {
    for (let lineIndex = range.startLine; lineIndex <= range.endLine && lineIndex < lines.length; lineIndex += 1) {
      if (!conditional.conditionalLines.has(lineIndex + 1)) continue;
      const line = stripLineComment(lines[lineIndex]!);
      const match = /^\s*([A-Za-z_][A-Za-z0-9_$]*)\s*(?:#\s*\([^;]*\)\s*)?([A-Za-z_][A-Za-z0-9_$]*)\s*\(/u.exec(line);
      if (match === null) continue;
      const typeName = match[1]!;
      const instanceName = match[2]!;
      if (KEYWORDS.has(typeName) || KEYWORDS.has(instanceName)) continue;
      if (typeName === range.kind || instanceName === range.kind) continue;
      const start = offsetAtLine(source.text, lineIndex);
      const typeStart = start + line.indexOf(typeName);
      const nameStart = start + line.indexOf(instanceName, typeStart - start + typeName.length);
      if (typeStart < 0 || nameStart < 0) continue;
      ghosts.push({
        filePath: source.path,
        declarationName: range.name,
        instance: {
          name: instanceName,
          typeName,
          filePath: source.path,
          declarationSpan: makeSpan(source.text, start, start + line.length),
          nameSpan: makeSpan(source.text, nameStart, nameStart + instanceName.length),
          typeSpan: makeSpan(source.text, typeStart, typeStart + typeName.length),
          parameterBindings: [],
          connections: [],
          elaboration: conditional.inactiveLines.has(lineIndex + 1) ? "conditional" : "explicit",
          origin: "explicit",
          unresolved: [],
          inactive: conditional.inactiveLines.has(lineIndex + 1),
        },
      });
    }
  }
  return ghosts;
}

interface ModuleRange {
  readonly kind: "module" | "interface" | "program";
  readonly name: string;
  readonly startLine: number;
  readonly endLine: number;
}

function findModuleRanges(lines: readonly string[]): readonly ModuleRange[] {
  const ranges: ModuleRange[] = [];
  const stack: { kind: ModuleRange["kind"]; name: string; startLine: number }[] = [];
  const endPattern = /^\s*(endmodule|endinterface|endprogram)\b/u;
  for (let index = 0; index < lines.length; index += 1) {
    const line = stripLineComment(lines[index]!);
    const opening = /^\s*(module|interface|program)\s+([A-Za-z_][A-Za-z0-9_$]*)\b/u.exec(line);
    if (opening !== null) {
      stack.push({
        kind: opening[1] as ModuleRange["kind"],
        name: opening[2]!,
        startLine: index,
      });
      continue;
    }
    if (endPattern.test(line) && stack.length > 0) {
      const current = stack.pop()!;
      ranges.push({ ...current, endLine: index });
    }
  }
  for (const current of stack) ranges.push({ ...current, endLine: lines.length - 1 });
  return ranges;
}

function stripLineComment(line: string): string {
  let quote: string | undefined;
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index];
    if (quote !== undefined) {
      if (character === quote) quote = undefined;
      continue;
    }
    if (character === "\"" || character === "'") quote = character;
    else if (character === "/" && line[index + 1] === "/") return line.slice(0, index);
  }
  return line;
}

function offsetAtLine(text: string, line: number): number {
  let offset = 0;
  for (let index = 0; index < line; index += 1) {
    const newline = text.indexOf("\n", offset);
    if (newline < 0) return text.length;
    offset = newline + 1;
  }
  return offset;
}

function makeSpan(text: string, start: number, end: number): CstSourceSpan {
  const before = text.slice(0, start);
  const line = (before.match(/\n/gu) ?? []).length;
  const lineStart = before.lastIndexOf("\n") + 1;
  return {
    start: { line, column: start - lineStart, offset: start, byteOffset: Buffer.byteLength(before, "utf8") },
    end: { line, column: end - lineStart, offset: end, byteOffset: Buffer.byteLength(text.slice(0, end), "utf8") },
  };
}
