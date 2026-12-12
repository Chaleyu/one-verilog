import * as path from "node:path";

import type {
  ValidationBackendId,
  ValidationDiagnostic,
  ValidationSeverity,
} from "./types";

export type DiagnosticPathMapper = (
  backendId: ValidationBackendId,
  reportedPath: string,
) => string;

interface ParserContext {
  readonly baseDirectory: string;
  readonly mapPath?: DiagnosticPathMapper;
}

function cleanOutput(value: string): string {
  return value.replaceAll("\0", "");
}

function linesOf(value: string): readonly string[] {
  return cleanOutput(value).split(/\r?\n/g);
}

function normalizeSeverity(value: string): ValidationSeverity {
  switch (value.toLowerCase()) {
    case "error":
    case "fatal":
      return "error";
    case "warning":
      return "warning";
    case "note":
    case "info":
    case "information":
      return "information";
    case "hint":
      return "hint";
    default:
      return "information";
  }
}

function normalizePath(
  id: ValidationBackendId,
  reportedPath: string,
  context: ParserContext,
): string {
  const trimmed = reportedPath.trim().replace(/^["']|["']$/g, "");
  const mapped = context.mapPath?.(id, trimmed) ?? trimmed;
  if (/^<[^>]+>$/.test(mapped)) {
    return mapped;
  }
  return path.normalize(
    // A remote compiler may report Windows paths to a POSIX extension host.
    path.isAbsolute(mapped) || path.win32.isAbsolute(mapped)
      ? mapped
      : path.resolve(context.baseDirectory, mapped),
  );
}

function diagnostic(
  id: ValidationBackendId,
  context: ParserContext,
  input: {
    readonly path: string;
    readonly line: number;
    readonly column?: number;
    readonly endColumn?: number;
    readonly severity: ValidationSeverity;
    readonly code?: string | null;
    readonly message: string;
  },
): ValidationDiagnostic {
  return {
    source: id,
    path: normalizePath(id, input.path, context),
    line: Math.max(1, input.line),
    column: Math.max(1, input.column ?? 1),
    ...(input.endColumn === undefined
      ? {}
      : { endColumn: Math.max(1, input.endColumn) }),
    severity: input.severity,
    code: input.code ?? null,
    message: input.message.trim(),
  };
}

interface IcarusChunk {
  readonly path: string;
  readonly line: number;
  readonly severity: ValidationSeverity;
  readonly message: string;
}

export function parseIcarusDiagnostics(
  output: string,
  context: ParserContext,
): readonly ValidationDiagnostic[] {
  const chunks: IcarusChunk[] = [];
  const lines = linesOf(output);
  let current:
    | {
        path: string;
        line: number;
        severity: ValidationSeverity;
        messageLines: string[];
      }
    | undefined;
  const flush = (): void => {
    if (!current) return;
    chunks.push({
      path: current.path,
      line: current.line,
      severity: current.severity,
      message: current.messageLines.join("\n").trim(),
    });
    current = undefined;
  };

  for (const rawLine of lines) {
    const line = rawLine.trimEnd();
    if (!line.trim()) continue;
    const match = /^(.+?):(\d+):\s*(?:(error|warning|note):\s*)?(.*)$/i.exec(
      line.trim(),
    );
    if (match && /[\\/]|\.(?:v|vh|sv|svh)$/i.test(match[1])) {
      flush();
      const kind = match[3]?.toLowerCase();
      current = {
        path: match[1],
        line: Number(match[2]),
        severity:
          kind === "warning"
            ? "warning"
            : kind === "note"
              ? "information"
              : "error",
        messageLines: [match[4]],
      };
    } else if (current) {
      current.messageLines.push(line.trim());
    }
  }
  flush();

  return chunks.map((item) =>
    diagnostic("iverilog", context, {
      path: item.path,
      line: item.line,
      severity: item.severity,
      code: item.message.toLowerCase().includes("syntax")
        ? "syntax"
        : null,
      message: item.message,
    }));
}

export function parseXvlogDiagnostics(
  output: string,
  context: ParserContext,
  id: "xvlog" | "xvhdl" = "xvlog",
): readonly ValidationDiagnostic[] {
  const result: ValidationDiagnostic[] = [];
  for (const line of linesOf(output)) {
    const match =
      /^(ERROR|WARNING):\s+\[([^\]]+)\]\s+(.*?)\s+\[(.+):(\d+)]\s*$/i.exec(
        line.trim(),
      );
    if (!match) continue;
    result.push(
      diagnostic(id, context, {
        path: match[4],
        line: Number(match[5]),
        severity: normalizeSeverity(match[1]),
        code: match[2].trim(),
        message: match[3],
      }),
    );
  }
  return result;
}

function parseVlogLine(
  id: "vlog" | "vcom",
  line: string,
  context: ParserContext,
): ValidationDiagnostic | undefined {
  const prefix =
    /^\*\*\s+(Error|Warning|Fatal)(?:\s+\(suppressible\))?:\s+(.*)$/i.exec(
      line.trim(),
    );
  if (!prefix) return undefined;

  let remainder = prefix[2].trim();
  const leadingCode = /^\(([^)]+)\)\s+/.exec(remainder);
  if (leadingCode) {
    remainder = remainder.slice(leadingCode[0].length);
  }
  const location = /^(.*)\((\d+)\):\s*(.*)$/.exec(remainder);
  if (!location) return undefined;

  let message = location[3].trim();
  let code = leadingCode?.[1] ?? null;
  const messageCode = /^\(([^)]+)\)\s+/.exec(message);
  if (messageCode) {
    code ??= messageCode[1];
    message = message.slice(messageCode[0].length);
  }

  return diagnostic(id, context, {
    path: location[1],
    line: Number(location[2]),
    severity: normalizeSeverity(prefix[1]),
    code,
    message,
  });
}

export function parseVlogDiagnostics(
  output: string,
  context: ParserContext,
  id: "vlog" | "vcom" = "vlog",
): readonly ValidationDiagnostic[] {
  return linesOf(output)
    .map((line) => parseVlogLine(id, line, context))
    .filter((item): item is ValidationDiagnostic => item !== undefined);
}

export function parseVerilatorDiagnostics(
  output: string,
  context: ParserContext,
): readonly ValidationDiagnostic[] {
  const result: ValidationDiagnostic[] = [];
  let current: ValidationDiagnostic | undefined;

  for (const rawLine of linesOf(output)) {
    const line = rawLine.trimEnd();
    const prefix =
      /^%(Error|Warning|Fatal|Info)(?:-([A-Za-z0-9_]+))?:\s+(.*)$/i.exec(
        line,
      );
    if (!prefix) {
      if (current && line.trim() && !line.startsWith("%")) {
        const previous = current;
        current = {
          ...previous,
          message: `${previous.message}\n${line.trim()}`,
        };
        result[result.length - 1] = current;
      }
      continue;
    }

    const detail = prefix[3];
    const located =
      /^(.+?\.(?:v|vh|sv|svh)):(\d+)(?::(\d+))?:\s*(.*)$/i.exec(detail)
      ?? /^(.+):(\d+):(\d+):\s*(.*)$/.exec(detail);
    if (!located) {
      current = undefined;
      continue;
    }
    current = diagnostic("verilator", context, {
      path: located[1],
      line: Number(located[2]),
      column: located[3] ? Number(located[3]) : 1,
      severity: normalizeSeverity(prefix[1]),
      code: prefix[2] ?? null,
      message: located[4],
    });
    result.push(current);
  }
  return result;
}

export function parseSlangDiagnostics(
  output: string,
  context: ParserContext,
): readonly ValidationDiagnostic[] {
  const result: ValidationDiagnostic[] = [];
  for (const line of linesOf(output)) {
    const match =
      /^(.+):(\d+):(\d+):\s*(note|warning|error|fatal):\s*(.*?)(?:\s*\[-W([^\]]+)])?\s*$/i.exec(
        line.trim(),
      );
    if (!match) continue;
    result.push(
      diagnostic("slang", context, {
        path: match[1],
        line: Number(match[2]),
        column: Number(match[3]),
        severity: normalizeSeverity(match[4]),
        code: match[6] ?? (match[4].toLowerCase() === "error" ? "error" : null),
        message: match[5],
      }),
    );
  }
  return result;
}

export function parseVeribleDiagnostics(
  id: "verible-syntax" | "verible-lint",
  output: string,
  context: ParserContext,
): readonly ValidationDiagnostic[] {
  const result: ValidationDiagnostic[] = [];
  for (const line of linesOf(output)) {
    const match =
      /^(.*?):(\d+):(\d+)(?:-(\d+))?:\s*(.*?)(?:\s+\[([^\]]+)])?\s*$/i.exec(
        line.trim(),
      );
    if (!match) continue;
    const message = match[5].trim();
    const severity: ValidationSeverity =
      /error|fatal|syntax/i.test(message)
        ? "error"
        : /warning/i.test(message)
          ? "warning"
          : "warning";
    result.push(
      diagnostic(id, context, {
        path: match[1],
        line: Number(match[2]),
        column: Number(match[3]),
        endColumn: match[4] ? Number(match[4]) : undefined,
        severity,
        code:
          match[6]?.trim()
          || (id === "verible-syntax" ? "syntax" : "verible-lint"),
        message,
      }),
    );
  }
  return result;
}

function parseGenericCompilerDiagnostics(
  id: "xvhdl" | "ghdl",
  output: string,
  context: ParserContext,
): readonly ValidationDiagnostic[] {
  const result: ValidationDiagnostic[] = [];
  for (const line of linesOf(output)) {
    const match =
      /^(.+?\.(?:vhd|vhdl)):(\d+):(?:(\d+):)?\s*(error|warning|note):\s*(.*)$/i.exec(
        line.trim(),
      );
    if (!match) continue;
    result.push(
      diagnostic(id, context, {
        path: match[1],
        line: Number(match[2]),
        column: match[3] ? Number(match[3]) : 1,
        severity: normalizeSeverity(match[4]),
        code: null,
        message: match[5],
      }),
    );
  }
  return result;
}

export function parseBackendOutput(
  id: ValidationBackendId,
  stdout: string,
  stderr: string,
  context: ParserContext,
): readonly ValidationDiagnostic[] {
  const output = [stdout, stderr].filter(Boolean).join("\n");
  switch (id) {
    case "iverilog":
      return parseIcarusDiagnostics(output, context);
    case "xvlog":
      return parseXvlogDiagnostics(output, context, "xvlog");
    case "xvhdl":
      return [
        ...parseXvlogDiagnostics(output, context, "xvhdl"),
        ...parseGenericCompilerDiagnostics("xvhdl", output, context),
      ];
    case "vlog":
      return parseVlogDiagnostics(output, context, "vlog");
    case "vcom":
      return parseVlogDiagnostics(output, context, "vcom");
    case "verilator":
      return parseVerilatorDiagnostics(output, context);
    case "slang":
      return parseSlangDiagnostics(output, context);
    case "verible-syntax":
    case "verible-lint":
      return parseVeribleDiagnostics(id, output, context);
    case "ghdl":
      return parseGenericCompilerDiagnostics("ghdl", output, context);
  }
}
