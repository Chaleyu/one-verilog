/**
 * Vivado IP instantiation-template reader.
 *
 * Vivado emits `.veo` (Verilog) and `.vho` (VHDL) templates whose comments
 * often contain the authoritative port directions. This module only extracts
 * syntax that is present in the template; it does not guess missing ports or
 * evaluate parameters. It is a rewritten, preview-first adaptation of the
 * template-reading workflow in 1391074994/Verilog-Hdl-Format (MIT).
 */

export type IpTemplateLanguage = "verilog" | "vhdl";

export interface IpTemplatePort {
  /** Port name from a `.port(expression)` or `.port => expression` line. */
  readonly name: string;
  /** Expression exactly as written in the template. */
  readonly expression: string;
}

export interface IpTemplateParameter {
  readonly name: string;
  readonly value: string;
}

export interface IpTemplate {
  readonly filePath: string;
  readonly language: IpTemplateLanguage;
  /** File stem, also the default module/entity name. */
  readonly moduleName: string;
  /** Comment-free template body with the default instance name preserved. */
  readonly body: string;
  readonly ports: readonly IpTemplatePort[];
  readonly parameters: readonly IpTemplateParameter[];
  readonly diagnostics: readonly string[];
  /** Instance name repeated from the template, when one can be identified. */
  readonly defaultInstanceName?: string;
}

function stripComments(text: string, language: IpTemplateLanguage): string {
  return text
    .split(/\r?\n/u)
    .map((line) => {
      if (language === "vhdl") {
        const index = line.indexOf("--");
        return index < 0 ? line : line.slice(0, index);
      }
      const index = line.indexOf("//");
      return index < 0 ? line : line.slice(0, index);
    })
    .filter((line) => line.trim() !== "")
    .join("\n");
}

function withoutVerilogParameters(body: string): string {
  const hash = body.indexOf("#");
  if (hash < 0) return body;
  const open = body.indexOf("(", hash + 1);
  if (open < 0) return body;
  const close = matchingParen(body, open);
  return close < 0 ? body : `${body.slice(0, hash)}${body.slice(close + 1)}`;
}

function parseVerilogPorts(body: string): readonly IpTemplatePort[] {
  const ports: IpTemplatePort[] = [];
  const pattern = /\.(\w+)\s*\(\s*([^)]*?)\s*\)/gu;
  for (const match of withoutVerilogParameters(body).matchAll(pattern)) {
    ports.push({ name: match[1], expression: match[2].trim() });
  }
  return ports;
}

function matchingParen(text: string, open: number): number {
  let depth = 0;
  for (let index = open; index < text.length; index += 1) {
    if (text[index] === "(") depth += 1;
    if (text[index] === ")" && --depth === 0) return index;
  }
  return -1;
}

function blockAfter(text: string, keyword: RegExp): string | undefined {
  const match = keyword.exec(text);
  if (match === null) return undefined;
  const open = text.indexOf("(", match.index + match[0].length);
  if (open < 0) return undefined;
  const close = matchingParen(text, open);
  return close < 0 ? undefined : text.slice(open + 1, close);
}

function splitTopLevel(text: string): readonly string[] {
  const parts: string[] = [];
  let start = 0;
  let depth = 0;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (character === "(" || character === "[" || character === "{") depth += 1;
    else if (character === ")" || character === "]" || character === "}") depth -= 1;
    else if (character === "," && depth === 0) {
      parts.push(text.slice(start, index));
      start = index + 1;
    }
  }
  parts.push(text.slice(start));
  return parts.map((part) => part.trim()).filter((part) => part !== "");
}

function parseVerilogParameters(body: string): readonly IpTemplateParameter[] {
  const block = blockAfter(body, /#\s*/u);
  if (block === undefined) return [];
  return splitTopLevel(block).flatMap((entry) => {
    const match = /^\.?([A-Za-z_]\w*)\s*\(([\s\S]*)\)$/u.exec(entry);
    return match === null ? [] : [{ name: match[1], value: match[2].trim() }];
  });
}

function parseVhdlGenerics(body: string): readonly IpTemplateParameter[] {
  const block = blockAfter(body, /generic\s+map/iu);
  if (block === undefined) return [];
  return splitTopLevel(block).flatMap((entry) => {
    const match = /^([A-Za-z_]\w*)\s*=>\s*([\s\S]*)$/u.exec(entry);
    return match === null ? [] : [{ name: match[1], value: match[2].trim() }];
  });
}

function parseVhdlPorts(body: string): readonly IpTemplatePort[] {
  const block = blockAfter(body, /port\s+map/iu);
  if (block === undefined) return [];
  return splitTopLevel(block).flatMap((entry) => {
    const match = /^([A-Za-z_]\w*)\s*=>\s*([\s\S]*)$/u.exec(entry);
    return match === null ? [] : [{ name: match[1], expression: match[2].trim() }];
  });
}

/** Extract the default instance name after a module/entity type token. */
function defaultInstanceName(body: string): string | undefined {
  const verilog = /\b(?:module|entity)\s+\w+\s*(?:#\s*\([^)]*\)\s*)?(\w+)\s*\(/iu.exec(body);
  if (verilog) return verilog[1];
  const vhdl = /^\s*(\w+)\s*:\s*(?:entity|component)\b[\s\S]*?\b(\w+)\s*$/imu.exec(body);
  if (vhdl) return vhdl[1];
  const bare = /^\s*(\w+)\s+(\w+)\s*\(/mu.exec(body);
  return bare?.[2];
}

export function parseIpTemplate(
  text: string,
  filePath: string,
): IpTemplate {
  const language: IpTemplateLanguage = filePath.toLowerCase().endsWith(".vho") ? "vhdl" : "verilog";
  const moduleName = filePath.split(/[\\/]/u).pop()!.replace(/\.[^.]+$/u, "");
  const body = stripComments(text, language);
  const diagnostics: string[] = [];
  const ports = language === "vhdl" ? parseVhdlPorts(body) : parseVerilogPorts(body);
  const parameters = language === "vhdl" ? parseVhdlGenerics(body) : parseVerilogParameters(body);
  const defaultName = defaultInstanceName(body);
  if (ports.length === 0) {
    diagnostics.push("No port connections were found in the template; the preview preserves the template text.");
  }
  return {
    filePath,
    language,
    moduleName,
    body,
    ports,
    parameters,
    diagnostics,
    ...(defaultName === undefined ? {} : { defaultInstanceName: defaultName }),
  };
}

export interface IpTemplateRender {
  readonly content: string;
  readonly instanceName: string;
}

/** Render the template with a caller-supplied instance name. */
export function renderIpTemplate(
  template: IpTemplate,
  instanceName: string,
): IpTemplateRender {
  const name = instanceName.trim();
  if (name === "") throw new Error("Instance name is required.");
  const current = template.defaultInstanceName;
  const content = current === undefined
    ? template.body
    : template.body.replace(new RegExp(`\\b${current.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}\\b`, "u"), name);
  return { content, instanceName: name };
}
