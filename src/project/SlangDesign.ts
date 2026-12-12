import { indexSemantics, type SemanticIndex } from "./SlangSemantics";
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
  ports?: { expr?: Ast }[];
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
  range?: string;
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
  semantics: SemanticIndex;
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
interface Span { left: number; right: number }
function span(endpoint: Endpoint | undefined, slice?: string): Span | undefined {
  const value = slice ?? endpoint?.range;
  if (!value) return endpoint?.width ? { left: endpoint.width-1, right: 0 } : undefined;
  const match = /^\[(-?\d+)(?::(-?\d+))?\]$/.exec(value);
  return match ? { left:Number(match[1]), right:Number(match[2] ?? match[1]) } : undefined;
}
const size = (s: Span) => Math.abs(s.left - s.right) + 1;
const indexAt = (s: Span, offset: number) => s.right + Math.sign(s.left-s.right)*offset;

// Align packed bits from the least significant end, including ascending declarations.
function part(s: Span, offset: number, count: number): Span {
  return { left:indexAt(s,offset+count-1), right:indexAt(s,offset) };
}
const symbolId = (ref?: string): string => ref?.split(" ")[0] ?? "";
const literal = (node?: Ast): string | undefined => node?.constant ?? (typeof node?.value === "string" ? node.value : undefined);

export function readSlangDesign(text: string, root: string): SlangDesign {
  const ast: { design?: Ast } = JSON.parse(text);
  if (ast.design?.kind !== "Root" || !Array.isArray(ast.design.members)) throw new Error("Invalid Slang design AST");
  const result: SlangDesign = { semantics: indexSemantics(ast, root), roots: [], signals: new Map(), edges: [], unresolved: [], stops: new Map() };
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
      range: node.type?.match(/(?:\[-?\d+:-?\d+\])+$/)?.[0],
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
    if (node.kind === "UninstantiatedDef") { pending.push({scope,node}); return; }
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
        case "Concatenation": {
          const parts = expr.operands?.map(refs) ?? [];
          if (parts.some(p => !p.length)) {
            stop(`${scope.path}: opaque concatenation`, ...parts.flat());
            return [];
          }
          return parts.flat();
        }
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
        default: {
          const inputs: Ref[] = [];
          for (const field of Object.values(expr)) {
            if (Array.isArray(field)) for (const value of field) {
              if (value?.kind) inputs.push(...refs(value));
            }
            else if (field && typeof field === "object" && "kind" in field) inputs.push(...refs(field as Ast));
          }
          if (inputs.length) stop(`${scope.path}: opaque ${expr.kind}`, ...inputs);
          return [];
        }
      }
    }
    function connect(left: Ref[], right: Ref[], source: string, origin: Ast, both = false): void {
      if (!left.length || !right.length) {
        stop(`${scope.path}: ${source} · opaque, constant or unconnected`, ...left, ...right);
        return;
      }
      if (left.length === 1 && right.length === 1) {
        link(left[0],right[0],source,origin,both);
        return;
      }
      const segments = (items: Ref[]) => items.map(ref => ({ref, bits:span(result.signals.get(ref.path),ref.slice)}));
      const a = segments(left), b = segments(right);
      const total = (items: typeof a) => items.reduce((n,s) => n + (s.bits ? size(s.bits) : NaN),0);
      if (total(a) !== total(b)) {
        stop(`${scope.path}: ambiguous concatenation width`, ...left, ...right);
        return;
      }
      const region = (segment: typeof a[number], used:number, count:number) => {
        const bits = segment.bits!;
        if (size(bits) === count) return segment.ref;
        const slice = part(bits,size(bits)-used-count,count);
        return { path:segment.ref.path, slice:`[${slice.left}:${slice.right}]` };
      };
      let i=0, j=0, usedA=0, usedB=0;
      while (i<a.length && j<b.length) {
        const na=size(a[i].bits!), nb=size(b[j].bits!);
        const count=Math.min(na-usedA,nb-usedB);
        link(region(a[i],usedA,count),region(b[j],usedB,count),source,origin,both);
        usedA+=count;
        usedB+=count;
        if (usedA===na) { i++; usedA=0; }
        if (usedB===nb) { j++; usedB=0; }
      }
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
    if (node.kind === "UninstantiatedDef") {
      stop(`${scope.path}: unresolved ${scope.type}`, ...(node.ports ?? []).flatMap(p => refs(p.expr)));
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
    const queue: {key:string; depth:number; bits?:Span}[] = [{key:start, depth:0}];
    for (const { key, depth, bits } of queue) {
      for (const reason of design.stops.get(key) ?? []) reasons.add(reason);
      for (const {edge,next} of adjacent.get(key) ?? []) {
        const forward = key === edge.from;
        const here = span(design.signals.get(key),forward ? edge.fromSlice : edge.toSlice);
        const there = span(design.signals.get(next),forward ? edge.toSlice : edge.fromSlice);
        let selected = there;
        if (bits) {
          if (!here || !there) { reasons.add(`${key}: unknown slice mapping`); continue; }
          const low = Math.max(Math.min(bits.left,bits.right),Math.min(here.left,here.right));
          const high = Math.min(Math.max(bits.left,bits.right),Math.max(here.left,here.right));
          if (low > high) continue;
          if (size(here) !== size(there)) { reasons.add(`${key}: width conversion`); continue; }
          selected = part(there,Math.min(Math.abs(low-here.right),Math.abs(high-here.right)),high-low+1);
        }
        const nextSlice = forward ? edge.toSlice : edge.fromSlice;
        if (!seen.has(edge) && links.length >= maxLinks) { reasons.add("Link limit"); break; }
        if (depth >= maxDepth) { reasons.add("Depth limit"); break; }
        if (!seen.has(edge)) { links.push({ edge, depth:depth+1, role }); seen.add(edge); }
        if (nextSlice && !selected) { reasons.add(`${next}: unsupported slice`); continue; }
        const range = nextSlice || bits ? selected : undefined;
        const visit = range ? `${next}[${range.left}:${range.right}]` : next;
        if (visited.has(next) || visited.has(visit)) continue;
        if (queue.length > maxLinks) { reasons.add("Link limit"); break; }
        visited.add(visit);
        queue.push({key:next,depth:depth+1,bits:range});
      }
    }
  }
  return { start, links, reasons: [...reasons] };
}
