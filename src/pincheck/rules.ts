import {
  PinCheckInputError,
  type DeviceSnapshot,
  type PinCheckConfig,
  type PinCheckFinding,
  type PinCheckInterfaceConfig,
  type PinCheckInterfaceWithBinding,
  type PinCheckPin,
  type PinCheckRuleProfile,
} from "./types";

export const PINCHECK_RULE_IDS = [
  "BALL_FOUND",
  "BALL_NOT_FOUND",
  "BANK_MISMATCH",
  "BANK_UNKNOWN",
  "BANK_VOLTAGE_UNKNOWN",
  "DDR_PAIR",
  "DDR_PIN_KIND",
  "DDR_ROLE",
  "DDR_WIDTH",
  "DEDICATED_ADAPTER",
  "DEVICE_NOT_QUERIED",
  "GPIO_AS_GT",
  "GT_AS_GPIO",
  "GT_DIRECTION",
  "GT_FUNCTION_MISMATCH",
  "GT_FUNCTION_UNKNOWN",
  "GT_LANE_COUNT",
  "GT_LANE_DUP",
  "GT_LANE_ROLE",
  "GT_LANE_SEQUENCE",
  "GT_PAIR_MISSING",
  "GT_RESOURCES",
  "GT_TX_RX_MISMATCH",
  "GT_UNASSIGNED",
  "IF_EMPTY",
  "IF_IMPLEMENTATION_REQUIRED",
  "IF_PARAMETER",
  "IF_ROLE",
  "IF_UNKNOWN",
  "IF_UNSUPPORTED",
  "IOSTANDARD_MISSING",
  "JESD_SYSREF",
  "NON_SIGNAL_BALL",
  "PAIR_ATTRIBUTES",
  "PAIR_DEVICE_MISMATCH",
  "PAIR_DEVICE_UNKNOWN",
  "PAIR_METADATA",
  "PAIR_POLARITY_MISMATCH",
  "PAIR_POLARITY_UNKNOWN",
  "PAIR_SHAPE",
  "PERIOD_INPUT_ONLY",
  "PIN_DUP_BALL",
  "PIN_DUP_PORT",
  "PCIE_RESET",
  "REFCLK_DIRECTION",
  "RULE_BANK",
  "SPECIAL_IOSTANDARD",
  "STANDARD_VOLTAGE_UNKNOWN",
  "VCCO_MISMATCH",
] as const;

export type PinCheckRuleId = (typeof PINCHECK_RULE_IDS)[number];

const BUILTIN_PROFILES: Readonly<Record<string, PinCheckRuleProfile>> = {
  jesd204b: {
    serial: true,
    parameters: ["line_rate_gbps", "refclk_mhz", "subclass"],
  },
  jesd204c: {
    serial: true,
    parameters: ["line_rate_gbps", "refclk_mhz", "encoding", "subclass"],
  },
  aurora: {
    serial: true,
    parameters: ["line_rate_gbps", "refclk_mhz", "encoding"],
  },
  cpri: {
    serial: true,
    parameters: ["line_rate_gbps", "refclk_mhz", "option"],
  },
  pcie: {
    serial: true,
    parameters: ["generation", "refclk_mhz", "lanes"],
  },
  ddr: {
    serial: false,
    parameters: ["memory_type", "data_width", "data_rate_mtps"],
  },
};

const BUILTIN_STANDARD_VOLTAGES: Readonly<Record<string, number>> = {
  LVCMOS33: 3.3,
  LVCMOS25: 2.5,
  LVCMOS18: 1.8,
  LVCMOS15: 1.5,
  LVCMOS12: 1.2,
};

export function validatePinCheck(
  config: PinCheckConfig,
  pins: readonly PinCheckPin[],
  snapshot?: DeviceSnapshot,
): readonly PinCheckFinding[] {
  const findings: PinCheckFinding[] = [];
  const add = (
    severity: PinCheckFinding["severity"],
    rule: PinCheckRuleId,
    message: string,
    group: readonly PinCheckPin[] = [],
    evidence: PinCheckFinding["evidence"] = "static",
  ): void => {
    findings.push({
      severity,
      rule,
      message,
      ports: group.map((pin) => pin.port),
      evidence,
    });
  };
  addDuplicateFindings(pins, "port", "PIN_DUP_PORT", "occurs", add);
  addDuplicateFindings(pins, "packagePin", "PIN_DUP_BALL", "occurs", add);
  const interfaces = new Map(
    config.interfaces.map((network) => [network.name, network]),
  );
  const profiles = {
    ...BUILTIN_PROFILES,
    ...config.rules,
  };
  const standards = {
    ...BUILTIN_STANDARD_VOLTAGES,
    ...config.standards,
  };
  const pairs = new Map<string, PinCheckPin[]>();
  if (snapshot === undefined) {
    add(
      "incomplete",
      "DEVICE_NOT_QUERIED",
      "No device snapshot: ball, bank, pair and resource legality are unverified",
    );
  }
  for (const pin of pins) {
    if (pin.interface && !interfaces.has(pin.interface)) {
      add("error", "IF_UNKNOWN", `Undefined interface ${pin.interface}`, [pin]);
    }
    if ((pin.kind === "gt" || pin.kind === "gt_refclk") && !pin.interface) {
      add("error", "GT_UNASSIGNED", "GT pins must belong to a configured interface", [pin]);
    }
    if (pin.kind !== "io" && pin.iostandard) {
      add(
        "error",
        "SPECIAL_IOSTANDARD",
        "Do not apply generic IOSTANDARD to GT/dedicated pins",
        [pin],
      );
    }
    if (pin.kind === "dedicated") {
      add(
        "incomplete",
        "DEDICATED_ADAPTER",
        "Dedicated pins require a family-specific adapter and manual device review",
        [pin],
      );
    }
    if (pin.kind === "io" && !pin.iostandard) {
      add("error", "IOSTANDARD_MISSING", "Ordinary IO requires an explicit IOSTANDARD", [pin]);
    }
    if (pin.periodNs && pin.direction !== "input") {
      add(
        "error",
        "PERIOD_INPUT_ONLY",
        `period_ns is only supported on input clock ports; `
          + `${pin.port} is ${pin.direction}`,
        [pin],
      );
    }
    if (Boolean(pin.pair) !== Boolean(pin.polarity)) {
      add("error", "PAIR_METADATA", "pair and polarity must be supplied together", [pin]);
    }
    if ((pin.kind === "gt" || pin.kind === "gt_refclk") && !pin.pair) {
      add("error", "GT_PAIR_MISSING", "GT signals require explicit differential pairing", [pin]);
    }
    if (pin.kind === "gt_refclk" && pin.direction !== "input") {
      add("error", "REFCLK_DIRECTION", "GT reference clocks must be inputs", [pin]);
    }
    if (pin.pair) {
      const key = `${pin.interface}\0${pin.pair}`;
      const group = pairs.get(key) ?? [];
      group.push(pin);
      pairs.set(key, group);
    }
    const properties = snapshot?.pins[pin.packagePin]?.properties;
    if (snapshot !== undefined && properties === undefined) {
      add(
        "error",
        "BALL_NOT_FOUND",
        `Ball ${pin.packagePin} absent from exact device`,
        [pin],
        "device",
      );
    }
    const deviceBank = properties?.BANK ?? "";
    const bank = deviceBank || pin.bank;
    if (
      properties !== undefined
      && pin.bank
      && deviceBank
      && pin.bank !== deviceBank
    ) {
      add(
        "error",
        "BANK_MISMATCH",
        `Declared bank ${pin.bank}, device bank ${deviceBank}`,
        [pin],
        "device",
      );
    }
    if (pin.kind === "io" && bank) {
      const voltage = config.banks[bank];
      const needed = standards[pin.iostandard];
      if (voltage === undefined) {
        add(
          "incomplete",
          "BANK_VOLTAGE_UNKNOWN",
          `Board VCCO not declared for bank ${bank}`,
          [pin],
        );
      } else if (needed === undefined) {
        add(
          "incomplete",
          "STANDARD_VOLTAGE_UNKNOWN",
          `No VCCO rule for ${pin.iostandard}; review VREF/DCI/termination separately`,
          [pin],
        );
      } else if (Math.abs(voltage - needed) > 0.01) {
        add(
          "error",
          "VCCO_MISMATCH",
          `Bank ${bank}: board ${String(voltage)} V vs rule ${String(needed)} V`,
          [pin],
        );
      }
    } else if (pin.kind === "io") {
      add("incomplete", "BANK_UNKNOWN", "Bank unknown; cannot check board VCCO", [pin]);
    }
    if (properties !== undefined) {
      validateDeviceProperties(pin, bank, properties, add);
    }
  }
  validatePairs(pairs, snapshot, add);
  for (const interfaceConfig of config.interfaces) {
    validateInterface(interfaceConfig, pins, profiles, snapshot, add);
  }
  return findings;
}

type AddFinding = (
  severity: PinCheckFinding["severity"],
  rule: PinCheckRuleId,
  message: string,
  group?: readonly PinCheckPin[],
  evidence?: PinCheckFinding["evidence"],
) => void;

function addDuplicateFindings(
  pins: readonly PinCheckPin[],
  field: "port" | "packagePin",
  rule: "PIN_DUP_PORT" | "PIN_DUP_BALL",
  suffix: string,
  add: AddFinding,
): void {
  const counts = new Map<string, PinCheckPin[]>();
  for (const pin of pins) {
    const value = pin[field];
    const group = counts.get(value) ?? [];
    group.push(pin);
    counts.set(value, group);
  }
  for (const [value, group] of counts) {
    if (group.length > 1) {
      add("error", rule, `${value} ${suffix} ${String(group.length)} times`, group);
    }
  }
}

function validateDeviceProperties(
  pin: PinCheckPin,
  bank: string,
  properties: Readonly<Record<string, string>>,
  add: AddFinding,
): void {
  const pinFunction = (properties.PIN_FUNC ?? "").toUpperCase();
  if (pin.polarity) {
    const declared = (properties.DIFF_PAIR_TYPE ?? "").toLowerCase();
    const match = /(?:^IO_L[0-9]+|(?:TX|RX)|REFCLK[0-9]*)([PN])(?:[0-9]|_|$)/u.exec(
      pinFunction,
    );
    const actual = declared === "p" || declared === "n"
      ? declared
      : match?.[1]?.toLowerCase() ?? "";
    if (actual && actual !== pin.polarity) {
      add(
        "error",
        "PAIR_POLARITY_MISMATCH",
        `Declared ${pin.polarity}, device function ${pinFunction} is ${actual}`,
        [pin],
        "device",
      );
    } else if (!actual) {
      add(
        "incomplete",
        "PAIR_POLARITY_UNKNOWN",
        `No trustworthy P/N property or function for ${pin.packagePin}`,
        [pin],
        "device",
      );
    }
  }
  if (pinFunction.startsWith("GND") || pinFunction.startsWith("VCC") || pinFunction.startsWith("VREF")) {
    add(
      "error",
      "NON_SIGNAL_BALL",
      `Ball function is ${pinFunction}`,
      [pin],
      "device",
    );
  }
  const isGt = /^(?:MGT|GT)[A-Z0-9_]*(?:TX|RX|REFCLK)/u.test(pinFunction);
  const generalPurpose = (properties.IS_GENERAL_PURPOSE ?? "").toLowerCase();
  if (pin.kind === "io" && isGt) {
    add(
      "error",
      "GT_AS_GPIO",
      `Transceiver ball ${pinFunction} cannot be constrained as ordinary IO`,
      [pin],
      "device",
    );
  }
  if (pin.kind === "gt" || pin.kind === "gt_refclk") {
    if (generalPurpose === "1" || generalPurpose === "true" || pinFunction.startsWith("IO_")) {
      add(
        "error",
        "GPIO_AS_GT",
        `General-purpose ball ${pinFunction} cannot be used as GT`,
        [pin],
        "device",
      );
    } else if (!isGt) {
      add(
        "incomplete",
        "GT_FUNCTION_UNKNOWN",
        `Cannot identify GT resource from PIN_FUNC=${JSON.stringify(pinFunction)}; review family adapter`,
        [pin],
        "device",
      );
    } else if ((pin.kind === "gt_refclk") !== pinFunction.includes("REFCLK")) {
      add(
        "error",
        "GT_FUNCTION_MISMATCH",
        `Declared ${pin.kind}, device function ${pinFunction}`,
        [pin],
        "device",
      );
    } else if (
      pin.kind === "gt"
      && (pin.role === "tx" || pin.role === "rx")
      && !pinFunction.includes(pin.role.toUpperCase())
    ) {
      add(
        "error",
        "GT_TX_RX_MISMATCH",
        `Declared ${pin.role}, device function ${pinFunction}`,
        [pin],
        "device",
      );
    }
  }
  add(
    "info",
    "BALL_FOUND",
    `${pin.packagePin}: ${pinFunction || "function unknown"}; bank=${bank || "unknown"}`,
    [pin],
    "device",
  );
}

function validatePairs(
  pairs: ReadonlyMap<string, readonly PinCheckPin[]>,
  snapshot: DeviceSnapshot | undefined,
  add: AddFinding,
): void {
  for (const [key, group] of pairs) {
    if (
      group.length !== 2
      || new Set(group.map((pin) => pin.polarity)).size !== 2
      || !group.some((pin) => pin.polarity === "p")
      || !group.some((pin) => pin.polarity === "n")
    ) {
      add("error", "PAIR_SHAPE", `Pair ${key.replace("\0", " / ")} must contain exactly P and N`, group);
      continue;
    }
    const [left, right] = group as [PinCheckPin, PinCheckPin];
    if (
      left.kind !== right.kind
      || left.direction !== right.direction
      || left.role !== right.role
      || left.lane !== right.lane
      || left.iostandard !== right.iostandard
    ) {
      add("error", "PAIR_ATTRIBUTES", `Pair ${key.replace("\0", " / ")} has inconsistent attributes`, group);
    }
    if (snapshot) {
      let verified = true;
      for (const [one, other] of [[left, right], [right, left]] as const) {
        const peer = snapshot.pins[one.packagePin]?.properties.DIFF_PAIR_PIN ?? "";
        if (!peer) {
          verified = false;
        } else if (peer.toUpperCase() !== other.packagePin) {
          add(
            "error",
            "PAIR_DEVICE_MISMATCH",
            `${one.packagePin} device peer is ${peer}`,
            group,
            "device",
          );
        }
      }
      if (!verified) {
        add(
          "incomplete",
          "PAIR_DEVICE_UNKNOWN",
          "Device does not expose DIFF_PAIR_PIN for both balls; adapter review needed",
          group,
          "device",
        );
      }
    }
  }
}

function validateInterface(
  interfaceConfig: PinCheckInterfaceWithBinding,
  pins: readonly PinCheckPin[],
  profiles: Readonly<Record<string, PinCheckRuleProfile>>,
  snapshot: DeviceSnapshot | undefined,
  add: AddFinding,
): void {
  const name = interfaceConfig.name;
  const group = pins.filter((pin) => pin.interface === name);
  const type = interfaceConfig.type.toLowerCase();
  const profile = profiles[type];
  if (!profile) {
    add("error", "IF_UNSUPPORTED", `${name}: unsupported interface type ${type}`, group);
    return;
  }
  if (group.length === 0) add("error", "IF_EMPTY", `${name}: no pins`);
  for (const parameter of profile.parameters) {
    const value = interfaceConfig[parameter];
    if (value === undefined || value === null || value === "") {
      add("error", "IF_PARAMETER", `${name}: missing ${parameter}`, group);
    }
  }
  for (const parameter of [
    "line_rate_gbps",
    "refclk_mhz",
    "data_rate_mtps",
    "data_width",
    "lanes",
    "generation",
    "tx_lanes",
    "rx_lanes",
  ]) {
    if (interfaceConfig[parameter] === undefined) continue;
    const value = positiveNumber(interfaceConfig[parameter], `${name}.${parameter}`);
    if (
      ["data_width", "lanes", "generation", "tx_lanes", "rx_lanes"].includes(parameter)
      && !Number.isInteger(value)
    ) {
      throw new PinCheckInputError(
        "INVALID_INTERFACE_NUMBER",
        `${name}.${parameter} must be an integer`,
      );
    }
  }
  const roles = new Set(group.map((pin) => pin.role));
  for (const role of profile.required_roles ?? []) {
    if (!roles.has(role)) {
      add("error", "IF_ROLE", `${name}: missing role ${role}`, group);
    }
  }
  if (profile.serial) {
    validateSerialInterface(interfaceConfig, group, name, type, roles, add);
  }
  if (type === "ddr") {
    validateDdrInterface(interfaceConfig, group, name, roles, add);
  }
  for (const pin of group) {
    const bank = snapshot?.pins[pin.packagePin]?.properties.BANK || pin.bank;
    if (
      profile.allowed_banks?.length
      && !profile.allowed_banks.includes(bank)
    ) {
      add("error", "RULE_BANK", `${name}: bank ${bank} outside board rule`, [pin]);
    }
  }
  add(
    "incomplete",
    "IF_IMPLEMENTATION_REQUIRED",
    `${name}: PHY/hard-block, PLL, clock reach, lane mapping and IP pin rules require real implementation`,
    group,
  );
}

function validateSerialInterface(
  interfaceConfig: PinCheckInterfaceConfig,
  group: readonly PinCheckPin[],
  name: string,
  type: string,
  roles: ReadonlySet<string>,
  add: AddFinding,
): void {
  const serial = group.filter((pin) => pin.kind === "gt");
  const references = group.filter((pin) => pin.kind === "gt_refclk");
  if (serial.length === 0 || references.length === 0) {
    add("error", "GT_RESOURCES", `${name}: requires GT lanes and GT reference clock`, group);
  }
  for (const pin of serial) {
    if (
      (pin.role !== "tx" && pin.role !== "rx")
      || !/^\d+$/u.test(pin.lane)
    ) {
      add("error", "GT_LANE_ROLE", "GT pins require tx/rx role and nonnegative lane index", [pin]);
    } else if (pin.direction !== (pin.role === "tx" ? "output" : "input")) {
      add("error", "GT_DIRECTION", `${pin.role} has wrong direction`, [pin]);
    }
  }
  for (const role of ["tx", "rx"] as const) {
    const lanePins = serial.filter(
      (pin) => pin.role === role && pin.polarity === "p",
    );
    const lanes = lanePins
      .filter((pin) => /^\d+$/u.test(pin.lane))
      .map((pin) => Number(pin.lane));
    if (new Set(lanes).size !== lanes.length) {
      add("error", "GT_LANE_DUP", `${name}: duplicate ${role} lane`, lanePins);
    }
    if (
      lanes.length > 0
      && !sameNumberSet(new Set(lanes), new Set(lanes.map((_, index) => index)))
    ) {
      add("error", "GT_LANE_SEQUENCE", `${name}: ${role} lane indices must be contiguous from zero`, lanePins);
    }
    const configured = interfaceConfig[`${role}_lanes`] ?? interfaceConfig.lanes;
    if (configured !== undefined && lanes.length !== Number(configured)) {
      add(
        "error",
        "GT_LANE_COUNT",
        `${name}: ${role} has ${String(lanes.length)} lanes, expected ${String(configured)}`,
        group,
      );
    }
  }
  if (type === "pcie" && !roles.has("perst")) {
    add("error", "PCIE_RESET", `${name}: requires perst role`, group);
  }
  if (type.startsWith("jesd") && String(interfaceConfig.subclass) === "1" && !roles.has("sysref")) {
    add("error", "JESD_SYSREF", `${name}: subclass 1 requires SYSREF`, group);
  }
}

function validateDdrInterface(
  interfaceConfig: PinCheckInterfaceConfig,
  group: readonly PinCheckPin[],
  name: string,
  roles: ReadonlySet<string>,
  add: AddFinding,
): void {
  for (const role of ["dq", "dqs", "ck", "addr", "control"]) {
    if (!roles.has(role)) {
      add("error", "DDR_ROLE", `${name}: missing ${role}`, group);
    }
  }
  const dq = group.filter((pin) => pin.role === "dq");
  if (
    interfaceConfig.data_width !== undefined
    && dq.length !== Number(interfaceConfig.data_width)
  ) {
    add("error", "DDR_WIDTH", `${name}: DQ count does not match data_width`, dq);
  }
  for (const pin of group) {
    if (pin.kind !== "io") {
      add("error", "DDR_PIN_KIND", "DDR pins must be ordinary IO", [pin]);
    }
    if ((pin.role === "dqs" || pin.role === "ck") && !pin.pair) {
      add("error", "DDR_PAIR", "DDR DQS/CK require differential pair metadata", [pin]);
    }
  }
}

function sameNumberSet(left: ReadonlySet<number>, right: ReadonlySet<number>): boolean {
  return left.size === right.size && [...left].every((value) => right.has(value));
}

function positiveNumber(value: unknown, label: string): number {
  const converted = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(converted) || converted <= 0) {
    throw new PinCheckInputError(
      "INVALID_INTERFACE_NUMBER",
      `${label} must be a finite positive number`,
    );
  }
  return converted;
}
