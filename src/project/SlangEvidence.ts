import { createHash, randomUUID } from "node:crypto";
import * as path from "node:path";
import { readFile, stat, realpath, mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { ToolRunner, ToolRunError } from "../core/ToolRunner";
import type { SlangPlan } from "./SlangPlan";
import type { CoreReport } from "./CoreProject";
import { canonicalPath, isWithinRoot } from "./PathUtils";
import { compileInstances, type Capture } from "./SlangCompiler";
import type { SlangDesign } from "./SlangDesign";

const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
export interface CompilationEvidence {
  batch: string;
  state: "compiling" | "failed" | "compiled" | "stale";
  tool: string;
  version: string;
  generation: number;
  top?: string;
  args: string[];
  inputDigest?: string;
  sources: Record<string, string>;
  diagnostics?: string;
  instances?: number;
  semanticSymbols?: number;
  unresolved?: number;
}

export async function toolVersion(executable: string, root: string, signal: AbortSignal) {
  const runner = new ToolRunner();
  try {
    const version = (
      await runner.run({
        executable,
        args: ["--version"],
        cwd: root,
        timeoutMs: 5000,
        maxOutputBytes: 8192,
        signal,
      })
    ).stdout.trim();
    if (!/^slang version \S+/iu.test(version)) throw new Error("Unrecognized Slang CLI");
    return version;
  } finally {
    runner.dispose();
  }
}

async function hashes(root: string, files: string[], signal: AbortSignal) {
  const result: Record<string, string> = Object.create(null);
  const base = await realpath(root);
  for (const file of new Set(files)) {
    signal.throwIfAborted();
    if (!isWithinRoot(base, await realpath(file)))
      throw new Error("Compiler dependency outside workspace: " + file);
    const key = path.relative(root, file).split(path.sep).join("/");
    result[key] = digest(await readFile(file));
  }
  return result;
}

// The batch is also retained on failure, but only a current successful AST can be browsed.
export async function compileBatch(
  plan: SlangPlan,
  tool: string,
  signal: AbortSignal,
  publish: (e: CompilationEvidence) => void,
): Promise<{ design: SlangDesign; evidence: CompilationEvidence }> {
  const args = [
    "-q",
    "--disable-instance-caching",
    "--ignore-unknown-modules",
    "--ast-json-source-info",
    ...plan.args,
  ];
  const evidence: CompilationEvidence = {
    batch: randomUUID(),
    tool,
    version: "",
    generation: plan.generation,
    top: plan.top,
    args,
    sources: {},
    state: "compiling",
  };
  publish(evidence);
  try {
    evidence.version = await toolVersion(tool, plan.root, signal);
    evidence.sources = await hashes(plan.root, plan.files, signal);
    const capture: Capture = { files: [], warnings: "" };
    const design = await compileInstances(plan, tool, signal, capture);
    const sources = await hashes(plan.root, [...plan.files, ...capture.files], signal);
    if (Object.entries(evidence.sources).some(([file, sha]) => sources[file] !== sha))
      throw new Error("Sources changed during compilation");
    evidence.sources = sources;
    evidence.inputDigest = digest(JSON.stringify([evidence.version, args, sources]));
    evidence.diagnostics = capture.warnings;
    evidence.semanticSymbols = design.semantics.symbols.size;
    evidence.unresolved = design.unresolved.length;
    const stack = [...design.roots];
    evidence.instances = 0;
    while (stack.length) {
      const item = stack.pop()!;
      evidence.instances++;
      stack.push(...item.children);
    }
    evidence.state = "compiled";
    return { design, evidence };
  } catch (error) {
    evidence.state = signal.aborted ? "stale" : "failed";
    evidence.diagnostics = String(error).slice(0, 4096);
    throw error;
  }
}

/** Compare inputs rather than treating an editor generation as a content hash. */
export function compareInputs(plan: SlangPlan, evidence: CompilationEvidence, report: CoreReport) {
  if (!report.sourceDigests) throw new Error("The active Core has no source hashes.");
  const local = (file: string) => path.relative(plan.root, file).split(path.sep).join("/") || ".";
  const hashes = report.sourceDigests;
  const compared = Object.keys(evidence.sources).filter((name) => Object.hasOwn(hashes, name));
  const differences = compared.filter((name) => hashes[name] !== evidence.sources[name]);
  const same = (a: readonly string[], b: readonly string[]) =>
    a.length === b.length && a.every((value, index) => value === b[index]);
  const units = report.sources.map((s) => s.path).filter((name) => !/\.s?vh$/iu.test(name));
  return {
    revision: report.revision,
    completeness: report.completeness,
    inputDigest: report.inputDigest,
    compared: compared.length,
    differences,
    onlyInSlang: Object.keys(evidence.sources).filter((name) => !Object.hasOwn(hashes, name)),
    onlyInCore: Object.keys(hashes).filter((name) => !Object.hasOwn(evidence.sources, name)),
    sameTop: (plan.top ?? null) === report.top,
    sameSourceOrder: same(plan.files.map(local), units),
    sameIncludeOrder: same(plan.includes.map(local), report.includeDirs),
    sameDefines: same(plan.defines, report.defines),
  };
}

export interface Proof {
  id: string;
  root: string;
  files: Map<string, string>;
  inputs: CoreReport;
  tool: string;
  version: string;
}

export async function readProof(
  root: string,
  inputs: CoreReport,
  tool: string,
  signal: AbortSignal,
): Promise<Proof> {
  if (
    inputs.completeness !== "complete" ||
    !inputs.sourceDigests ||
    !inputs.referenceCandidates ||
    inputs.issues.length ||
    !inputs.sources.length
  )
    throw new Error("A complete Core snapshot is required for edits.");
  const files = new Map<string, string>();
  const base = await realpath(root);
  for (const source of inputs.sources) {
    signal.throwIfAborted();
    const file = path.resolve(root, source.path);
    if (
      !isWithinRoot(root, file) ||
      canonicalPath(await realpath(file)) !== canonicalPath(path.resolve(base, source.path))
    )
      throw new Error("Unsafe project path: " + source.path);
    const text = await readFile(file, "utf8");
    if (digest(text) !== inputs.sourceDigests[source.path])
      throw new Error("Disk source changed: " + source.path);
    if (/^\s*`(?:define|ifdef|ifndef|elsif|undef|include\s+[^"\s])/mu.test(text))
      throw new Error("Conditional or macro-generated source requires manual review: " + source.path);
    files.set(source.path, text);
  }
  const version = await toolVersion(tool, root, signal);
  return {
    id: digest(JSON.stringify([inputs.inputDigest, version, tool, inputs.sourceDigests])),
    root,
    files,
    inputs,
    tool,
    version,
  };
}

// Compile the exact proposed buffers in a private mirror. No ignore-unknown-modules flag.
export async function checkBuffers(
  proof: Proof,
  buffers: ReadonlyMap<string, string>,
  signal: AbortSignal,
  top = proof.inputs.top,
) {
  const folder = await mkdtemp(path.join(tmpdir(), "one-hdl-check-"));
  const runner = new ToolRunner();
  const { inputs } = proof;
  try {
    if (buffers.size !== proof.files.size) throw new Error("Incomplete edit inputs");
    const local = (name: string) => {
      const file = path.resolve(folder, name);
      if (!isWithinRoot(folder, file)) throw new Error("Invalid mirror path");
      return file;
    };
    for (const name of proof.files.keys()) {
      signal.throwIfAborted();
      const file = local(name),
        text = buffers.get(name);
      if (text === undefined) throw new Error("Missing source: " + name);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, text, { flag: "wx" });
    }
    const args = [
      "-q",
      ...inputs.includeDirs.flatMap((dir) => ["-I", local(dir)]),
      ...inputs.defines.flatMap((d) => ["-D", d]),
      ...(top ? ["--top", top] : []),
      ...inputs.sources.filter((s) => !/\.s?vh$/iu.test(s.path)).map((s) => local(s.path)),
    ];
    const deps = path.join(folder, ".dependencies");
    await runner.run({
      executable: proof.tool,
      cwd: folder,
      signal,
      args: ["--all-deps", deps, ...args],
      timeoutMs: 60000,
      maxOutputBytes: 1048576,
    });
    for (const entry of (await readFile(deps, "utf8")).split(/\r?\n/u).filter(Boolean)) {
      if (!isWithinRoot(folder, path.resolve(folder, entry)))
        throw new Error("Compiler read an external dependency");
    }
  } catch (error) {
    if (error instanceof ToolRunError)
      throw new Error("Slang verification failed: " + (error.details.stderr || error.message).slice(0, 1500));
    throw error;
  } finally {
    runner.dispose();
    await rm(folder, { recursive: true, force: true });
  }
}

export async function writableFile(file: string) {
  const info = await stat(file);
  if (!info.isFile() || !(info.mode & 0o222)) throw new Error("Read-only source: " + file);
}
