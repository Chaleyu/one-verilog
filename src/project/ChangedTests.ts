import { stat, readFile } from "node:fs/promises";
import * as path from "node:path";
import { tokenizeSource } from "../navigation/SourceModel";
import { canonicalPath } from "./PathUtils";
import type { AffectedTestbench, ImpactAnalysis } from "./ImpactAnalysis";

export interface ChangedTest extends AffectedTestbench {
  readonly causes: string[];
}

export interface Dependencies {
  packages: string[];
  imports: string[];
  includes: string[];
}

export function dependencies(text: string): Dependencies {
  const result: Dependencies = { packages:[], imports:[], includes:[] };
  const tokens = tokenizeSource(text,"systemverilog");
  for (let i=0;i<tokens.length;i++) {
    const word = tokens[i].text;
    const next = tokens[i+1]?.text;
    if (word==="package") {
      const id = tokens[i+(next==="automatic" || next==="static" ? 2 : 1)];
      if (id?.identifier) result.packages.push(id.text);
    }
    if (tokens[i].identifier && next==="::") result.imports.push(word);
    if (word==="`" && next==="include") {
      const filename = tokens[i+2]?.text.match(/^"([^"]+)"$/)?.[1];
      if (filename) result.includes.push(filename);
    }
  }
  return result;
}

// Per workspace. Cache only literal dependencies, never whole source buffers.
export class DependencyCache {
  private readonly entries = new Map<string,{stamp:string; data:Dependencies}>();

  public invalidate(file: string): void { this.entries.delete(canonicalPath(file)); }

  public async collect(files: readonly string[], check: () => void): Promise<Map<string,Dependencies>> {
    const inputs = new Set(files.map(canonicalPath));
    for (const key of this.entries.keys()) if (!inputs.has(key)) this.entries.delete(key);
    const result = new Map<string,Dependencies>();
    for (let offset = 0; offset < files.length; offset += 24) {
      check();
      await Promise.all(files.slice(offset,offset+24).map(async file => {
        const key = canonicalPath(file);
        const info = await stat(file,{bigint:true});
        if (!info.isFile() || info.size > 16*1024*1024) throw new Error("Invalid or oversized input: " + file);
        const stamp = [info.ino,info.size,info.mtimeNs,info.ctimeNs].join("/");
        let entry = this.entries.get(key);
        if (entry?.stamp !== stamp) {
          entry = {stamp, data:dependencies(await readFile(file,"utf8"))};
          check();
          this.entries.set(key,entry);
        }
        result.set(file,entry.data);
      }));
    }
    check();
    return result;
  }
}

// Leave an input pending if a dependent test was not selected or not found.
export function coveredChanges(tests: readonly ChangedTest[], completed: readonly string[]): string[] {
  const passed = new Set(completed);
  const covered = new Set<string>(), pending = new Set<string>();
  for (const test of tests) {
    const set = passed.has(test.declarationId) ? covered : pending;
    test.causes.forEach(file=>set.add(file));
  }
  return [...covered].filter(file=>!pending.has(file));
}

// Instance edges alone miss changes to headers and imported package members.
// These additional file-level edges are conservative candidates, not coverage.
export function testsForChanges(analysis: ImpactAnalysis, sources: ReadonlyMap<string,string | Dependencies>,
    includes: readonly string[], changed: readonly string[]): ChangedTest[] {
  const keys = new Set([...sources.keys(), ...changed].map(canonicalPath));
  const dependents = new Map<string,Set<string>>();
  const packages = new Map<string,Set<string>>();
  const imports = new Map<string,Set<string>>();
  function add(map: Map<string,Set<string>>, key: string, value: string): void {
    if (!map.has(key)) map.set(key,new Set());
    map.get(key)!.add(value);
  }
  for (const [file,text] of sources) {
    if (/\.vhdl?$/i.test(file)) continue;
    const data = typeof text === "string" ? dependencies(text) : text;
    const name = canonicalPath(file);
    for (const pkg of data.packages) add(packages,pkg,name);
    for (const pkg of data.imports) add(imports,pkg,name);
    for (const filename of data.includes) {
      for (const dir of [path.dirname(file), ...includes]) {
        const candidate = canonicalPath(path.resolve(dir,filename));
        if (keys.has(candidate)) add(dependents,candidate,name);
      }
    }
  }
  for (const [pkg,users] of imports) {
    for (const file of packages.get(pkg) ?? []) for (const user of users) add(dependents,file,user);
  }
  const results = new Map<string,ChangedTest>();
  for (const cause of changed) {
    const reached = new Set([canonicalPath(cause)]);
    for (const file of reached) {
      for (const user of dependents.get(file) ?? []) reached.add(user);
      for (const test of analysis.affectedTestbenchesByFile(file)) {
        const previous = results.get(test.declarationId);
        if (!previous) results.set(test.declarationId,{ ...test, causes:[cause] });
        else if (!previous.causes.includes(cause)) previous.causes.push(cause);
      }
    }
  }
  return [...results.values()].sort((a,b) => a.name.localeCompare(b.name) || a.filePath.localeCompare(b.filePath));
}

export interface SimulationStep {
  label: string;
  command: string;
  args?: string[];
  options?: { cwd?: string };
}

export async function runSimulationSteps(steps: readonly SimulationStep[],
    execute: (step: SimulationStep) => Promise<number | undefined>): Promise<void> {
  if (!steps.length) throw new Error("No simulation tasks were generated.");
  for (const step of steps) {
    const code = await execute(step);
    if (code !== 0) throw new Error(step.label + (code === undefined ? " stopped without an exit code." : " failed with exit code " + code));
  }
}
