import type {
  ConstraintConflict,
  ConstraintConversionItem,
  ConstraintConversionOptions,
  ConstraintConversionResult,
  ConstraintConversionStatus,
  UcfAttribute,
  UcfDocument,
  UcfParseIssue,
  UcfTimespecStatement,
  UcfToken,
} from "./types";
import {
  createConstraintTopPortMap,
  isWholeScalarTarget,
  isWholeVectorTarget,
  resolveConstraintNetTarget,
  type ConstraintNetTarget,
} from "./portShape";
import {
  createPeriodClockTiming,
  periodRelativeDelayNs,
  type PeriodClockTiming,
} from "./timing";

/**
 * Deterministic subset of AMD UG911 "UCF to XDC Mapping" plus the primary
 * PERIOD examples in UG911/UG903. Unsupported migration forms are reported for
 * manual review instead of being guessed.
 */
interface TnmAlias {
  readonly name: string;
  readonly net: string;
  readonly statementIndex: number;
  readonly target?: ConstraintNetTarget;
}

interface ParsedPeriod extends PeriodClockTiming {
  readonly name: string;
  readonly alias: string;
}

interface ParsedTimingMeasurement {
  readonly nanoseconds: number;
  readonly nextIndex: number;
}

interface PeriodAttribute {
  readonly percent?: number;
  readonly nanoseconds?: number;
}

interface AssignedProperty {
  readonly value: string;
  readonly basePort: string;
  readonly canonicalName: string;
  readonly bitIndex?: number;
  readonly statementIndex: number;
  readonly statementRaw: string;
  readonly statementSpan: UcfAttribute["span"];
}

interface PinOwner {
  readonly port: string;
  readonly statementIndex: number;
  readonly statementRaw: string;
  readonly statementSpan: UcfAttribute["span"];
}

interface PropertyGroup {
  readonly port: string;
  readonly properties: Array<{
    readonly property: string;
    readonly value: string;
  }>;
}

type XdcCommand = string | PropertyGroup;

const NUMERIC_VALUE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)([a-z]+)?$/iu;
const SAFE_TCL_LIST_WORD = /^[a-z0-9_./:+-]+$/iu;
const TCL_BRACE_UNSAFE = /[\\{}\r\n]/u;
const TIME_UNIT_NS: Readonly<Record<string, number>> = {
  ps: 0.001,
  ns: 1,
  us: 1_000,
  ms: 1_000_000,
};

function normalizedWord(value: string): string {
  return value.toUpperCase();
}

function tokenValue(token: UcfToken | undefined): string | undefined {
  return token?.kind === "string" || token?.kind === "word"
    ? token.value
    : undefined;
}

function overlappingAssignment(
  assignments: readonly AssignedProperty[] | undefined,
  target: ConstraintNetTarget,
): AssignedProperty | undefined {
  return assignments?.find((assignment) =>
    assignment.bitIndex === undefined
    || target.bitIndex === undefined
    || assignment.bitIndex === target.bitIndex);
}

export function tclQuote(value: string): string {
  const escaped = value
    .replaceAll("\\", "\\\\")
    .replaceAll("\"", "\\\"")
    .replaceAll("$", "\\$")
    .replaceAll("[", "\\[")
    .replaceAll("]", "\\]")
    .replaceAll(";", "\\;")
    .replaceAll("\r", "\\r")
    .replaceAll("\n", "\\n")
    .replaceAll("\t", "\\t");
  return `"${escaped}"`;
}

function tclBracedWord(value: string): string {
  return TCL_BRACE_UNSAFE.test(value) ? tclQuote(value) : `{${value}}`;
}

function tclPropertyDict(
  properties: PropertyGroup["properties"],
): string {
  if (properties.some(({ value }) => TCL_BRACE_UNSAFE.test(value))) {
    return `[list ${
      properties
        .flatMap(({ property, value }) => [
          property,
          SAFE_TCL_LIST_WORD.test(value) ? value : tclQuote(value),
        ])
        .join(" ")
    }]`;
  }
  return `{${
    properties
      .flatMap(({ property, value }) => [
        property,
        SAFE_TCL_LIST_WORD.test(value) ? value : `{${value}}`,
      ])
      .join(" ")
  }}`;
}

function renderXdcCommand(command: XdcCommand): string {
  if (typeof command === "string") return command;
  if (command.properties.length === 1) {
    const property = command.properties[0];
    return `set_property ${property.property} ${tclQuote(property.value)} [get_ports ${tclQuote(command.port)}]`;
  }
  return `set_property -dict ${tclPropertyDict(command.properties)} [get_ports ${tclBracedWord(command.port)}]`;
}

function formatNumber(value: number): string {
  const text = Number(value.toPrecision(15)).toString();
  return text === "-0" ? "0" : text;
}

function parseTimingMeasurement(
  tokens: readonly UcfToken[],
  index: number,
): ParsedTimingMeasurement | undefined {
  const valueToken = tokens[index];
  const rawValue = tokenValue(valueToken);
  if (rawValue === undefined) return undefined;
  const match = NUMERIC_VALUE.exec(rawValue);
  if (!match) return undefined;
  const numeric = Number(match[0].slice(0, match[0].length - (match[1]?.length ?? 0)));
  if (!Number.isFinite(numeric)) return undefined;
  const attachedUnit = match[1]?.toLowerCase();
  const separateUnit = attachedUnit === undefined
    ? tokenValue(tokens[index + 1])?.toLowerCase()
    : undefined;
  const unit = attachedUnit ?? separateUnit;
  if (unit === undefined || TIME_UNIT_NS[unit] === undefined) return undefined;
  return {
    nanoseconds: numeric * TIME_UNIT_NS[unit]!,
    nextIndex: index + (attachedUnit === undefined ? 2 : 1),
  };
}

function parsePercent(
  tokens: readonly UcfToken[],
  index: number,
): { readonly percent: number; readonly nextIndex: number } | undefined {
  const raw = tokenValue(tokens[index]);
  if (raw === undefined) return undefined;
  const attached = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+))%$/u.exec(raw);
  if (attached) {
    return { percent: Number(attached[1]), nextIndex: index + 1 };
  }
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/u.test(raw)) return undefined;
  if (tokenValue(tokens[index + 1]) !== "%") return undefined;
  return { percent: Number(raw), nextIndex: index + 2 };
}

function parsePeriodTimespec(
  statement: UcfTimespecStatement,
): ParsedPeriod | undefined {
  const tokens = statement.definitionTokens;
  if (normalizedWord(tokenValue(tokens[0]) ?? "") !== "PERIOD") {
    return undefined;
  }
  const alias = tokenValue(tokens[1]);
  const name = tokenValue(statement.name);
  if (!alias || !name) return undefined;
  const period = parseTimingMeasurement(tokens, 2);
  if (!period || period.nanoseconds <= 0) return undefined;

  let high: PeriodAttribute | undefined;
  let low: PeriodAttribute | undefined;
  let index = period.nextIndex;
  while (index < tokens.length) {
    const edge = normalizedWord(tokenValue(tokens[index]) ?? "");
    if (edge !== "HIGH" && edge !== "LOW") return undefined;
    index += 1;
    const percent = parsePercent(tokens, index);
    let attribute: PeriodAttribute;
    if (percent) {
      attribute = { percent: percent.percent };
      index = percent.nextIndex;
    } else {
      const measurement = parseTimingMeasurement(tokens, index);
      if (!measurement) return undefined;
      attribute = { nanoseconds: measurement.nanoseconds };
      index = measurement.nextIndex;
    }
    if (edge === "HIGH") {
      if (high) return undefined;
      high = attribute;
    } else {
      if (low) return undefined;
      low = attribute;
    }
  }
  if (!high && !low) return undefined;

  const highDuration = high?.nanoseconds
    ?? (high?.percent === undefined
      ? undefined
      : period.nanoseconds * high.percent / 100);
  const lowDuration = low?.nanoseconds
    ?? (low?.percent === undefined
      ? undefined
      : period.nanoseconds * low.percent / 100);
  const highNs = high?.nanoseconds
    ?? (high?.percent === undefined
      ? undefined
      : period.nanoseconds * high.percent / 100)
    ?? (low?.nanoseconds === undefined
      ? undefined
      : period.nanoseconds - low.nanoseconds)
    ?? (low?.percent === undefined
      ? undefined
      : period.nanoseconds * (100 - low.percent) / 100);
  if (
    highNs === undefined
    || !Number.isFinite(highNs)
    || highNs <= 0
    || highNs >= period.nanoseconds
  ) {
    return undefined;
  }
  if (
    highDuration !== undefined
    && lowDuration !== undefined
    && Math.abs(highDuration + lowDuration - period.nanoseconds) > 1e-6
  ) {
    return undefined;
  }
  if (
    high?.nanoseconds !== undefined
    && low?.nanoseconds !== undefined
    && Math.abs(high.nanoseconds + low.nanoseconds - period.nanoseconds) > 1e-6
  ) {
    return undefined;
  }
  if (
    high?.percent !== undefined
    && (high.percent <= 0 || high.percent >= 100)
  ) {
    return undefined;
  }
  if (
    low?.percent !== undefined
    && (low.percent <= 0 || low.percent >= 100)
  ) {
    return undefined;
  }
  if (high !== undefined && low !== undefined) {
    return undefined;
  }
  const timing = createPeriodClockTiming(
    period.nanoseconds,
    highNs,
    high === undefined ? "low" : "high",
  );
  return {
    name,
    alias,
    ...timing,
  };
}

function attributeValue(
  attribute: UcfAttribute,
): string | undefined {
  if (attribute.valueTokens.length !== 1) return undefined;
  const value = tokenValue(attribute.valueTokens[0]);
  return value?.trim() || undefined;
}

function booleanPropertyValue(attribute: UcfAttribute): string | undefined {
  if (!attribute.hasEquals && attribute.valueTokens.length === 0) return "true";
  const value = attributeValue(attribute);
  if (value === undefined) return undefined;
  const normalized = normalizedWord(value);
  if (["TRUE", "1", "YES"].includes(normalized)) return "true";
  if (["FALSE", "0", "NO"].includes(normalized)) return "false";
  return undefined;
}

function propertyForAttribute(
  attribute: UcfAttribute,
): { readonly property: string; readonly value: string } | undefined {
  if (attribute.normalizedName === "LOC") {
    const value = attributeValue(attribute);
    return value ? { property: "PACKAGE_PIN", value } : undefined;
  }
  if (
    attribute.normalizedName === "IOSTANDARD"
    || attribute.normalizedName === "DRIVE"
    || attribute.normalizedName === "SLEW"
  ) {
    const value = attributeValue(attribute);
    return value
      ? { property: attribute.normalizedName, value }
      : undefined;
  }
  if (
    attribute.normalizedName === "PULLUP"
    || attribute.normalizedName === "PULLDOWN"
  ) {
    const value = booleanPropertyValue(attribute);
    return value
      ? { property: attribute.normalizedName, value }
      : undefined;
  }
  return undefined;
}

function parseSimpleIoOffset(
  attribute: UcfAttribute,
): {
  readonly direction: "input" | "output";
  readonly delayNs: number;
  readonly clockAlias: string;
} | undefined {
  const tokens = attribute.valueTokens;
  const direction = normalizedWord(tokenValue(tokens[0]) ?? "");
  const measurement = parseTimingMeasurement(tokens, 1);
  if (!measurement || (direction !== "IN" && direction !== "OUT")) {
    return undefined;
  }
  const reference = normalizedWord(tokenValue(tokens[measurement.nextIndex]) ?? "");
  const expected = direction === "IN" ? "BEFORE" : "AFTER";
  const clockAlias = tokenValue(tokens[measurement.nextIndex + 1]);
  if (
    reference !== expected
    || !clockAlias
    || tokens.length !== measurement.nextIndex + 2
  ) {
    return undefined;
  }
  return {
    direction: direction === "IN" ? "input" : "output",
    delayNs: measurement.nanoseconds,
    clockAlias,
  };
}

function issueForStatement(
  document: UcfDocument,
  index: number,
): readonly UcfParseIssue[] {
  return document.issues.filter((issue) => issue.statementIndex === index);
}

function markdownFence(value: string): string {
  const runs = [...value.matchAll(/`+/gu)].map((match) => match[0].length);
  return "`".repeat(Math.max(3, ...runs.map((length) => length + 1)));
}

function statementMarkdown(item: ConstraintConversionItem): string {
  const lines = [
    `### Statement ${String(item.statementIndex + 1)}: ${item.keyword}`,
    `Disposition: **${item.disposition}** · line ${String(item.span.start.line)}, column ${String(item.span.start.column)}`,
    "",
    "Source:",
    `${markdownFence(item.raw)}text`,
    item.raw,
    markdownFence(item.raw),
  ];
  if (item.xdc.length > 0) {
    const xdc = item.xdc.join("\n");
    lines.push(
      "",
      "Generated XDC:",
      `${markdownFence(xdc)}tcl`,
      xdc,
      markdownFence(xdc),
    );
  }
  if (item.reason) {
    lines.push("", `Reason: ${item.reason}`);
  }
  if (item.conflicts && item.conflicts.length > 0) {
    lines.push("", "Conflicts:");
    for (const conflict of item.conflicts) {
      lines.push(
        `- **${conflict.kind}**: ${conflict.message}`,
        `  - Previous statement ${String(conflict.otherStatementIndex + 1)}, line ${String(conflict.otherSpan.start.line)}`,
        "",
        "Previous source:",
        `${markdownFence(conflict.otherRaw)}text`,
        conflict.otherRaw,
        markdownFence(conflict.otherRaw),
      );
    }
  }
  return lines.join("\n");
}

function buildMarkdown(
  document: UcfDocument,
  status: ConstraintConversionStatus,
  items: readonly ConstraintConversionItem[],
): string {
  const converted = items.filter((item) => item.disposition === "converted").length;
  const partial = items.filter((item) => item.disposition === "partial").length;
  const manual = items.filter((item) => item.disposition === "manual").length;
  const lines = [
    "# UCF to XDC conversion report",
    "",
    `Source: ${document.sourceUri}`,
    `Status: **${status.toUpperCase()}**`,
    `Statements: ${String(items.length)} converted=${String(converted)} partial=${String(partial)} manual=${String(manual)}`,
    "",
    "Mapping basis: [AMD UG911 UCF to XDC Mapping](https://docs.amd.com/r/en-US/ug911-vivado-migration/UCF-to-XDC-Mapping) and [UG903](https://docs.amd.com/r/en-US/ug903-vivado-using-constraints).",
    "",
    "No Vivado synthesis, implementation, or task was started by this conversion.",
  ];
  if (document.issues.length > 0) {
    lines.push("", "## Parser issues", "");
    for (const issue of document.issues) {
      lines.push(
        `- **${issue.code}** at line ${String(issue.span.start.line)}, column ${String(issue.span.start.column)}: ${issue.message}`,
      );
    }
  }
  for (const item of items) {
    lines.push("", statementMarkdown(item));
  }
  return `${lines.join("\n")}\n`;
}

export function convertUcfToXdc(
  document: UcfDocument,
  options: ConstraintConversionOptions = {},
): ConstraintConversionResult {
  const knownTopPorts = createConstraintTopPortMap(options.knownTopPorts);
  const aliases = new Map<string, TnmAlias[]>();
  const periodCandidates: Array<{
    readonly statement: UcfTimespecStatement;
    readonly parsed: ParsedPeriod;
  }> = [];
  const periodCounts = new Map<string, number>();
  const clockNameCounts = new Map<string, number>();

  for (const statement of document.statements) {
    if (statement.kind === "net") {
      for (const attribute of statement.attributes) {
        if (attribute.normalizedName !== "TNM_NET") continue;
        const alias = attributeValue(attribute);
        if (alias === undefined) continue;
        const target = resolveConstraintNetTarget(
          statement.net.value,
          knownTopPorts,
        );
        const records = aliases.get(alias) ?? [];
        records.push({
          name: alias,
          net: target.ok ? target.target.canonicalName : statement.net.value,
          statementIndex: statement.index,
          ...(target.ok ? { target: target.target } : {}),
        });
        aliases.set(alias, records);
      }
    } else if (statement.kind === "timespec") {
      const isPeriod =
        normalizedWord(tokenValue(statement.definitionTokens[0]) ?? "")
        === "PERIOD";
      const referencedAlias = tokenValue(statement.definitionTokens[1]);
      if (isPeriod && referencedAlias) {
        periodCounts.set(
          referencedAlias,
          (periodCounts.get(referencedAlias) ?? 0) + 1,
        );
      }
      const parsed = parsePeriodTimespec(statement);
      if (!parsed) continue;
      periodCandidates.push({ statement, parsed });
      clockNameCounts.set(
        parsed.name,
        (clockNameCounts.get(parsed.name) ?? 0) + 1,
      );
    }
  }

  const consumedAliases = new Set<string>();
  const clocksByAlias = new Map<string, {
    readonly clockName: string;
    readonly net: string;
    readonly statementIndex: number;
    readonly timing: PeriodClockTiming;
  }>();
  const convertedPeriods = new Map<number, ParsedPeriod>();
  for (const candidate of periodCandidates) {
    const records = aliases.get(candidate.parsed.alias);
    const target = records?.[0]?.target;
    if (
      periodCounts.get(candidate.parsed.alias) !== 1
      || clockNameCounts.get(candidate.parsed.name) !== 1
      || records?.length !== 1
      || target === undefined
      || !isWholeScalarTarget(target)
      || target.port.direction !== "input"
    ) {
      continue;
    }
    convertedPeriods.set(candidate.statement.index, candidate.parsed);
    consumedAliases.add(candidate.parsed.alias);
    clocksByAlias.set(candidate.parsed.alias, {
      clockName: candidate.parsed.name,
      net: records[0].net,
      statementIndex: candidate.statement.index,
      timing: candidate.parsed,
    });
  }

  const items: ConstraintConversionItem[] = [];
  const assignedProperties =
    new Map<string, Map<string, AssignedProperty[]>>();
  const pinOwners = new Map<string, PinOwner>();
  for (const statement of document.statements) {
    const reasons: string[] = [];
    const conflicts: ConstraintConflict[] = [];
    const commands: XdcCommand[] = [];
    const propertyGroups = new Map<string, PropertyGroup>();
    let supported = 0;
    if (statement.kind === "net") {
      const targetResolution = resolveConstraintNetTarget(
        statement.net.value,
        knownTopPorts,
      );
      const target = targetResolution.ok ? targetResolution.target : undefined;
      for (const attribute of statement.attributes) {
        if (attribute.normalizedName === "TNM_NET") {
          const alias = attributeValue(attribute);
          if (alias && consumedAliases.has(alias)) {
            supported += 1;
          } else {
            reasons.push(
              attribute.raw
              + ": TNM_NET is not consumed by one complete primary PERIOD clock.",
            );
          }
          continue;
        }
        if (attribute.normalizedName === "OFFSET") {
          const offset = options.convertSimpleIoDelay === false
            ? undefined
            : parseSimpleIoOffset(attribute);
          const clock = offset ? clocksByAlias.get(offset.clockAlias) : undefined;
          const expectedDirection = offset?.direction;
          if (!target || !isWholeScalarTarget(target)) {
            reasons.push(
              attribute.raw
              + (
                targetResolution.ok
                  ? ": OFFSET requires a selected scalar top-level port; whole vectors and bit selects remain manual."
                  : `: ${targetResolution.reason}`
              ),
            );
            continue;
          }
          if (!offset || target.port.direction !== expectedDirection) {
            reasons.push(
              attribute.raw
              + (
                offset
                  ? `: OFFSET ${offset.direction === "input" ? "IN" : "OUT"} requires a known ${offset.direction} top port; received ${target.port.direction}.`
                  : ": only OFFSET IN ... BEFORE or OFFSET OUT ... AFTER with a previously declared converted primary period clock is supported."
              ),
            );
            continue;
          }
          if (!clock || clock.statementIndex > statement.index) {
            reasons.push(
              `${attribute.raw}: the referenced period clock must be converted and previously declared in source order.`,
            );
            continue;
          }
          const clockPort = offset.direction === "input"
            ? "set_input_delay"
            : "set_output_delay";
          const delayNs = periodRelativeDelayNs(
            clock.timing,
            offset.delayNs,
          );
          const clockFall = clock.timing.defaultReferenceEdge === "falling"
            ? " -clock_fall"
            : "";
          commands.push(
            `${clockPort} -clock [get_clocks ${tclQuote(clock.clockName)}] -max${clockFall} ${tclQuote(formatNumber(delayNs))} [get_ports ${tclQuote(target.canonicalName)}]`,
          );
          supported += 1;
          continue;
        }
        const property = propertyForAttribute(attribute);
        if (!target || !property) {
          reasons.push(
            attribute.raw
            + (
              targetResolution.ok
                ? ": attribute requires an exact known top-level port and a supported property mapping."
                : `: ${targetResolution.reason}`
            ),
          );
          continue;
        }
        if (
          property.property === "PACKAGE_PIN"
          && isWholeVectorTarget(target)
        ) {
          reasons.push(
            `${attribute.raw}: PACKAGE_PIN requires a scalar port or an exact literal bus bit; a whole vector cannot receive one pin.`,
          );
          continue;
        }
        const existing = assignedProperties.get(target.port.name);
        const previous = overlappingAssignment(
          existing?.get(property.property),
          target,
        );
        if (previous !== undefined) {
          const message =
            `${property.property} conflicts with or repeats an earlier value from statement ${String(previous.statementIndex + 1)} line ${String(previous.statementSpan.start.line)}.`;
          conflicts.push({
            kind: "property-reuse",
            message,
            otherStatementIndex: previous.statementIndex,
            otherSpan: previous.statementSpan,
            otherRaw: previous.statementRaw,
          });
          reasons.push(
            `${attribute.raw}: ${message}`,
          );
          continue;
        }
        const oppositeProperty = property.property === "PULLUP"
          ? "PULLDOWN"
          : property.property === "PULLDOWN"
            ? "PULLUP"
            : undefined;
        const opposite = oppositeProperty
          ? overlappingAssignment(existing?.get(oppositeProperty), target)
          : undefined;
        if (
          property.value === "true"
          && opposite?.value === "true"
        ) {
          const message =
            `${property.property} cannot be true while ${oppositeProperty} is true from statement ${String(opposite.statementIndex + 1)} line ${String(opposite.statementSpan.start.line)}.`;
          conflicts.push({
            kind: "pull-mode",
            message,
            otherStatementIndex: opposite.statementIndex,
            otherSpan: opposite.statementSpan,
            otherRaw: opposite.statementRaw,
          });
          reasons.push(`${attribute.raw}: ${message}`);
          continue;
        }
        if (property.property === "PACKAGE_PIN") {
          const pinOwner = pinOwners.get(property.value.toUpperCase());
          if (
            pinOwner !== undefined
            && pinOwner.port !== target.canonicalName
          ) {
            const message =
              `PACKAGE_PIN ${property.value} is already assigned to ${pinOwner.port} at statement ${String(pinOwner.statementIndex + 1)} line ${String(pinOwner.statementSpan.start.line)}.`;
            conflicts.push({
              kind: "pin-reuse",
              message,
              otherStatementIndex: pinOwner.statementIndex,
              otherSpan: pinOwner.statementSpan,
              otherRaw: pinOwner.statementRaw,
            });
            reasons.push(`${attribute.raw}: ${message}`);
            continue;
          }
        }
        const next = existing
          ?? new Map<string, AssignedProperty[]>();
        const assignments = next.get(property.property) ?? [];
        assignments.push({
          value: property.value,
          basePort: target.port.name,
          canonicalName: target.canonicalName,
          ...(target.bitIndex === undefined
            ? {}
            : { bitIndex: target.bitIndex }),
          statementIndex: statement.index,
          statementRaw: statement.raw,
          statementSpan: statement.span,
        });
        next.set(property.property, assignments);
        assignedProperties.set(target.port.name, next);
        if (property.property === "PACKAGE_PIN") {
          pinOwners.set(property.value.toUpperCase(), {
            port: target.canonicalName,
            statementIndex: statement.index,
            statementRaw: statement.raw,
            statementSpan: statement.span,
          });
        }
        let group = propertyGroups.get(target.canonicalName);
        if (!group) {
          group = {
            port: target.canonicalName,
            properties: [],
          };
          propertyGroups.set(target.canonicalName, group);
          commands.push(group);
        }
        group.properties.push(property);
        supported += 1;
      }
    } else if (statement.kind === "timespec") {
      const parsed = convertedPeriods.get(statement.index);
      if (parsed) {
        commands.push(
          `create_clock -name ${tclQuote(parsed.name)} -period ${tclQuote(formatNumber(parsed.periodNs))} -waveform [list ${formatWaveformInstant(parsed.risingEdgeNs)} ${tclQuote(formatNumber(parsed.fallingEdgeNs))}] [get_ports ${tclQuote(clocksByAlias.get(parsed.alias)!.net)}]`,
        );
        supported += 1;
      } else {
        const candidate = periodCandidates.find((entry) =>
          entry.statement.index === statement.index);
        const records = candidate
          ? aliases.get(candidate.parsed.alias)
          : undefined;
        const target = records?.[0]?.target;
        const clockDirection = target?.port.direction;
        reasons.push(
          candidate
            ? records?.length === 1
              ? target === undefined
                ? `${statement.raw}: primary PERIOD clock source ${records[0].net} has direction unlisted; only an input top port may become a primary clock.`
                : !isWholeScalarTarget(target)
                  ? `${statement.raw}: primary PERIOD clock source ${target.canonicalName} must be a scalar top port; vector and bit selections remain manual.`
                  : clockDirection !== "input"
                    ? `${statement.raw}: primary PERIOD clock source ${records[0].net} has direction ${clockDirection}; only an input top port may become a primary clock.`
                    : `${statement.raw}: PERIOD requires one complete primary period specification and a unique alias.`
              : `${statement.raw}: PERIOD requires one exact known input-top-port TNM_NET alias and one complete primary period specification.`
            : `${statement.raw}: only a complete primary TIMESPEC PERIOD with explicit time unit and HIGH/LOW duty or duration is supported; FROM:TO is manual.`,
        );
      }
    } else {
      reasons.push(
        `${statement.normalizedKeyword} statements are retained for manual migration.`,
      );
    }
    const statementIssues = issueForStatement(document, statement.index);
    for (const issue of statementIssues) {
      reasons.push(`${issue.code}: ${issue.message}`);
    }
    const xdc = commands.map(renderXdcCommand);
    const disposition = supported === 0
      ? "manual"
      : reasons.length === 0
        ? "converted"
        : "partial";
    items.push({
      statementIndex: statement.index,
      keyword: statement.keyword,
      raw: statement.raw,
      span: statement.span,
      disposition,
      xdc,
      ...(conflicts.length > 0 ? { conflicts } : {}),
      ...(reasons.length > 0 ? { reason: reasons.join(" ") } : {}),
    });
  }

  const convertedCount = items.filter((item) =>
    item.disposition === "converted").length;
  const partialCount = items.filter((item) =>
    item.disposition === "partial").length;
  const manualCount = items.filter((item) =>
    item.disposition === "manual").length;
  const hasFatalParseIssue = document.issues.some((issue) =>
    issue.code === "quote" || issue.code === "comment");
  const status: ConstraintConversionStatus =
    document.statements.length === 0 || hasFatalParseIssue
      ? "failed"
      : partialCount === 0
        && manualCount === 0
        && document.issues.length === 0
        ? "complete"
        : convertedCount === 0 && partialCount === 0
          ? "manual"
          : "partial";
  const xdc = items.flatMap((item) => item.xdc).join("\n");
  return {
    xdc: xdc ? `${xdc}\n` : "",
    report: {
      sourceUri: document.sourceUri,
      status,
      statementCount: document.statements.length,
      convertedCount,
      partialCount,
      manualCount,
      issues: document.issues,
      items,
    },
    reportMarkdown: buildMarkdown(document, status, items),
  };
}

function formatWaveformInstant(value: number): string {
  return value === 0 ? "0" : tclQuote(formatNumber(value));
}
