import { readFileSync } from "node:fs";
import * as path from "node:path";

import {
  PINCHECK_DEFAULT_VIVADO_VERSION,
  PINCHECK_SUPPORTED_VIVADO_VERSIONS,
  PinCheckInputError,
  type PinCheckBindingEndpoint,
  type PinCheckBindingResource,
  type PinCheckColumnMapping,
  type PinCheckConfig,
  type PinCheckImplementationConfig,
  type PinCheckInterfaceBinding,
  type PinCheckInterfaceWithBinding,
  type PinCheckIpRecipe,
  type PinCheckRuleProfile,
  type PinCheckVivadoVersion,
} from "./types";

const CONFIG_KEYS = new Set([
  "schema_version",
  "part",
  "pins",
  "sheet",
  "columns",
  "interfaces",
  "banks",
  "standards",
  "rules",
  "implementation",
  "device_snapshot",
  "vivado_version",
]);

const COLUMN_KEYS = new Set([
  "port",
  "package_pin",
  "direction",
  "kind",
  "iostandard",
  "interface",
  "role",
  "pair",
  "polarity",
  "lane",
  "bank",
  "period_ns",
]);

const IMPLEMENTATION_KEYS = new Set([
  "top",
  "sources",
  "constraints",
  "adapters",
  "ips",
  "jobs",
]);

export function loadPinCheckConfig(configPath: string): PinCheckConfig {
  const absolutePath = path.resolve(configPath);
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(absolutePath, "utf8").replace(/^\uFEFF/u, ""));
  } catch (error) {
    throw new PinCheckInputError(
      "CONFIG_READ_FAILED",
      `Cannot load pin-check config: ${message(error)}`,
    );
  }
  return parsePinCheckConfig(value, absolutePath);
}

export function parsePinCheckConfig(
  value: unknown,
  configPath = path.resolve("pincheck.json"),
): PinCheckConfig {
  const input = object(value, "Config");
  rejectUnknownKeys(input, CONFIG_KEYS, "config");
  if (input.schema_version !== 1) {
    throw inputError("schema_version must be 1");
  }
  const absoluteConfigPath = path.resolve(configPath);
  const baseDirectory = path.dirname(absoluteConfigPath);
  const part = requiredString(input.part, "part");
  if (!/^[A-Za-z0-9_-]+$/u.test(part)) {
    throw inputError("part contains unsupported characters");
  }
  const pinsPath = resolveFrom(baseDirectory, requiredString(input.pins, "pins"));
  const version = parseVersion(input.vivado_version ?? PINCHECK_DEFAULT_VIVADO_VERSION);
  const columns = parseColumns(input.columns);
  const interfaces = parseInterfaces(input.interfaces);
  const banks = numberRecord(input.banks, "banks");
  const standards = numberRecord(input.standards, "standards");
  const rules = parseRules(input.rules);
  const implementation = input.implementation === undefined
    ? undefined
    : parseImplementation(input.implementation, baseDirectory);
  const sheet = optionalString(input.sheet, "sheet");
  const deviceSnapshotPath = input.device_snapshot === undefined
    ? undefined
    : resolveFrom(
      baseDirectory,
      requiredString(input.device_snapshot, "device_snapshot"),
    );
  return {
    schemaVersion: 1,
    part,
    pinsPath,
    ...(sheet === undefined ? {} : { sheet }),
    columns,
    interfaces,
    banks,
    standards,
    rules,
    ...(implementation === undefined ? {} : { implementation }),
    ...(deviceSnapshotPath === undefined ? {} : { deviceSnapshotPath }),
    vivadoVersion: version,
    configPath: absoluteConfigPath,
    baseDirectory,
  };
}

export function resolvePinCheckPath(
  config: Pick<PinCheckConfig, "baseDirectory">,
  value: string,
): string {
  return resolveFrom(config.baseDirectory, value);
}

function parseVersion(value: unknown): PinCheckVivadoVersion {
  if (
    typeof value !== "string"
    || !PINCHECK_SUPPORTED_VIVADO_VERSIONS.includes(
      value as PinCheckVivadoVersion,
    )
  ) {
    throw inputError(
      `Unsupported Vivado version ${JSON.stringify(value)}; choose `
        + PINCHECK_SUPPORTED_VIVADO_VERSIONS.join(", "),
    );
  }
  return value as PinCheckVivadoVersion;
}

function parseColumns(value: unknown): PinCheckColumnMapping {
  if (value === undefined) return {};
  const input = object(value, "columns");
  rejectUnknownKeys(input, COLUMN_KEYS, "columns");
  const output: Record<string, string> = {};
  for (const [key, candidate] of Object.entries(input)) {
    output[key] = requiredString(candidate, `columns.${key}`);
  }
  if (new Set(Object.values(output)).size !== Object.values(output).length) {
    throw inputError("columns mapping must be one-to-one");
  }
  return output as PinCheckColumnMapping;
}

function parseInterfaces(value: unknown): readonly PinCheckInterfaceWithBinding[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw inputError("interfaces must be an array");
  const names = new Set<string>();
  return value.map((candidate, index) => {
    const item = object(candidate, `interfaces[${String(index)}]`);
    const name = identifier(item.name, `interfaces[${String(index)}].name`);
    if (names.has(name)) throw inputError(`Duplicate interface: ${name}`);
    names.add(name);
    const type = requiredString(item.type, `${name}.type`);
    const binding = item.binding === undefined
      ? undefined
      : parseBinding(item.binding, name);
    return {
      ...item,
      name,
      type,
      ...(binding === undefined ? {} : { binding }),
    } as PinCheckInterfaceWithBinding;
  });
}

function parseBinding(value: unknown, interfaceName: string): PinCheckInterfaceBinding {
  const input = object(value, `${interfaceName}.binding`);
  const resources = array(input.resources, `${interfaceName}.binding.resources`)
    .map((candidate, index) => parseBindingResource(
      candidate,
      `${interfaceName}.binding.resources[${String(index)}]`,
    ));
  const endpointInput = object(
    input.endpoints,
    `${interfaceName}.binding.endpoints`,
  );
  const endpoints: Record<string, PinCheckBindingEndpoint> = {};
  for (const [port, endpointValue] of Object.entries(endpointInput)) {
    const endpoint = object(
      endpointValue,
      `${interfaceName}.binding.endpoints.${port}`,
    );
    endpoints[port] = {
      pin: requiredString(endpoint.pin, `${port}.pin`),
      refPattern: requiredString(endpoint.ref_pattern, `${port}.ref_pattern`),
      ...(endpoint.loc === undefined
        ? {}
        : { loc: optionalString(endpoint.loc, `${port}.loc`) }),
    };
  }
  return {
    cell: requiredString(input.cell, `${interfaceName}.binding.cell`),
    refPattern: requiredString(
      input.ref_pattern,
      `${interfaceName}.binding.ref_pattern`,
    ),
    resources,
    endpoints,
  };
}

function parseBindingResource(
  value: unknown,
  label: string,
): PinCheckBindingResource {
  const input = object(value, label);
  const minimum = input.min ?? 1;
  if (!Number.isInteger(minimum) || (minimum as number) < 1) {
    throw inputError(`${label}.min must be a positive integer`);
  }
  return {
    refPattern: requiredString(input.ref_pattern, `${label}.ref_pattern`),
    min: minimum as number,
  };
}

function parseRules(value: unknown): Readonly<Record<string, PinCheckRuleProfile>> {
  if (value === undefined) return {};
  const input = object(value, "rules");
  return Object.fromEntries(
    Object.entries(input).map(([name, raw]) => {
      const profile = object(raw, `rules.${name}`);
      return [
        requiredString(name, "rules key"),
        {
          ...(profile.serial === undefined
            ? {}
            : { serial: requiredBoolean(profile.serial, `rules.${name}.serial`) }),
          parameters: stringArray(
            profile.parameters ?? [],
            `rules.${name}.parameters`,
          ),
          ...(profile.required_roles === undefined
            ? {}
            : {
              required_roles: stringArray(
                profile.required_roles,
                `rules.${name}.required_roles`,
              ),
            }),
          ...(profile.allowed_banks === undefined
            ? {}
            : {
              allowed_banks: stringArray(
                profile.allowed_banks,
                `rules.${name}.allowed_banks`,
              ).map(String),
            }),
        },
      ];
    }),
  );
}

function parseImplementation(
  value: unknown,
  baseDirectory: string,
): PinCheckImplementationConfig {
  const input = object(value, "implementation");
  rejectUnknownKeys(input, IMPLEMENTATION_KEYS, "implementation");
  const sources = stringArray(input.sources, "implementation.sources")
    .map((candidate) => resolveFrom(baseDirectory, candidate));
  if (sources.length === 0) {
    throw inputError("implementation.sources must provide a real top-level HDL design");
  }
  const ips = input.ips === undefined
    ? []
    : array(input.ips, "implementation.ips").map(parseIpRecipe);
  const jobs = input.jobs ?? 4;
  if (!Number.isInteger(jobs) || (jobs as number) < 1 || (jobs as number) > 128) {
    throw inputError("implementation.jobs must be 1..128");
  }
  return {
    top: identifier(input.top, "implementation.top"),
    sources,
    constraints:
      input.constraints === undefined
        ? []
        : stringArray(input.constraints, "implementation.constraints")
          .map((candidate) => resolveFrom(baseDirectory, candidate)),
    adapters:
      input.adapters === undefined
        ? []
        : stringArray(input.adapters, "implementation.adapters")
          .map((candidate) => resolveFrom(baseDirectory, candidate)),
    ips,
    jobs: jobs as number,
  };
}

function parseIpRecipe(value: unknown, index: number): PinCheckIpRecipe {
  const input = object(value, `implementation.ips[${String(index)}]`);
  const moduleName = identifier(input.module, `implementation.ips[${String(index)}].module`);
  const vlnv = requiredString(input.vlnv, `${moduleName}.vlnv`);
  if (!/^[^\s:]+:[^\s:]+:[^\s:]+:[^\s:]+$/u.test(vlnv)) {
    throw inputError(`${moduleName}: exact vendor:library:name:version VLNV required`);
  }
  const configInput = input.config === undefined
    ? {}
    : object(input.config, `${moduleName}.config`);
  const config: Record<string, string | number | boolean> = {};
  for (const [name, raw] of Object.entries(configInput)) {
    if (!/^CONFIG\.[A-Za-z0-9_.]+$/u.test(name)) {
      throw inputError(`${moduleName}: invalid IP property ${name}`);
    }
    if (
      typeof raw !== "string"
      && typeof raw !== "number"
      && typeof raw !== "boolean"
    ) {
      throw inputError(`${moduleName}.${name}: expected scalar`);
    }
    config[name] = raw;
  }
  return { module: moduleName, vlnv, config };
}

function numberRecord(
  value: unknown,
  name: string,
): Readonly<Record<string, number>> {
  if (value === undefined) return {};
  const input = object(value, name);
  return Object.fromEntries(
    Object.entries(input).map(([key, raw]) => {
      const converted = finitePositiveNumber(raw, `${name}.${key}`);
      return [key, converted];
    }),
  );
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw inputError(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function array(value: unknown, label: string): readonly unknown[] {
  if (!Array.isArray(value)) throw inputError(`${label} must be an array`);
  return value;
}

function stringArray(value: unknown, label: string): readonly string[] {
  return array(value, label).map((candidate, index) =>
    requiredString(candidate, `${label}[${String(index)}]`));
}

function requiredString(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw inputError(`${label} must be a non-empty string`);
  }
  return value.trim();
}

function optionalString(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined;
  return requiredString(value, label);
}

function requiredBoolean(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") {
    throw inputError(`${label} must be boolean`);
  }
  return value;
}

function identifier(value: unknown, label: string): string {
  const text = requiredString(value, label);
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(text)) {
    throw inputError(`${label} must be an HDL identifier`);
  }
  return text;
}

function finitePositiveNumber(value: unknown, label: string): number {
  const converted = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(converted) || converted <= 0) {
    throw inputError(`${label} must be a finite positive number`);
  }
  return converted;
}

function rejectUnknownKeys(
  value: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  label: string,
): void {
  const unknown = Object.keys(value).filter((key) => !allowed.has(key));
  if (unknown.length > 0) {
    throw inputError(`${label} has unknown keys: ${unknown.sort().join(", ")}`);
  }
}

function resolveFrom(baseDirectory: string, value: string): string {
  return path.resolve(baseDirectory, value);
}

function inputError(message: string): PinCheckInputError {
  return new PinCheckInputError("INVALID_CONFIG", message);
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
