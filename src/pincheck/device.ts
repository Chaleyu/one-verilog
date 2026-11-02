import { readFileSync, writeFileSync } from "node:fs";

import {
  PINCHECK_SUPPORTED_VIVADO_VERSIONS,
  PinCheckInputError,
  type DevicePinSnapshot,
  type DeviceSnapshot,
  type PinCheckVivadoVersion,
} from "./types";

export function loadDeviceSnapshot(
  filePath: string,
  part: string,
  expectedVersion: PinCheckVivadoVersion,
): DeviceSnapshot {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(filePath, "utf8").replace(/^\uFEFF/u, ""));
  } catch (error) {
    throw new PinCheckInputError(
      "DEVICE_SNAPSHOT_READ_FAILED",
      `Invalid device snapshot: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  return parseDeviceSnapshot(value, part, expectedVersion);
}

export function parseDeviceSnapshot(
  value: unknown,
  part: string,
  expectedVersion: PinCheckVivadoVersion,
): DeviceSnapshot {
  const input = object(value, "Device snapshot");
  if (input.schema_version !== 1) {
    throw deviceError("Device snapshot schema_version must be 1");
  }
  if (input.part !== part) {
    throw deviceError("Device snapshot part mismatch");
  }
  const version = parseVersion(input.vivado_version);
  if (version !== expectedVersion) {
    throw deviceError(
      `Snapshot Vivado version ${version} does not match target ${expectedVersion}`,
    );
  }
  const pinInput = object(input.pins, "Device snapshot pins");
  if (Object.keys(pinInput).length === 0) {
    throw deviceError("Device snapshot has no package pins");
  }
  const pins: Record<string, DevicePinSnapshot> = {};
  for (const [name, raw] of Object.entries(pinInput)) {
    const pin = object(raw, `Device pin ${name}`);
    const nestedProperties =
      pin.properties === undefined ? undefined : object(
        pin.properties,
        `Device pin ${name} properties`,
      );
    const propertyInput = nestedProperties ?? Object.fromEntries(
      Object.entries(pin).filter(([property]) =>
        property !== "properties" && property !== "sites"),
    );
    const properties = Object.fromEntries(
      Object.entries(propertyInput).map(([property, propertyValue]) => {
        if (
          typeof propertyValue !== "string"
          && typeof propertyValue !== "number"
          && typeof propertyValue !== "boolean"
        ) {
          throw deviceError(
            `Device pin ${name}.${property} must be a scalar`,
          );
        }
        return [property.toUpperCase(), String(propertyValue)];
      }),
    );
    const sites = pin.sites !== undefined
      ? stringArray(pin.sites, `Device pin ${name} sites`)
      : String(properties.PC_SITES ?? "").trim().split(/\s+/u).filter(Boolean);
    pins[name.toUpperCase()] = { properties, sites };
  }
  return {
    schemaVersion: 1,
    part,
    vivadoVersion: version,
    source: input.source === "vivado-query" ? "vivado-query" : "external",
    pins,
  };
}

export function parseDeviceQueryFiles(
  metaText: string,
  packagePropertiesText: string,
  part: string,
  expectedVersion: PinCheckVivadoVersion,
): DeviceSnapshot {
  const metadata = new Map<string, string>();
  for (const [index, line] of lines(metaText).entries()) {
    const fields = line.split("\t");
    if (fields.length !== 2) {
      throw deviceError(
        `device_meta.tsv line ${String(index + 1)} must have exactly two columns`,
      );
    }
    metadata.set(fields[0]!, fields[1]!);
  }
  if (metadata.get("part") !== part) {
    throw deviceError("Device query identity mismatch: part");
  }
  const version = parseVersion(metadata.get("version"));
  if (version !== expectedVersion) {
    throw deviceError("Device query identity mismatch: version");
  }
  const pins: Record<string, Record<string, string>> = {};
  const sites: Record<string, string[]> = {};
  for (const [index, line] of lines(packagePropertiesText).entries()) {
    const fields = line.split("\t");
    if (fields.length !== 3) {
      throw deviceError(
        `package_properties.tsv line ${String(index + 1)} must have three columns`,
      );
    }
    const [rawName, rawProperty, value] = fields as [string, string, string];
    const name = rawName.toUpperCase();
    const property = rawProperty.toUpperCase();
    pins[name] ??= {};
    if (property === "PC_SITES") {
      sites[name] = value.trim() ? value.trim().split(/\s+/u) : [];
    } else {
      pins[name]![property] = value;
    }
  }
  if (Object.keys(pins).length === 0) {
    throw deviceError("Device query produced no package pins");
  }
  return {
    schemaVersion: 1,
    part,
    vivadoVersion: version,
    source: "vivado-query",
    pins: Object.fromEntries(
      Object.entries(pins).map(([name, properties]) => [
        name,
        { properties, sites: sites[name] ?? [] },
      ]),
    ),
  };
}

export function writeDeviceSnapshot(
  filePath: string,
  snapshot: DeviceSnapshot,
): void {
  const value = {
    schema_version: snapshot.schemaVersion,
    part: snapshot.part,
    vivado_version: snapshot.vivadoVersion,
    source: snapshot.source,
    pins: Object.fromEntries(
      Object.entries(snapshot.pins).map(([name, pin]) => [
        name,
        {
          ...pin.properties,
          ...(pin.sites.length > 0 ? { PC_SITES: pin.sites.join(" ") } : {}),
        },
      ]),
    ),
  };
  try {
    writeFileSync(
      filePath,
      `${JSON.stringify(value, null, 2)}\n`,
      { encoding: "utf8", flag: "wx" },
    );
  } catch (error) {
    throw new PinCheckInputError(
      "DEVICE_SNAPSHOT_WRITE_FAILED",
      `Unable to create device snapshot: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

function parseVersion(value: unknown): PinCheckVivadoVersion {
  if (
    typeof value !== "string"
    || !PINCHECK_SUPPORTED_VIVADO_VERSIONS.includes(
      value as PinCheckVivadoVersion,
    )
  ) {
    throw deviceError(`Unsupported Vivado version ${String(value)}`);
  }
  return value as PinCheckVivadoVersion;
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw deviceError(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function stringArray(value: unknown, label: string): readonly string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw deviceError(`${label} must be a string array`);
  }
  return value;
}

function lines(value: string): readonly string[] {
  return value.replace(/\r\n/gu, "\n").split("\n").filter(
    (line) => line.length > 0,
  );
}

function deviceError(message: string): PinCheckInputError {
  return new PinCheckInputError("INVALID_DEVICE_SNAPSHOT", message);
}
