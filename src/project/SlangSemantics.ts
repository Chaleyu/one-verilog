import * as path from "node:path";
import type { Site } from "./SlangDesign";
import { tokenizeSource } from "../navigation/SourceModel";

export interface SemanticLocation {
  label: string;
  relation: string;
  site: Site;
}
export interface SemanticSymbol extends SemanticLocation {
  id: number;
  owner?: number;
  bases: number[];
  references: SemanticLocation[];
}
export interface SemanticIndex {
  symbols: Map<number, SemanticSymbol>;
  truncated: boolean;
}

type Node = Record<string, unknown>;
function isNode(value: unknown): value is Node {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function address(value: unknown): number | undefined {
  if (typeof value !== "string") return;
  const id = Number(value.split(" ", 1)[0]);
  return Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

// Slang addresses are local to one AST. Resolve relationships by address, never
// by bare name (two imported packages can export identically named classes).
export function indexSemantics(ast: unknown, root: string): SemanticIndex {
  const symbols = new Map<number, SemanticSymbol>();
  const refs: { to: number; location: SemanticLocation }[] = [];
  const seen = new Set<string>();
  const index = { symbols, truncated: false };
  const scopes = new Set(["Package","ClassType","GenericClassDef","Modport","InstanceBody","Subroutine"]);
  const visible = new Set([...scopes, "Definition","InterfacePort","ClassProperty","ModportPort",
    "TypeAlias","EnumValue","Parameter","TypeParameter","Variable","Net","ExplicitImport"]);
  function visit(value: unknown, owner?: SemanticSymbol): void {
    if (Array.isArray(value)) {
      for (const v of value) visit(v, owner);
      return;
    }
    if (!isNode(value)) return;
    const kind = String(value.kind ?? "");
    const name = typeof value.name === "string" ? value.name : "";
    const file = value.source_file ?? value.source_file_start;
    const line = Number(value.source_line ?? value.source_line_start);
    const site = typeof file === "string" && !file.startsWith("<") && line > 0
      ? { file: path.resolve(root,file), line, column: Number(value.source_column ?? value.source_column_start ?? 1) }
      : undefined;
    let scope = owner;
    const id = value.addr;
    if (site && name && typeof id === "number" && visible.has(kind)
        && !String(value.flags).includes("compiler_generated")) {
      if (symbols.has(id)) return;
      if (symbols.size >= 50000) { index.truncated = true; return; }
      let label = owner ? owner.label + "::" + name : name;
      if (kind === "ClassType" && owner?.relation === "GenericClassDef" && Array.isArray(value.members)) {
        const args = value.members.filter(isNode).filter(m => m.isPort && (m.kind === "TypeParameter" || m.kind === "Parameter"))
          .map(m => String(m.value ?? m.type ?? m.name).replace(/^\d+ /,""));
        label = owner.label + "#(" + args.join(", ") + ")";
      }
      const bases = [value.baseClass, ...(Array.isArray(value.implements) ? value.implements : [])]
        .map(address).filter((v): v is number => v !== undefined);
      const relation = String(value.definitionKind ?? value.subroutineKind ?? kind)
        + (value.direction ? " " + String(value.direction) : "")
        + (value.interfaceDef ? " " + String(value.interfaceDef) + (value.modport ? "." + String(value.modport) : "") : "");
      const symbol = { id, label, site, owner: owner?.id, bases, relation, references: [] };
      symbols.set(id,symbol);
      if (scopes.has(kind)) scope = symbol;
    }
    if (site) {
      for (const key of ["symbol","member","subroutine","package","import","internalSymbol","definition","type"]) {
        if (key === "type" && !name) continue;
        const to = address(value[key]);
        if (!to) continue;
        const use = [to,key,site.file,site.line,site.column].join("\0");
        if (seen.has(use)) continue;
        if (refs.length >= 100000) { index.truncated = true; break; }
        seen.add(use);
        refs.push({ to, location: { site, label: scope?.label ?? (name || kind), relation: kind + " · " + key } });
      }
    }
    for (const child of Object.values(value)) {
      if (child && typeof child === "object") visit(child,scope);
    }
  }
  visit(ast);
  for (const {to,location} of refs) symbols.get(to)?.references.push(location);
  return index;
}

// Keep each inheritance chain separate from similarly named sibling types.
export function relatedLocations(index: SemanticIndex, id: number): SemanticLocation[] {
  const selected = index.symbols.get(id);
  if (!selected) return [];
  const result: SemanticLocation[] = [{ ...selected, relation: "Definition · " + selected.relation }];
  const seen = new Set([id]);
  const queue = [selected];
  for (const current of queue) {
    for (const base of current.bases) {
      const parent = index.symbols.get(base);
      if (!parent || seen.has(base)) continue;
      seen.add(base);
      queue.push(parent);
      result.push({ ...parent, relation: "Base of " + current.label });
    }
  }
  const children = new Map<number, SemanticSymbol[]>();
  for (const item of index.symbols.values()) {
    if (item.owner !== undefined && seen.has(item.owner)) {
      result.push({ ...item, relation: (item.owner === id ? "Member · " : "Base member · ") + item.relation });
    }
    for (const base of item.bases) {
      if (!children.has(base)) children.set(base,[]);
      children.get(base)!.push(item);
    }
  }
  const derived = [selected];
  for (const current of derived) {
    for (const child of children.get(current.id) ?? []) {
      if (seen.has(child.id)) continue;
      seen.add(child.id);
      result.push({ ...child, relation: "Derived from " + current.label });
      derived.push(child);
    }
  }
  return result.concat(selected.references);
}

// Factory invocations are source evidence, not proof of the runtime type.
// The compiler normally replaces utils macros with generated registry code.
export function factorySites(file: string, text: string): SemanticLocation[] {
  const tokens = tokenizeSource(text,"systemverilog");
  const results: SemanticLocation[] = [];
  let line = 1, start = 0, end = text.indexOf("\n");
  const at = (i: number) => tokens[i]?.text;
  function add(i: number, label: string, relation: string): void {
    const offset = tokens[i].start;
    while (end >= 0 && end < offset) {
      start = end + 1;
      end = text.indexOf("\n",start);
      line++;
    }
    results.push({ label, relation, site:{ file, line, column:Buffer.byteLength(text.slice(start,offset))+1 } });
  }
  for (let i=0; i<tokens.length; i++) {
    const word = at(i);
    if (word === "`" && /^uvm_(object|component)_(?:param_)?(?:utils(?:_begin)?|registry)$/.test(at(i+1))
        && at(i+2) === "(" && tokens[i+3]?.identifier) {
      let j = i+3;
      while (at(j+1)==="::" && tokens[j+2]?.identifier) j += 2;
      add(i, text.slice(tokens[i+3].start,tokens[j].end), "Registration · " + at(i+1));
    } else if (word === "type_id" && at(i-1)==="::" && at(i+1)==="::" &&
        ["create","set_type_override","set_inst_override","get"].includes(at(i+2)) && at(i+3)==="(") {
      let j = i-2;
      if (at(j)===")") {
        let depth = 1;
        while (j > 0 && depth) {
          j--;
          if (at(j)===")") depth++;
          if (at(j)==="(") depth--;
        }
        if (depth || at(j-1)!=="#") continue;
        j -= 2;
      }
      if (!tokens[j]?.identifier) continue;
      while (at(j-1)==="::" && tokens[j-2]?.identifier) j -= 2;
      add(j, text.slice(tokens[j].start,tokens[i-2].end), "Factory · " + at(i+2));
    } else if (/^uvm_(object|component)_registry$/.test(word) && at(i+1)==="#" && at(i+2)==="(" && tokens[i+3]?.identifier) {
      let j = i+3;
      while (at(j+1)==="::" && tokens[j+2]?.identifier) j += 2;
      add(i,text.slice(tokens[i+3].start,tokens[j].end),"Registry type · " + word);
    } else if (/^set_(inst|type)_override_by_name$/.test(word) && at(i+1)==="(") {
      for (const k of [i+2,i+4]) {
        if (/^"[\w$:]+"$/.test(at(k))) add(k,at(k).slice(1,-1),"Factory · " + word);
      }
    } else if (word==="run_test" && at(i+1)==="(" && /^"[\w$:]+"/.test(at(i+2))) {
      add(i,at(i+2).slice(1,-1),"UVM · run_test");
    }
  }
  return results;
}
