import { detectVivadoContext } from "./tclLexer";
import type {
  VivadoCommand,
  VivadoCompletion,
  VivadoCompletionRequest,
  VivadoVersionCatalog,
} from "./types";

const TCL_BUILTIN_COMMANDS = new Set([
  "after",
  "append",
  "array",
  "binary",
  "break",
  "catch",
  "cd",
  "chan",
  "clock",
  "close",
  "concat",
  "continue",
  "dict",
  "encoding",
  "eof",
  "error",
  "eval",
  "exec",
  "exit",
  "expr",
  "fblocked",
  "fconfigure",
  "fcopy",
  "file",
  "fileevent",
  "flush",
  "for",
  "foreach",
  "format",
  "gets",
  "glob",
  "global",
  "history",
  "if",
  "incr",
  "info",
  "interp",
  "join",
  "lappend",
  "lassign",
  "lindex",
  "linsert",
  "list",
  "llength",
  "lmap",
  "load",
  "lrange",
  "lrepeat",
  "lreplace",
  "lreverse",
  "lsearch",
  "lset",
  "lsort",
  "namespace",
  "open",
  "package",
  "pid",
  "proc",
  "puts",
  "pwd",
  "read",
  "regexp",
  "regsub",
  "rename",
  "return",
  "scan",
  "seek",
  "set",
  "socket",
  "source",
  "split",
  "string",
  "subst",
  "switch",
  "tell",
  "time",
  "trace",
  "unknown",
  "unset",
  "update",
  "uplevel",
  "upvar",
  "variable",
  "vwait",
  "while",
]);

function commandApplies(
  command: VivadoCommand,
  language: VivadoCompletionRequest["language"],
): boolean {
  if (language === "tcl") return true;
  if (command.categories.includes("XDC") || command.categories.includes("SDC")) {
    return true;
  }
  return command.categories.length === 0
    && TCL_BUILTIN_COMMANDS.has(command.name);
}

function completionDetail(
  command: VivadoCommand,
  catalog: VivadoVersionCatalog,
): string {
  const suffix = command.arguments.length === 0
    ? ""
    : ` · ${command.arguments.length} options`;
  return `Vivado ${catalog.version}${suffix}`;
}

export function completeVivado(
  request: VivadoCompletionRequest,
  catalog: VivadoVersionCatalog,
): readonly VivadoCompletion[] {
  const context = detectVivadoContext(
    request.text,
    request.offset,
    request.language,
  );
  if (context.kind === "comment" || context.kind === "literal") return [];

  if (context.kind === "command" || !context.command) {
    const prefix = context.prefix.toLowerCase();
    return catalog.commands
      .filter((command) => commandApplies(command, request.language))
      .filter((command) => command.name.toLowerCase().startsWith(prefix))
      .sort((left, right) =>
        Number(right.name === prefix) - Number(left.name === prefix)
        || left.name.localeCompare(right.name))
      .map((command) => ({
        kind: "command",
        label: command.name,
        insertText: command.name,
        detail: completionDetail(command, catalog),
        documentation: command.shortDescription,
        replacement: context.replacement,
        commandName: command.name,
      }));
  }

  const commandName = context.command.words[0]?.value;
  if (!commandName) return [];
  const command = catalog.commands.find((candidate) =>
    candidate.name === commandName);
  if (!command) return [];

  const prefix = context.prefix;
  if (prefix.length > 0 && !prefix.startsWith("-")) return [];
  return command.arguments
    .filter((argument) => argument.flag.startsWith(prefix))
    .sort((left, right) =>
      Number(right.flag === prefix) - Number(left.flag === prefix)
      || left.flag.localeCompare(right.flag))
    .map((argument) => ({
      kind: "option",
      label: argument.flag,
      insertText: argument.flag,
      detail: `Vivado ${catalog.version} · ${command.name}`,
      documentation: argument.description,
      replacement: context.replacement,
      commandName: command.name,
    }));
}
