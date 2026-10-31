import type {
  CstModule,
  CstParameter,
  CstPort,
  CstUnresolvedItem,
} from "../project/VeribleCst";
import type {
  StaticDeclaration,
} from "../project/ProjectTypes";
import type {
  VhdlEntityGeneric,
  VhdlEntityPort,
  VhdlPortDirection,
  VhdlSourceEntity,
} from "../project/VhdlSource";
import {
  defaultInstanceName,
  escapeVerilogIdentifier,
  escapeVhdlIdentifier,
  isSafeVerilogIdentifier,
  isSafeVhdlBasicIdentifier,
  verilogIdentifierIssue,
  vhdlIdentifierBase,
  vhdlIdentifierIssue,
} from "./Identifiers";
import {
  generationError,
  generationFailure,
  generationSuccess,
  generationWarning,
  type GenerationDiagnostic,
  type GenerationResult,
  type InstantiationOptions,
} from "./GenerationTypes";

export type GenerationLanguage = "verilog" | "systemverilog" | "vhdl";

export interface TargetParameter {
  readonly name: string;
  readonly kind: "parameter" | "type";
  readonly typeText?: string;
  readonly dimensions: readonly string[];
  readonly defaultValue?: string;
}

export interface TargetPort {
  readonly name: string;
  readonly direction?: string;
  readonly typeText?: string;
  readonly dimensions: readonly string[];
}

export interface TargetDeclaration {
  readonly name: string;
  readonly language: GenerationLanguage;
  readonly kind: "module" | "entity";
  readonly parameters: readonly TargetParameter[];
  readonly ports: readonly TargetPort[];
  readonly unresolved: readonly CstUnresolvedItem[];
}

export type VerilogSignalStorage = "wire" | "reg" | "logic";

export interface InstantiationSignalOptions {
  readonly indent?: string;
  /** Only needed when the source type text lacks an explicit storage/type. */
  readonly verilogStorage?: Readonly<Record<string, VerilogSignalStorage>>;
  /** Parameter values associated by name on the target instantiation. */
  readonly parameterOverrides?: Readonly<Record<string, string>>;
  /** Actual expressions associated by name on the target instantiation. */
  readonly portConnections?: Readonly<Record<string, string>>;
  /** Emit local parameter declarations required by signal type expressions. */
  readonly includeParameterDeclarations?: boolean;
  /** Convert known Verilog output/inout reg storage to a drivable net. */
  readonly normalizeVerilogOutputStorage?: boolean;
}

export interface RenderedInstantiationSignals {
  readonly lines: readonly string[];
  readonly declarations: readonly {
    readonly name: string;
    readonly language: GenerationLanguage;
    readonly direction?: string;
    readonly typeText: string;
    readonly dimensions: readonly string[];
  }[];
}

export interface RenderedInstantiation {
  readonly lines: readonly string[];
  readonly parameters: readonly {
    readonly name: string;
    readonly value: string;
    readonly source: "override";
  }[];
  readonly ports: readonly {
    readonly name: string;
    readonly actual: string;
    readonly source: "same-name" | "override";
  }[];
}

function parameterFromCst(parameter: CstParameter): TargetParameter {
  return {
    name: parameter.name,
    kind: parameter.kind === "type" ? "type" : "parameter",
    typeText: parameter.typeText,
    dimensions: parameter.unpackedDimensions.map((dimension) => dimension.text),
    defaultValue: parameter.defaultValue?.text,
  };
}

function portFromCst(port: CstPort): TargetPort {
  return {
    name: port.name,
    direction: port.direction ?? declaredVhdlPortDirection(port.declarationText),
    typeText: port.typeText,
    dimensions: (port.unpackedDimensions ?? [])
      .map((dimension) => dimension.text),
  };
}

function declaredVhdlPortDirection(text: string): string | undefined {
  return /\:\s*(in|out|inout|buffer|linkage)\b/i.exec(text)?.[1]
    ?.toLowerCase();
}

function parameterFromVhdl(generic: VhdlEntityGeneric): TargetParameter {
  return {
    name: generic.name,
    kind: "parameter",
    typeText: generic.typeText,
    dimensions: [],
    defaultValue: generic.defaultValue,
  };
}

function portFromVhdl(port: VhdlEntityPort): TargetPort {
  return {
    name: port.name,
    direction: port.direction,
    typeText: port.typeText,
    dimensions: [],
  };
}

export function targetFromStaticDeclaration(
  declaration: StaticDeclaration,
): GenerationResult<TargetDeclaration> {
  if (declaration.language !== "vhdl" && declaration.kind !== "module") {
    return generationFailure([generationError(
      "invalid-declaration",
      `${declaration.kind} ${declaration.name} is not a module declaration.`,
    )]);
  }
  if (declaration.language === "vhdl" && declaration.kind !== "entity") {
    return generationFailure([generationError(
      "invalid-declaration",
      `${declaration.kind} ${declaration.name} is not a VHDL entity declaration.`,
    )]);
  }
  return generationSuccess({
    name: declaration.name,
    language: declaration.language,
    kind: declaration.language === "vhdl" ? "entity" : "module",
    parameters: declaration.parameters
      .filter((parameter) => parameter.kind !== "localparam")
      .map(parameterFromCst),
    ports: declaration.ports.map(portFromCst),
    unresolved: declaration.unresolved,
  });
}

export function targetFromVeribleModule(
  module: CstModule,
  language: "verilog" | "systemverilog",
): TargetDeclaration {
  return {
    name: module.name,
    language,
    kind: "module",
    parameters: module.parameters
      .filter((parameter) => parameter.kind !== "localparam")
      .map(parameterFromCst),
    ports: module.ports.map(portFromCst),
    unresolved: module.unresolved,
  };
}

export function targetFromVhdlEntity(
  entity: VhdlSourceEntity,
): TargetDeclaration {
  return {
    name: entity.name,
    language: "vhdl",
    kind: "entity",
    parameters: entity.generics.map(parameterFromVhdl),
    ports: entity.ports.map(portFromVhdl),
    unresolved: [],
  };
}

function validateFormatting(
  options: InstantiationOptions,
): GenerationDiagnostic[] {
  const diagnostics: GenerationDiagnostic[] = [];
  const indent = options.indent ?? "  ";
  if (indent.includes("\n") || indent.includes("\r")) {
    diagnostics.push(generationError(
      "invalid-option",
      "The indentation unit must not contain a line ending.",
    ));
  }
  if (options.lineEnding !== undefined
    && options.lineEnding !== "\n"
    && options.lineEnding !== "\r\n") {
    diagnostics.push(generationError(
      "invalid-option",
      "lineEnding must be LF or CRLF.",
    ));
  }
  return diagnostics;
}

function validateTarget(target: TargetDeclaration): GenerationDiagnostic[] {
  const diagnostics = [
    identifierDiagnostic(target.name, target.language, "Declaration name"),
  ].filter((diagnostic): diagnostic is GenerationDiagnostic =>
    diagnostic !== undefined);
  const seenParameters = new Set<string>();
  for (const parameter of target.parameters) {
    const identifier = identifierDiagnostic(
      parameter.name,
      target.language,
      `Parameter/generic ${parameter.name}`,
    );
    if (identifier) diagnostics.push(identifier);
    const key = memberKey(target.language, parameter.name);
    if (seenParameters.has(key)) {
      diagnostics.push(generationError(
        "duplicate-member",
        `Parameter/generic ${parameter.name} appears more than once.`,
        parameter.name,
      ));
    }
    seenParameters.add(key);
  }
  const seenPorts = new Set<string>();
  for (const port of target.ports) {
    const identifier = identifierDiagnostic(
      port.name,
      target.language,
      `Port ${port.name}`,
    );
    if (identifier) diagnostics.push(identifier);
    const key = memberKey(target.language, port.name);
    if (seenPorts.has(key)) {
      diagnostics.push(generationError(
        "duplicate-member",
        `Port ${port.name} appears more than once.`,
        port.name,
      ));
    }
    seenPorts.add(key);
  }
  if (target.unresolved.some((item) =>
    item.code === "macro-call"
    || item.code === "macro-definition"
    || item.code === "non-ansi-port-list-unresolved"
  )) {
    diagnostics.push(generationError(
      "incomplete-interface",
      `The Verible declaration for ${target.name} includes macro-derived or unresolved complex port-list structure. The generator will not infer hidden parameters or ports.`,
    ));
  }
  return diagnostics;
}

function memberKey(
  language: GenerationLanguage,
  name: string,
): string {
  if (language !== "vhdl") return name;
  return name.startsWith("\\") && name.endsWith("\\")
    ? `extended:${name}`
    : `basic:${name.toLowerCase()}`;
}

function identifierDiagnostic(
  name: string,
  language: GenerationLanguage,
  label: string,
): GenerationDiagnostic | undefined {
  const issue = language === "vhdl"
    ? vhdlIdentifierIssue(name)
    : verilogIdentifierIssue(name);
  return issue
    ? generationError("invalid-option", `${label}: ${issue}`, name)
    : undefined;
}

function findParameter(
  target: TargetDeclaration,
  name: string,
): TargetParameter | undefined {
  return target.parameters.find((parameter) =>
    memberKey(target.language, parameter.name)
    === memberKey(target.language, name));
}

function findPort(
  target: TargetDeclaration,
  name: string,
): TargetPort | undefined {
  return target.ports.find((port) =>
    memberKey(target.language, port.name)
    === memberKey(target.language, name));
}

function validateNamedOverrides(
  target: TargetDeclaration,
  values: Readonly<Record<string, string>>,
  kind: "parameter" | "port",
): GenerationDiagnostic[] {
  const diagnostics: GenerationDiagnostic[] = [];
  const seen = new Set<string>();
  for (const [name, value] of Object.entries(values)) {
    const key = memberKey(target.language, name);
    if (seen.has(key)) {
      diagnostics.push(generationError(
        "duplicate-member",
        `${kind === "parameter" ? "Parameter" : "Port"} override ${name} is duplicated by case-insensitive matching.`,
        name,
      ));
    }
    seen.add(key);
    const exists = kind === "parameter"
      ? findParameter(target, name)
      : findPort(target, name);
    if (!exists) {
      diagnostics.push(generationError(
        "unknown-member",
        `${kind === "parameter" ? "Parameter/generic" : "Port"} ${name} is not declared by ${target.name}.`,
        name,
      ));
    } else if (
      kind === "parameter"
      && target.language !== "vhdl"
      && !isSafeVerilogIdentifier(exists.name)
    ) {
      diagnostics.push(generationError(
        "unsupported-type",
        `Parameter ${exists.name} requires an escaped identifier; this Verible version cannot parse its named parameter association. Keep the declaration default instead of overriding it.`,
        exists.name,
      ));
    }
    if (typeof value !== "string" || value.includes("\0")) {
      diagnostics.push(generationError(
        "invalid-option",
        `${kind === "parameter" ? "Parameter/generic" : "Port"} ${name} has an invalid expression.`,
        name,
      ));
    } else if (kind === "parameter" && value.trim().length === 0) {
      diagnostics.push(generationError(
        "missing-value",
        `Parameter/generic override ${name} has no value.`,
        name,
      ));
    }
  }
  return diagnostics;
}

function verilogParameterPrefix(parameter: TargetParameter): string {
  if (parameter.kind === "type") return "type ";
  const type = parameter.typeText?.trim();
  return type ? `${type} ` : "";
}

function indentationLines(
  baseLines: readonly string[],
  prefix: string,
): readonly string[] {
  return baseLines.map((line) => line ? `${prefix}${line}` : line);
}

function renderVerilog(
  target: TargetDeclaration,
  options: InstantiationOptions,
): RenderedInstantiation {
  const indent = options.indent ?? "  ";
  const instance = escapeVerilogIdentifier(
    options.instanceName ?? defaultInstanceName(target.name, target.language),
  );
  const type = escapeVerilogIdentifier(target.name);
  const parameterOverrides = options.parameterOverrides ?? {};
  const portOverrides = options.portConnections ?? {};
  const parameters = target.parameters
    .filter((parameter) =>
      Object.keys(parameterOverrides).some((name) => name === parameter.name))
    .map((parameter) => {
      const value = parameterOverrides[parameter.name]!;
      return {
        name: parameter.name,
        value: value.trim(),
        source: "override" as const,
      };
    });
  const ports = target.ports.map((port) => {
    const override = Object.entries(portOverrides).find(([name]) =>
      name === port.name);
    return {
      name: port.name,
      actual: override
        ? override[1].trim()
        : escapeVerilogIdentifier(port.name),
      source: override ? "override" as const : "same-name" as const,
    };
  });
  const lines: string[] = [];
  if (parameters.length > 0) {
    lines.push(`${type}#(`);
    parameters.forEach((parameter, index) => {
      const comma = index + 1 < parameters.length ? "," : "";
      lines.push(
        `${indent}.${escapeVerilogIdentifier(parameter.name)}(${parameter.value})${comma}`,
      );
    });
    lines.push(`) ${instance}(`);
  } else {
    lines.push(`${type} ${instance}(`);
  }
  ports.forEach((port, index) => {
    const comma = index + 1 < ports.length ? "," : "";
    lines.push(
      `${indent}.${escapeVerilogIdentifier(port.name)}(${port.actual})${comma}`,
    );
  });
  lines.push(");");
  return { lines, parameters, ports };
}

function renderVhdl(
  target: TargetDeclaration,
  options: InstantiationOptions,
): RenderedInstantiation {
  const indent = options.indent ?? "  ";
  const instance = escapeVhdlIdentifier(
    options.instanceName ?? defaultInstanceName(target.name, "vhdl"),
  );
  const library = escapeVhdlIdentifier(options.library ?? "work");
  const architecture = options.architecture
    ? `(${escapeVhdlIdentifier(options.architecture)})`
    : "";
  const parameterOverrides = options.parameterOverrides ?? {};
  const portOverrides = options.portConnections ?? {};
  const parameters = target.parameters
    .filter((parameter) =>
      Object.keys(parameterOverrides).some((name) =>
        memberKey("vhdl", name) === memberKey("vhdl", parameter.name)))
    .map((parameter) => ({
      name: parameter.name,
      value: Object.entries(parameterOverrides).find(([name]) =>
        memberKey("vhdl", name) === memberKey("vhdl", parameter.name))![1].trim(),
      source: "override" as const,
    }));
  const ports = target.ports.map((port) => {
    const override = Object.entries(portOverrides).find(([name]) =>
      memberKey("vhdl", name) === memberKey("vhdl", port.name));
    return {
      name: port.name,
      actual: override
        ? (override[1].trim() || "open")
        : escapeVhdlIdentifier(port.name),
      source: override ? "override" as const : "same-name" as const,
    };
  });
  const lines = [
    `${instance} : entity ${library}.${escapeVhdlIdentifier(target.name)}${architecture}`,
  ];
  if (parameters.length > 0) {
    lines.push(`${indent}generic map (`);
    parameters.forEach((parameter, index) => {
      const comma = index + 1 < parameters.length ? "," : "";
      lines.push(
        `${indent}${indent}${escapeVhdlIdentifier(parameter.name)} => ${parameter.value}${comma}`,
      );
    });
    lines.push(`${indent})`);
  }
  lines.push(`${indent}port map (`);
  ports.forEach((port, index) => {
    const comma = index + 1 < ports.length ? "," : "";
    lines.push(
      `${indent}${indent}${escapeVhdlIdentifier(port.name)} => ${port.actual}${comma}`,
    );
  });
  lines.push(`${indent});`);
  return { lines, parameters, ports };
}

export function renderInstantiation(
  target: TargetDeclaration,
  options: InstantiationOptions,
): GenerationResult<RenderedInstantiation> {
  const formatting = validateFormatting(options);
  if (formatting.length > 0) {
    return generationFailure(formatting);
  }
  const targetDiagnostics = validateTarget(target);
  if (targetDiagnostics.length > 0) {
    return generationFailure(targetDiagnostics);
  }
  const instanceIdentifier = identifierDiagnostic(
    options.instanceName ?? defaultInstanceName(target.name, target.language),
    target.language,
    "Instance name",
  );
  if (instanceIdentifier) return generationFailure([instanceIdentifier]);
  if (target.language === "vhdl" && options.library !== undefined
    && options.library.trim().length === 0) {
    return generationFailure([generationError(
      "invalid-option",
      "The VHDL library name must not be empty.",
      "library",
    )]);
  }
  if (target.language !== "vhdl" && options.library !== undefined) {
    return generationFailure([generationError(
      "invalid-option",
      "The library option is only valid for VHDL.",
      "library",
    )]);
  }
  if (target.language !== "vhdl" && options.architecture !== undefined) {
    return generationFailure([generationError(
      "invalid-option",
      "The architecture option is only valid for VHDL.",
      "architecture",
    )]);
  }
  if (target.language === "vhdl") {
    const library = identifierDiagnostic(
      options.library ?? "work",
      "vhdl",
      "VHDL library",
    );
    const architecture = options.architecture
      ? identifierDiagnostic(options.architecture, "vhdl", "VHDL architecture")
      : undefined;
    const locationDiagnostics = [library, architecture]
      .filter((diagnostic): diagnostic is GenerationDiagnostic =>
        diagnostic !== undefined);
    if (locationDiagnostics.length > 0) {
      return generationFailure(locationDiagnostics);
    }
  }
  const parameterDiagnostics = validateNamedOverrides(
    target,
    options.parameterOverrides ?? {},
    "parameter",
  );
  const portDiagnostics = validateNamedOverrides(
    target,
    options.portConnections ?? {},
    "port",
  );
  const diagnostics = [...parameterDiagnostics, ...portDiagnostics];
  if (diagnostics.length > 0) return generationFailure(diagnostics);
  return generationSuccess(
    target.language === "vhdl"
      ? renderVhdl(target, options)
      : renderVerilog(target, options),
  );
}

export function instantiateHdl(
  declaration: StaticDeclaration,
  options: InstantiationOptions = {},
): GenerationResult<string> {
  const target = targetFromStaticDeclaration(declaration);
  if (!target.ok) return target;
  const rendered = renderInstantiation(target.content, options);
  if (!rendered.ok) return rendered;
  const lineEnding = options.lineEnding ?? "\n";
  return generationSuccess(
    `${rendered.content.lines.join(lineEnding)}${lineEnding}`,
    rendered.diagnostics,
  );
}

export function instantiateVeribleModule(
  module: CstModule,
  language: "verilog" | "systemverilog",
  options: InstantiationOptions = {},
): GenerationResult<string> {
  const rendered = renderInstantiation(
    targetFromVeribleModule(module, language),
    options,
  );
  if (!rendered.ok) return rendered;
  return generationSuccess(
    `${rendered.content.lines.join(options.lineEnding ?? "\n")}${options.lineEnding ?? "\n"}`,
    rendered.diagnostics,
  );
}

export function instantiateVhdlEntity(
  entity: VhdlSourceEntity,
  options: InstantiationOptions = {},
): GenerationResult<string> {
  const rendered = renderInstantiation(
    targetFromVhdlEntity(entity),
    options,
  );
  if (!rendered.ok) return rendered;
  return generationSuccess(
    `${rendered.content.lines.join(options.lineEnding ?? "\n")}${options.lineEnding ?? "\n"}`,
    rendered.diagnostics,
  );
}

function isVerilogSignalStorage(
  value: unknown,
): value is VerilogSignalStorage {
  return value === "wire" || value === "reg" || value === "logic";
}

function verilogTypeHasExplicitStorageOrType(typeText: string): boolean {
  let remainder = typeText.trim();
  while (remainder.length > 0) {
    const withoutSigning = remainder.replace(/^(?:signed|unsigned)\b\s*/i, "");
    const withoutPackedDimension = withoutSigning.replace(/^\[[^\]]*\]\s*/, "");
    if (withoutPackedDimension === remainder) break;
    remainder = withoutPackedDimension;
  }
  return remainder.length > 0;
}

function companionSignalType(
  target: TargetDeclaration,
  direction: string | undefined,
  typeText: string,
): string {
  if (
    target.language === "verilog"
    && (direction === "output" || direction === "inout")
  ) {
    return typeText.replace(/^reg\b\s*/i, "wire ").trim();
  }
  return typeText;
}

function simpleConnectionIdentifier(
  language: GenerationLanguage,
  connection: string,
): string | undefined {
  const trimmed = connection.trim();
  if (!trimmed) return undefined;
  if (language === "vhdl") {
    if (vhdlIdentifierIssue(trimmed)) return undefined;
    if (trimmed.startsWith("\\") && trimmed.endsWith("\\")) return trimmed;
    return isSafeVhdlBasicIdentifier(trimmed) ? trimmed : undefined;
  }
  if (verilogIdentifierIssue(trimmed)) return undefined;
  if (trimmed.startsWith("\\")) return trimmed;
  return isSafeVerilogIdentifier(trimmed) ? trimmed : undefined;
}

function referencedParameterKeys(
  target: TargetDeclaration,
  text: string,
): ReadonlySet<string> {
  const parametersByKey = new Map(target.parameters.map((parameter) => [
    memberKey(target.language, parameter.name),
    parameter,
  ]));
  const tokens = text.match(
    /\\[^\\]+\\|\\[^\s]+|[\p{L}_][\p{L}\p{N}_$]*/gu,
  ) ?? [];
  return new Set(tokens
    .map((token) => memberKey(target.language, token))
    .filter((key) => parametersByKey.has(key)));
}

function parameterOverride(
  target: TargetDeclaration,
  overrides: Readonly<Record<string, string>>,
  parameter: TargetParameter,
): string | undefined {
  return Object.entries(overrides).find(([name]) =>
    memberKey(target.language, name)
    === memberKey(target.language, parameter.name))?.[1].trim();
}

function renderSignalParameterDeclarations(
  target: TargetDeclaration,
  ports: readonly TargetPort[],
  overrides: Readonly<Record<string, string>>,
  indent: string,
): {
  readonly lines: readonly string[];
  readonly diagnostics: readonly GenerationDiagnostic[];
} {
  const parametersByKey = new Map(target.parameters.map((parameter) => [
    memberKey(target.language, parameter.name),
    parameter,
  ]));
  const required = new Set<string>();
  for (const port of ports) {
    const references = referencedParameterKeys(
      target,
      `${port.typeText ?? ""} ${port.dimensions.join(" ")}`,
    );
    for (const key of references) required.add(key);
  }

  const diagnostics: GenerationDiagnostic[] = [];
  const state = new Map<string, "visiting" | "done">();
  const ordered: TargetParameter[] = [];
  const reportMissing = (parameter: TargetParameter): void => {
    diagnostics.push(generationError(
      "missing-value",
      `Parameter/generic ${parameter.name} is required by companion signal types but has no default or explicit override.`,
      parameter.name,
    ));
  };
  const visit = (key: string): void => {
    const currentState = state.get(key);
    if (currentState === "done") return;
    if (currentState === "visiting") {
      const parameter = parametersByKey.get(key);
      diagnostics.push(generationError(
        "invalid-option",
        `Parameter/generic ${parameter?.name ?? key} has a recursive companion declaration dependency.`,
        parameter?.name,
      ));
      return;
    }
    const parameter = parametersByKey.get(key);
    if (!parameter) return;
    state.set(key, "visiting");
    const override = parameterOverride(target, overrides, parameter);
    const value = (override ?? parameter.defaultValue)?.trim();
    if (!value) reportMissing(parameter);
    const dependencies = referencedParameterKeys(
      target,
      [
        parameter.typeText ?? "",
        parameter.dimensions.join(" "),
        value ?? "",
      ].join(" "),
    );
    for (const dependency of dependencies) {
      if (dependency === key) {
        diagnostics.push(generationError(
          "invalid-option",
          `Parameter/generic ${parameter.name} cannot declare itself from the same identifier; provide a distinct parent-scope expression.`,
          parameter.name,
        ));
      } else {
        visit(dependency);
      }
    }
    state.set(key, "done");
    ordered.push(parameter);
  };
  for (const key of required) visit(key);

  const lines = ordered.map((parameter) => {
    const value = (
      parameterOverride(target, overrides, parameter)
      ?? parameter.defaultValue
      ?? ""
    ).trim();
    if (target.language === "vhdl") {
      const type = parameter.typeText?.trim();
      if (!type) {
        diagnostics.push(generationError(
          "incomplete-interface",
          `Generic ${parameter.name} has no complete subtype indication for a companion declaration.`,
          parameter.name,
        ));
      }
      return `${indent}constant ${escapeVhdlIdentifier(parameter.name)} : ${type ?? ""} := ${value};`;
    }
    const prefix = parameter.kind === "type"
      ? "type "
      : verilogParameterPrefix(parameter);
    return `${indent}localparam ${prefix}${escapeVerilogIdentifier(parameter.name)}${parameter.dimensions.join("")} = ${value};`;
  });
  return { lines, diagnostics };
}

export function renderInstantiationSignals(
  target: TargetDeclaration,
  options: InstantiationSignalOptions = {},
): GenerationResult<RenderedInstantiationSignals> {
  const indent = options.indent ?? "  ";
  const parameterOverrides = options.parameterOverrides ?? {};
  const portConnections = options.portConnections ?? {};
  const diagnostics: GenerationDiagnostic[] = [
    ...validateFormatting({ indent }),
    ...validateTarget(target),
    ...validateNamedOverrides(target, parameterOverrides, "parameter"),
    ...validateNamedOverrides(target, portConnections, "port"),
  ];
  if (target.language === "vhdl" && target.kind !== "entity") {
    diagnostics.push(generationError(
      "invalid-declaration",
      `${target.name} must be an entity when rendering VHDL companion signals.`,
      target.name,
    ));
  } else if (target.language !== "vhdl" && target.kind !== "module") {
    diagnostics.push(generationError(
      "invalid-declaration",
      `${target.name} must be a module when rendering Verilog companion signals.`,
      target.name,
    ));
  }
  const storageOptions = options.verilogStorage ?? {};
  const targetPortNames = new Set(target.ports.map((port) => port.name));

  if (target.language === "vhdl") {
    if (Object.keys(storageOptions).length > 0) {
      diagnostics.push(generationError(
        "invalid-option",
        "verilogStorage is only valid for Verilog and SystemVerilog targets.",
        "verilogStorage",
      ));
    }
  } else {
    for (const [portName, storage] of Object.entries(storageOptions)) {
      if (!targetPortNames.has(portName)) {
        diagnostics.push(generationError(
          "invalid-option",
          `verilogStorage names unknown port ${portName}.`,
          portName,
        ));
      } else if (!isVerilogSignalStorage(storage)) {
        diagnostics.push(generationError(
          "invalid-option",
          `verilogStorage for port ${portName} must be wire, reg, or logic.`,
          portName,
        ));
      }
    }
  }

  const declarations: RenderedInstantiationSignals["declarations"][number][] = [];
  const declarationsByConnection = new Map<
    string,
    RenderedInstantiationSignals["declarations"][number]
  >();
  const renderedPorts: TargetPort[] = [];
  for (const port of target.ports) {
    if (!port.direction?.trim()) {
      diagnostics.push(generationError(
        "incomplete-interface",
        `Port ${port.name} has no explicit direction; a companion signal cannot be declared safely.`,
        port.name,
      ));
    }
    const sourceTypeText = port.typeText?.trim();
    if (!sourceTypeText) {
      diagnostics.push(generationError(
        "incomplete-interface",
        `Port ${port.name} has no explicit type; a companion signal cannot be declared safely.`,
        port.name,
      ));
      continue;
    }

    let resolvedTypeText = sourceTypeText;
    if (target.language !== "vhdl") {
      const explicitType = verilogTypeHasExplicitStorageOrType(sourceTypeText);
      const requestedStorage = storageOptions[port.name];
      if (requestedStorage !== undefined && explicitType) {
        diagnostics.push(generationError(
          "invalid-option",
          `verilogStorage for port ${port.name} is redundant because its source type already contains an explicit storage or data type.`,
          port.name,
        ));
      } else if (requestedStorage === undefined && !explicitType) {
        diagnostics.push(generationError(
          "incomplete-interface",
          `Port ${port.name} has only a legacy Verilog range and requires an explicit verilogStorage selection.`,
          port.name,
        ));
      } else if (
        requestedStorage !== undefined
        && isVerilogSignalStorage(requestedStorage)
        && !explicitType
      ) {
        resolvedTypeText = `${requestedStorage} ${sourceTypeText}`;
      }
    }
    if (options.normalizeVerilogOutputStorage) {
      resolvedTypeText = companionSignalType(
        target,
        port.direction,
        resolvedTypeText,
      );
    }
    const connectionOverride = Object.entries(portConnections).find(([name]) =>
      memberKey(target.language, name) === memberKey(target.language, port.name));
    const connection = connectionOverride
      ? connectionOverride[1].trim()
      : port.name;
    if (
      connection.length === 0
      || (target.language === "vhdl"
        && connection.toLowerCase() === "open")
    ) {
      continue;
    }
    const connectionIdentifier = simpleConnectionIdentifier(
      target.language,
      connection,
    );
    if (!connectionIdentifier) {
      diagnostics.push(generationWarning(
        "complex-connection",
        `Port ${port.name} is connected to ${connection}; no companion signal declaration was inferred for this expression.`,
        port.name,
      ));
      continue;
    }
    const resolvedPort: TargetPort = {
      ...port,
      name: connectionIdentifier,
      direction: port.direction?.trim(),
      typeText: resolvedTypeText,
      dimensions: [...port.dimensions],
    };
    const connectionKey = memberKey(target.language, resolvedPort.name);
    const existing = declarationsByConnection.get(connectionKey);
    if (existing) {
      if (
        existing.typeText !== resolvedPort.typeText
        || existing.dimensions.join("\0") !== resolvedPort.dimensions.join("\0")
      ) {
        diagnostics.push(generationError(
          "duplicate-member",
          `Connection ${resolvedPort.name} is used by ports with incompatible signal types.`,
          resolvedPort.name,
        ));
      }
      continue;
    }
    renderedPorts.push(resolvedPort);
    const declaration = {
      name: resolvedPort.name,
      language: target.language,
      direction: resolvedPort.direction,
      typeText: resolvedTypeText,
      dimensions: [...port.dimensions],
    };
    declarationsByConnection.set(connectionKey, declaration);
    declarations.push(declaration);
  }

  const parameterDeclarations = options.includeParameterDeclarations
    ? renderSignalParameterDeclarations(
      target,
      renderedPorts,
      parameterOverrides,
      indent,
    )
    : { lines: [], diagnostics: [] };
  diagnostics.push(...parameterDeclarations.diagnostics);
  if (diagnostics.some((diagnostic) => diagnostic.severity === "error")) {
    return generationFailure(diagnostics);
  }
  return generationSuccess({
    lines: [
      ...parameterDeclarations.lines,
      ...renderedPorts.map((port) =>
        `${indent}${formatPortDeclaration(port, target.language)}`),
    ],
    declarations,
  }, diagnostics);
}

export function renderInstantiationWithSignals(
  target: TargetDeclaration,
  options: InstantiationOptions,
): GenerationResult<string> {
  const instantiation = renderInstantiation(target, options);
  if (!instantiation.ok) return instantiation;
  const signals = renderInstantiationSignals(target, {
    indent: options.indent,
    parameterOverrides: options.parameterOverrides,
    portConnections: options.portConnections,
    includeParameterDeclarations: true,
    normalizeVerilogOutputStorage: true,
  });
  if (!signals.ok) return signals;
  const lineEnding = options.lineEnding ?? "\n";
  const indent = options.indent ?? "  ";
  if (target.language !== "vhdl") {
    return generationSuccess(
      `${
        signals.content.lines.join(lineEnding)
      }${lineEnding}${lineEnding}${
        instantiation.content.lines.join(lineEnding)
      }${lineEnding}`,
      [...signals.diagnostics, ...instantiation.diagnostics],
    );
  }
  const instanceName = escapeVhdlIdentifier(
    options.instanceName ?? defaultInstanceName(target.name, target.language),
  );
  const blockLabel = escapeVhdlIdentifier(
    `${vhdlIdentifierBase(instanceName)}_signals`,
  );
  const instantiationLines = instantiation.content.lines
    .map((line) => `${indent}${line}`);
  const content = [
    `${indent}${blockLabel} : block`,
    ...signals.content.lines.map((line) => `${indent}${line}`),
    `${indent}begin`,
    ...instantiationLines,
    `${indent}end block ${blockLabel};`,
    "",
  ].join(lineEnding);
  return generationSuccess(
    content,
    [...signals.diagnostics, ...instantiation.diagnostics],
  );
}

export function localParameterLines(
  target: TargetDeclaration,
  options: InstantiationOptions,
): GenerationResult<{
  readonly lines: readonly string[];
  readonly values: Readonly<Record<string, string>>;
}> {
  const indent = options.indent ?? "  ";
  const lines: string[] = [];
  const values: Record<string, string> = {};
  const diagnostics: GenerationDiagnostic[] = [];
  const overrides = options.parameterOverrides ?? {};
  for (const parameter of target.parameters) {
    const overrideEntry = Object.entries(overrides).find(([name]) =>
      memberKey(target.language, name)
      === memberKey(target.language, parameter.name));
    const value = (overrideEntry?.[1] ?? parameter.defaultValue)?.trim();
    if (!value) {
      diagnostics.push(generationError(
        "missing-value",
        `${target.language === "vhdl" ? "Generic" : "Parameter"} ${parameter.name} has no default or explicit override.`,
        parameter.name,
      ));
      continue;
    }
    values[parameter.name] = value;
    if (target.language === "vhdl") {
      if (!parameter.typeText?.trim()) {
        diagnostics.push(generationError(
          "incomplete-interface",
          `Generic ${parameter.name} has no complete VHDL subtype indication for a testbench constant.`,
          parameter.name,
        ));
        continue;
      }
      lines.push(
        `${indent}constant ${escapeVhdlIdentifier(parameter.name)} : ${parameter.typeText.trim()} := ${value};`,
      );
    } else {
      const type = parameter.kind === "type"
        ? "type "
        : verilogParameterPrefix(parameter);
      lines.push(
        `${indent}localparam ${type}${escapeVerilogIdentifier(parameter.name)}${parameter.dimensions.join("")} = ${value};`,
      );
    }
  }
  return diagnostics.length > 0
    ? generationFailure(diagnostics)
    : generationSuccess({ lines, values });
}

export function targetForTestbench(
  declaration: StaticDeclaration,
): GenerationResult<TargetDeclaration> {
  const target = targetFromStaticDeclaration(declaration);
  if (!target.ok) return target;
  return validateTestbenchTarget(target.content);
}

export function validateTestbenchTarget(
  target: TargetDeclaration,
): GenerationResult<TargetDeclaration> {
  const diagnostics: GenerationDiagnostic[] = [];
  for (const port of target.ports) {
    if (port.direction === undefined) {
      diagnostics.push(generationError(
        "incomplete-interface",
        `Port ${port.name} has no explicit direction; a testbench signal cannot be declared safely.`,
        port.name,
      ));
      continue;
    }
    if (!port.typeText?.trim()) {
      diagnostics.push(generationError(
        "incomplete-interface",
        `Port ${port.name} has no explicit type; a testbench signal cannot be declared safely.`,
        port.name,
      ));
      continue;
    }
    if (target.language === "vhdl"
      && isKnownUnconstrainedVhdlType(port.typeText)) {
      diagnostics.push(generationError(
        "incomplete-interface",
        `Port ${port.name} uses unconstrained VHDL type ${port.typeText}; provide a constrained subtype before generating a testbench.`,
        port.name,
      ));
      continue;
    }
    if (target.language !== "vhdl"
      && looksLikeInterfaceModport(port.typeText)) {
      diagnostics.push(generationError(
        "incomplete-interface",
        `Port ${port.name} uses interface/modport type ${port.typeText}; a virtual-interface declaration cannot be inferred safely.`,
        port.name,
      ));
    }
  }
  return diagnostics.length > 0
    ? generationFailure(diagnostics)
    : generationSuccess(target);
}

function looksLikeInterfaceModport(typeText: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_$]*\.[A-Za-z_][A-Za-z0-9_$]*$/.test(
    typeText.trim(),
  );
}

function isKnownUnconstrainedVhdlType(typeText: string): boolean {
  const compact = typeText
    .replace(/--[^\r\n]*/g, "")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .trim();
  const candidates = [
    "std_logic_vector",
    "std_ulogic_vector",
    "bit_vector",
    "boolean_vector",
    "integer_vector",
    "time_vector",
    "real_vector",
    "unsigned",
    "signed",
    "string",
  ];
  for (const name of candidates) {
    const match = new RegExp(`(?:^|[^\\p{L}\\p{N}_])${name}(?=$|[^\\p{L}\\p{N}_])`, "iu")
      .exec(compact);
    if (!match) continue;
    const tail = compact.slice((match.index ?? 0) + match[0].length).trimStart();
    if (name === "string" || !tail.startsWith("(")) return true;
  }
  return false;
}

export function renderPortConnections(
  target: TargetDeclaration,
  options: InstantiationOptions,
): GenerationDiagnostic[] {
  return validateNamedOverrides(
    target,
    options.portConnections ?? {},
    "port",
  );
}

export function formatPortDeclaration(port: TargetPort, language: GenerationLanguage): string {
  const type = port.typeText?.trim();
  if (!type) {
    throw new Error(`Port ${port.name} has no type.`);
  }
  return language === "vhdl"
    ? `signal ${escapeVhdlIdentifier(port.name)} : ${type};`
    : `${type} ${escapeVerilogIdentifier(port.name)}${port.dimensions?.join("") ?? ""};`;
}

export function vhdlDirection(direction: string | undefined): VhdlPortDirection | undefined {
  return direction === "input"
    ? "in"
    : direction === "output"
      ? "out"
      : direction === "inout"
        ? "inout"
        : direction === "buffer"
          ? "buffer"
          : direction === "linkage"
            ? "linkage"
            : undefined;
}

export const indentLines = indentationLines;
