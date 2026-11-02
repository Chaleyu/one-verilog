import { mkdirSync } from "node:fs";
import * as path from "node:path";

import { loadPinCheckConfig } from "./config";
import { loadDeviceSnapshot } from "./device";
import {
  loadPinCheckPins,
  type PinCheckXlsxAdapter,
} from "./parser";
import {
  createPreparedPinCheckBundle,
  writePreparedPinCheckBundle,
  type PreparedPinCheckBundle,
} from "./prepare";
import { createPinCheckReport, writePinCheckReports } from "./report";
import { validatePinCheck } from "./rules";
import {
  PINCHECK_SUPPORTED_VIVADO_VERSIONS,
  PinCheckInputError,
  type DeviceSnapshot,
  type PinCheckConfig,
  type PinCheckFinding,
  type PinCheckPin,
  type PinCheckReport,
  type PinCheckVivadoVersion,
} from "./types";

export interface PinCheckStaticOptions {
  readonly deviceSnapshotPath?: string;
  readonly vivadoVersion?: PinCheckVivadoVersion;
  readonly xlsx?: PinCheckXlsxAdapter;
}

export interface PinCheckStaticResult {
  readonly config: PinCheckConfig;
  readonly pins: readonly PinCheckPin[];
  readonly snapshot?: DeviceSnapshot;
  readonly findings: readonly PinCheckFinding[];
  readonly report: PinCheckReport;
}

export interface PinCheckPrepareResult extends PinCheckStaticResult {
  readonly state: "prepared" | "failed";
  readonly bundle?: PreparedPinCheckBundle;
  readonly outputDirectory?: string;
}

export function checkPinCheck(
  configPath: string,
  options: PinCheckStaticOptions = {},
): PinCheckStaticResult {
  let config = loadPinCheckConfig(configPath);
  if (options.vivadoVersion !== undefined) {
    if (!PINCHECK_SUPPORTED_VIVADO_VERSIONS.includes(options.vivadoVersion)) {
      throw new PinCheckInputError(
        "UNSUPPORTED_VIVADO_VERSION",
        `Unsupported Vivado version ${options.vivadoVersion}`,
      );
    }
    config = { ...config, vivadoVersion: options.vivadoVersion };
  }
  const pins = loadPinCheckPins(config.pinsPath, config.columns, {
    ...(config.sheet === undefined ? {} : { sheet: config.sheet }),
    ...(options.xlsx === undefined ? {} : { xlsx: options.xlsx }),
  });
  const snapshotPath = options.deviceSnapshotPath
    ?? config.deviceSnapshotPath;
  const snapshot = snapshotPath === undefined
    ? undefined
    : loadDeviceSnapshot(snapshotPath, config.part, config.vivadoVersion);
  const findings = validatePinCheck(config, pins, snapshot);
  const staticFailed = findings.some(
    (finding) => finding.severity === "error",
  );
  const report = createPinCheckReport({
    config,
    pins,
    findings,
    stages: {
      static: staticFailed ? "failed" : "completed",
      device_query: snapshot === undefined
        ? "not_run"
        : "snapshot_loaded_unverified_provenance",
      project_generation: "not_run",
      ip_generation: "not_run",
      implementation: "not_run",
      drc: "not_run",
    },
  });
  return {
    config,
    pins,
    ...(snapshot === undefined ? {} : { snapshot }),
    findings,
    report,
  };
}

export function preparePinCheck(
  configPath: string,
  resourcesRoot: string,
  options: PinCheckStaticOptions & {
    readonly outputDirectory?: string;
    readonly stageTimeoutSeconds?: number;
  } = {},
): PinCheckPrepareResult {
  const checked = checkPinCheck(configPath, options);
  const staticFailed = checked.findings.some(
    (finding) => finding.severity === "error",
  );
  if (staticFailed) {
    const outputDirectory = options.outputDirectory === undefined
      ? undefined
      : path.resolve(options.outputDirectory);
    if (outputDirectory !== undefined) {
      createExclusiveDirectory(outputDirectory);
      writePinCheckReports(outputDirectory, checked.report);
    }
    return {
      ...checked,
      state: "failed",
      ...(outputDirectory === undefined ? {} : { outputDirectory }),
    };
  }
  const bundle = createPreparedPinCheckBundle(
    checked.config,
    checked.pins,
    resourcesRoot,
    {
      ...(options.stageTimeoutSeconds === undefined
        ? {}
        : { stageTimeoutSeconds: options.stageTimeoutSeconds }),
    },
  );
  const report = createPinCheckReport({
    config: checked.config,
    pins: checked.pins,
    findings: checked.findings,
    stages: {
      static: "completed",
      device_query: checked.snapshot === undefined
        ? "not_run"
        : "snapshot_loaded_unverified_provenance",
      project_generation: "prepared",
      ip_generation: "not_run",
      implementation: "not_run",
      drc: "not_run",
    },
    artifacts: options.outputDirectory === undefined
      ? {}
      : { ...bundle.manifest.generatedFiles, bundle: "implementation" },
  });
  if (options.outputDirectory !== undefined) {
    const outputDirectory = path.resolve(options.outputDirectory);
    createExclusiveDirectory(outputDirectory);
    writePreparedPinCheckBundle(
      path.join(outputDirectory, "implementation"),
      bundle,
    );
    writePinCheckReports(outputDirectory, report);
  }
  return {
    ...checked,
    state: "prepared",
    findings: checked.findings,
    report,
    bundle,
    ...(options.outputDirectory === undefined
      ? {}
      : { outputDirectory: path.resolve(options.outputDirectory) }),
  };
}

function createExclusiveDirectory(outputDirectory: string): void {
  mkdirSync(path.dirname(outputDirectory), { recursive: true });
  try {
    mkdirSync(outputDirectory, { recursive: false });
  } catch (error) {
    throw new PinCheckInputError(
      "OUTPUT_DIRECTORY_EXISTS",
      `Output must be a new directory: ${outputDirectory}; ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}
