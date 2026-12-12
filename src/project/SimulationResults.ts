import * as path from "node:path";
import { ToolRunError, ToolRunner } from "../core/ToolRunner";
import { buildValidationInvocation, resolveValidationExecutable } from "../validation/launcher";
import { parseIcarusDiagnostics, parseXvlogDiagnostics } from "../validation/parsers";
import type { ValidationDiagnostic } from "../validation/types";
import { isWithinRoot } from "./PathUtils";
import type { SimulationStep } from "./ChangedTests";

export interface StepResult {
  label: string;
  exitCode?: number;
  status: "passed" | "failed" | "cancelled";
  elapsedMs: number;
  output: string;
  diagnostics: ValidationDiagnostic[];
}

export interface TestResult {
  name: string;
  causes: string[];
  steps: StepResult[];
  waves: Map<string,string>;
  stale?: boolean;
}

export function simulationDiagnostics(output: string, baseDirectory: string): ValidationDiagnostic[] {
  const context = { baseDirectory };
  const diagnostics = [...parseXvlogDiagnostics(output,context)];
  for (const raw of output.split(/\r?\n/)) {
    const line = raw.trim();
    // Icarus can report $error with exit code zero. Keep runtime messages
    // separate from compiler syntax diagnostics and the following Time line.
    const runtime = /^(ERROR|FATAL|WARNING):\s+(.+?\.s?vh?):(\d+):\s*(.*)$/i.exec(line);
    if (runtime) {
      diagnostics.push({
        path:path.resolve(baseDirectory,runtime[2]), line:Math.max(1,Number(runtime[3])), column:1,
        severity:runtime[1].toLowerCase()==="warning" ? "warning" : "error",
        message:runtime[4] || runtime[1], source:"iverilog", code:"simulation",
      });
    } else if (!/^(ERROR|FATAL|WARNING|INFO):/i.test(line) && /^.+?\.s?vh?:\d+:/i.test(line)) {
      diagnostics.push(...parseIcarusDiagnostics(line,context));
    }
  }
  return diagnostics.filter(d => isWithinRoot(baseDirectory,d.path) && /\.s?vh?$/i.test(d.path));
}

export function changedWaves(before: ReadonlyMap<string,string>, after: ReadonlyMap<string,string>): Map<string,string> {
  return new Map([...after].filter(([file,stamp]) => before.get(file) !== stamp));
}

export async function executeSimulationStep(root: string, step: SimulationStep, signal: AbortSignal): Promise<StepResult> {
  const start = Date.now();
  const runner = new ToolRunner();
  let output = "", exitCode: number | undefined;
  let failed = false;
  try {
    const expand = (value: string) => value.replaceAll("${workspaceFolder}",() => root);
    const cwd = expand(step.options?.cwd ?? root);
    if (!path.isAbsolute(cwd) || !isWithinRoot(root,cwd)) throw new Error("Invalid simulation working directory.");
    const command = expand(step.command);
    if (!command.trim()) throw new Error("Empty simulation executable.");
    const args = (step.args ?? []).map(expand);
    // Reuse the vetted Windows launcher for native Vivado .bat/.cmd wrappers.
    const resolved = resolveValidationExecutable({
      backendId:"iverilog", configuration:{enabled:true, executable:command},
    });
    if (!resolved.executable && !resolved.launcher) throw new Error("Cannot resolve simulation executable: " + command);
    const invocation = buildValidationInvocation(resolved,args,cwd);
    const result = await runner.run({
      executable:invocation.executable, args:invocation.args, cwd, signal,
      env:invocation.environment ? {...process.env,...invocation.environment} : undefined,
      timeoutMs:600000, maxOutputBytes:8*1024*1024,
    });
    exitCode = result.exitCode;
    output = [result.stdout,result.stderr].filter(Boolean).join("\n");
  } catch (error) {
    failed = true;
    if (error instanceof ToolRunError) {
      exitCode = error.details.exitCode ?? undefined;
      output = [error.details.stdout,error.details.stderr,error.message].filter(Boolean).join("\n");
    } else output = error instanceof Error ? error.message : String(error);
  } finally {
    runner.dispose();
  }
  const diagnostics = simulationDiagnostics(output,root);
  failed ||= diagnostics.some(d => d.severity === "error") || /^(?:ERROR|FATAL):\s/im.test(output);
  return { label:step.label, status:signal.aborted ? "cancelled" : failed ? "failed" : "passed", exitCode,
    elapsedMs:Date.now()-start, output, diagnostics };
}
