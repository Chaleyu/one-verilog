import { promises as fs } from "node:fs";
import * as path from "node:path";

import type {
  VivadoArgument,
  VivadoCommand,
  VivadoHelpDocuments,
  VivadoHelpLanguage,
  VivadoSourceProvenance,
  VivadoVersion,
  VivadoVersionCatalog,
} from "./types";

export const VIVADO_CATALOG_ROOT = "resources/vivado";

export class VivadoCatalogError extends Error {
  public constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "VivadoCatalogError";
  }
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new VivadoCatalogError(`${label} must be an object.`);
  }
  return value as Record<string, unknown>;
}

function stringValue(value: unknown, label: string): string {
  if (typeof value !== "string") {
    throw new VivadoCatalogError(`${label} must be a string.`);
  }
  return value;
}

function stringArray(value: unknown, label: string): readonly string[] {
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    throw new VivadoCatalogError(`${label} must be a string array.`);
  }
  return value as readonly string[];
}

function parseArgument(value: unknown, label: string): VivadoArgument {
  const input = record(value, label);
  return {
    flag: stringValue(input.flag, `${label}.flag`),
    description: stringValue(input.description, `${label}.description`),
  };
}

function parseSource(value: unknown): VivadoSourceProvenance {
  const input = record(value, "catalog.source");
  const license = stringValue(input.license, "catalog.source.license");
  if (license !== "MIT") {
    throw new VivadoCatalogError("catalog.source.license must be MIT.");
  }
  const dataVersion = stringValue(
    input.dataVersion,
    "catalog.source.dataVersion",
  );
  if (dataVersion !== "2024.2") {
    throw new VivadoCatalogError(
      `Unsupported catalog data version: ${dataVersion}.`,
    );
  }
  return {
    repository: stringValue(input.repository, "catalog.source.repository"),
    commit: stringValue(input.commit, "catalog.source.commit"),
    packageVersion: stringValue(
      input.packageVersion,
      "catalog.source.packageVersion",
    ),
    archiveSha256: stringValue(
      input.archiveSha256,
      "catalog.source.archiveSha256",
    ),
    license,
    copyright: stringValue(input.copyright, "catalog.source.copyright"),
    dataVersion,
    dataFile: stringValue(input.dataFile, "catalog.source.dataFile"),
  };
}

function parseCommand(value: unknown, index: number): VivadoCommand {
  const input = record(value, `catalog.commands[${index}]`);
  const versions = stringArray(
    input.versions,
    `catalog.commands[${index}].versions`,
  );
  if (!versions.includes("2024.2")) {
    throw new VivadoCatalogError(
      `Command ${String(input.name)} is not available in Vivado 2024.2.`,
    );
  }
  const translationLanguages = stringArray(
    input.translationLanguages,
    `catalog.commands[${index}].translationLanguages`,
  );
  if (!translationLanguages.every((item) =>
    item === "en" || item === "zh-cn")) {
    throw new VivadoCatalogError(
      `Command ${String(input.name)} has an unsupported help language.`,
    );
  }
  if (!Array.isArray(input.arguments)) {
    throw new VivadoCatalogError(
      `catalog.commands[${index}].arguments must be an array.`,
    );
  }
  return {
    name: stringValue(input.name, `catalog.commands[${index}].name`),
    versions: ["2024.2"],
    shortDescription: stringValue(
      input.shortDescription,
      `catalog.commands[${index}].shortDescription`,
    ),
    arguments: input.arguments.map((argument, argumentIndex) =>
      parseArgument(
        argument,
        `catalog.commands[${index}].arguments[${argumentIndex}]`,
      )),
    categories: stringArray(
      input.categories,
      `catalog.commands[${index}].categories`,
    ),
    seeAlso: stringArray(
      input.seeAlso,
      `catalog.commands[${index}].seeAlso`,
    ),
    translationLanguages:
      translationLanguages as readonly VivadoHelpLanguage[],
  };
}

export function parseVivadoCatalog(value: unknown): VivadoVersionCatalog {
  const input = record(value, "catalog");
  if (input.schemaVersion !== 1) {
    throw new VivadoCatalogError("Unsupported Vivado catalog schema version.");
  }
  const version = stringValue(input.version, "catalog.version");
  if (version !== "2024.2") {
    throw new VivadoCatalogError(`Unsupported Vivado catalog version: ${version}.`);
  }
  if (!Array.isArray(input.commands)) {
    throw new VivadoCatalogError("catalog.commands must be an array.");
  }
  const commands = input.commands.map(parseCommand);
  const duplicate = commands.find((command, index) =>
    commands.findIndex((candidate) => candidate.name === command.name) !== index);
  if (duplicate) {
    throw new VivadoCatalogError(
      `Duplicate Vivado command in catalog: ${duplicate.name}.`,
    );
  }
  return {
    schemaVersion: 1,
    version,
    source: parseSource(input.source),
    commands,
  };
}

export async function loadVivadoCatalog(
  extensionRoot: string,
  version: VivadoVersion = "2024.2",
): Promise<VivadoVersionCatalog> {
  const catalogPath = path.join(
    extensionRoot,
    VIVADO_CATALOG_ROOT,
    `catalog-${version}.json`,
  );
  let contents: string;
  try {
    contents = await fs.readFile(catalogPath, "utf8");
  } catch (error) {
    throw new VivadoCatalogError(
      `Unable to read the Vivado ${version} catalog.`,
      { cause: error },
    );
  }
  let value: unknown;
  try {
    value = JSON.parse(contents);
  } catch (error) {
    throw new VivadoCatalogError(
      `Invalid JSON in the Vivado ${version} catalog.`,
      { cause: error },
    );
  }
  return parseVivadoCatalog(value);
}

export async function loadVivadoHelpDocuments(
  extensionRoot: string,
  version: VivadoVersion,
  language: VivadoHelpLanguage,
): Promise<VivadoHelpDocuments> {
  const helpPath = path.join(
    extensionRoot,
    VIVADO_CATALOG_ROOT,
    `help-${language}-${version}.json`,
  );
  let contents: string;
  try {
    contents = await fs.readFile(helpPath, "utf8");
  } catch (error) {
    throw new VivadoCatalogError(
      `Unable to read the ${language} Vivado ${version} help catalog.`,
      { cause: error },
    );
  }

  let value: unknown;
  try {
    value = JSON.parse(contents);
  } catch (error) {
    throw new VivadoCatalogError(
      `Invalid JSON in the ${language} Vivado ${version} help catalog.`,
      { cause: error },
    );
  }
  const input = record(value, "help catalog");
  const documents = new Map<
    string,
    Readonly<Partial<Record<VivadoHelpLanguage, string>>>
  >();
  for (const [command, text] of Object.entries(input)) {
    if (typeof text !== "string" || text.trim().length === 0) {
      throw new VivadoCatalogError(
        `Help catalog entry ${command}.${language} must be a nonempty string.`,
      );
    }
    documents.set(command, { [language]: text });
  }
  return documents;
}
