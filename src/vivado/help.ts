import type {
  VivadoCommand,
  VivadoHelpDocuments,
  VivadoHelpEntry,
  VivadoHelpLanguage,
  VivadoHelpLanguagePreference,
  VivadoVersionCatalog,
} from "./types";

export function selectHelpLanguage(
  requested: VivadoHelpLanguagePreference,
  systemLanguage: string,
  command: VivadoCommand,
): VivadoHelpLanguage {
  if (requested !== "auto") {
    if (
      requested === "zh-cn"
      && !command.translationLanguages.includes("zh-cn")
    ) {
      return "en";
    }
    return requested;
  }
  return systemLanguage.toLowerCase().startsWith("zh")
    && command.translationLanguages.includes("zh-cn")
    ? "zh-cn"
    : "en";
}

export function helpForCommand(
  commandName: string,
  catalog: VivadoVersionCatalog,
  documents: VivadoHelpDocuments,
  requestedLanguage: VivadoHelpLanguagePreference,
  systemLanguage: string,
): VivadoHelpEntry | undefined {
  const command = catalog.commands.find((candidate) =>
    candidate.name === commandName);
  if (!command) return undefined;
  const language = selectHelpLanguage(
    requestedLanguage,
    systemLanguage,
    command,
  );
  const translated = documents.get(command.name)?.[language];
  const original = documents.get(command.name)?.en;
  const text = translated ?? original;
  if (!text) return undefined;
  return {
    command,
    language: translated ? language : "en",
    text,
    translationAvailable: command.translationLanguages.includes("zh-cn"),
    requestedLanguage,
  };
}
