import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import * as path from "node:path";

import {
  PinCheckInputError,
  type PinCheckConfig,
  type PinCheckInterfaceBinding,
  type PinCheckInterfaceWithBinding,
  type PinCheckPin,
} from "./types";
import { tclLiteral, tclQuote } from "./tcl";

export interface PreparedPinCheckBundle {
  readonly files: Readonly<Record<string, string>>;
  readonly manifest: {
    readonly schemaVersion: 1;
    readonly part: string;
    readonly targetVivado: string;
    readonly bindings: readonly (
      PinCheckInterfaceBinding & { readonly interface: string }
    )[];
    readonly inputFiles: Readonly<Record<string, string>>;
    readonly generatedFiles: Readonly<Record<string, string>>;
    readonly execution: "not_run";
  };
}

export interface PinCheckPrepareOptions {
  readonly stageTimeoutSeconds?: number;
}

export function createPreparedPinCheckBundle(
  config: PinCheckConfig,
  pins: readonly PinCheckPin[],
  resourcesRoot: string,
  options: PinCheckPrepareOptions = {},
): PreparedPinCheckBundle {
  const implementation = config.implementation;
  if (implementation === undefined) {
    throw new PinCheckInputError(
      "IMPLEMENTATION_CONFIG_REQUIRED",
      "implementation configuration is required for prepare",
    );
  }
  const inputPaths = [
    ...implementation.sources,
    ...implementation.constraints,
    ...implementation.adapters,
    config.configPath,
    config.pinsPath,
  ];
  for (const inputPath of inputPaths) {
    if (!existsSync(inputPath) || !statSync(inputPath).isFile()) {
      throw new PinCheckInputError(
        "IMPLEMENTATION_INPUT_MISSING",
        `Required file does not exist: ${inputPath}`,
      );
    }
  }
  const xdc: string[] = [];
  const assertions: string[] = [];
  for (const pin of pins) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*(?:\[\d+\])?$/u.test(pin.port)) {
      throw new PinCheckInputError(
        "UNSAFE_TCL_PORT_SELECTOR",
        `Unsafe pin-check port selector: ${pin.port}`,
      );
    }
    if (pin.periodNs && pin.direction !== "input") {
      throw new PinCheckInputError(
        "PERIOD_INPUT_ONLY",
        `period_ns is only supported on input clock ports; `
          + `${pin.port} is ${pin.direction}`,
      );
    }
    const selector = `[get_ports {${pin.port}}]`;
    const properties = [
      `PACKAGE_PIN ${tclLiteral(pin.packagePin)}`,
      ...(pin.kind === "io"
        ? [`IOSTANDARD ${tclLiteral(pin.iostandard)}`]
        : []),
    ];
    xdc.push(
      `set_property -dict [list ${properties.join(" ")}] ${selector}`,
    );
    if (pin.periodNs) {
      xdc.push(
        `create_clock -name ${tclQuote(`pc_${pin.port}`)} `
          + `-period ${tclQuote(pin.periodNs)} ${selector}`,
      );
    }
    assertions.push(
      `pc_port ${tclLiteral(pin.port)} ${tclLiteral(pin.packagePin)} `
        + `${tclLiteral(pin.direction)} `
        + `${tclLiteral(pin.kind === "io" ? pin.iostandard : "")}`,
    );
    if (pin.periodNs) {
      assertions.push(
        `pc_clock ${tclLiteral(`pc_${pin.port}`)} `
          + `${tclLiteral(pin.periodNs)} ${tclLiteral(pin.port)}`,
      );
    }
  }
  const ipCommands: string[] = [];
  const ipNames = new Set<string>();
  for (const recipe of implementation.ips) {
    if (ipNames.has(recipe.module)) {
      throw new PinCheckInputError(
        "DUPLICATE_IP_MODULE",
        `Duplicate IP module ${recipe.module}`,
      );
    }
    ipNames.add(recipe.module);
    ipCommands.push(
      `if {[llength [get_ipdefs -all -quiet ${tclQuote(recipe.vlnv)}]] != 1} `
        + `{error ${tclQuote(`IP VLNV unavailable/ambiguous in selected release: ${recipe.vlnv}`)}}`,
      `create_ip -vlnv ${tclQuote(recipe.vlnv)} -module_name ${tclQuote(recipe.module)}`,
    );
    for (const [name, value] of Object.entries(recipe.config)) {
      ipCommands.push(
        `set_property ${tclQuote(name)} ${tclLiteral(value)} `
          + `[get_ips ${tclQuote(recipe.module)}]`,
      );
    }
    ipCommands.push(
      `report_property -all [get_ips ${tclQuote(recipe.module)}] `
        + `-file [file join $out ${tclQuote(`${recipe.module}_properties.rpt`)}]`,
      `generate_target all [get_ips ${tclQuote(recipe.module)}]`,
    );
  }
  const bindings = config.interfaces.map((interfaceConfig) => {
    if (interfaceConfig.binding === undefined) {
      throw new PinCheckInputError(
        "BINDING_REQUIRED",
        `${interfaceConfig.name}: binding is required for implementation`,
      );
    }
    if (interfaceConfig.binding.resources.length === 0) {
      throw new PinCheckInputError(
        "BINDING_RESOURCES_REQUIRED",
        `${interfaceConfig.name}: binding.resources must assert actual hard resources`,
      );
    }
    appendBindingCommands(interfaceConfig, pins, assertions);
    return {
      interface: interfaceConfig.name,
      ...interfaceConfig.binding,
    };
  });
  const settings = [
    `set expected_vivado ${tclQuote(config.vivadoVersion)}`,
    `set part ${tclQuote(config.part)}`,
    `set top ${tclQuote(implementation.top)}`,
    `set jobs ${String(implementation.jobs)}`,
    `set stage_timeout_seconds ${String(validateStageTimeout(
      options.stageTimeoutSeconds,
    ))}`,
    `set source_files [list ${
      implementation.sources.map((value) => tclQuote(value)).join(" ")
    }]`,
    `set constraint_files [list ${
      implementation.constraints.map((value) => tclQuote(value)).join(" ")
    }]`,
    `set adapter_files [list ${
      implementation.adapters.map((value) => tclQuote(value)).join(" ")
    }]`,
    `set expected_port_count ${String(pins.length)}`,
  ].join("\n") + "\n";
  const generated: Record<string, string> = {
    "assertions.tcl": assertions.join("\n") + "\n",
    "common.tcl": readResource(resourcesRoot, "common.tcl"),
    "implement.tcl": readResource(resourcesRoot, "implement.tcl"),
    "ips.tcl": ipCommands.join("\n") + (ipCommands.length > 0 ? "\n" : ""),
    "pins.xdc": xdc.join("\n") + "\n",
    "settings.tcl": settings,
  };
  const generatedHashes = Object.fromEntries(
    Object.entries(generated).map(([file, content]) => [
      file,
      sha256(content),
    ]),
  );
  const manifest: PreparedPinCheckBundle["manifest"] = {
    schemaVersion: 1,
    part: config.part,
    targetVivado: config.vivadoVersion,
    bindings,
    inputFiles: Object.fromEntries(
      [...new Set(inputPaths)].map((file) => [
        file,
        sha256(readFileSync(file)),
      ]),
    ),
    generatedFiles: generatedHashes,
    execution: "not_run",
  };
  generated["manifest.json"] = `${JSON.stringify(manifest, null, 2)}\n`;
  return { files: generated, manifest };
}

export function writePreparedPinCheckBundle(
  outputDirectory: string,
  bundle: PreparedPinCheckBundle,
): void {
  mkdirSync(path.dirname(outputDirectory), { recursive: true });
  try {
    mkdirSync(outputDirectory, { recursive: false });
  } catch (error) {
    throw new PinCheckInputError(
      "PREPARE_OUTPUT_EXISTS",
      `Prepare output must be a new directory: ${outputDirectory}; ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  for (const [name, content] of Object.entries(bundle.files)) {
    writeFileSync(path.join(outputDirectory, name), content, {
      encoding: "utf8",
      flag: "wx",
    });
  }
}

function appendBindingCommands(
  interfaceConfig: PinCheckInterfaceWithBinding,
  pins: readonly PinCheckPin[],
  assertions: string[],
): void {
  const binding = interfaceConfig.binding;
  if (binding === undefined) return;
  assertions.push(
    `pc_bind ${tclLiteral(interfaceConfig.name)} ${tclLiteral(binding.cell)} `
      + tclLiteral(binding.refPattern),
  );
  for (const resource of binding.resources) {
    assertions.push(
      `pc_resource ${tclLiteral(interfaceConfig.name)} `
        + `${tclLiteral(binding.cell)} ${tclLiteral(resource.refPattern)} `
        + String(resource.min),
    );
  }
  const expectedPorts = new Set(
    pins.filter((pin) => pin.interface === interfaceConfig.name)
      .map((pin) => pin.port),
  );
  const endpointPorts = new Set(Object.keys(binding.endpoints));
  if (
    expectedPorts.size !== endpointPorts.size
    || [...expectedPorts].some((port) => !endpointPorts.has(port))
  ) {
    throw new PinCheckInputError(
      "INCOMPLETE_BINDING_ENDPOINTS",
      `${interfaceConfig.name}: binding.endpoints must map every interface port`,
    );
  }
  for (const [port, endpoint] of Object.entries(binding.endpoints)) {
    assertions.push(
      `pc_endpoint ${tclLiteral(interfaceConfig.name)} ${tclLiteral(port)} `
        + `${tclLiteral(endpoint.pin)} ${tclLiteral(endpoint.refPattern)} `
        + tclLiteral(endpoint.loc ?? ""),
    );
  }
}

function readResource(root: string, name: string): string {
  return readFileSync(path.join(root, name), "utf8");
}

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function validateStageTimeout(value: number | undefined): number {
  const timeout = value ?? 7200;
  if (!Number.isInteger(timeout) || timeout <= 0) {
    throw new PinCheckInputError(
      "INVALID_STAGE_TIMEOUT",
      "stageTimeoutSeconds must be a positive integer",
    );
  }
  return timeout;
}
