/**
 * Pure construction of instantiation port/parameter hints.
 *
 * Hints are derived from the static Verible CST model, never from a simulator.
 * They are intentionally limited to explicit named/positional connections.
 */

import type { StaticDeclaration } from "./ProjectTypes";
import type { TraceDirection } from "./SignalTrace";

export type SignalHintKind = "direction" | "parameter";

export interface SignalHint {
  readonly kind: SignalHintKind;
  readonly label: string;
  readonly line: number;
  readonly column: number;
  readonly instanceName: string;
  readonly typeName: string;
  readonly portName?: string;
  readonly direction?: TraceDirection;
  readonly signal?: string;
  readonly parentDeclarationId: string;
  readonly childDeclarationId?: string;
  readonly parameterName?: string;
  readonly parameterValue?: string;
}

export interface SignalHintRange {
  readonly startLine: number;
  readonly endLine: number;
}

export function buildSignalHints(
  declarations: readonly StaticDeclaration[],
  filePath: string,
  range?: SignalHintRange,
): readonly SignalHint[] {
  const modules = declarations.filter((declaration) =>
    declaration.language !== "vhdl" && declaration.kind === "module");
  const hints: SignalHint[] = [];
  for (const declaration of modules) {
    if (declaration.filePath !== filePath) continue;
    for (const instance of declaration.instances) {
      const child = modules.find((candidate) =>
        candidate.name === instance.typeName);
      for (const connection of instance.connections) {
        if (range !== undefined
          && (connection.span.start.line < range.startLine
            || connection.span.start.line > range.endLine)) continue;
        const port = connection.portName === undefined
          ? child?.ports[connection.position]
          : child?.ports.find((candidate) => candidate.name === connection.portName);
        const portName = connection.portName ?? port?.name;
        if (portName === undefined) continue;
        const direction = port?.direction ?? "unknown";
        hints.push({
          kind: "direction",
          label: arrowFor(direction),
          line: connection.portNameSpan?.end.line ?? connection.span.start.line,
          column: connection.portNameSpan?.end.column ?? connection.span.start.column,
          instanceName: instance.name,
          typeName: instance.typeName,
          portName,
          direction,
          signal: normalizeSignal(connection.expression.text),
          parentDeclarationId: declaration.id,
          ...(child === undefined ? {} : { childDeclarationId: child.id }),
        });
      }
      for (const parameter of instance.parameterBindings) {
        const line = parameter.nameSpan?.end.line ?? parameter.span.start.line;
        if (range !== undefined
          && (line < range.startLine || line > range.endLine)) continue;
        const withName = parameter.name === undefined
          ? `#${String(parameter.position)}`
          : parameter.name;
        hints.push({
          kind: "parameter",
          label: "●",
          line,
          column: parameter.nameSpan?.end.column ?? parameter.span.start.column,
          instanceName: instance.name,
          typeName: instance.typeName,
          parentDeclarationId: declaration.id,
          parameterName: withName,
          parameterValue: parameter.expression.text,
        });
      }
    }
  }
  return hints.sort((left, right) =>
    left.line - right.line || left.column - right.column);
}

export function arrowFor(direction: TraceDirection): string {
  if (direction === "input") return "←";
  if (direction === "output") return "→";
  if (direction === "inout") return "↔";
  if (direction === "ref") return "↔";
  return "?";
}

export function normalizeSignal(expression: string): string {
  const compact = expression.replace(/\s+/gu, "").replace(/^\{|\}$/gu, "");
  const match = /^[A-Za-z_][A-Za-z0-9_$]*(?:\[[^\]]+\])?/u.exec(compact);
  return match?.[0] ?? compact;
}
