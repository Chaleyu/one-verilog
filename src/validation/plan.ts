import * as path from "node:path";

import type {
  ValidationLibraryPlan,
  ValidationPlanFile,
  ValidationPlanInput,
  ValidationProjectPlan,
} from "./types";

export class ValidationPlanError extends Error {
  public override readonly name = "ValidationPlanError";

  public constructor(
    public readonly code:
      | "duplicate-source"
      | "invalid-language"
      | "invalid-library"
      | "missing-target"
      | "target-language",
    message: string,
  ) {
    super(message);
  }
}

function resolveProjectPath(root: string, value: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new ValidationPlanError(
      "missing-target",
      "Validation plan paths must not be empty.",
    );
  }
  return path.normalize(
    path.isAbsolute(trimmed) ? trimmed : path.resolve(root, trimmed),
  );
}

function languageOf(file: ValidationPlanFile): ValidationPlanFile {
  if (
    file.language !== "verilog"
    && file.language !== "systemverilog"
    && file.language !== "vhdl"
  ) {
    throw new ValidationPlanError(
      "invalid-language",
      `Unsupported validation language for ${file.path}: ${String(file.language)}`,
    );
  }
  return file;
}

export function createValidationPlan(
  input: ValidationPlanInput,
): ValidationProjectPlan {
  const root = path.normalize(path.resolve(input.root));
  const sources: ValidationPlanFile[] = [];
  const sourceByKey = new Map<string, ValidationPlanFile>();
  const keyFor = (filePath: string): string =>
    process.platform === "win32" ? filePath.toLowerCase() : filePath;

  for (const rawFile of input.orderedFiles) {
    const file = languageOf({
      path: resolveProjectPath(root, rawFile.path),
      language: rawFile.language,
    });
    const key = keyFor(file.path);
    if (sourceByKey.has(key)) {
      throw new ValidationPlanError(
        "duplicate-source",
        `Validation source appears more than once: ${file.path}`,
      );
    }
    sourceByKey.set(key, file);
    sources.push(file);
  }

  const requestedTargetPath = resolveProjectPath(root, input.targetPath);
  const targetSource = sourceByKey.get(keyFor(requestedTargetPath));
  if (!targetSource) {
    throw new ValidationPlanError(
      "missing-target",
      `Validation target is not present in orderedFiles: ${requestedTargetPath}`,
    );
  }
  const targetPath = targetSource.path;

  const libraries: ValidationLibraryPlan[] = [];
  const libraryNames = new Set<string>();
  for (const library of input.libraries ?? []) {
    const name = library.name.trim();
    if (!name || libraryNames.has(name)) {
      throw new ValidationPlanError(
        "invalid-library",
        `Validation library names must be non-empty and unique: ${library.name}`,
      );
    }
    libraryNames.add(name);
    const requestedFiles = library.files.map((file) =>
      resolveProjectPath(root, file));
    const files: string[] = [];
    for (const file of requestedFiles) {
      const source = sourceByKey.get(keyFor(file));
      if (!source) {
        throw new ValidationPlanError(
          "missing-target",
          `Library file is not present in orderedFiles: ${file}`,
        );
      }
      if (source.language !== "vhdl") {
        throw new ValidationPlanError(
          "invalid-library",
          `VHDL library contains a non-VHDL source: ${file}`,
        );
      }
      files.push(source.path);
    }
    for (const dependency of library.dependencies) {
      const normalizedDependency = dependency.trim();
      if (normalizedDependency && !input.libraries?.some(
        (candidate) => candidate.name.trim() === normalizedDependency,
      )) {
        throw new ValidationPlanError(
          "invalid-library",
          `Library ${name} references an unknown dependency: ${normalizedDependency}`,
        );
      }
    }
    libraries.push({
      name,
      dependencies: library.dependencies.map((value) => value.trim()),
      files,
    });
  }

  return {
    schemaVersion: 1,
    root,
    orderedFiles: sources,
    includeDirectories: (input.includeDirectories ?? []).map((directory) =>
      resolveProjectPath(root, directory)),
    defines: (input.defines ?? [])
      .map((value) => value.trim())
      .filter(Boolean),
    libraries,
    targetPath,
  };
}

export function targetLanguage(
  plan: ValidationProjectPlan,
): ValidationPlanFile["language"] {
  const target = plan.orderedFiles.find((file) =>
    file.path === plan.targetPath);
  if (!target) {
    throw new ValidationPlanError(
      "target-language",
      `Validation target language is unavailable: ${plan.targetPath}`,
    );
  }
  return target.language;
}

export function filesForLanguages(
  plan: ValidationProjectPlan,
  languages: readonly ValidationPlanFile["language"][],
): readonly string[] {
  return plan.orderedFiles
    .filter((file) => languages.includes(file.language))
    .map((file) => file.path);
}

export function librariesForVhdl(
  plan: ValidationProjectPlan,
): readonly ValidationLibraryPlan[] {
  if (plan.libraries.length > 0) {
    return plan.libraries;
  }
  return [{
    name: "work",
    dependencies: [],
    files: filesForLanguages(plan, ["vhdl"]),
  }];
}
