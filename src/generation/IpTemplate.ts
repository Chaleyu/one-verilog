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

function parseVerilogPorts(body: string): readonly IpTemplatePort[] {
  const ports: IpTemplatePort[] = [];
  const pattern = /\.(\w+)\s*\(\s*([^)]*?)\s*\)/gu;
  for (const match of body.matchAll(pattern)) {
    ports.push({ name: match[1], expression: match[2].trim() });
  }
  return ports;
}

function parseVhdlPorts(body: string): readonly IpTemplatePort[] {
  const ports: IpTemplatePort[] = [];
  const pattern = /(\w+)\s*=>\s*([^,;)]*)/gu;
  for (const match of body.matchAll(pattern)) {
    if (match[1].toLowerCase() === "port") continue;
    ports.push({ name: match[1], expression: match[2].trim() });
  }
  return ports;
}

function parseParameters(body: string): readonly IpTemplateParameter[] {
  const parameters: IpTemplateParameter[] = [];
  const pattern = /\.(\w+)\s*\(\s*([^)]*?)\s*\)/gu;
  for (const match of body.matchAll(pattern)) {
    // Parameter assignments are only recognized inside the #(...) header.
    const before = body.slice(0, match.index);
    const hash = before.lastIndexOf("#");
    if (hash < 0 || before.slice(hash).includes(";")) continue;
    parameters.push({ name: match[1], value: match[2].trim() });
  }
  return parameters;
}

/** Extract the default instance name after a module/entity type token. */
function defaultInstanceName(body: string): string | undefined {
  const verilog = /\b(?:module|entity)\s+\w+\s*(?:#\s*\([^)]*\)\s*)?(\w+)\s*\(/iu.exec(body);
  if (verilog) return verilog[1];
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
  const parameters = language === "vhdl" ? [] : parseParameters(body);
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
