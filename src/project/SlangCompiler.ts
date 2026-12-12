import { Worker } from "node:worker_threads";
import * as path from "node:path";
import { stat, mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { ToolResolver } from "../core/ToolResolver";
import { ToolRunner, ToolRunError } from "../core/ToolRunner";
import type { SlangPlan } from "./SlangPlan";
import type { SlangDesign } from "./SlangDesign";

export async function compileInstances(plan: SlangPlan, configured: string, signal: AbortSignal): Promise<SlangDesign> {
  if (plan.issues.length) throw new Error(plan.issues.join("\n"));
  const executable = configured && (await stat(configured)).isFile() ? configured
    : (await new ToolResolver().resolve({ name: "slang", explicitDirectory: configured })).executable;
  if (!executable) throw new Error("Set hdlToolkit.validation.slang.path to Slang CLI. Static hierarchy remains available.");
  const runner = new ToolRunner();
  const temp = await mkdtemp(path.join(tmpdir(),"one-verilog-slang-"));
  try {
    const list = path.join(temp, "project.f");
    await writeFile(list, plan.filelist, { flag: "wx" });
    const result = await runner.run({
      executable, cwd: plan.root, timeoutMs: 60000, signal, maxOutputBytes: 64 * 1024 * 1024,
      args: ["-q", "--disable-instance-caching", "--ignore-unknown-modules", "--ast-json-source-info",
        "--ast-json", "-", "-f", list],
    });
    signal.throwIfAborted();
    const worker = new Worker(path.join(__dirname, "SlangWorker.js"), {
      workerData: { text: result.stdout, root: plan.root }, resourceLimits: { maxOldGenerationSizeMb: 512 },
    });
    const cancel = () => { void worker.terminate(); };
    try {
      return await new Promise<SlangDesign>((resolve, reject) => {
        worker.once("message", resolve);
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
