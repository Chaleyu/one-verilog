import * as path from "node:path";
import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, stat, writeFile, unlink } from "node:fs/promises";
import { parseCompilerFilelist } from "./NativeProjectConfiguration";
import { parseVivadoProject } from "./VivadoProject";
import { buildVivadoCompileDatabase } from "./VivadoCompileDatabase";
import { canonicalPath, languageForPath } from "./PathUtils";
import type { ProjectCompilationContext, ProjectDiagnostic } from "./ProjectTypes";

export const SLANG_BUILD_FILE = ".slang/one-verilog/project.f";

export interface SlangInput {
  root: string;
  generation: number;
  source: { kind: "xpr"; file: string; target: "design" | "simulation" }
    | { kind: "filelist"; file: string }
    | { kind: "project"; context: ProjectCompilationContext };
  top?: string;
}

export interface SlangPlan {
  root: string;
  generation: number;
  source: string;
  top?: string;
  files: string[];
  includes: string[];
  defines: string[];
  origins: string[];
  exclusions: string[];
  issues: string[];
  args: string[];
  build: string;
  filelist: string;
  config: string;
  fingerprint: string;
}

export async function makeSlangPlan(input: SlangInput): Promise<SlangPlan> {
  const { root, generation, source } = input;
  const files = new Set<string>(), includes = new Set<string>(), defines = new Set<string>();
  const origins: string[] = [], exclusions: string[] = [], issues: string[] = [];
  const hash = createHash("sha256");
  let top = input.top;
  let timescale: string | undefined;
  function diagnostics(items: readonly ProjectDiagnostic[]): void {
    for (const item of items) {
      if (["macro-unresolved", "outside-root", "missing-tool", "unresolved-instance", "generate"].includes(item.code)) continue;
      issues.push(`${item.filePath ?? ""} ${item.message}`.trim());
    }
  }
  function add(file: string): void {
    const language = languageForPath(file);
    if (!language || language === "vhdl" || /\.s?vh$/i.test(file)) {
      exclusions.push(`${file} (header or non-SV source)`);
    } else if (files.has(file)) exclusions.push(`${file} (duplicate)`);
    else files.add(file);
  }
  async function read(file: string): Promise<string> {
    const info = await stat(file);
    if (!info.isFile() || info.size > 4 * 1024 * 1024) throw new Error(`Invalid or oversized input: ${file}`);
    const text = await readFile(file, "utf8");
    hash.update(file).update(text);
    return text;
  }
  if (source.kind === "xpr") {
    const text = await read(source.file);
    const project = parseVivadoProject(text, source.file, source.target);
    const database = buildVivadoCompileDatabase(project, { root });
    top ??= database.top;
    diagnostics(database.diagnostics);
    database.files.forEach(item => add(item.path));
    database.includeDirectories.forEach(item => includes.add(item));
    database.defines.forEach(item => defines.add(item));
    origins.push(`${source.file} (${source.target})`);
    for (const item of database.exclusions) exclusions.push(`${item.path} (${item.reason})`);
    for (const item of [...project.ipFiles ?? [], ...project.blockDesignFiles ?? [], ...project.netlistFiles ?? []]) {
      exclusions.push(`${item.path} (${item.kind})`);
    }
    if (source.target === "design") {
      for (const item of parseVivadoProject(text, source.file).sources) {
        if (/^sim/i.test(item.fileSetType ?? item.fileSet)) exclusions.push(`${item.path} (simulation)`);
      }
    }
  } else if (source.kind === "filelist") {
    const visiting = new Set<string>(), loaded = new Set<string>();
    async function visit(file: string, base: string): Promise<void> {
      const key = canonicalPath(file);
      if (visiting.has(key)) { issues.push(`Filelist cycle: ${file}`); return; }
      if (loaded.has(key)) return;
      if (visiting.size >= 16 || loaded.size >= 256) { issues.push(`Filelist limit: ${file}`); return; }
      visiting.add(key);
      loaded.add(key);
      try {
        const list = parseCompilerFilelist(await read(file), file, {
          root, filelistBase: base,
          onTimescale(value, line) {
            origins.push(`${file}:${line} --timescale ${value}`);
            if (!/^10{0,2}[munpf]?s\/10{0,2}[munpf]?s$/.test(value) || (timescale && timescale !== value)) {
              issues.push("Invalid or conflicting timescale: " + value);
            } else timescale = value;
          },
          onTop(name, line) {
            origins.push(`${file}:${line} --top ${name}`);
            if (!input.top && top && top !== name) issues.push(`Conflicting tops: ${top}, ${name}`);
            top ??= name;
          },
        });
        diagnostics(list.diagnostics);
        for (const item of list.orderedEntries) {
          if (item.kind === "nested-filelist") await visit(item.path, item.option === "-f" ? root : path.dirname(item.path));
          else if (item.kind === "source") add(item.path);
          else {
            const value = item.kind === "define" ? item.value : item.path;
            (item.kind === "define" ? defines : includes).add(value);
            origins.push(`${file}:${item.line} ${value}`);
          }
        }
      } catch (error) { issues.push(String(error)); }
      finally { visiting.delete(key); }
    }
    await visit(source.file, path.dirname(source.file));
  } else {
    const c = source.context;
    if (c.truncated) issues.push("Truncated project source list");
    const nested = new Set(c.compilerFilelists.flatMap(list => list.nestedFilelists.map(file => canonicalPath(file))));
    const entries = c.compilerFilelists.filter(list => !nested.has(canonicalPath(list.path)));
    if (entries.length > 1) issues.push("Multiple independent filelists. Preview one filelist explicitly.");
    diagnostics(c.diagnostics);
    c.orderedSources.forEach(file => add(file.path));
    c.includeDirectories.forEach(item => includes.add(item));
    c.defines.forEach(item => defines.add(item));
    origins.push(...c.compilerFilelists.map(item => item.path));
  }
  if (!files.size) issues.push("No Verilog/SystemVerilog compilation units");
  if (top && !/^[a-zA-Z_][\w$]*$/.test(top)) issues.push(`Unsupported top: ${top}`);
  const keys = new Set<string>();
  for (const define of defines) {
    const name = define.split("=")[0];
    if (!/^[a-zA-Z_]\w*$/.test(name) || keys.has(name)) issues.push(`Invalid or conflicting macro: ${define}`);
    keys.add(name);
  }
  const inputs = [...files, ...includes];
  for (let i = 0; i < inputs.length; i += 32) {
    const stamps = await Promise.all(inputs.slice(i, i+32).map(async file => {
      try {
        const info = await stat(file);
        // Creating .slang/ changes the workspace directory mtime when -I points at the root.
        if (files.has(file)) return info.isFile() ? [file, info.size, info.mtimeMs] : undefined;
        if (info.isDirectory()) return [file, info.dev, info.ino];
      } catch { return undefined; }
      return undefined;
    }));
    stamps.forEach((entry, j) => entry ? hash.update(JSON.stringify(entry)) : issues.push(`Missing input: ${inputs[i+j]}`));
  }
  const args = [...Array.from(includes).flatMap(x => ["-I", x]), ...Array.from(defines).flatMap(x => ["-D", x]),
    ...(timescale ? ["--timescale",timescale] : []), ...(top ? ["--top", top] : []), ...files];
  const build = SLANG_BUILD_FILE;
  const filelist = args.map(arg => {
    if (/["\r\n\0$]/.test(arg)) issues.push(`Cannot safely encode response file argument: ${JSON.stringify(arg)}`);
    const value = path.isAbsolute(arg) ? arg.replaceAll("\\", "/") : arg;
    return '"' + value.replaceAll("\\", "\\\\") + '"';
  }).join("\n") + "\n";
  const config = JSON.stringify({ build, buildRelativePaths: false }, null, 2) + "\n";
  const data = { root, generation, source: source.kind === "project" ? "project" : source.file, top,
    files: [...files], includes: [...includes], defines: [...defines], origins, exclusions, issues, args, build, filelist, config };
  return { ...data, fingerprint: hash.update(JSON.stringify(data)).digest("hex") };
}

// Create only reviewed files. Never follow a workspace symlink into another directory.
export async function createSlangConfig(plan: SlangPlan, current: () => Promise<SlangPlan>): Promise<void> {
  if (plan.issues.length) throw new Error(plan.issues.join("\n"));
  if (plan.fingerprint !== (await current()).fingerprint) throw new Error("Project changed. Preview again.");
  const list = path.join(plan.root, plan.build);
  const config = path.join(plan.root, ".slang/server.json");
  for (const dir of [path.dirname(config), path.dirname(list)]) {
    try { await mkdir(dir); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    if (!(await lstat(dir)).isDirectory()) throw new Error(`Expected a directory, refusing symlink: ${dir}`);
  }
  await writeFile(list, plan.filelist, { flag: "wx" });
  try { await writeFile(config, plan.config, { flag: "wx" }); }
  catch (error) {
    if ((await readFile(list, "utf8")) === plan.filelist) await unlink(list);
    throw error;
  }
}
