import { PinCheckInputError } from "./types";

export function tclQuote(value: string | number | boolean): string {
  const text = String(value).replaceAll("\\", "/");
  return quoted(text);
}

export function tclLiteral(value: string | number | boolean): string {
  return quoted(String(value));
}

function quoted(text: string): string {
  if (/[\r\n\0]/u.test(text)) {
    throw new PinCheckInputError(
      "INVALID_TCL_VALUE",
      "Multiline or NUL Tcl values are not supported",
    );
  }
  return `"${text.replace(/([\\"$[\]])/gu, "\\$1")}"`;
}

export function tclRegexAnchored(value: string): string {
  return `^${value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}$`;
}
