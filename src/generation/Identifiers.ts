const VERILOG_KEYWORDS = new Set([
  "accept_on", "alias", "always", "always_comb", "always_ff", "always_latch",
  "and", "assert", "assign", "assume", "automatic", "before", "begin", "bind",
  "bins", "binsof", "bit", "break", "buf", "bufif0", "bufif1", "byte", "case",
  "casex", "casez", "cell", "chandle", "checker", "class", "clocking", "cmos",
  "config", "const", "constraint", "context", "continue", "cover", "covergroup",
  "coverpoint", "cross", "deassign", "default", "defparam", "design", "disable",
  "dist", "do", "edge", "else", "end", "endcase", "endchecker", "endclass",
  "endclocking", "endconfig", "endfunction", "endgenerate", "endgroup",
  "endinterface", "endmodule", "endpackage", "endprimitive", "endprogram",
  "endproperty", "endspecify", "endsequence", "endtable", "endtask", "enum",
  "event", "eventually", "expect", "export", "extends", "extern", "final",
  "first_match", "for", "force", "foreach", "forever", "fork", "forkjoin",
  "function", "generate", "genvar", "global", "highz0", "highz1", "if",
  "iff", "ifnone", "ignore_bins", "illegal_bins", "implements", "implies",
  "import", "incdir", "include", "initial", "inout", "input", "inside", "instance",
  "int", "integer", "interconnect", "interface", "intersect", "join", "join_any",
  "join_none", "large", "let", "liblist", "library", "local", "localparam",
  "logic", "longint", "macromodule", "matches", "medium", "modport", "module",
  "nand", "negedge", "nettype", "new", "nexttime", "nmos", "nor",
  "noshowcancelled", "not", "notif0", "notif1", "null", "or", "output",
  "package", "packed", "parameter", "pmos", "posedge", "primitive", "priority",
  "program", "property", "protected", "pull0", "pull1", "pulldown", "pullup",
  "pulsestyle_ondetect", "pulsestyle_onevent", "pure", "rand", "randc",
  "randcase", "randsequence", "rcmos", "real", "realtime", "ref", "reg",
  "reject_on", "release", "repeat", "restrict", "return", "rnmos", "rpmos",
  "rtran", "rtranif0", "rtranif1", "s_always", "s_eventually", "s_nexttime",
  "s_until", "s_until_with", "scalared", "sequence", "shortint", "shortreal",
  "showcancelled", "signed", "small", "soft", "solve", "specify", "specparam",
  "static", "string", "strong", "strong0", "strong1", "struct", "super",
  "supply0", "supply1", "sync_accept_on", "sync_reject_on", "table", "tagged",
  "task", "this", "throughout", "time", "timeprecision", "timeunit",
  "tran", "tranif0", "tranif1", "tri", "tri0", "tri1", "triand", "trior",
  "trireg", "type", "typedef", "union", "unique", "unique0", "unsigned",
  "until", "until_with", "untyped", "use", "uwire", "var", "vectored",
  "virtual", "void", "wait", "wait_order", "wand", "weak", "weak0", "weak1",
  "while", "wildcard", "wire", "with", "within", "wor", "xnor", "xor",
]);

const VHDL_KEYWORDS = new Set([
  "abs", "access", "after", "alias", "all", "and", "architecture", "array",
  "assert", "attribute", "begin", "block", "body", "buffer", "bus", "case",
  "component", "configuration", "constant", "context", "disconnect", "downto",
  "else", "elsif", "end", "entity", "exit", "file", "for", "force", "function",
  "generate", "generic", "group", "guarded", "if", "impure", "in", "inertial",
  "inout", "is", "label", "library", "linkage", "literal", "loop", "map",
  "mod", "nand", "new", "next", "nor", "not", "null", "of", "on", "open",
  "or", "others", "out", "package", "parameter", "port", "postponed",
  "procedure", "process", "protected", "pure", "range", "record", "register",
  "reject", "release", "rem", "report", "return", "rol", "ror", "select",
  "severity", "shared", "signal", "sla", "sll", "spectrum", "sra", "srl",
  "subtype", "then", "to", "transport", "type", "unaffected", "units", "until",
  "use", "variable", "wait", "when", "while", "with", "xnor", "xor",
]);

const SIMPLE_VERILOG_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_$]*$/;
const BASIC_VHDL_IDENTIFIER = /^[\p{L}][\p{L}\p{N}_]*$/u;

function withoutVerilogEscape(name: string): string {
  const trimmed = name.trim();
  if (!trimmed.startsWith("\\")) return trimmed;
  return trimmed.slice(1).trimEnd();
}

function withoutVhdlEscape(name: string): string {
  const trimmed = name.trim();
  return trimmed.startsWith("\\") && trimmed.endsWith("\\")
    ? trimmed.slice(1, -1)
    : trimmed;
}

export function isSafeVerilogIdentifier(name: string): boolean {
  return SIMPLE_VERILOG_IDENTIFIER.test(name)
    && !VERILOG_KEYWORDS.has(name);
}

export function isSafeVhdlBasicIdentifier(name: string): boolean {
  return BASIC_VHDL_IDENTIFIER.test(name)
    && !name.includes("__")
    && !name.endsWith("_")
    && !VHDL_KEYWORDS.has(name.toLowerCase());
}

export function verilogIdentifierIssue(name: string): string | undefined {
  const trimmed = name.trim();
  if (!trimmed) return "The identifier is empty.";
  const raw = withoutVerilogEscape(trimmed);
  if (!raw) return "The escaped identifier is empty.";
  if (/\s/u.test(raw)) {
    return "Verilog/SV escaped identifiers cannot contain whitespace.";
  }
  if (/[\0\r\n]/u.test(raw)) {
    return "The identifier contains a control character.";
  }
  return undefined;
}

export function vhdlIdentifierIssue(name: string): string | undefined {
  const trimmed = name.trim();
  if (!trimmed) return "The identifier is empty.";
  if (trimmed.startsWith("\\") !== trimmed.endsWith("\\")) {
    return "The VHDL extended identifier must end with a backslash.";
  }
  const raw = withoutVhdlEscape(trimmed);
  if (!raw) return "The escaped identifier is empty.";
  if (raw.includes("\\")) {
    return "A VHDL extended identifier cannot contain a backslash.";
  }
  if (/[\0\r\n]/u.test(raw)) {
    return "The identifier contains a control character.";
  }
  return undefined;
}

/** Return a Verilog/SV identifier token, including its required trailing space. */
export function escapeVerilogIdentifier(name: string): string {
  const raw = withoutVerilogEscape(name);
  return isSafeVerilogIdentifier(raw) ? raw : `\\${raw} `;
}

/** Return a VHDL basic or extended identifier token. */
export function escapeVhdlIdentifier(name: string): string {
  const trimmed = name.trim();
  if (trimmed.startsWith("\\") && trimmed.endsWith("\\")) {
    return trimmed;
  }
  const raw = withoutVhdlEscape(trimmed);
  return isSafeVhdlBasicIdentifier(raw) ? raw : `\\${raw}\\`;
}

export function verilogIdentifierBase(name: string): string {
  return withoutVerilogEscape(name);
}

export function vhdlIdentifierBase(name: string): string {
  return withoutVhdlEscape(name);
}

export function defaultInstanceName(
  declarationName: string,
  language: "verilog" | "systemverilog" | "vhdl",
): string {
  const base = language === "vhdl"
    ? vhdlIdentifierBase(declarationName)
    : verilogIdentifierBase(declarationName);
  return `u_${base}`;
}

export function defaultTestbenchName(
  declarationName: string,
  language: "verilog" | "systemverilog" | "vhdl",
): string {
  const base = language === "vhdl"
    ? vhdlIdentifierBase(declarationName)
    : verilogIdentifierBase(declarationName);
  return `${base}_tb`;
}

export function escapeIdentifier(
  name: string,
  language: "verilog" | "systemverilog" | "vhdl",
): string {
  return language === "vhdl"
    ? escapeVhdlIdentifier(name)
    : escapeVerilogIdentifier(name);
}
