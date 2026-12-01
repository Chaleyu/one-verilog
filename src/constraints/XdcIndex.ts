/**
 * Conservative XDC constraint index for editor navigation.
 *
 * This is a static Tcl-subset reader, not a Tcl interpreter. It only extracts
 * PACKAGE_PIN, IOSTANDARD and create_clock facts that are unambiguous in common
 * Vivado XDC files. Unsupported or ambiguous statements produce diagnostics and
 * never become guessed constraints.
 */

export interface XdcSourceFile {
  readonly path: string;
  readonly text: string;
}

export interface XdcLocation {
  readonly path: string;
  readonly line: number;
  readonly column: number;
}

export interface XdcClock {
  readonly name?: string;
  readonly periodNs?: string;
  readonly location: XdcLocation;
}

export interface XdcPortConstraint {
  /** Port name exactly as written in get_ports, including a possible bit. */
  readonly port: string;
  /** Port name without a bit selector, used for top-port lookup. */
  readonly basePort: string;
  readonly packagePin?: { readonly value: string; readonly location: XdcLocation };
  readonly iostandard?: { readonly value: string; readonly location: XdcLocation };
  readonly clock?: XdcClock;
  /** Every statement contributing to this port, in source order. */
  readonly locations: readonly XdcLocation[];
}

export interface XdcDiagnostic {
  readonly path: string;
  readonly line: number;
  readonly message: string;
}

export interface XdcIndex {
  readonly entries: readonly XdcPortConstraint[];
  readonly diagnostics: readonly XdcDiagnostic[];
}

interface Statement {
  readonly path: string;
  readonly line: number;
  readonly column: number;
  readonly text: string;
}

const MAX_STATEMENTS = 20_000;
const MAX_DIAGNOSTICS = 200;

export function indexXdcFiles(files: readonly XdcSourceFile[]): XdcIndex {
  const statements: Statement[] = [];
  const diagnostics: XdcDiagnostic[] = [];
  for (const file of files) {
    collectStatements(file, statements, diagnostics);
    if (statements.length >= MAX_STATEMENTS) {
      diagnostics.push({
        path: file.path,
        line: 1,
        message: `XDC index stopped at ${String(MAX_STATEMENTS)} statements.`,
      });
      break;
    }
  }

  const entries = new Map<string, MutableEntry>();
  for (const statement of statements) {
    let parsed: ParsedCommand | undefined;
    try {
      parsed = parseCommand(statement.text);
    } catch (error) {
      diagnostics.push({
        path: statement.path,
        line: statement.line,
        message: error instanceof Error ? error.message : String(error),
      });
      continue;
    }
    if (parsed === undefined) continue;
    const location: XdcLocation = {
      path: statement.path,
      line: statement.line,
      column: statement.column,
    };
    if (parsed.kind === "set_property") {
      applyProperties(parsed, location, entries, diagnostics);
    } else {
      applyClock(parsed, location, entries, diagnostics);
    }
  }

  return {
    entries: [...entries.values()]
      .sort((left, right) =>
        left.basePort.localeCompare(right.basePort)
        || left.port.localeCompare(right.port))
      .map((entry) => ({
        port: entry.port,
        basePort: entry.basePort,
        ...(entry.packagePin === undefined ? {} : { packagePin: entry.packagePin }),
        ...(entry.iostandard === undefined ? {} : { iostandard: entry.iostandard }),
        ...(entry.clock === undefined ? {} : { clock: entry.clock }),
        locations: [...entry.locations].sort(compareLocations),
      })),
    diagnostics: diagnostics.slice(0, MAX_DIAGNOSTICS),
  };
}

export function xdcConstraintsForPort(
  index: XdcIndex,
  portName: string,
): readonly XdcPortConstraint[] {
  const base = basePortName(portName);
  return index.entries.filter((entry) =>
    entry.basePort === base || entry.port === portName);
}

function collectStatements(
  file: XdcSourceFile,
  statements: Statement[],
  diagnostics: XdcDiagnostic[],
): void {
  const text = file.text.replace(/^\uFEFF/u, "");
  let lineStart = 0;
  for (let line = 0; line < text.split("\n").length; line += 1) {
    const lineEnd = text.indexOf("\n", lineStart);
    const end = lineEnd < 0 ? text.length : lineEnd;
    const lineText = text.slice(lineStart, end);
    for (const part of splitStatement(lineText)) {
      const trimmed = part.text.trim();
      if (trimmed === "") continue;
      statements.push({
        path: file.path,
        line: line + 1,
        column: part.column + (part.text.length - part.text.trimStart().length) + 1,
        text: trimmed,
      });
      if (statements.length >= MAX_STATEMENTS) {
        diagnostics.push({
          path: file.path,
          line: line + 1,
          message: `XDC index stopped at ${String(MAX_STATEMENTS)} statements.`,
        });
        return;
      }
    }
    lineStart = end + 1;
    if (lineStart >= text.length) break;
  }
}

function splitStatement(line: string): readonly { text: string; column: number }[] {
  const parts: { text: string; column: number }[] = [];
  let start = 0;
  let brace = 0;
  let bracket = 0;
  let quote: '"' | "'" | undefined;
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index];
    if (quote !== undefined) {
      if (character === quote) quote = undefined;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }
    if (character === "#" && brace === 0 && bracket === 0) break;
    if (character === "{") brace += 1;
    else if (character === "}") brace = Math.max(0, brace - 1);
    else if (character === "[") bracket += 1;
    else if (character === "]") bracket = Math.max(0, bracket - 1);
    else if (character === ";" && brace === 0 && bracket === 0) {
      parts.push({ text: line.slice(start, index), column: start });
      start = index + 1;
    }
  }
  parts.push({ text: line.slice(start), column: start });
  return parts;
}

interface ParsedSetProperty {
  readonly kind: "set_property";
  readonly properties: ReadonlyMap<string, { value: string; raw: string }>;
  readonly ports: readonly string[];
  readonly portOffset: number;
}

interface ParsedClock {
  readonly kind: "create_clock";
  readonly name?: string;
  readonly periodNs?: string;
  readonly ports: readonly string[];
  readonly portOffset: number;
}

type ParsedCommand = ParsedSetProperty | ParsedClock;

function parseCommand(text: string): ParsedCommand | undefined {
  const tokens = tokenize(text);
  if (tokens.length === 0) return undefined;
  if (tokens[0].value === "set_property") {
    if (tokens[1]?.value === "-dict") {
      const dict = tokens[2];
      if (dict === undefined || !dict.value.startsWith("{")) {
        throw new Error("Unsupported set_property -dict syntax.");
      }
      const portCommand = tokens.findIndex((token) => token.value === "get_ports");
      if (portCommand < 0) return undefined;
      return {
        kind: "set_property",
        properties: parsePropertyDict(dict.value),
        ports: portsAfter(tokens, portCommand),
        portOffset: portCommand,
      };
    }
    const portCommand = tokens.findIndex((token) => token.value === "get_ports");
    if (portCommand < 0) return undefined;
    const propertyName = tokens[1]?.value;
    const propertyValue = tokens[2]?.value;
    if (propertyName === undefined || propertyValue === undefined) {
      throw new Error("set_property requires a property name and value.");
    }
    return {
      kind: "set_property",
      properties: new Map([[propertyName, { value: stripQuotes(propertyValue), raw: propertyValue }]]),
      ports: portsAfter(tokens, portCommand),
      portOffset: portCommand,
    };
  }
  if (tokens[0].value === "create_clock") {
    const portCommand = tokens.findIndex((token) => token.value === "get_ports");
    if (portCommand < 0) return undefined;
    const valueAfter = (flag: string): string | undefined => {
      const index = tokens.findIndex((token) => token.value === flag);
      return index < 0 ? undefined : tokens[index + 1]?.value;
    };
    return {
      kind: "create_clock",
      ...(valueAfter("-name") === undefined ? {} : { name: stripQuotes(valueAfter("-name")!) }),
      ...(valueAfter("-period") === undefined ? {} : { periodNs: stripQuotes(valueAfter("-period")!) }),
      ports: portsAfter(tokens, portCommand),
      portOffset: portCommand,
    };
  }
  return undefined;
}

function applyProperties(
  command: ParsedSetProperty,
  location: XdcLocation,
  entries: Map<string, MutableEntry>,
  diagnostics: XdcDiagnostic[],
): void {
  if (command.ports.length === 0) {
    diagnostics.push({
      path: location.path,
      line: location.line,
      message: "set_property has no get_ports target.",
    });
    return;
  }
  if (command.ports.length > 1) {
    diagnostics.push({
      path: location.path,
      line: location.line,
      message: `Multiple set_property ports are not expanded: ${command.ports.join(", ")}`,
    });
    return;
  }
  const port = command.ports[0]!;
  const entry = mutableEntry(entries, port);
  const pin = command.properties.get("PACKAGE_PIN");
  const standard = command.properties.get("IOSTANDARD");
  if (pin !== undefined) entry.packagePin = { value: pin.value, location };
  if (standard !== undefined) entry.iostandard = { value: standard.value, location };
  entry.locations.push(location);
}

function applyClock(
  command: ParsedClock,
  location: XdcLocation,
  entries: Map<string, MutableEntry>,
  diagnostics: XdcDiagnostic[],
): void {
  if (command.ports.length !== 1) {
    diagnostics.push({
      path: location.path,
      line: location.line,
      message: command.ports.length === 0
        ? "create_clock has no get_ports target."
        : `Multiple create_clock ports are not expanded: ${command.ports.join(", ")}`,
    });
    return;
  }
  const entry = mutableEntry(entries, command.ports[0]!);
  entry.clock = {
    ...(command.name === undefined ? {} : { name: command.name }),
    ...(command.periodNs === undefined ? {} : { periodNs: command.periodNs }),
    location,
  };
  entry.locations.push(location);
}

interface MutableEntry {
  readonly port: string;
  readonly basePort: string;
  packagePin?: { value: string; location: XdcLocation };
  iostandard?: { value: string; location: XdcLocation };
  clock?: XdcClock;
  readonly locations: XdcLocation[];
}

function mutableEntry(entries: Map<string, MutableEntry>, port: string): MutableEntry {
  const base = basePortName(port);
  const key = `${base}\0${port}`;
  let entry = entries.get(key);
  if (entry === undefined) {
    entry = { port, basePort: base, locations: [] };
    entries.set(key, entry);
  }
  return entry;
}

function basePortName(port: string): string {
  return port.replace(/\[[^\]]*\]$/u, "");
}

function portsAfter(tokens: readonly Token[], portCommand: number): readonly string[] {
  const ports: string[] = [];
  let index = portCommand + 1;
  if (tokens[index]?.value === "-of_objects") return [];
  while (index < tokens.length) {
    const value = tokens[index]!.value;
    if (value === "]" || value === "] ") break;
    if (value.startsWith("-")) break;
    if (value.startsWith("{") && value.endsWith("}")) {
      ports.push(...splitPortList(value.slice(1, -1)));
      index += 1;
      continue;
    }
    const cleaned = stripQuotes(value).replace(/^\{/u, "").replace(/\}$/u, "");
    if (cleaned !== "") ports.push(cleaned);
    index += 1;
  }
  return ports;
}

function splitPortList(value: string): string[] {
  return value.trim().split(/\s+/u).map(stripQuotes).filter(Boolean);
}

function parsePropertyDict(value: string): Map<string, { value: string; raw: string }> {
  const body = value.trim().replace(/^\{/u, "").replace(/\}$/u, "");
  const tokens = tokenize(body);
  const properties = new Map<string, { value: string; raw: string }>();
  for (let index = 0; index + 1 < tokens.length; index += 2) {
    const key = tokens[index]!.value;
    const raw = tokens[index + 1]!.value;
    if (key.startsWith("-")) continue;
    properties.set(key, { value: stripQuotes(raw), raw });
  }
  return properties;
}

interface Token {
  readonly value: string;
}

function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  let index = 0;
  while (index < text.length) {
    while (index < text.length && /\s/u.test(text[index]!)) index += 1;
    if (index >= text.length) break;
    if (text[index] === "#") break;
    const start = index;
    if (text[index] === "{" || text[index] === '"' || text[index] === "'") {
      const open = text[index]!;
      const close = open === "{" ? "}" : open;
      let depth = 1;
      index += 1;
      while (index < text.length && depth > 0) {
        if (text[index] === close) depth -= 1;
        else if (open === "{" && text[index] === "{") depth += 1;
        index += 1;
      }
      tokens.push({ value: text.slice(start, index) });
      continue;
    }
    while (index < text.length && !/\s/u.test(text[index]!)) {
      if (text[index] === "#" || text[index] === "[" || text[index] === "]") break;
      index += 1;
    }
    if (index === start) {
      index += 1;
    }
    tokens.push({ value: text.slice(start, index) });
  }
  return tokens;
}

function stripQuotes(value: string): string {
  return value.startsWith("{") && value.endsWith("}")
    ? value.slice(1, -1).trim()
    : value.startsWith("\"") && value.endsWith("\"")
      ? value.slice(1, -1)
      : value.startsWith("'") && value.endsWith("'")
        ? value.slice(1, -1)
        : value;
}

function compareLocations(left: XdcLocation, right: XdcLocation): number {
  return left.path.localeCompare(right.path)
    || left.line - right.line
    || left.column - right.column;
}
