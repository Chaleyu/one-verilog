import { Worker } from "node:worker_threads";
import * as path from "node:path";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { ToolRunner, ToolRunError } from "../core/ToolRunner";
import type { SlangPlan } from "./SlangPlan";
import type { SlangDesign } from "./SlangDesign";

export interface Capture { files: string[]; warnings: string }
export function compileInstances(plan: SlangPlan, executable: string, signal: AbortSignal, capture?:Capture): Promise<SlangDesign> {
  return runSlang(plan, executable, signal, false, capture);
}

export function preprocessSlang(plan: SlangPlan, executable: string, signal: AbortSignal): Promise<string> {
  return runSlang(plan, executable, signal, true);
}

function runSlang(plan: SlangPlan, executable: string, signal: AbortSignal, preprocess: true): Promise<string>;
function runSlang(plan: SlangPlan, executable: string, signal: AbortSignal, preprocess: false, capture?:Capture): Promise<SlangDesign>;
async function runSlang(plan: SlangPlan, executable: string, signal: AbortSignal, preprocess: boolean, capture?:Capture): Promise<string | SlangDesign> {
  if (plan.issues.length) throw new Error(plan.issues.join("\n"));
  signal.throwIfAborted();
  const runner = new ToolRunner();
  const temp = await mkdtemp(path.join(tmpdir(),"one-hdl-slang-"));
  try {
    const list = path.join(temp, "project.f");
    const file = path.join(temp, "design.json");
    await writeFile(list, plan.filelist, { flag: "wx" });
    const deps = path.join(temp,"dependencies");
    const result = await runner.run({
      executable, cwd: plan.root, timeoutMs: 60000, signal, maxOutputBytes: 64 * 1024 * 1024,
      args: preprocess ? ["-q", "-E", "--preprocess-source", "-f", list] : ["-q", "--disable-instance-caching", "--ignore-unknown-modules", "--ast-json-source-info",
        "--ast-json", file, ...(capture ? ["--all-deps",deps] : []), "-f", list],
    });
    signal.throwIfAborted();
    if (preprocess) return result.stdout;
    if (capture) {
      capture.warnings=result.stderr.slice(0,4096);
      capture.files=(await readFile(deps,"utf8")).split(/\r?\n/u).filter(Boolean).map(p=>path.resolve(plan.root,p));
    }
    const worker = new Worker(path.join(__dirname, "SlangWorker.js"), {
      workerData: { file, root: plan.root }, resourceLimits: { maxOldGenerationSizeMb: 512 },
    });
    const cancel = () => { void worker.terminate(); };
    try {
      return await new Promise<SlangDesign>((resolve, reject) => {
        worker.once("message", (value: SlangDesign | { error:string }) => {
          if ("error" in value) reject(new Error(value.error));
          else resolve(value);
        });
        worker.once("error", reject);
        worker.once("exit", code => reject(new Error(`Slang parser stopped (${code})`)));
        signal.addEventListener("abort", cancel, { once: true });
      });
    } finally {
      signal.removeEventListener("abort", cancel);
      await worker.terminate();
    }
  } catch (error) {
    if (error instanceof ToolRunError && error.details.stderr) {
      throw new Error(`Slang: ${error.details.stderr.slice(0,1800)}`);
    }
    throw error;
  } finally {
    runner.dispose();
    await rm(temp, { recursive: true, force: true });
  }
}
