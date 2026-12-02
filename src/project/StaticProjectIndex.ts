import type { CstModule } from "./VeribleCst";
import { canonicalPath } from "./PathUtils";
import type {
  HierarchyNode,
  ParsedDesignFile,
  ProjectDiagnostic,
  StaticDeclaration,
  StaticInstance,
} from "./ProjectTypes";

export function declarationsFromModules(
  modules: readonly CstModule[],
  filePath: string,
  language: "verilog" | "systemverilog",
  kind: "module" | "interface" = "module",
): readonly StaticDeclaration[] {
  const normalizedFile = canonicalPath(filePath);
  return modules.map((module): StaticDeclaration => ({
    id: [
      kind,
      module.name,
      normalizedFile,
    ].join("|"),
    name: module.name,
    kind,
    language,
    filePath,
    nameSpan: module.nameSpan,
    declarationSpan: module.declarationSpan,
    parameters: module.parameters,
    ports: module.ports,
    instances: module.instances.map((instance): StaticInstance => ({
      name: instance.name,
      typeName: instance.typeName,
      filePath,
      declarationSpan: instance.declarationSpan,
      nameSpan: instance.nameSpan,
      typeSpan: instance.typeSpan,
      parameterBindings: instance.parameterBindings,
      connections: instance.connections,
      elaboration: instance.elaboration,
      origin: instance.origin,
      unresolved: instance.unresolved,
    })),
    unresolved: module.unresolved,
  }));
}

function languageFamily(language: StaticDeclaration["language"]): "vhdl" | "verilog" {
  return language === "vhdl" ? "vhdl" : "verilog";
}

function identifierKey(language: string, name: string): string {
  if (language !== "vhdl") return `exact\0${name}`;
  return name.length >= 2 && name.startsWith("\\") && name.endsWith("\\")
    ? `extended\0${name}`
    : `basic\0${name.toLowerCase()}`;
}

function canonicalLibraryKeys(
  libraries: readonly string[] | undefined,
): readonly string[] {
  const normalized = [...new Set((libraries ?? [])
    .map((library) => identifierKey("vhdl", library.trim()))
    .filter(Boolean))];
  return normalized.length > 0 ? normalized : [identifierKey("vhdl", "work")];
}

function duplicateDiagnostics(
  declarations: readonly StaticDeclaration[],
): readonly ProjectDiagnostic[] {
  const byName = new Map<string, StaticDeclaration[]>();
  for (const declaration of declarations) {
    const entityContext = declaration.kind === "architecture"
      && declaration.entityName
      ? identifierKey(declaration.language, declaration.entityName)
      : "";
    const key = [
      languageFamily(declaration.language),
      declaration.kind,
      entityContext,
      identifierKey(declaration.language, declaration.name),
    ].join("\0");
    const group = byName.get(key) ?? [];
    group.push(declaration);
    byName.set(key, group);
  }
  const diagnostics: ProjectDiagnostic[] = [];
  const diagnosticGroups: StaticDeclaration[][] = [];
  const groupKeys = new Set<string>();
  for (const declarationsWithName of byName.values()) {
    if (declarationsWithName.length < 2) continue;
    if (declarationsWithName[0].language !== "vhdl") {
      diagnosticGroups.push(declarationsWithName);
      continue;
    }
    const byLibrary = new Map<string, StaticDeclaration[]>();
    for (const declaration of declarationsWithName) {
      for (const library of canonicalLibraryKeys(declaration.libraryNames)) {
        const declarationsInLibrary = byLibrary.get(library) ?? [];
        declarationsInLibrary.push(declaration);
        byLibrary.set(library, declarationsInLibrary);
      }
    }
    for (const group of byLibrary.values()) {
      if (group.length < 2) continue;
      const key = group.map((declaration) => declaration.id).sort().join("\0");
      if (groupKeys.has(key)) continue;
      groupKeys.add(key);
      diagnosticGroups.push(group);
    }
  }
  for (const group of diagnosticGroups) {
    for (const declaration of group) {
      diagnostics.push({
        code: "duplicate-declaration",
        severity: "warning",
        message: `Declaration ${declaration.name} appears ${String(group.length)} times in this workspace root; instance binding is ambiguous.`,
        filePath: declaration.filePath,
        span: declaration.nameSpan,
        relatedFiles: group.map((item) => item.filePath),
      });
    }
  }
  return diagnostics;
}

export function indexDiagnostics(
  files: readonly ParsedDesignFile[],
): readonly ProjectDiagnostic[] {
  const declarations = files.flatMap((file) => file.declarations);
  return [
    ...files.flatMap((file) => file.diagnostics),
    ...duplicateDiagnostics(declarations),
  ];
}

export interface HierarchyResult {
  readonly nodes: readonly HierarchyNode[];
  readonly diagnostics: readonly ProjectDiagnostic[];
}

export interface TopDeclarationReference {
  readonly id: string;
  readonly name: string;
  readonly kind: string;
  readonly language: string;
  readonly filePath: string;
}

export interface TopDeclarationResolution {
  readonly declaration?: StaticDeclaration;
  readonly migrated: boolean;
  readonly staleMessage?: string;
}

function instanceUnresolvedDetail(instance: StaticInstance): string | undefined {
  return instance.unresolved.map((item) => item.message).join(" ");
}

export function buildHierarchy(
  declarations: readonly StaticDeclaration[],
  topDeclarationId: string | undefined,
  preferredKind?: "module" | "entity",
): HierarchyResult {
  const byId = new Map<string, StaticDeclaration>();
  for (const declaration of declarations) {
    byId.set(declaration.id, declaration);
  }
  const diagnostics: ProjectDiagnostic[] = [];
  const targetLibraries = (
    requested: string | undefined,
    current: readonly string[] | undefined,
  ): readonly string[] => {
    const explicit = requested ? canonicalLibraryKeys([requested]) : [];
    return explicit.length === 1
      && explicit[0] !== identifierKey("vhdl", "work")
      ? explicit
      : canonicalLibraryKeys(current);
  };
  const libraryMatches = (
    candidate: StaticDeclaration,
    libraries: readonly string[],
  ): boolean => {
    const candidateLibraries = canonicalLibraryKeys(candidate.libraryNames);
    return libraries.some((library) => candidateLibraries.includes(library));
  };
  const candidatesFor = (
    typeName: string,
    language: StaticDeclaration["language"],
    library?: string,
    currentLibraries?: readonly string[],
  ): readonly StaticDeclaration[] => {
    const preferredKind: "module" | "entity" = language === "vhdl" ? "entity" : "module";
    return declarations.filter((candidate) =>
      languageFamily(candidate.language) === languageFamily(language)
      && candidate.kind === preferredKind
      && (language === "vhdl"
        ? identifierKey("vhdl", candidate.name) === identifierKey("vhdl", typeName)
        : candidate.name === typeName)
      && (
        language !== "vhdl"
        || libraryMatches(
          candidate,
          targetLibraries(library, currentLibraries),
        )
      ));
  };

  const architecturesFor = (
    entity: StaticDeclaration,
    library?: string,
    currentLibraries?: readonly string[],
  ): readonly StaticDeclaration[] => declarations.filter((candidate) =>
    candidate.kind === "architecture"
    && candidate.language === "vhdl"
    && candidate.entityName !== undefined
    && identifierKey("vhdl", candidate.entityName) === identifierKey("vhdl", entity.name)
    && libraryMatches(candidate, targetLibraries(library, currentLibraries)));

  interface ArchitectureSelection {
    readonly declaration?: StaticDeclaration;
    readonly detail?: string;
    readonly available: readonly string[];
  }

  const selectArchitecture = (
    entity: StaticDeclaration,
    requested: string | undefined,
    library: string | undefined,
    currentLibraries: readonly string[] | undefined,
  ): ArchitectureSelection => {
    const architectures = architecturesFor(entity, library, currentLibraries);
    if (requested) {
      const matches = architectures.filter((candidate) =>
        identifierKey("vhdl", candidate.name) === identifierKey("vhdl", requested));
      if (matches.length === 1) return {
        declaration: matches[0],
        available: architectures.map((candidate) => candidate.name),
      };
      return {
        detail: matches.length === 0
          ? `Architecture ${requested} was not found for ${entity.name}.`
          : `Architecture ${requested} is ambiguous for ${entity.name}.`,
        available: architectures.map((candidate) => candidate.name),
      };
    }
    if (architectures.length === 1) return {
      declaration: architectures[0],
      available: [architectures[0].name],
    };
    if (architectures.length > 1) return {
      detail: `Entity ${entity.name} has ${String(architectures.length)} architectures; no architecture is selected. Available: ${architectures.map((candidate) => candidate.name).join(", ")}.`,
      available: architectures.map((candidate) => candidate.name),
    };
    return { declaration: entity, available: [] };
  };

  const expand = (
    declaration: StaticDeclaration,
    pathKey: string,
    declarationAncestors: ReadonlySet<string>,
  ): readonly HierarchyNode[] => {
  const active = declaration.instances.flatMap((instance, index): HierarchyNode[] => {
    const key = `${pathKey}/${String(index)}:${instance.name}`;
    if (
      declaration.language !== "vhdl"
      && instance.typeName !== ""
      && candidatesFor(
        instance.typeName,
        declaration.language,
        instance.library,
        declaration.libraryNames,
      ).length === 0
      && declarations.some((candidate) =>
        candidate.kind === "interface"
        && languageFamily(candidate.language) === languageFamily(declaration.language)
        && candidate.name === instance.typeName)
    ) {
      return [];
    }
    if (!instance.typeName) {
      const detail = instanceUnresolvedDetail(instance) ?? "The CST does not expose an explicit instance type.";
      diagnostics.push({
        code: "unresolved-instance",
        severity: "warning",
        message: `${instance.name} in ${declaration.name} has no statically resolvable type: ${detail}`,
        filePath: instance.filePath,
        span: instance.typeSpan,
      });
      return [{
        key,
        label: `${instance.name} : ?`,
        instance,
        state: "unresolved",
        detail,
        children: [],
      }];
    }
    const preferred = declaration.language === "vhdl"
      ? "entity"
      : preferredKind ?? "module";
    const candidates = declaration.language === "vhdl"
      ? candidatesFor(
        instance.typeName,
        "vhdl",
        instance.library,
        declaration.libraryNames,
      )
      : candidatesFor(instance.typeName, declaration.language);
    if (candidates.length === 0) {
      const detail = instanceUnresolvedDetail(instance)
        ?? `No ${preferred} declaration named ${instance.typeName} is visible in this workspace root.`;
      diagnostics.push({
        code: "unresolved-instance",
        severity: "warning",
        message: `${instance.name} : ${instance.typeName} could not be bound in this workspace root. ${detail}`,
        filePath: instance.filePath,
        span: instance.typeSpan,
      });
      return [{
        key,
        label: `${instance.name} : ${instance.typeName} [unresolved]`,
        instance,
        state: "unresolved",
        detail,
        children: [],
      }];
    }
    if (candidates.length > 1) {
      diagnostics.push({
        code: "ambiguous-instance",
        severity: "warning",
        message: `${instance.name} : ${instance.typeName} has ${String(candidates.length)} candidate declarations in this workspace root and was not bound.`,
        filePath: instance.filePath,
        span: instance.typeSpan,
        relatedFiles: candidates.map((candidate) => candidate.filePath),
      });
      return [{
        key,
        label: `${instance.name} : ${instance.typeName} [ambiguous]`,
        instance,
        state: "ambiguous",
        detail: candidates.map((candidate) => candidate.filePath).join(", "),
        children: [],
      }];
    }
    const target = candidates[0];
    if (declarationAncestors.has(target.id)) {
      diagnostics.push({
        code: "cycle",
        severity: "warning",
        message: `Static instance cycle detected at ${target.name}; expansion stopped at ${instance.name}.`,
        filePath: instance.filePath,
        span: instance.nameSpan,
      });
      return [{
        key,
        label: `${instance.name} : ${instance.typeName} [cycle]`,
        declarationId: target.id,
        instance,
        state: "cycle",
        detail: "Cycle in the source-level instance graph; no elaboration was attempted.",
        children: [],
      }];
    }
    const nextAncestors = new Set(declarationAncestors);
    nextAncestors.add(target.id);
    const architecture = target.kind === "entity"
      ? selectArchitecture(
        target,
        instance.architecture,
        instance.library,
        declaration.libraryNames,
      )
      : { declaration: target, available: [] };
    if (!architecture.declaration) {
      const detail = architecture.detail ?? "No source architecture can be selected.";
      diagnostics.push({
        code: "unresolved-instance",
        severity: "warning",
        message: `${instance.name} : ${instance.typeName}: ${detail}`,
        filePath: instance.filePath,
        span: instance.typeSpan,
      });
      return [{
        key,
        label: `${instance.name} : ${instance.typeName} [architecture unresolved]`,
        declarationId: target.id,
        instance,
        state: "unresolved",
        detail,
        children: [],
      }];
    }
    const generateDetail = instance.origin === "generate"
      ? "Generate candidate; hierarchy branches are source-level and not elaborated."
      : undefined;
    const architectureDetail = architecture.declaration.kind === "architecture"
      ? `architecture ${architecture.declaration.name}`
      : undefined;
    return [{
      key,
      label: `${instance.name} : ${instance.typeName}${architectureDetail ? ` (${architecture.declaration.name})` : ""}`,
      declarationId: target.id,
      instance,
      state: "resolved",
      detail: [architectureDetail, generateDetail].filter(Boolean).join(" · ") || undefined,
      children: expand(architecture.declaration, key, nextAncestors),
    }];
  });
  const inactive = (declaration.inactiveInstances ?? []).map((instance, index): HierarchyNode => ({
    key: `${pathKey}/inactive/${String(index)}:${instance.name}`,
    label: `${instance.name} : ${instance.typeName} [inactive ifdef]`,
    instance,
    state: "unresolved",
    detail: "Inactive preprocessor branch; shown as a gray ghost and not elaborated.",
    inactive: true,
    children: [],
  }));
  return [...active, ...inactive];
  };

  const instantiated = new Set<string>();
  for (const declaration of declarations) {
    for (const instance of declaration.instances) {
      if (!instance.typeName) continue;
      for (const candidate of candidatesFor(
        instance.typeName,
        declaration.language,
        instance.library,
        declaration.libraryNames,
      )) {
        instantiated.add(candidate.id);
      }
    }
  }
  const topLevelRoots = declarations.filter((declaration) =>
    (declaration.kind === "module" || declaration.kind === "entity")
    && !instantiated.has(declaration.id));
  const preferredTop = topDeclarationId ? byId.get(topDeclarationId) : undefined;
  const roots: StaticDeclaration[] = preferredTop
    && (preferredTop.kind === "module" || preferredTop.kind === "entity")
    ? [
      preferredTop,
      ...topLevelRoots.filter((declaration) => declaration.id !== preferredTop.id),
    ]
    : topLevelRoots.length > 0
      ? topLevelRoots
      : declarations
        .filter((declaration) => declaration.kind === "module" || declaration.kind === "entity")
        .slice(0, 1);

  const nodes = roots.map((root): HierarchyNode => {
    const architecture = root.kind === "entity"
      ? selectArchitecture(root, undefined, undefined, root.libraryNames)
      : { declaration: root, available: [] };
    if (!architecture.declaration) {
      const detail = architecture.detail ?? "No source architecture can be selected.";
      diagnostics.push({
        code: "unresolved-instance",
        severity: "warning",
        message: detail,
        filePath: root.filePath,
        span: root.nameSpan,
      });
      return {
        key: `declaration:${root.id}`,
        label: `${root.name} [architecture unselected]`,
        declarationId: root.id,
        state: "unresolved",
        detail,
        children: [],
      };
    }
    const architectureDetail = architecture.declaration.kind === "architecture"
      ? `architecture ${architecture.declaration.name}`
      : undefined;
    return {
      key: `declaration:${root.id}`,
      label: root.name,
      declarationId: root.id,
      state: "resolved",
      detail: [`${root.kind} · ${root.language}`, architectureDetail]
        .filter(Boolean)
        .join(" · "),
      children: expand(
        architecture.declaration,
        `declaration:${root.id}`,
        new Set([root.id]),
      ),
    };
  });
  return { nodes, diagnostics };
}

export function findDeclaration(
  declarations: readonly StaticDeclaration[],
  id: string | undefined,
): StaticDeclaration | undefined {
  return id ? declarations.find((declaration) => declaration.id === id) : undefined;
}

export function resolveTopDeclaration(
  declarations: readonly StaticDeclaration[],
  declarationIdOrName: string,
): StaticDeclaration {
  const exact = declarations.find((declaration) =>
    declaration.id === declarationIdOrName
    && (declaration.kind === "module" || declaration.kind === "entity"));
  if (exact) return exact;
  const candidates = declarations.filter((declaration) =>
    identifierKey(declaration.language, declaration.name)
      === identifierKey(declaration.language, declarationIdOrName)
    && (declaration.kind === "module" || declaration.kind === "entity"));
  if (candidates.length === 1) return candidates[0];
  if (candidates.length === 0) {
    throw new Error(`No top declaration named ${declarationIdOrName} is indexed.`);
  }
  throw new Error(
    `Top name ${declarationIdOrName} is ambiguous (${String(candidates.length)} candidates): `
    + candidates.map((candidate) =>
      `${candidate.kind} ${candidate.name} at ${candidate.filePath}`).join(", ")
    + ". Select a specific declaration by its unique ID.",
  );
}

export function resolveHistoricalTop(
  declarations: readonly StaticDeclaration[],
  reference: TopDeclarationReference,
): TopDeclarationResolution {
  const exact = declarations.find((declaration) =>
    declaration.id === reference.id
    && (declaration.kind === "module" || declaration.kind === "entity"));
  if (exact) return { declaration: exact, migrated: false };
  const candidates = declarations.filter((declaration) =>
    identifierKey(declaration.language, declaration.name)
      === identifierKey(reference.language, reference.name)
    && declaration.kind === reference.kind
    && declaration.language === reference.language);
  if (candidates.length === 1) {
    return { declaration: candidates[0], migrated: true };
  }
  return {
    migrated: false,
    staleMessage: candidates.length === 0
      ? `The saved hierarchy top ${reference.kind} ${reference.name} is missing.`
      : `The saved hierarchy top ${reference.kind} ${reference.name} is ambiguous (${String(candidates.length)} candidates).`,
  };
}

export function declarationAtOffset(
  declarations: readonly StaticDeclaration[],
  filePath: string,
  offset: number,
): StaticDeclaration | undefined {
  const normalized = canonicalPath(filePath);
  return declarations.find((declaration) =>
    canonicalPath(declaration.filePath) === normalized
    && declaration.nameSpan.start.offset <= offset
    && declaration.nameSpan.end.offset >= offset);
}
