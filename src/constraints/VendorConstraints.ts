import { tclQuote } from "./converter";

/*
 * Pure vendor constraint generation for five FPGA toolchains.
 *
 * The input model is vendor neutral. Output is deterministic: input port order
 * is preserved, metadata is sanitized to one line, and repeated runs produce
 * byte-identical text. This module never imports VS Code or the filesystem.
 *
 * | Vendor    | `format`  | Physical constraint subset | Timing |
 * |-----------|-----------|----------------------------|--------|
 * | `xilinx`  | `xdc`     | `set_property PACKAGE_PIN` and `IOSTANDARD` with `[get_ports {...}]` | `create_clock` in the XDC |
 * | `altera`  | `qsf+sdc` | QSF `set_location_assignment PIN_... -to ...` and `set_instance_assignment -name IO_STANDARD ... -to ...` | SDC `create_clock` section |
 * | `anlogic` | `adc+sdc` | ADC `set_pin_assignment {port} { LOCATION = ...; IOSTANDARD = ...; }` | SDC `create_clock` section |
 * | `pango`   | `pdc+sdc` | PDC `set_pin_assignment {port} { LOCATION = ...; IOSTANDARD = ...; }` | SDC `create_clock` section |
 * | `microchip` | `pdc+sdc` | PDC `set_io <port> -pinname <pin> -iostd <standard>` | SDC `create_clock` section |
 *
 * Combined physical/timing formats are preview bundles. Their sections are
 * delimited by BEGIN/END comments and must be copied into the vendor's
 * separate physical (`.qsf`, `.adc`, `.pdc`) and timing (`.sdc`) files.
 *
 * Deliberate limitations (this is not a vendor timing/DRC validator; it has not
 * been validated by running the vendor tools):
 * - One pin per port. Differential pairs, `-dict` groups, I/O delays, generated
 *   clocks, virtual clocks, and board pin planning are out of scope.
 * - Bus members must be supplied as individual ports (for example `data[0]`);
 *   whole-bus expansion is not inferred.
 * - Clock constraints are emitted only for ports whose direction is `input`.
 *   Clocks on `output`/`inout`/unknown directions are reported and omitted.
 * - Anlogic ADC and Pango PDC emit only the documented `set_pin_assignment`
 *   LOCATION/IOSTANDARD subset. Microchip PDC emits only the documented
 *   `set_io -pinname -iostd` subset.
 * - A port with only one of pin/iostandard still emits that assignment; the
 *   missing attribute is reported as a warning.
 * - Missing or invalid metadata is reported as a diagnostic; unsupported
 *   characters are never guessed into a vendor command.
 */

export type VendorConstraintVendor =
  | "xilinx"
  | "altera"
  | "anlogic"
  | "pango"
  | "microchip";

export type VendorPortDirection = "input" | "output" | "inout";

export interface VendorClockConstraint {
  /** Logical clock name used by the timing constraint. */
  readonly name: string;
  /** Clock period in nanoseconds. Must be finite and positive. */
  readonly periodNs: number;
}

export interface VendorConstraintPort {
  readonly name: string;
  readonly direction: VendorPortDirection;
  readonly pin?: string;
  readonly iostandard?: string;
  readonly clock?: VendorClockConstraint;
}

export interface VendorConstraintInput {
  readonly vendor: VendorConstraintVendor;
  readonly ports: readonly VendorConstraintPort[];
  readonly design?: string;
  readonly top?: string;
}

export type VendorConstraintFormat =
  | "xdc"
  | "qsf+sdc"
  | "adc+sdc"
  | "pdc+sdc"
  | "unknown";

export type VendorConstraintDiagnosticCode =
  | "unsupported-vendor"
  | "invalid-input"
  | "invalid-port"
  | "duplicate-port"
  | "missing-pin"
  | "invalid-pin"
  | "missing-iostandard"
  | "invalid-iostandard"
  | "unsupported-direction"
  | "unsupported-clock"
  | "invalid-clock-name"
  | "invalid-clock-period"
  | "duplicate-pin";

export type VendorConstraintDiagnosticSeverity = "error" | "warning";

export type VendorConstraintDiagnosticField =
  | "name"
  | "direction"
  | "pin"
  | "iostandard"
  | "clock";

export interface VendorConstraintDiagnostic {
  readonly code: VendorConstraintDiagnosticCode;
  readonly severity: VendorConstraintDiagnosticSeverity;
  readonly message: string;
  /** Trimmed source port name when one was available. */
  readonly port?: string;
  /** Zero-based index of the port in the input model. */
  readonly portIndex?: number;
  /** Input property that produced the diagnostic. */
  readonly field?: VendorConstraintDiagnosticField;
}

export interface VendorConstraintResult {
  readonly text: string;
  readonly format: VendorConstraintFormat;
  readonly diagnostics: readonly VendorConstraintDiagnostic[];
}

type LineComment = "#" | "//";

interface ResolvedClock {
  readonly name: string;
  readonly periodNs: number;
}

interface ResolvedPort {
  readonly index: number;
  readonly name: string;
  readonly direction: string;
  readonly pin?: string;
  readonly iostandard?: string;
  readonly clock?: ResolvedClock;
}

const VENDORS: ReadonlySet<string> = new Set([
  "xilinx",
  "altera",
  "anlogic",
  "pango",
  "microchip",
]);

const FORMAT_BY_VENDOR: Readonly<Record<VendorConstraintVendor, VendorConstraintFormat>> = {
  xilinx: "xdc",
  altera: "qsf+sdc",
  anlogic: "adc+sdc",
  pango: "pdc+sdc",
  microchip: "pdc+sdc",
};

const PORT_DIRECTIONS: ReadonlySet<string> = new Set([
  "input",
  "output",
  "inout",
]);

const CONTROL_CHARACTER = /[\u0000-\u001f\u007f\u2028\u2029]/u;
const PIN_PATTERN = /^[A-Za-z0-9_.-]+$/u;

/**
 * Anlogic/Pango dictionaries are emitted with unquoted values, so their subset
 * accepts only identifiers and simple electrical standards.
 */
const SIMPLE_IOSTANDARD_PATTERN = /^[A-Za-z0-9_.+-]+$/u;
/**
 * XDC, QSF, and Microchip PDC accept a quoted value. Spaces are allowed and
 * become double-quoted words in the generated command.
 */
const QUOTABLE_IOSTANDARD_PATTERN = /^[A-Za-z0-9_.+\- ]+$/u;

const IOSTANDARD_PATTERN: Readonly<Record<VendorConstraintVendor, RegExp>> = {
  xilinx: QUOTABLE_IOSTANDARD_PATTERN,
  altera: QUOTABLE_IOSTANDARD_PATTERN,
  anlogic: SIMPLE_IOSTANDARD_PATTERN,
  pango: SIMPLE_IOSTANDARD_PATTERN,
  microchip: QUOTABLE_IOSTANDARD_PATTERN,
};

const TCL_SAFE_WORD = /^[A-Za-z0-9_./:+-]+$/u;
const TCL_BRACE_UNSAFE = /[\\{}\r\n]/u;
const QSF_SAFE_WORD = /^[A-Za-z0-9_.\[\]:/+-]+$/u;

function isVendor(value: unknown): value is VendorConstraintVendor {
  return typeof value === "string" && VENDORS.has(value);
}

function optionalText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  return text.length === 0 ? undefined : text;
}

function metadataText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value
    .replace(/[\r\n\u0000-\u001f\u007f\u2028\u2029]+/gu, " ")
    .trim();
  return text.length === 0 ? undefined : text;
}

function canonicalPin(pin: string): string {
  return pin.replace(/^PIN_/iu, "").toUpperCase();
}

function formatNanoseconds(periodNs: number): string {
  if (Number.isInteger(periodNs)) return `${String(periodNs)}.000`;
  const fixed = periodNs.toFixed(9).replace(/0+$/u, "").replace(/\.$/u, "");
  return fixed === "0" ? String(periodNs) : fixed;
}

function tclBareWord(value: string): string {
  return TCL_SAFE_WORD.test(value) ? value : tclQuote(value);
}

/** Tcl brace word, falling back to an escaped double-quoted word. */
function tclBracedWord(value: string): string {
  return value !== "" && !TCL_BRACE_UNSAFE.test(value)
    ? `{${value}}`
    : tclQuote(value);
}

function quotedWord(value: string): string {
  const escaped = value
    .replaceAll("\\", "\\\\")
    .replaceAll("\"", "\\\"");
  return `"${escaped}"`;
}

function qsfWord(value: string): string {
  return QSF_SAFE_WORD.test(value) ? value : quotedWord(value);
}

function qsfPin(pin: string): string {
  return `PIN_${canonicalPin(pin)}`;
}

function pdcWord(value: string): string {
  return QSF_SAFE_WORD.test(value) ? value : quotedWord(value);
}

function tclGetPorts(portName: string): string {
  return `[get_ports ${tclBracedWord(portName)}]`;
}

function createClockLine(clock: ResolvedClock, portName: string): string {
  return `create_clock -name ${tclBareWord(clock.name)} -period ${formatNanoseconds(clock.periodNs)} ${tclGetPorts(portName)}`;
}

function pushDiagnostic(
  diagnostics: VendorConstraintDiagnostic[],
  diagnostic: VendorConstraintDiagnostic,
): void {
  diagnostics.push(diagnostic);
}

function resolvePorts(
  input: VendorConstraintInput,
  vendor: VendorConstraintVendor,
  diagnostics: VendorConstraintDiagnostic[],
): readonly ResolvedPort[] {
  if (!Array.isArray(input.ports)) {
    pushDiagnostic(diagnostics, {
      code: "invalid-input",
      severity: "warning",
      message: "The ports field is not an array; no port constraints were generated.",
    });
    return [];
  }

  const resolved: ResolvedPort[] = [];
  const portIndexes = new Map<string, number>();
  const pinOwners = new Map<string, { readonly port: string; readonly index: number }>();

  input.ports.forEach((rawPort: VendorConstraintPort, index: number) => {
    const port = rawPort as Partial<VendorConstraintPort> | null | undefined;
    const name = optionalText(port?.name);
    if (name === undefined || CONTROL_CHARACTER.test(name)) {
      pushDiagnostic(diagnostics, {
        code: "invalid-port",
        severity: "error",
        message: `Port at index ${String(index)} has no usable name; ignored.`,
        portIndex: index,
        field: "name",
      });
      return;
    }

    const firstIndex = portIndexes.get(name);
    if (firstIndex !== undefined) {
      pushDiagnostic(diagnostics, {
        code: "duplicate-port",
        severity: "error",
        message: `Port ${JSON.stringify(name)} (index ${String(index)}) duplicates index ${String(firstIndex)}; duplicate ignored.`,
        port: name,
        portIndex: index,
        field: "name",
      });
      return;
    }
    portIndexes.set(name, index);

    const rawDirection = typeof port?.direction === "string"
      ? port.direction.trim().toLowerCase()
      : "";
    const direction = rawDirection.length === 0 ? "unknown" : rawDirection;
    if (!PORT_DIRECTIONS.has(direction)) {
      pushDiagnostic(diagnostics, {
        code: "unsupported-direction",
        severity: "warning",
        message: `Port ${JSON.stringify(name)} (index ${String(index)}) has unsupported direction ${JSON.stringify(rawDirection)}; physical constraints are still generated.`,
        port: name,
        portIndex: index,
        field: "direction",
      });
    }

    const pin = optionalText(port?.pin);
    let resolvedPin: string | undefined;
    if (pin === undefined) {
      pushDiagnostic(diagnostics, {
        code: "missing-pin",
        severity: "warning",
        message: `Port ${JSON.stringify(name)} (index ${String(index)}) has no pin; physical pin assignment omitted.`,
        port: name,
        portIndex: index,
        field: "pin",
      });
    } else if (!PIN_PATTERN.test(pin)) {
      pushDiagnostic(diagnostics, {
        code: "invalid-pin",
        severity: "error",
        message: `Port ${JSON.stringify(name)} (index ${String(index)}) pin ${JSON.stringify(pin)} contains unsupported characters; pin assignment omitted.`,
        port: name,
        portIndex: index,
        field: "pin",
      });
    } else {
      resolvedPin = pin;
    }

    const iostandard = optionalText(port?.iostandard);
    let resolvedIostandard: string | undefined;
    if (iostandard === undefined) {
      pushDiagnostic(diagnostics, {
        code: "missing-iostandard",
        severity: "warning",
        message: `Port ${JSON.stringify(name)} (index ${String(index)}) has no iostandard; IOSTANDARD assignment omitted.`,
        port: name,
        portIndex: index,
        field: "iostandard",
      });
    } else if (!IOSTANDARD_PATTERN[vendor].test(iostandard)) {
      pushDiagnostic(diagnostics, {
        code: "invalid-iostandard",
        severity: "error",
        message: `Port ${JSON.stringify(name)} (index ${String(index)}) iostandard ${JSON.stringify(iostandard)} is outside the supported subset for ${vendor}; IOSTANDARD assignment omitted.`,
        port: name,
        portIndex: index,
        field: "iostandard",
      });
    } else {
      resolvedIostandard = iostandard;
    }

    let resolvedClock: ResolvedClock | undefined;
    const rawClock = port?.clock;
    if (rawClock !== undefined && rawClock !== null) {
      if (direction !== "input") {
        pushDiagnostic(diagnostics, {
          code: "unsupported-clock",
          severity: "warning",
          message: `Port ${JSON.stringify(name)} (index ${String(index)}) declares a clock but direction is ${JSON.stringify(direction)}; create_clock omitted.`,
          port: name,
          portIndex: index,
          field: "clock",
        });
      } else if (
        typeof rawClock.periodNs !== "number"
        || !Number.isFinite(rawClock.periodNs)
        || rawClock.periodNs <= 0
      ) {
        pushDiagnostic(diagnostics, {
          code: "invalid-clock-period",
          severity: "error",
          message: `Port ${JSON.stringify(name)} (index ${String(index)}) clock period must be a positive finite number of nanoseconds; create_clock omitted.`,
          port: name,
          portIndex: index,
          field: "clock",
        });
      } else {
        const rawClockName = optionalText(rawClock.name);
        if (rawClockName === undefined) {
          pushDiagnostic(diagnostics, {
            code: "invalid-clock-name",
            severity: "warning",
            message: `Port ${JSON.stringify(name)} (index ${String(index)}) clock name is empty; using the port name.`,
            port: name,
            portIndex: index,
            field: "clock",
          });
          resolvedClock = { name, periodNs: rawClock.periodNs };
        } else if (CONTROL_CHARACTER.test(rawClockName)) {
          pushDiagnostic(diagnostics, {
            code: "invalid-clock-name",
            severity: "error",
            message: `Port ${JSON.stringify(name)} (index ${String(index)}) clock name contains control characters; create_clock omitted.`,
            port: name,
            portIndex: index,
            field: "clock",
          });
        } else {
          resolvedClock = { name: rawClockName, periodNs: rawClock.periodNs };
        }
      }
    }

    if (resolvedPin !== undefined) {
      const canonical = canonicalPin(resolvedPin);
      const owner = pinOwners.get(canonical);
      if (owner !== undefined) {
        pushDiagnostic(diagnostics, {
          code: "duplicate-pin",
          severity: "error",
          message: `Port ${JSON.stringify(name)} (index ${String(index)}) reuses pin ${JSON.stringify(resolvedPin)} from port ${JSON.stringify(owner.port)} (index ${String(owner.index)}); pin assignment omitted.`,
          port: name,
          portIndex: index,
          field: "pin",
        });
        resolvedPin = undefined;
      } else {
        pinOwners.set(canonical, { port: name, index });
      }
    }

    resolved.push({
      index,
      name,
      direction,
      pin: resolvedPin,
      iostandard: resolvedIostandard,
      clock: resolvedClock,
    });
  });

  return resolved;
}

function joinBlocks(blocks: readonly (readonly string[])[]): string {
  return `${blocks
    .filter((block) => block.length > 0)
    .map((block) => block.join("\n"))
    .join("\n\n")}\n`;
}

function sectionBlock(
  comment: LineComment,
  title: string,
  lines: readonly string[],
): readonly string[] {
  return [
    `${comment} --- BEGIN ${title} ---`,
    ...lines,
    `${comment} --- END ${title} ---`,
  ];
}

function headerBlock(
  input: VendorConstraintInput,
  comment: LineComment,
  title: string,
  format: VendorConstraintFormat,
  limits: string,
  note?: string,
): readonly string[] {
  const lines = [
    `${comment} one-verilog ${title} constraint preview; not validated with vendor tools.`,
    `${comment} Format: ${format}.`,
  ];
  if (note !== undefined) lines.push(`${comment} ${note}`);
  const design = metadataText(input.design);
  if (design !== undefined) lines.push(`${comment} Design: ${design}`);
  const top = metadataText(input.top);
  if (top !== undefined) lines.push(`${comment} Top: ${top}`);
  lines.push(`${comment} Supported subset: ${limits}`);
  lines.push(`${comment} Emission order follows input port order; omitted constraints are reported as diagnostics.`);
  return lines;
}

function xdcPortLines(port: ResolvedPort): readonly string[] {
  const target = tclGetPorts(port.name);
  const lines: string[] = [];
  if (port.pin !== undefined) {
    lines.push(`set_property PACKAGE_PIN ${tclBareWord(port.pin)} ${target}`);
  }
  if (port.iostandard !== undefined) {
    lines.push(`set_property IOSTANDARD ${tclBareWord(port.iostandard)} ${target}`);
  }
  if (port.clock !== undefined) lines.push(createClockLine(port.clock, port.name));
  return lines;
}

function alteraPhysicalLines(port: ResolvedPort): readonly string[] {
  const target = `-to ${qsfWord(port.name)}`;
  const lines: string[] = [];
  if (port.pin !== undefined) {
    lines.push(`set_location_assignment ${qsfPin(port.pin)} ${target}`);
  }
  if (port.iostandard !== undefined) {
    lines.push(`set_instance_assignment -name IO_STANDARD ${qsfWord(port.iostandard)} ${target}`);
  }
  return lines;
}

function adcPortLines(port: ResolvedPort): readonly string[] {
  const properties: string[] = [];
  if (port.pin !== undefined) properties.push(`LOCATION = ${port.pin};`);
  if (port.iostandard !== undefined) {
    properties.push(`IOSTANDARD = ${port.iostandard};`);
  }
  if (properties.length === 0) return [];
  return [`set_pin_assignment ${tclBracedWord(port.name)} { ${properties.join(" ")} }`];
}

function pdcPortLines(port: ResolvedPort): readonly string[] {
  const parts = [`set_io ${pdcWord(port.name)}`];
  if (port.pin !== undefined) parts.push(`-pinname ${pdcWord(port.pin)}`);
  if (port.iostandard !== undefined) parts.push(`-iostd ${pdcWord(port.iostandard)}`);
  if (parts.length === 1) return [];
  return [parts.join(" ")];
}

function clockLines(port: ResolvedPort): readonly string[] {
  return port.clock === undefined
    ? []
    : [createClockLine(port.clock, port.name)];
}

function buildXdc(
  input: VendorConstraintInput,
  ports: readonly ResolvedPort[],
): string {
  const header = headerBlock(
    input,
    "#",
    "Xilinx XDC",
    "xdc",
    "PACKAGE_PIN and IOSTANDARD via set_property, plus create_clock on input ports.",
    "Bus members are emitted exactly as supplied (for example data[0]); whole-bus wildcards are not expanded.",
  );
  return joinBlocks([header, ports.flatMap(xdcPortLines)]);
}

function buildAltera(
  input: VendorConstraintInput,
  ports: readonly ResolvedPort[],
): string {
  const header = headerBlock(
    input,
    "#",
    "Altera/Quartus",
    "qsf+sdc",
    "QSF set_location_assignment and set_instance_assignment -name IO_STANDARD, plus SDC create_clock.",
    "Combined preview: copy the QSF section to a .qsf file and the SDC section to a .sdc file.",
  );
  return joinBlocks([
    header,
    sectionBlock("#", "QSF", ports.flatMap(alteraPhysicalLines)),
    sectionBlock("#", "SDC", ports.flatMap(clockLines)),
  ]);
}

function buildAnlogic(
  input: VendorConstraintInput,
  ports: readonly ResolvedPort[],
): string {
  const header = headerBlock(
    input,
    "//",
    "Anlogic Tang Dynasty ADC",
    "adc+sdc",
    "ADC set_pin_assignment with LOCATION/IOSTANDARD, plus SDC create_clock.",
    "Combined preview: copy the ADC section to a .adc file and the SDC section to a .sdc file.",
  );
  return joinBlocks([
    header,
    sectionBlock("//", "ADC", ports.flatMap(adcPortLines)),
    sectionBlock("#", "SDC", ports.flatMap(clockLines)),
  ]);
}

function buildPango(
  input: VendorConstraintInput,
  ports: readonly ResolvedPort[],
): string {
  const header = headerBlock(
    input,
    "#",
    "Pango Design Suite PDC",
    "pdc+sdc",
    "PDC set_pin_assignment with LOCATION/IOSTANDARD, plus SDC create_clock.",
    "Combined preview: copy the PDC section to a .pdc file and the SDC section to a .sdc file.",
  );
  return joinBlocks([
    header,
    sectionBlock("#", "PDC", ports.flatMap(adcPortLines)),
    sectionBlock("#", "SDC", ports.flatMap(clockLines)),
  ]);
}

function buildMicrochip(
  input: VendorConstraintInput,
  ports: readonly ResolvedPort[],
): string {
  const header = headerBlock(
    input,
    "#",
    "Microchip/Microsemi Libero PDC",
    "pdc+sdc",
    "PDC set_io -pinname/-iostd, plus SDC create_clock.",
    "Combined preview: copy the PDC section to a .pdc file and the SDC section to a .sdc file.",
  );
  return joinBlocks([
    header,
    sectionBlock("#", "PDC", ports.flatMap(pdcPortLines)),
    sectionBlock("#", "SDC", ports.flatMap(clockLines)),
  ]);
}

/**
 * Generates deterministic vendor constraint text and source diagnostics.
 *
 * Diagnostics follow input port order, with duplicate pin detection last.
 * Unsupported vendors return empty text with format `"unknown"`.
 */
export function generateVendorConstraints(
  input: VendorConstraintInput,
): VendorConstraintResult {
  const diagnostics: VendorConstraintDiagnostic[] = [];
  const candidate = input as VendorConstraintInput | null | undefined;
  const vendor = candidate?.vendor;
  if (candidate === null || candidate === undefined || !isVendor(vendor)) {
    pushDiagnostic(diagnostics, {
      code: "unsupported-vendor",
      severity: "error",
      message: `Unsupported vendor ${JSON.stringify(vendor)}; no constraints generated.`,
    });
    return { text: "", format: "unknown", diagnostics };
  }

  const ports = resolvePorts(candidate, vendor, diagnostics);
  const text = (() => {
    switch (vendor) {
      case "xilinx":
        return buildXdc(candidate, ports);
      case "altera":
        return buildAltera(candidate, ports);
      case "anlogic":
        return buildAnlogic(candidate, ports);
      case "pango":
        return buildPango(candidate, ports);
      case "microchip":
        return buildMicrochip(candidate, ports);
    }
  })();

  return { text, format: FORMAT_BY_VENDOR[vendor], diagnostics };
}
