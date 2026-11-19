/** JSON schema identifier of a block design summary. */
export const VIVADO_BLOCK_DESIGN_SCHEMA = "one-verilog.vivado-block-design";

/** Machine-readable reason a `.bd` text could not be summarized. */
export type VivadoBlockDesignDiagnosticCode =
  | "not-json"
  | "malformed"
  | "unsupported"
  | "limit";

export type VivadoBlockDesignDiagnosticSeverity = "error" | "warning" | "info";

/** One conservative parsing diagnostic. */
export interface VivadoBlockDesignDiagnostic {
  readonly code: VivadoBlockDesignDiagnosticCode;
  readonly severity: VivadoBlockDesignDiagnosticSeverity;
  readonly message: string;
}

/** How a block instance type relates to Vivado IP. */
export type VivadoBlockDesignInstanceKind = "ip" | "block-design" | "other";

/** One block instance recorded in the `.bd` JSON component map. */
export interface VivadoBlockDesignInstance {
  /** Instance name (the key in the `.bd` component map). */
  readonly name: string;
  /** Raw component type string as recorded, usually a VLNV. */
  readonly reference?: string;
  readonly vendor?: string;
  readonly library?: string;
  /** VLNV name segment; for IP instances this is the IP name. */
  readonly ipName?: string;
  readonly version?: string;
  readonly kind: VivadoBlockDesignInstanceKind;
}

/** One interface port recorded in the `.bd` JSON interface port list. */
export interface VivadoBlockDesignInterfacePort {
  readonly name: string;
  /** Raw interface type string as recorded, usually an interface VLNV. */
  readonly reference?: string;
}

/** Aggregate counters for previews. */
export interface VivadoBlockDesignCounts {
  readonly instances: number;
  readonly ips: number;
  readonly interfacePorts: number;
}

/**
 * Deterministic, read-only summary of a Vivado block design JSON file.
 *
 * Only the fields needed for a static overview are read. Connectivity,
 * addressing, generated wrappers, and elaboration are never inferred.
 */
export interface VivadoBlockDesignSummary {
  readonly schema: typeof VIVADO_BLOCK_DESIGN_SCHEMA;
  readonly schemaVersion: 1;
  /** Optional caller-supplied label used by diagnostics and Markdown. */
  readonly filePath?: string;
  readonly designName?: string;
  readonly device?: string;
  readonly targetLanguage?: string;
  /** Instances sorted by name. */
  readonly instances: readonly VivadoBlockDesignInstance[];
  /** Interface ports sorted by name. */
  readonly interfacePorts: readonly VivadoBlockDesignInterfacePort[];
  readonly counts: VivadoBlockDesignCounts;
  readonly diagnostics: readonly VivadoBlockDesignDiagnostic[];
  /** False when the text is not a supported `.bd` JSON document. */
  readonly valid: boolean;
  /** True when a configured safety limit stopped the summary early. */
  readonly truncated: boolean;
}

/** Options for `parseVivadoBlockDesign`. */
export interface VivadoBlockDesignOptions {
  /** Optional file label shown by `renderVivadoBlockDesignMarkdown` and diagnostics. */
  readonly filePath?: string;
  /** Character safety limit; defaults to 8 MiB. */
  readonly maxBytes?: number;
  /** Instance safety limit; defaults to 2,000. */
  readonly maxInstances?: number;
  /** Interface-port safety limit; defaults to 2,000. */
  readonly maxInterfacePorts?: number;
}

const DEFAULT_MAX_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_INSTANCES = 2_000;
const DEFAULT_MAX_INTERFACE_PORTS = 2_000;
const MAX_MARKDOWN_ENTRIES = 25;

interface ParsedVlnv {
  readonly vendor?: string;
  readonly library?: string;
  readonly name?: string;
  readonly version?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function positiveLimit(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(1, Math.trunc(value));
}

function stringProperty(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

function parseVlnv(reference: string): ParsedVlnv | undefined {
  const parts = reference.split(":");
  if (parts.length < 3 || parts.length > 4) return undefined;
  const [vendor, library, name, version] = parts.map((part) => part.trim());
  if (!vendor || !library || !name) return undefined;
  return {
    vendor,
    library,
    name,
    ...(version === undefined || version === "" ? {} : { version }),
  };
}

function classifyInstance(library: string | undefined): VivadoBlockDesignInstanceKind {
  if (library === undefined) return "other";
  const lower = library.toLowerCase();
  if (lower === "ip") return "ip";
  if (lower === "bd") return "block-design";
  return "other";
}

/**
 * Reject Tcl-shaped text conservatively instead of reporting a generic JSON
 * error. Some legacy block design artifacts are Tcl; one-verilog never executes
 * or interprets them.
 */
function looksLikeTcl(text: string): boolean {
  if (text.startsWith("{") || text.startsWith("[")) return false;
  return /^(?:#|create_bd_design\b|proc\s|set\s|source\s|foreach\s)/mu.test(text);
}

function failedSummary(
  diagnostics: readonly VivadoBlockDesignDiagnostic[],
  filePath: string | undefined,
  truncated = false,
): VivadoBlockDesignSummary {
  return {
    schema: VIVADO_BLOCK_DESIGN_SCHEMA,
    schemaVersion: 1,
    ...(filePath === undefined ? {} : { filePath }),
    instances: [],
    interfacePorts: [],
    counts: { instances: 0, ips: 0, interfacePorts: 0 },
    diagnostics,
    valid: false,
    truncated,
  };
}

/**
 * Parse the text of a Vivado `.bd` JSON file into a static summary.
 *
 * The parser is deliberately narrow and tolerant: missing or unknown keys are
 * ignored, malformed sections are skipped with a diagnostic instead of throwing,
 * and no block design semantics beyond names, component types, and interface port
 * names are inferred. Input that is not JSON (including Tcl) is rejected, so this
 * module never treats a block design as executable Tcl.
 */
export function parseVivadoBlockDesign(
  text: string,
  options: VivadoBlockDesignOptions = {},
): VivadoBlockDesignSummary {
  const filePath = options.filePath === undefined
    ? undefined
    : (options.filePath.trim() === "" ? undefined : options.filePath);
  const maxBytes = positiveLimit(options.maxBytes, DEFAULT_MAX_BYTES);
  const maxInstances = positiveLimit(options.maxInstances, DEFAULT_MAX_INSTANCES);
  const maxInterfacePorts = positiveLimit(options.maxInterfacePorts, DEFAULT_MAX_INTERFACE_PORTS);
  const diagnostics: VivadoBlockDesignDiagnostic[] = [];

  if (text.length > maxBytes) {
    diagnostics.push({
      code: "limit",
      severity: "error",
      message: `Block design text is larger than the ${String(maxBytes)} character safety limit and was not parsed.`,
    });
    return failedSummary(diagnostics, filePath);
  }
  const trimmed = text.trim();
  if (trimmed === "") {
    diagnostics.push({
      code: "not-json",
      severity: "error",
      message: "Block design file is empty.",
    });
    return failedSummary(diagnostics, filePath);
  }
  if (looksLikeTcl(trimmed)) {
    diagnostics.push({
      code: "unsupported",
      severity: "error",
      message: "Tcl-based block design text is not parsed or executed; only .bd JSON documents are summarized.",
    });
    return failedSummary(diagnostics, filePath);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    diagnostics.push({
      code: "not-json",
      severity: "error",
      message: `Block design file is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    });
    return failedSummary(diagnostics, filePath);
  }
  if (!isRecord(parsed)) {
    diagnostics.push({
      code: "malformed",
      severity: "error",
      message: "Block design JSON root must be an object.",
    });
    return failedSummary(diagnostics, filePath);
  }
  const design = parsed.design;
  if (!isRecord(design)) {
    diagnostics.push({
      code: "malformed",
      severity: "error",
      message: "Block design JSON has no \"design\" object; this file is not a supported block design.",
    });
    return failedSummary(diagnostics, filePath);
  }

  let designInfo: Record<string, unknown> | undefined;
  const rawDesignInfo = design.design_info;
  if (isRecord(rawDesignInfo)) {
    designInfo = rawDesignInfo;
  } else if (rawDesignInfo !== undefined) {
    diagnostics.push({
      code: "malformed",
      severity: "warning",
      message: "Ignoring the block design \"design_info\" value because it is not an object.",
    });
  }
  const designName = designInfo === undefined ? undefined : stringProperty(designInfo, "name");
  const device = designInfo === undefined ? undefined : stringProperty(designInfo, "device");
  const targetLanguage = designInfo === undefined
    ? undefined
    : stringProperty(designInfo, "target_language");

  const instances: VivadoBlockDesignInstance[] = [];
  let truncated = false;
  const rawComponents = design.components;
  if (rawComponents !== undefined) {
    if (!isRecord(rawComponents)) {
      diagnostics.push({
        code: "malformed",
        severity: "warning",
        message: "Ignoring the block design \"components\" value because it is not an object.",
      });
    } else {
      for (const [name, value] of Object.entries(rawComponents)) {
        if (instances.length >= maxInstances) {
          truncated = true;
          diagnostics.push({
            code: "limit",
            severity: "warning",
            message: `Block instance summary stopped at the ${String(maxInstances)} instance safety limit.`,
          });
          break;
        }
        if (name.trim() === "") {
          diagnostics.push({
            code: "malformed",
            severity: "warning",
            message: "Ignoring a block instance with an empty name.",
          });
          continue;
        }
        if (!isRecord(value)) {
          diagnostics.push({
            code: "malformed",
            severity: "warning",
            message: `Ignoring block instance "${name}" because its value is not an object.`,
          });
          continue;
        }
        const rawType = value.type;
        let reference: string | undefined;
        if (typeof rawType === "string" && rawType.trim() !== "") {
          reference = rawType.trim();
        } else if (rawType !== undefined) {
          diagnostics.push({
            code: "malformed",
            severity: "warning",
            message: `Block instance "${name}" has a non-string type; its reference is unknown.`,
          });
        }
        const vlnv = reference === undefined ? undefined : parseVlnv(reference);
        const kind = classifyInstance(vlnv?.library);
        instances.push({
          name,
          ...(reference === undefined ? {} : { reference }),
          ...(vlnv?.vendor === undefined ? {} : { vendor: vlnv.vendor }),
          ...(vlnv?.library === undefined ? {} : { library: vlnv.library }),
          ...(vlnv?.name === undefined ? {} : { ipName: vlnv.name }),
          ...(vlnv?.version === undefined ? {} : { version: vlnv.version }),
          kind,
        });
      }
    }
  }
  instances.sort((left, right) =>
    left.name < right.name ? -1 : left.name > right.name ? 1 : 0);

  const interfacePorts: VivadoBlockDesignInterfacePort[] = [];
  const rawInterfacePorts = design.interface_ports;
  if (rawInterfacePorts !== undefined) {
    if (!Array.isArray(rawInterfacePorts)) {
      diagnostics.push({
        code: "unsupported",
        severity: "warning",
        message: "Ignoring the block design \"interface_ports\" value because it is not an array; no interface ports are summarized.",
      });
    } else {
      for (const item of rawInterfacePorts) {
        if (interfacePorts.length >= maxInterfacePorts) {
          truncated = true;
          diagnostics.push({
            code: "limit",
            severity: "warning",
            message: `Interface port summary stopped at the ${String(maxInterfacePorts)} port safety limit.`,
          });
          break;
        }
        if (!isRecord(item)) {
          diagnostics.push({
            code: "malformed",
            severity: "warning",
            message: "Ignoring an interface port entry that is not an object.",
          });
          continue;
        }
        const name = stringProperty(item, "name");
        if (name === undefined) {
          diagnostics.push({
            code: "malformed",
            severity: "warning",
            message: "Ignoring an interface port without a string name.",
          });
          continue;
        }
        const reference = stringProperty(item, "type");
        interfacePorts.push({
          name,
          ...(reference === undefined ? {} : { reference }),
        });
      }
    }
  }
  interfacePorts.sort((left, right) =>
    left.name < right.name ? -1 : left.name > right.name ? 1 : 0);

  return {
    schema: VIVADO_BLOCK_DESIGN_SCHEMA,
    schemaVersion: 1,
    ...(filePath === undefined ? {} : { filePath }),
    ...(designName === undefined ? {} : { designName }),
    ...(device === undefined ? {} : { device }),
    ...(targetLanguage === undefined ? {} : { targetLanguage }),
    instances,
    interfacePorts,
    counts: {
      instances: instances.length,
      ips: instances.filter((instance) => instance.kind === "ip").length,
      interfacePorts: interfacePorts.length,
    },
    diagnostics,
    valid: true,
    truncated,
  };
}

function sanitizeHeading(value: string): string {
  return value.replace(/[\r\n]+/gu, " ").trim();
}

function inlineCode(value: string): string {
  const text = value.replace(/[\r\n]+/gu, " ");
  if (!text.includes("`")) return `\`${text}\``;
  return `\`\` ${text} \`\``;
}

function listing<T>(values: readonly T[]): { readonly shown: readonly T[]; readonly hidden: number } {
  return values.length <= MAX_MARKDOWN_ENTRIES
    ? { shown: values, hidden: 0 }
    : { shown: values.slice(0, MAX_MARKDOWN_ENTRIES), hidden: values.length - MAX_MARKDOWN_ENTRIES };
}

/**
 * Render a short Markdown summary for a parsed block design.
 *
 * The text is intentionally a static inventory: it never claims connectivity,
 * addressing, generated wrappers, or elaboration. An unparsed design renders its
 * diagnostics and a clear "not parsed" status instead.
 */
export function renderVivadoBlockDesignMarkdown(summary: VivadoBlockDesignSummary): string {
  const heading = summary.designName === undefined
    ? "Block Design"
    : `Block Design: ${summary.designName}`;
  const lines: string[] = [`# ${sanitizeHeading(heading)}`, ""];
  if (summary.filePath !== undefined) {
    lines.push(`- File: ${inlineCode(summary.filePath)}`);
  }
  lines.push(`- Status: ${summary.valid ? "parsed as a static .bd JSON summary" : "not parsed"}`);
  if (summary.designName !== undefined) {
    lines.push(`- Design: ${inlineCode(summary.designName)}`);
  }
  if (summary.device !== undefined) {
    lines.push(`- Device: ${inlineCode(summary.device)}`);
  }
  if (summary.targetLanguage !== undefined) {
    lines.push(`- Target language: ${inlineCode(summary.targetLanguage)}`);
  }
  if (summary.valid) {
    lines.push(`- Block instances: ${String(summary.counts.instances)} (IP: ${String(summary.counts.ips)})`);
    lines.push(`- Interface ports: ${String(summary.counts.interfacePorts)}`);
  }
  if (summary.truncated) {
    lines.push("- Truncated: a configured safety limit was reached; only the first entries are listed.");
  }

  const ipInstances = summary.instances.filter((instance) => instance.kind === "ip");
  if (ipInstances.length > 0) {
    lines.push("", "## IP instances", "");
    const { shown, hidden } = listing(ipInstances);
    for (const instance of shown) {
      lines.push(instance.reference === undefined
        ? `- ${inlineCode(instance.name)} -> unknown reference`
        : `- ${inlineCode(instance.name)} -> ${inlineCode(instance.reference)}`);
    }
    if (hidden > 0) lines.push(`- ...and ${String(hidden)} more`);
  }

  const otherInstances = summary.instances.filter((instance) => instance.kind !== "ip");
  if (otherInstances.length > 0) {
    lines.push("", "## Other instances", "");
    const { shown, hidden } = listing(otherInstances);
    for (const instance of shown) {
      const label = instance.kind === "block-design" ? "nested block design" : "unclassified reference";
      lines.push(instance.reference === undefined
        ? `- ${inlineCode(instance.name)} -> ${label}, reference unknown`
        : `- ${inlineCode(instance.name)} -> ${inlineCode(instance.reference)} (${label})`);
    }
    if (hidden > 0) lines.push(`- ...and ${String(hidden)} more`);
  }

  if (summary.interfacePorts.length > 0) {
    lines.push("", "## Interface ports", "");
    const { shown, hidden } = listing(summary.interfacePorts);
    for (const port of shown) {
      lines.push(port.reference === undefined
        ? `- ${inlineCode(port.name)}`
        : `- ${inlineCode(port.name)} -> ${inlineCode(port.reference)}`);
    }
    if (hidden > 0) lines.push(`- ...and ${String(hidden)} more`);
  }

  if (summary.diagnostics.length > 0) {
    lines.push("", "## Diagnostics", "");
    for (const diagnostic of summary.diagnostics) {
      lines.push(`- ${diagnostic.severity} (${diagnostic.code}): ${sanitizeHeading(diagnostic.message)}`);
    }
  }

  lines.push(
    "",
    "> Static JSON summary only. Connectivity, addressing, generated wrappers, and elaboration are not inferred; the block design is never modified or executed.",
  );
  return `${lines.join("\n")}\n`;
}
