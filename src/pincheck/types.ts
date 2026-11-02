export const PINCHECK_SUPPORTED_VIVADO_VERSIONS = [
  "2021.1",
  "2021.2",
  "2023.2",
  "2025.2",
  "2026.1",
] as const;

export type PinCheckVivadoVersion =
  (typeof PINCHECK_SUPPORTED_VIVADO_VERSIONS)[number];

export const PINCHECK_DEFAULT_VIVADO_VERSION: PinCheckVivadoVersion =
  "2025.2";

export const PINCHECK_VIVADO_WAIT_STRATEGY = "resolved-wait-command" as const;

export const PINCHECK_REPORT_FORMATS = [
  "json",
  "html",
  "markdown",
  "csv",
  "junit",
] as const;

export type PinCheckReportFormat =
  (typeof PINCHECK_REPORT_FORMATS)[number];

export type PinDirection = "input" | "output" | "inout";
export type PinKind = "io" | "gt" | "gt_refclk" | "dedicated";
export type PinPolarity = "" | "p" | "n";
export type PinCheckSeverity = "error" | "incomplete" | "warning" | "info";
export type PinCheckEvidence = "static" | "device" | "execution";

export interface PinCheckColumnMapping {
  readonly port?: string;
  readonly package_pin?: string;
  readonly direction?: string;
  readonly kind?: string;
  readonly iostandard?: string;
  readonly interface?: string;
  readonly role?: string;
  readonly pair?: string;
  readonly polarity?: string;
  readonly lane?: string;
  readonly bank?: string;
  readonly period_ns?: string;
}

export interface PinCheckPin {
  readonly port: string;
  readonly packagePin: string;
  readonly direction: PinDirection;
  readonly kind: PinKind;
  readonly iostandard: string;
  readonly interface: string;
  readonly role: string;
  readonly pair: string;
  readonly polarity: PinPolarity;
  readonly lane: string;
  readonly bank: string;
  readonly periodNs: string;
  readonly sourceLine: number;
  readonly raw: Readonly<Record<string, string>>;
}

export interface PinCheckFinding {
  readonly severity: PinCheckSeverity;
  readonly rule: string;
  readonly message: string;
  readonly ports: readonly string[];
  readonly evidence: PinCheckEvidence;
}

export interface PinCheckInterfaceConfig {
  readonly name: string;
  readonly type: string;
  readonly [key: string]: unknown;
}

export interface PinCheckRuleProfile {
  readonly serial?: boolean;
  readonly parameters: readonly string[];
  readonly required_roles?: readonly string[];
  readonly allowed_banks?: readonly string[];
}

export interface PinCheckIpRecipe {
  readonly module: string;
  readonly vlnv: string;
  readonly config: Readonly<Record<string, string | number | boolean>>;
}

export interface PinCheckBindingEndpoint {
  readonly pin: string;
  readonly refPattern: string;
  readonly loc?: string;
}

export interface PinCheckBindingResource {
  readonly refPattern: string;
  readonly min: number;
}

export interface PinCheckInterfaceBinding {
  readonly cell: string;
  readonly refPattern: string;
  readonly resources: readonly PinCheckBindingResource[];
  readonly endpoints: Readonly<Record<string, PinCheckBindingEndpoint>>;
}

export interface PinCheckInterfaceWithBinding extends PinCheckInterfaceConfig {
  readonly binding?: PinCheckInterfaceBinding;
}

export interface PinCheckImplementationConfig {
  readonly top: string;
  readonly sources: readonly string[];
  readonly constraints: readonly string[];
  readonly adapters: readonly string[];
  readonly ips: readonly PinCheckIpRecipe[];
  readonly jobs: number;
}

export interface PinCheckConfig {
  readonly schemaVersion: 1;
  readonly part: string;
  readonly pinsPath: string;
  readonly sheet?: string;
  readonly columns: PinCheckColumnMapping;
  readonly interfaces: readonly PinCheckInterfaceWithBinding[];
  readonly banks: Readonly<Record<string, number>>;
  readonly standards: Readonly<Record<string, number>>;
  readonly rules: Readonly<Record<string, PinCheckRuleProfile>>;
  readonly implementation?: PinCheckImplementationConfig;
  readonly deviceSnapshotPath?: string;
  readonly vivadoVersion: PinCheckVivadoVersion;
  readonly configPath: string;
  readonly baseDirectory: string;
}

export interface DevicePinSnapshot {
  readonly properties: Readonly<Record<string, string>>;
  readonly sites: readonly string[];
}

export interface DeviceSnapshot {
  readonly schemaVersion: 1;
  readonly part: string;
  readonly vivadoVersion: PinCheckVivadoVersion;
  readonly source: "vivado-query" | "external";
  readonly pins: Readonly<Record<string, DevicePinSnapshot>>;
}

export type PinCheckStageName =
  | "static"
  | "device_query"
  | "project_generation"
  | "ip_generation"
  | "implementation"
  | "drc";

export type PinCheckStageStatus =
  | "not_run"
  | "snapshot_loaded_unverified_provenance"
  | "unavailable_or_failed"
  | "prepared"
  | "completed"
  | "failed";

export type PinCheckReportStatus = "passed" | "failed" | "incomplete";

export interface PinCheckReport {
  readonly schema_version: 1;
  readonly generated_utc: string;
  readonly part: string;
  readonly target_vivado: PinCheckVivadoVersion;
  readonly actual_vivado: PinCheckVivadoVersion | null;
  readonly status: PinCheckReportStatus;
  readonly scope: "schematic_pin_implementation";
  readonly pin_count: number;
  readonly stages: Readonly<Record<PinCheckStageName, PinCheckStageStatus>>;
  readonly timing_signoff: "not_claimed";
  readonly board_validation: "not_performed";
  readonly artifacts: Readonly<Record<string, string>>;
  readonly findings: readonly PinCheckFinding[];
}

export interface PinCheckReportInput {
  readonly config: PinCheckConfig;
  readonly pins: readonly PinCheckPin[];
  readonly findings: readonly PinCheckFinding[];
  readonly stages: Readonly<Record<PinCheckStageName, PinCheckStageStatus>>;
  readonly actualVivado?: PinCheckVivadoVersion;
  readonly artifacts?: Readonly<Record<string, string>>;
  readonly generatedAt?: Date;
}

export interface PinCheckRunAuthorization {
  readonly userInitiated: true;
  readonly trustedWorkspace: true;
}

export class PinCheckInputError extends Error {
  public override readonly name = "PinCheckInputError";

  public constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
