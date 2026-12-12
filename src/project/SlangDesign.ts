import * as path from "node:path";

// Only consume the Slang AST fields needed for structure and connectivity.
// Addresses live for one compilation. Never persist them or use them as UI IDs.
interface Ast {
  kind: string;
  procedureKind?: string;
  name?: string;
  addr?: number;
  type?: string;
  source_file?: string;
  source_line?: number;
  source_column?: number;
  source_file_start?: string;
  source_line_start?: number;
  source_column_start?: number;
  members?: Ast[];
  connections?: Ast[];
  port?: Ast;
  direction?: string;
  expr?: Ast;
  body?: Ast;
  value?: string | Ast;
  constant?: string;
  symbol?: string;
  assignment?: Ast;
  initializer?: Ast;
  left?: Ast;
  right?: Ast;
  selector?: Ast;
  operand?: Ast;
  operands?: Ast[];
  netReferences?: Ast[];
  isUninstantiated?: boolean;
  range?: string;
  definitionName?: string;
  modport?: string;
  ifaceInstance?: string;
  loopVariable?: string;
  selectionKind?: string;
}
export interface Site { file: string; line: number; column: number }
export interface Scope {
  path: string;
  type: string;
  kind: string;
  parent?: string;
  parameters: string[];
  site?: Site;
  definition?: Site;
  children: Scope[];
}
export interface Endpoint {
  path: string;
  scope: string;
  name: string;
  width?: number;
  direction?: string;
  site?: Site;
}
export interface Connection {
  from: string;
  to: string;
  source: string;
  site?: Site;
  fromSlice?: string;
  toSlice?: string;
  bidirectional: boolean;
}
export interface SlangDesign {
  roots: Scope[];
  signals: Map<string, Endpoint>;
  edges: Connection[];
  unresolved: string[];
  stops: Map<string, string[]>;
}

function packedWidth(type?: string): number | undefined {
  const match = /^(logic|bit|reg|byte|shortint|int|integer|longint|time)(?: (?:signed|unsigned))?((?:\[-?\d+:-?\d+\])*)$/.exec(type ?? "");
  if (!match) return undefined;
  const sizes: Record<string, number> = { byte: 8, shortint: 16, int: 32, integer: 32, longint: 64, time: 64 };
  let width = sizes[match[1]] ?? 1;
  for (const m of match[2].matchAll(/\[(-?\d+):(-?\d+)\]/g)) width *= Math.abs(Number(m[1])-Number(m[2])) + 1;
  return Number.isSafeInteger(width) ? width : undefined;
}

interface Ref { path: string; slice?: string }
const symbolId = (ref?: string): string => ref?.split(" ")[0] ?? "";
const literal = (node?: Ast): string | undefined => node?.constant ?? (typeof node?.value === "string" ? node.value : undefined);

export function readSlangDesign(text: string, root: string): SlangDesign {
  const ast: { design?: Ast } = JSON.parse(text);
  if (ast.design?.kind !== "Root" || !Array.isArray(ast.design.members)) throw new Error("Invalid Slang design AST");
  const result: SlangDesign = { roots: [], signals: new Map(), edges: [], unresolved: [], stops: new Map() };
  const scopes = new Map<string, Scope>();
  const symbols = new Map<string, string>();
  const interfaces = new Map<string, { scope: Scope; body: Ast }>();
  const pending: Array<{ scope: Scope; node: Ast }> = [];
  const site = (n?: Ast): Site | undefined => {
    const file = n?.source_file ?? n?.source_file_start;
    const line = n?.source_line ?? n?.source_line_start;
    if (!file || !line || file.startsWith("<")) return undefined;
    return { file: path.resolve(root, file), line, column: n?.source_column ?? n?.source_column_start ?? 1 };
  };
  function stop(reason: string, ...refs: Ref[]): void {
    if (result.unresolved.length < 500) result.unresolved.push(reason);
    for (const ref of refs) {
      const items = result.stops.get(ref.path) ?? [];
      if (items.length < 50) items.push(reason);
      result.stops.set(ref.path, items);
    }
  }
  function register(scope: Scope, node: Ast): void {
    const name = node.name;
    if (!name) return;
    const key = scope.path + "." + name;
    if (node.addr) symbols.set(String(node.addr), key);
    if (!result.signals.has(key)) result.signals.set(key, {
      path: key, name, scope: scope.path, width: packedWidth(node.type), direction: node.direction, site: site(node),
    });
  }
  function walk(node: Ast, parent?: Scope, label = node.name, depth = 0): void {
    if (node.isUninstantiated) return;
    if (depth > 128) throw new Error("Slang hierarchy exceeds 128 levels");
    if (!label) { stop(`Unnamed scope under ${parent?.path ?? "root"}`); return; }
    const full = parent ? parent.path + (label.startsWith("[") ? "" : ".") + label : label;
    const body = node.kind === "Instance" ? node.body : node;
    if (!body || typeof body !== "object") throw new Error("Expected expanded instance bodies. Use --disable-instance-caching.");
    const scope: Scope = {
      path: full, parent: parent?.path, kind: node.kind, type: node.definitionName ?? body.name ?? node.kind,
      parameters: [], site: site(node), definition: site(body), children: [],
    };
    if (scopes.has(full)) throw new Error(`Ambiguous scope: ${full}`);
    scopes.set(full,scope);
    (parent?.children ?? result.roots).push(scope);
    if (node.kind === "UninstantiatedDef") { stop(`${full}: unresolved ${scope.type}`); return; }
    if (node.kind === "Instance") {
      interfaces.set(String(node.addr), { scope, body });
      pending.push({ scope, node });
    }
    const members = body.members ?? [];
    const range = /^\[(-?\d+):(-?\d+)\]$/.exec(node.range ?? "");
    for (const [index, member] of members.entries()) {
      if (member.kind === "Parameter") {
        scope.parameters.push(`${member.name}=${literal(member) ?? "?"}`);
      } else if (["Port", "Net", "Variable"].includes(member.kind)) {
        register(scope, member);
        if (member.initializer) pending.push({ scope, node: member });
      } else if (["Instance", "InstanceArray", "GenerateBlock", "GenerateBlockArray", "UninstantiatedDef"].includes(member.kind)) {
        let name = member.name;
        if (node.kind === "InstanceArray" && range) {
          // Slang stores elements starting at the right-hand (least significant) index.
          const right = Number(range[2]);
          name = `[${right + Math.sign(Number(range[1])-right)*index}]`;
        }
        if (node.kind === "GenerateBlockArray") {
          const variable = node.loopVariable?.split(" ")[1];
          const value = literal(member.members?.find(m => m.kind === "Parameter" && m.name === variable));
          if (value !== undefined) name = `[${value}]`;
        }
        walk(member, scope, name, depth + 1);
      } else if (["ContinuousAssign","ProceduralBlock","NetAlias"].includes(member.kind)) {
        pending.push({ scope, node: member });
      }
    }
  }
  for (const member of ast.design.members) if (member.kind === "Instance") walk(member);
  if (!result.roots.length) throw new Error("Slang produced no top-level instances");
  function link(a: Ref, b: Ref, source: string, origin: Ast, both = false): void {
    if (result.edges.length >= 200000) throw new Error("Connectivity exceeds 200000 edges");
    result.edges.push({ from: a.path, to: b.path, fromSlice: a.slice, toSlice: b.slice,
      site: site(origin), source, bidirectional: both });
  }
  // Resolve modport symbols in the consuming instance, even when siblings share the same interface.
  const locals = new Map<string, Map<string, string>>();
  for (const { scope, node } of pending) {
    for (const conn of node.connections ?? []) {
      if (conn.port?.kind !== "InterfacePort") continue;
      const target = interfaces.get(symbolId(conn.ifaceInstance));
      const mod = target?.body.members?.find(m => m.kind === "Modport" && m.name === conn.port?.modport);
      if (!target || !mod) { stop(`${scope.path}.${conn.port.name}: unresolved interface or modport`); continue; }
      const local = locals.get(scope.path) ?? new Map<string, string>();
      locals.set(scope.path, local);
      for (const field of mod.members ?? []) {
        const name = `${conn.port.name}.${field.name}`;
        const external = target.scope.path + "." + field.name;
        if (!result.signals.has(external)) { stop(`Unknown modport member ${external}`); continue; }
        register(scope, { ...field, name, addr: undefined });
        const internal = scope.path + "." + name;
        local.set(String(field.addr), internal);
        const [a,b] = field.direction === "Out" ? [internal, external] : [external, internal];
        link({path:a},{path:b},`modport ${mod.name} ${field.direction}`,node,field.direction === "InOut");
      }
    }
  }
  for (const { scope, node } of pending) {
    function refs(expr?: Ast): Ref[] {
      if (!expr) return [];
      switch (expr.kind) {
        case "Conversion": return refs(expr.operand);
        case "Assignment": return refs(expr.left);
        case "Concatenation": return expr.operands?.flatMap(refs) ?? [];
        case "NamedValue":
        case "HierarchicalValue": {
          const id = symbolId(expr.symbol);
          let owner: Scope | undefined = scope;
          let name: string | undefined;
          while (owner && !name) {
            name = locals.get(owner.path)?.get(id);
            if (!owner.parent) break;
            owner = scopes.get(owner.parent);
          }
          name ??= symbols.get(id);
          return name ? [{ path: name }] : [];
        }
        case "ElementSelect":
        case "RangeSelect": {
          const base = typeof expr.value === "object" ? refs(expr.value) : [];
          const left = literal(expr.selector ?? expr.left), right = literal(expr.right);
          if (!left || (expr.kind === "RangeSelect" && (!right || expr.selectionKind !== "Simple"))) {
            stop(`${scope.path}: dynamic or indexed selection`, ...base);
            return [];
          }
          return base.map(item => ({ path: item.path, slice: (item.slice ?? "") + "[" + left + (right ? ":"+right : "") + "]" }));
        }
        default: return [];
      }
    }
    function connect(left: Ref[], right: Ref[], source: string, origin: Ast, both = false): void {
      if (!left.length || !right.length || (left.length > 1 && right.length > 1)) {
        stop(`${scope.path}: ${source} · opaque, constant or unconnected`, ...left, ...right);
        return;
      }
      for (const a of left) for (const b of right) link(a,b,source,origin,both);
    }
    function assignment(expr: Ast): void {
      if (expr.kind === "Assignment") {
        connect(refs(expr.right),refs(expr.left),node.procedureKind ?? "assign",expr);
        return;
      }
      for (const field of Object.values(expr)) {
        if (Array.isArray(field)) field.forEach(value => { if (value?.kind) assignment(value); });
        else if (field && typeof field === "object" && "kind" in field) assignment(field as Ast);
      }
    }
    for (const conn of node.connections ?? []) {
      const port = conn.port;
      if (!port || port.kind === "InterfacePort") continue;
      const inside = [{ path: scope.path + "." + port.name }];
      const outside = refs(conn.expr);
      const out = port.direction === "Out";
      connect(out ? inside : outside, out ? outside : inside, `port ${port.direction}`,
        site(conn.expr) ? conn.expr! : node, port.direction === "InOut" || port.direction === "Ref");
    }
    if (node.assignment) assignment(node.assignment);
    if (node.kind === "ProceduralBlock" && node.body) assignment(node.body);
    if (node.initializer) connect(refs(node.initializer), [{path:scope.path+"."+node.name}], "initializer",node);
    if (node.netReferences) {
      const [head,...rest] = node.netReferences;
      for (const item of rest) connect(refs(head),refs(item),"alias",node,true);
    }
  }
  return result;
}

export function traceInstance(design: SlangDesign, start: string, maxDepth = 24, maxLinks = 500) {
  if (!design.signals.has(start)) throw new Error(`Unknown instance signal: ${start}`);
  const links: { edge: Connection; depth: number; role: "driver" | "load" }[] = [];
  const reasons = new Set<string>();
  const seen = new Set<Connection>();
  for (const role of ["driver","load"] as const) {
    const adjacent = new Map<string, { edge: Connection; next: string }[]>();
    function add(key: string, next: string, edge: Connection): void {
      const group = adjacent.get(key) ?? [];
      group.push({ edge, next });
      adjacent.set(key, group);
    }
    for (const edge of design.edges) {
      const [a,b] = role === "driver" ? [edge.to, edge.from] : [edge.from, edge.to];
      add(a,b,edge);
      if (edge.bidirectional) add(b,a,edge);
    }
    const visited = new Set([start]);
    const queue = [{key:start, depth:0}];
    for (const { key, depth } of queue) {
      for (const reason of design.stops.get(key) ?? []) reasons.add(reason);
      for (const {edge,next} of adjacent.get(key) ?? []) {
        if (links.length >= maxLinks) { reasons.add("Link limit"); break; }
        if (depth >= maxDepth) { reasons.add("Depth limit"); break; }
        if (!seen.has(edge)) { links.push({ edge, depth:depth+1, role }); seen.add(edge); }
        if (!visited.has(next)) { visited.add(next); queue.push({key:next,depth:depth+1}); }
      }
    }
  }
  return { start, links, reasons: [...reasons] };
}
