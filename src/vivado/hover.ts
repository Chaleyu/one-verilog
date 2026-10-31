import { detectVivadoContext } from "./tclLexer";
import type {
  VivadoHover,
  VivadoHoverRequest,
  VivadoVersionCatalog,
} from "./types";

export function hoverVivado(
  request: VivadoHoverRequest,
  catalog: VivadoVersionCatalog,
): VivadoHover | undefined {
  const context = detectVivadoContext(
    request.text,
    request.offset,
    request.language,
  );
  if (
    context.kind === "comment"
    || context.kind === "literal"
    || !context.command
    || !context.currentWord
  ) {
    return undefined;
  }

  const name = context.command.words[0]?.value;
  if (!name) return undefined;
  const command = catalog.commands.find((candidate) =>
    candidate.name === name);
  if (!command || !command.versions.includes(catalog.version)) return undefined;

  const span = {
    start: context.currentWord.start,
    end: context.currentWord.end,
  };
  if (context.currentWord.start === context.command.words[0]?.start) {
    return {
      kind: "command",
      title: command.name,
      description: command.shortDescription,
      commandName: command.name,
      version: catalog.version,
      span,
    };
  }

  const argument = command.arguments.find((candidate) =>
    candidate.flag === context.currentWord?.value);
  if (!argument) return undefined;
  return {
    kind: "option",
    title: argument.flag,
    description: argument.description,
    commandName: command.name,
    version: catalog.version,
    span,
  };
}
