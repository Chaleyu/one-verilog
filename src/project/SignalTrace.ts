/**
 * Static signal tracing across module instances.
 *
 * The model follows explicit named/positional connections in the Verible CST.
 * It never evaluates expressions, generate branches or macros; complex
 * expressions are reported as opaque and are not followed.
 */

import type {
  CstPortConnection,
  CstPortDirection,
} from "./VeribleCst";
import type { StaticDeclaration, StaticInstance } from "./ProjectTypes";

export type TraceDirection = CstPortDirection | "unknown";

export interface TraceParameter {
  readonly name: string;
  readonly value: string;
  readonly line: number;
  readonly column: number;
}

export interface SignalTraceLink {
  readonly instanceName: string;
  readonly typeName: string;
  readonly portName: string;
  readonly direction: TraceDirection;
  readonly expression: string;
  readonly renamed: boolean;
  readonly line: number;
  readonly column: number;
  readonly parameters: readonly TraceParameter[];
  readonly children: readonly SignalTraceLink[];
}

export interface SignalTraceUnresolved {
  readonly instanceName: string;
  readonly typeName: string;
  readonly reason: string;
  readonly line: number;
  readonly column: number;
}

export interface SignalTraceResult {
  readonly signal: string;
  readonly direction: TraceDirection;
  readonly ownerName?: string;
  readonly links: readonly SignalTraceLink[];
  readonly unresolved: readonly SignalTraceUnresolved[];
  readonly truncated: boolean;
}

export interface SignalTraceOptions {
  readonly maxDepth?: number;
  readonly maxLinks?: number;
}

const DEFAULT_MAX_DEPTH = 24;
const DEFAULT_MAX_LINKS = 500;

export function traceSignal(
  declarations: readonly StaticDeclaration[],
  ownerDeclarationId: string,
  signalName: string,
  options: SignalTraceOptions = {},
): SignalTraceResult {
  const maxDepth = positive(options.maxDepth, DEFAULT_MAX_DEPTH);
  const maxLinks = positive(options.maxLinks, DEFAULT_MAX_LINKS);
  const owner = declarations.find((declaration) =>
    declaration.id === ownerDeclarationId);
  const unresolved: SignalTraceUnresolved[] = [];
  let count = 0;
  let truncated = false;
  const direction = owner?.ports.find((port) => port.name === signalName)?.direction
    ?? "unknown";

  const visit = (
    declaration: StaticDeclaration,
    signal: string,
    depth: number,
    ancestors: ReadonlySet<string>,
  ): SignalTraceLink[] => {
    if (depth >= maxDepth) {
      truncated = true;
      return [];
    }
    const links: SignalTraceLink[] = [];
    for (const instance of declaration.instances) {
      if (count >= maxLinks) {
        truncated = true;
        break;
      }
      const target = resolveDeclaration(declarations, instance);
      if (target === undefined) {
        const matched = matchingConnections(instance, signal);
        for (const connection of matched) {
          unresolved.push({
            instanceName: instance.name,
            typeName: instance.typeName,
            reason: `No ${declaration.language === "vhdl" ? "entity" : "module"} declaration named ${instance.typeName} is visible.`,
            line: connection.span.start.line,
            column: connection.span.start.column,
          });
        }
        continue;
      }
      for (const connection of matchingConnections(instance, signal)) {
        if (count >= maxLinks) {
          truncated = true;
          break;
        }
        const port = connectionPort(target, connection);
        const portName = connection.portName ?? port?.name ?? "";
        if (portName === "") continue;
        const key = target.id;
        const nextAncestors = new Set(ancestors);
        const canRecurse = !nextAncestors.has(key);
        if (canRecurse) nextAncestors.add(key);
        count += 1;
        const link: SignalTraceLink = {
          instanceName: instance.name,
          typeName: instance.typeName,
          portName,
          direction: port?.direction ?? "unknown",
          expression: connection.expression.text,
          renamed: signal !== portName,
          line: connection.span.start.line,
          column: connection.span.start.column,
          parameters: instance.parameterBindings.map((binding) => ({
            name: binding.name ?? `#${String(binding.position)}`,
            value: binding.expression.text,
            line: binding.nameSpan?.start.line ?? binding.span.start.line,
            column: binding.nameSpan?.start.column ?? binding.span.start.column,
          })),
          ...(canRecurse && port !== undefined
            ? { children: visit(target, portName, depth + 1, nextAncestors) }
            : { children: [] }),
        };
        links.push(link);
      }
    }
    return links;
  };

  return {
    signal: signalName,
    direction,
    ...(owner === undefined ? {} : { ownerName: owner.name }),
    links: owner === undefined ? [] : visit(owner, signalName, 0, new Set([owner.id])),
    unresolved,
    truncated,
  };
}

function resolveDeclaration(
  declarations: readonly StaticDeclaration[],
  instance: StaticInstance,
): StaticDeclaration | undefined {
  const candidates = declarations.filter((declaration) =>
    declaration.name === instance.typeName
    && declaration.language !== "vhdl"
    && declaration.kind === "module");
  if (candidates.length === 1) return candidates[0];
  return candidates.length === 0 ? undefined : undefined;
}

function connectionPort(
  declaration: StaticDeclaration,
  connection: CstPortConnection,
): { name: string; direction: TraceDirection } | undefined {
  if (connection.portName !== undefined) {
    const port = declaration.ports.find((candidate) => candidate.name === connection.portName);
    if (port !== undefined) return { name: port.name, direction: port.direction ?? "unknown" };
    return { name: connection.portName, direction: "unknown" };
  }
  if (declaration.ports[connection.position] !== undefined) {
    const port = declaration.ports[connection.position]!;
    return { name: port.name, direction: port.direction ?? "unknown" };
  }
  return undefined;
}

function matchingConnections(
  instance: StaticInstance,
  signal: string,
): readonly CstPortConnection[] {
  return instance.connections.filter((connection) => {
    const expression = normalizeExpression(connection.expression.text);
    return expression === signal
      || expression.startsWith(`${signal}[`)
      || expression.startsWith(`${signal}.`);
  });
}

function normalizeExpression(value: string): string {
  return value.replace(/\s+/gu, "").replace(/^\{|\}$/gu, "");
}

function positive(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value > 0
    ? Math.trunc(value)
    : fallback;
}
