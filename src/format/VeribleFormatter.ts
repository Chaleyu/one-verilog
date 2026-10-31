import { open } from "node:fs/promises";
import * as path from "node:path";
import type { ToolRunner } from "../core/ToolRunner";
import {
  detectLineEnding,
  normalizeLineEndings,
  type InclusiveLineRange,
} from "./TextEdits";

const DEFAULT_MAX_OUTPUT_BYTES = 32 * 1024 * 1024;
const SAFE_VALUE_FLAGS = new Set([
  "alignment_group_boundary",
  "assignment_statement_alignment",
  "case_items_alignment",
  "class_member_variable_alignment",
  "column_limit",
  "distribution_items_alignment",
  "enum_assignment_statement_alignment",
  "formal_parameters_alignment",
  "formal_parameters_indentation",
  "line_break_penalty",
  "max_search_states",
  "module_net_variable_alignment",
  "named_parameter_alignment",
  "named_parameter_indentation",
  "named_port_alignment",
  "named_port_indentation",
  "over_column_limit_penalty",
  "parameter_declaration_alignment",
  "port_declarations_alignment",
  "port_declarations_indentation",
  "struct_union_members_alignment",
  "wrap_spaces",
]);
const SAFE_BOOLEAN_FLAGS = new Set([
  "class_parameter_space",
  "compact_indexing_and_selections",
  "expand_coverpoints",
  "port_declarations_right_align_packed_dimensions",
  "port_declarations_right_align_unpacked_dimensions",
  "try_wrap_long_lines",
  "wrap_end_else_clauses",
]);
const POSITIVE_INTEGER_FLAGS = new Set([
  "column_limit",
  "max_search_states",
]);
const NONNEGATIVE_INTEGER_FLAGS = new Set([
  "line_break_penalty",
  "over_column_limit_penalty",
  "wrap_spaces",
]);
const ALIGNMENT_VALUES = new Set([
  "align",
  "flush-left",
  "infer",
  "preserve",
]);
const INDENTATION_VALUES = new Set(["indent", "wrap"]);
const ALIGNMENT_BOUNDARY_VALUES = new Set([
  "blank-lines",
  "blank-lines-and-separator-comments",
  "none",
  "separator-comments",
]);
const CONTROLLED_FLAGS = new Set([
  "failsafe_success",
  "indentation_spaces",
  "inplace",
  "line_terminator",
  "lines",
  "show_equally_optimal_wrappings",
  "show_inter_token_info",
  "show_largest_token_partitions",
  "show_token_partition_tree",
  "stdin_name",
  "verbose",
]);

export interface VeribleFormatOptions {
  readonly fileName: string;
  readonly workingDirectory?: string;
  readonly tabSize: number;
  readonly insertSpaces: boolean;
  readonly timeoutMs: number;
  readonly formatArgs?: readonly string[];
  readonly selectedLines?: InclusiveLineRange;
  readonly maxOutputBytes?: number;
  readonly signal?: AbortSignal;
}

export type VeribleFormatErrorCode =
  | "empty-output"
  | "invalid-options"
  | "unsafe-arguments";

export class VeribleFormatError extends Error {
  public readonly name = "VeribleFormatError";

  public constructor(
    public readonly code: VeribleFormatErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export function buildVeribleArguments(
  options: VeribleFormatOptions,
  lineEnding: "\r" | "\r\n" | "\n",
): readonly string[] {
  const lineTerminator =
    lineEnding === "\r\n" ? "CRLF" : lineEnding === "\r" ? "CR" : "LF";
  const selectionArguments = options.selectedLines
    ? [
      `--lines=${String(options.selectedLines.startLine + 1)}-${String(options.selectedLines.endLine + 1)}`,
    ]
    : [];
  return [
    ...validateFormatArguments(options.formatArgs ?? []),
    ...selectionArguments,
    "--failsafe_success=false",
    "--show_equally_optimal_wrappings=false",
    "--show_inter_token_info=false",
    "--show_largest_token_partitions=0",
    "--show_token_partition_tree=false",
    "--verbose=false",
    `--stdin_name=${options.fileName}`,
    `--indentation_spaces=${String(options.tabSize)}`,
    `--line_terminator=${lineTerminator}`,
    "--inplace=false",
    "-",
  ];
}

function validateFormatArguments(
  argumentsToValidate: readonly string[],
): readonly string[] {
  const normalized: string[] = [];
  for (
    let index = 0;
    index < argumentsToValidate.length;
    index += 1
  ) {
    const argument = argumentsToValidate[index];
    if (argument === "--" || !argument.startsWith("--")) {
      throw new VeribleFormatError(
        "unsafe-arguments",
        `Verible formatArgs only accepts recognized formatter flags; rejected ${JSON.stringify(argument)}.`,
      );
    }
    const equalOffset = argument.indexOf("=");
    const rawName = argument.slice(
      2,
      equalOffset < 0 ? argument.length : equalOffset,
    );
    const valueFromEquals = equalOffset < 0
      ? undefined
      : argument.slice(equalOffset + 1);
    const positiveBooleanName = rawName.startsWith("no")
      ? rawName.slice(2)
      : rawName;
    const isSafeBoolean = SAFE_BOOLEAN_FLAGS.has(positiveBooleanName);
    const isSafeValue = SAFE_VALUE_FLAGS.has(rawName);

    if (CONTROLLED_FLAGS.has(positiveBooleanName)) {
      throw new VeribleFormatError(
        "unsafe-arguments",
        `Verible flag --${rawName} is controlled by one-verilog and cannot be set in formatArgs.`,
      );
    }
    if (!isSafeBoolean && !isSafeValue) {
      throw new VeribleFormatError(
        "unsafe-arguments",
        `Verible flag --${rawName} is not an allowed formatter flag.`,
      );
    }

    if (valueFromEquals !== undefined) {
      if (valueFromEquals.length === 0) {
        throw new VeribleFormatError(
          "unsafe-arguments",
          `Verible flag --${rawName} requires a non-empty value.`,
        );
      }
      if (
        isSafeBoolean
        && valueFromEquals !== "true"
        && valueFromEquals !== "false"
      ) {
        throw new VeribleFormatError(
          "unsafe-arguments",
          `Verible boolean flag --${rawName} accepts only true or false.`,
        );
      }
      if (!isSafeBoolean) {
        validateValueFlag(rawName, valueFromEquals);
      }
      normalized.push(argument);
      continue;
    }

    if (!isSafeBoolean) {
      const nextValue = argumentsToValidate[index + 1];
      if (
        nextValue === undefined
        || nextValue === "--"
        || nextValue.startsWith("--")
      ) {
        throw new VeribleFormatError(
          "unsafe-arguments",
          `Verible flag --${rawName} requires a separate value or --${rawName}=value.`,
        );
      }
      validateValueFlag(rawName, nextValue);
      normalized.push(argument, nextValue);
      index += 1;
      continue;
    }

    const nextValue = argumentsToValidate[index + 1];
    if (nextValue === "true" || nextValue === "false") {
      normalized.push(`${argument}=${nextValue}`);
      index += 1;
      continue;
    }
    normalized.push(argument);
  }
  return normalized;
}

function validateValueFlag(name: string, value: string): void {
  if (POSITIVE_INTEGER_FLAGS.has(name)) {
    if (!/^[1-9]\d*$/.test(value)) {
      throw new VeribleFormatError(
        "unsafe-arguments",
        `Verible flag --${name} requires a positive integer value.`,
      );
    }
    return;
  }
  if (NONNEGATIVE_INTEGER_FLAGS.has(name)) {
    if (!/^\d+$/.test(value)) {
      throw new VeribleFormatError(
        "unsafe-arguments",
        `Verible flag --${name} requires a non-negative integer value.`,
      );
    }
    return;
  }
  const allowedValues = name === "alignment_group_boundary"
    ? ALIGNMENT_BOUNDARY_VALUES
    : name.endsWith("_indentation")
      ? INDENTATION_VALUES
      : ALIGNMENT_VALUES;
  if (!allowedValues.has(value)) {
    throw new VeribleFormatError(
      "unsafe-arguments",
      `Verible flag --${name} has an unsupported value ${JSON.stringify(value)}.`,
    );
  }
}

// Never pass a flagfile path to Verible: its parser accepts meta flags that can
// exit successfully with non-source output, bypassing native token validation.
async function expandFlagFiles(options: VeribleFormatOptions): Promise<readonly string[]> {
  const expanded: string[] = [];
  const args = options.formatArgs ?? [];
  const maxBytes = 64 * 1024;
  let totalBytes = 0;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument !== "--flagfile" && !argument.startsWith("--flagfile=")) {
      expanded.push(argument);
      continue;
    }
    const fileName = argument === "--flagfile"
      ? args[++index]
      : argument.slice("--flagfile=".length);
    if (!fileName || fileName.startsWith("--")) {
      throw new VeribleFormatError("unsafe-arguments", "--flagfile requires a file path.");
    }
    options.signal?.throwIfAborted();
    const handle = await open(path.resolve(options.workingDirectory ?? process.cwd(), fileName), "r");
    let contents: string;
    try {
      if (!(await handle.stat()).isFile()) {
        throw new VeribleFormatError("unsafe-arguments", "Formatter flagfile must be a regular file.");
      }
      const buffer = Buffer.alloc(maxBytes - totalBytes + 1);
      // Fill the bounded buffer; a short read need not indicate EOF.
      let size = 0;
      while (size < buffer.length) {
        const { bytesRead } = await handle.read(buffer, size, buffer.length - size, null);
        if (bytesRead === 0) break;
        size += bytesRead;
      }
      totalBytes += size;
      if (totalBytes > maxBytes) {
        throw new VeribleFormatError("unsafe-arguments", "Formatter flagfiles exceed the total 64 KiB limit.");
      }
      contents = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, size));
    } finally {
      await handle.close();
    }
    options.signal?.throwIfAborted();
    for (const rawLine of contents.split(/\r\n|\r|\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      if (/^--flagfile(?:=|\s|$)/.test(line)) {
        throw new VeribleFormatError("unsafe-arguments", "Nested --flagfile is not supported; put style flags directly in the rules file.");
      }
      if (!/^--[a-z_]+(?:=\S+)?$/.test(line)) {
        throw new VeribleFormatError("unsafe-arguments", "Each formatter flagfile line must contain one --flag=value or boolean --flag; only blank lines and full-line # comments are supported.");
      }
      expanded.push(...validateFormatArguments([line]));
    }
  }
  return validateFormatArguments(expanded);
}

function restoreOuterText(
  formatted: string,
  bom: string,
  trailingLineEndings: string,
  lineEnding: "\r" | "\r\n" | "\n",
): string {
  const withoutTrailingLineEndings = formatted.replace(
    /(?:\r\n|\r|\n)+$/,
    "",
  );
  return (
    bom
    + normalizeLineEndings(withoutTrailingLineEndings, lineEnding)
    + trailingLineEndings
  );
}

export async function formatVerible(
  runner: ToolRunner,
  executable: string,
  text: string,
  options: VeribleFormatOptions,
): Promise<string> {
  if (!Number.isSafeInteger(options.tabSize) || options.tabSize <= 0) {
    throw new VeribleFormatError(
      "invalid-options",
      "Verible tab size must be a positive safe integer.",
    );
  }
  if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) {
    throw new VeribleFormatError(
      "invalid-options",
      "Verible timeout must be a positive finite number.",
    );
  }
  if (options.formatArgs?.some((argument) => typeof argument !== "string")) {
    throw new VeribleFormatError(
      "invalid-options",
      "Verible formatArgs must contain only strings.",
    );
  }

  const bom = text.startsWith("\uFEFF") ? "\uFEFF" : "";
  const body = bom ? text.slice(1) : text;
  if (!body) {
    return text;
  }

  const lineEnding = detectLineEnding(body);
  const trailingMatch = body.match(/(?:\r\n|\r|\n)+$/);
  const trailingLineEndings = trailingMatch?.[0] ?? "";
  const formatArgs = await expandFlagFiles(options);
  const result = await runner.run({
    executable,
    args: buildVeribleArguments({ ...options, formatArgs }, lineEnding),
    cwd: options.workingDirectory,
    input: body,
    timeoutMs: options.timeoutMs,
    maxOutputBytes: options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES,
    signal: options.signal,
  });

  if (!result.stdout || result.stdout.trim().length === 0) {
    throw new VeribleFormatError(
      "empty-output",
      "Verible returned empty output for non-empty input.",
    );
  }

  return restoreOuterText(
    result.stdout,
    bom,
    trailingLineEndings,
    lineEnding,
  );
}
