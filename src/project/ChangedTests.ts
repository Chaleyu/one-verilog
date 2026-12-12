import * as path from "node:path";
import { tokenizeSource } from "../navigation/SourceModel";
import { canonicalPath } from "./PathUtils";
import type { AffectedTestbench, ImpactAnalysis } from "./ImpactAnalysis";

export interface ChangedTest extends AffectedTestbench {
  readonly causes: string[];
}

// Instance edges alone miss changes to headers and imported package members.
// These additional file-level edges are conservative candidates, not coverage.
export function testsForChanges(analysis: ImpactAnalysis, sources: ReadonlyMap<string,string>,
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
    const tokens = tokenizeSource(text,"systemverilog");
    const name = canonicalPath(file);
    for (let i=0;i<tokens.length;i++) {
      const word = tokens[i].text;
      const next = tokens[i+1]?.text;
      if (word==="package") {
        const id = tokens[i+(next==="automatic" || next==="static" ? 2 : 1)];
        if (id?.identifier) add(packages,id.text,name);
      }
      if (tokens[i].identifier && next==="::") add(imports,word,name);
      if (word==="`" && next==="include") {
        const filename = tokens[i+2]?.text.match(/^"([^"]+)"$/)?.[1];
        if (!filename) continue;
        for (const dir of [path.dirname(file), ...includes]) {
          const candidate = canonicalPath(path.resolve(dir,filename));
          if (keys.has(candidate)) add(dependents,candidate,name);
        }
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
