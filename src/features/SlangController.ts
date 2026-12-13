import * as vscode from "vscode";
import * as path from "node:path";
import { readFile, realpath, stat } from "node:fs/promises";
import type { LanguageClientManager } from "../lsp/LanguageClientManager";
import type { ProjectWorkspaceController } from "./ProjectWorkspaceController";
import { createSlangConfig, makeSlangPlan, type SlangInput, type SlangPlan } from "../project/SlangPlan";
import { factorySites, relatedLocations, type SemanticLocation } from "../project/SlangSemantics";
import { compileBatch, compareInputs, type CompilationEvidence } from "../project/SlangEvidence";
import { preprocessSlang } from "../project/SlangCompiler";
import { traceInstance, type SlangDesign, type Scope, type Site } from "../project/SlangDesign";
import { isWithinRoot, pathsEqual } from "../project/PathUtils";
import type { ToolResolutionProvider } from "../core/ToolResolver";
import { resolveValidationExecutable } from "../validation";

interface Review {
  folder: vscode.WorkspaceFolder;
  input: SlangInput;
  plan: SlangPlan;
  preview: vscode.TextDocument;
  created: boolean;
  selectedTop?: string;
  design?: SlangDesign;
  evidence?: CompilationEvidence;
  staleTarget?: "design" | "simulation";
  trace?: ReturnType<typeof traceInstance>;
  job?: AbortController;
}
export interface SlangRow {
  review: Review;
  label: string;
  description?: string;
  site?: Site;
  scope?: Scope;
  signal?: string;
  children?: SlangRow[];
  signalGroup?: string;
}

async function existing(file: string): Promise<string | undefined> {
  try {
    const info = await stat(file);
    if (!info.isFile() || info.size > 1024 * 1024) return "(not a regular file or exceeds 1 MiB)";
    return await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export class SlangController implements vscode.TreeDataProvider<SlangRow>, vscode.Disposable {
  private readonly reviews = new Map<string, Review>();
  private readonly revisions = new Map<string, number>();
  private readonly changes = new vscode.EventEmitter<void>();
  public readonly onDidChangeTreeData = this.changes.event;
  private readonly subscriptions: vscode.Disposable[];
  private disposed = false;
  private readonly previews = new Map<string, string>();

  constructor(private readonly projects: ProjectWorkspaceController, private readonly services: LanguageClientManager,
    private readonly resolveTool: ToolResolutionProvider) {
    const watcher = vscode.workspace.createFileSystemWatcher("**/{*.v,*.sv,*.vl,*.vh,*.svh,*.xpr,*.fl,*.f,verible.filelist,server.json}");
    const invalidate = (uri: vscode.Uri) => {
      const folder = vscode.workspace.getWorkspaceFolder(uri);
      if (folder) this.invalidate(folder.uri);
    };
    this.subscriptions = [
      vscode.workspace.registerTextDocumentContentProvider("one-hdl-slang", {
        provideTextDocumentContent: uri => this.previews.get(uri.toString()) ?? "",
      }),
      vscode.workspace.onDidCloseTextDocument(document => this.previews.delete(document.uri.toString())),
      this.changes, projects.attachSlang(this), watcher, watcher.onDidChange(invalidate), watcher.onDidCreate(invalidate), watcher.onDidDelete(invalidate),
      projects.onRootChanged(uri => {
        const review = this.reviews.get(uri.toString());
        if (review && !this.current(review)) this.invalidate(uri);
      }),
      services.onBackendChange(uri => this.invalidate(uri)),
      vscode.workspace.onDidChangeWorkspaceFolders(event => event.removed.forEach(f => this.invalidate(f.uri, true))),
      vscode.workspace.onDidChangeTextDocument(event => {
        if (/\.(s?vh?|vl|f|fl|xpr)$|[\\/]server\.json$/i.test(event.document.fileName) && event.contentChanges.length) invalidate(event.document.uri);
      }),
      vscode.workspace.onDidChangeConfiguration(event => {
        for (const r of this.reviews.values()) {
          if (event.affectsConfiguration("OneHDL.validation.slang.path", r.folder.uri)) this.invalidate(r.folder.uri);
        }
      }),
      vscode.commands.registerCommand("OneHDL.slang.preview", (uri?: vscode.Uri, target?: "design"|"simulation", top?: string) =>
        this.preview(uri instanceof vscode.Uri ? uri : undefined, target, top)),
      vscode.commands.registerCommand("OneHDL.slang.createConfig", () => this.create()),
      vscode.commands.registerCommand("OneHDL.slang.elaborate", (uri?: vscode.Uri) => this.elaborate(uri instanceof vscode.Uri ? uri : undefined)),
      vscode.commands.registerCommand("OneHDL.slang.evidence",(uri?:vscode.Uri)=>
        this.showEvidence(uri instanceof vscode.Uri?uri:undefined)),
      vscode.commands.registerCommand("OneHDL.slang.preprocess", (uri?: vscode.Uri) =>
        this.elaborate(uri instanceof vscode.Uri ? uri : undefined, true)),
      vscode.commands.registerCommand("OneHDL.slang.symbols", (uri?: vscode.Uri, query?: string) =>
        this.browse(uri instanceof vscode.Uri ? uri : undefined, false, query)),
      vscode.commands.registerCommand("OneHDL.slang.factory", (uri?: vscode.Uri, query?: string) =>
        this.browse(uri instanceof vscode.Uri ? uri : undefined, true, query)),
      vscode.commands.registerCommand("OneHDL.slang.trace", (item?: SlangRow | vscode.Uri, signal?: string) => this.trace(item, signal)),
      vscode.commands.registerCommand("OneHDL.slang.open", (item: SlangRow) => this.open(item)),
      vscode.commands.registerCommand("OneHDL.slang.definition", (item: SlangRow) => this.open(item, item.scope?.definition)),
      vscode.commands.registerCommand("OneHDL.slang.parent", (item: SlangRow) => {
        const parent = item.scope?.parent;
        if (!parent) return;
        const find = (nodes: Scope[]): Scope | undefined => {
          for (const node of nodes) {
            if (node.path === parent) return node;
            const child = find(node.children);
            if (child) return child;
          }
          return undefined;
        };
        const scope = find(item.review.design?.roots ?? []);
        return scope ? this.open(item, scope.site) : undefined;
      }),
    ];
  }

  private current(review: Review): boolean {
    const key = review.folder.uri.toString();
    return this.reviews.get(key) === review && this.projects.reports().find(r => r.root === key)?.generation === review.plan.generation
      && review.selectedTop === this.projects.topDeclaration(review.folder.uri)?.name;
  }

  private invalidate(uri: vscode.Uri, remove = false): void {
    const key = uri.toString();
    this.revisions.set(key, (this.revisions.get(key) ?? 0) + 1);
    const review = this.reviews.get(key);
    if (!review) return;
    review.job?.abort();
    review.job = undefined;
    if (review.evidence) review.evidence.state="stale";
    if (review.design) review.staleTarget = this.target(review.folder);
    review.design = undefined;
    review.trace = undefined;
    if (remove) this.reviews.delete(key);
    this.changes.fire();
  }

  public dispose(): void {
    this.disposed = true;
    for (const review of this.reviews.values()) review.job?.abort();
    this.reviews.clear();
    this.subscriptions.forEach(s => s.dispose());
  }

  private async matchesCreatedFiles(r: Review): Promise<boolean> {
    if (!r.created) return true;
    for (const [relative, expected] of [[".slang/server.json",r.plan.config],[r.plan.build,r.plan.filelist]]) {
      const file = path.join(r.plan.root,relative);
      if (vscode.workspace.textDocuments.some(d => d.isDirty && pathsEqual(d.uri.fsPath,file))) return false;
      try {
        const info = await stat(file);
        if (!info.isFile() || info.size !== Buffer.byteLength(expected) || await readFile(file,"utf8") !== expected) return false;
      } catch { return false; }
    }
    return true;
  }

  public async reports() {
    const services = this.services.reports();
    return Promise.all([...this.reviews.values()].map(async r => {
      const root = r.folder.uri.toString();
      const server = services.find(s => s.root === root);
      const confirmed = server?.state === "running" && server.family === "slang" && server.slangBuild === r.plan.build;
      return { root, source: r.plan.source, generation: r.plan.generation, top: r.plan.top,
        state: !this.current(r) || !(await this.matchesCreatedFiles(r)) ? "stale"
          : !r.created ? "preview" : confirmed ? "server acknowledged build path" : "unconfirmed",
        evidence:r.evidence ? structuredClone(r.evidence) : undefined, issues: r.plan.issues, compiledRoots: r.design?.roots.map(s => s.path) ?? [] };
    }));
  }

  private async folder(uri?: vscode.Uri): Promise<vscode.WorkspaceFolder | undefined> {
    const active = uri ?? vscode.window.activeTextEditor?.document.uri;
    const folders = vscode.workspace.workspaceFolders ?? [];
    const review = [...this.reviews.values()].find(r => r.preview.uri.toString() === active?.toString());
    const folder = review?.folder ?? (active && vscode.workspace.getWorkspaceFolder(active))
      ?? (folders.length === 1 ? folders[0] : await vscode.window.showWorkspaceFolderPick());
    if (folder && (!vscode.workspace.isTrusted || !["file","vscode-remote"].includes(folder.uri.scheme))) {
      throw new Error("Slang requires a trusted native workspace. Use the static project view.");
    }
    return folder;
  }

  private async preview(uri?: vscode.Uri, target?: "design"|"simulation", top?: string): Promise<SlangPlan | undefined> {
    const folder = await this.folder(uri);
    if (!folder) return;
    // A save may still be queued for indexing when the user requests a preview.
    if (!await this.projects.waitForScheduledChanges(folder.uri)) {
      throw new Error("Project closed while preparing Slang inputs.");
    }
    const root = folder.uri.fsPath, key = folder.uri.toString();
    const xpr = this.projects.boundXpr(folder);
    const candidate = uri ?? vscode.window.activeTextEditor?.document.uri;
    let file = candidate && /\.(xpr|f|fl)$/i.test(candidate.fsPath) && vscode.workspace.getWorkspaceFolder(candidate)?.uri.toString() === key
      ? candidate.fsPath : undefined;
    if (!file) {
      const options = [...(xpr ? ["Bound Vivado project"] : []), "Choose XPR or filelist…", "Current indexed project"];
      const choice = await vscode.window.showQuickPick(options, { title: "Slang · select one source of compilation inputs" });
      if (!choice) return;
      if (choice === "Bound Vivado project") file = xpr;
      if (choice === "Choose XPR or filelist…") {
        const picked = (await vscode.window.showOpenDialog({ defaultUri: folder.uri, filters: { HDL: ["xpr","f","fl"] } }))?.[0];
        if (!picked) return;
        if (vscode.workspace.getWorkspaceFolder(picked)?.uri.toString() !== key) throw new Error("Select a file inside the chosen workspace root.");
        file = picked.fsPath;
      }
    }
    let source: SlangInput["source"];
    if (file && /\.xpr$/i.test(file)) {
      const mode = target ?? await vscode.window.showQuickPick(["design","simulation"], { title: "Vivado source set" });
      if (mode !== "design" && mode !== "simulation") return;
      source = { kind: "xpr", file, target: mode };
    } else if (file) source = { kind: "filelist", file };
    else {
      const context = this.projects.compilationContext(folder.uri);
      if (!context) throw new Error("Refresh the project index before previewing.");
      source = { kind: "project", context };
    }
    const selectedTop = this.projects.topDeclaration(folder.uri)?.name;
    if (top === undefined && source.kind !== "xpr") {
      top = await vscode.window.showInputBox({ title: "Slang top module", value: selectedTop ?? "", prompt: "Leave blank to infer the top level" });
      if (top === undefined) return;
    }
    this.invalidate(folder.uri, true);
    const revision = this.revisions.get(key);
    const input = { root, source, generation: this.projects.reports().find(r => r.root === key)?.generation ?? 0, top: top || undefined };
    const plan = await makeSlangPlan(input);
    const [oldConfig,oldList] = await Promise.all([existing(path.join(root,".slang/server.json")),existing(path.join(root,plan.build))]);
    const content = [
      "# Slang · " + folder.name, "", "Source: " + plan.source, "Top: " + (plan.top ?? "automatic"),
      "Inputs: " + plan.files.length + " · generation " + input.generation,
      "", "## Issues", ...plan.issues, "", "## Sources of options", ...plan.origins,
      "", "## Excluded", ...plan.exclusions,
      "", "## Proposed .slang/server.json", plan.config, "## Proposed " + plan.build, plan.filelist,
      "## Existing configuration · never overwritten", oldConfig ?? "(absent)", oldList ?? "(absent)",
      "", "## Slang CLI arguments", JSON.stringify(plan.args, null, 2),
    ].join("\n");
    const previewUri = vscode.Uri.from({ scheme: "one-hdl-slang", path: "/Slang inputs.txt", query: plan.fingerprint+"-"+revision });
    this.previews.set(previewUri.toString(), content);
    const preview = await vscode.workspace.openTextDocument(previewUri);
    if (this.disposed || revision !== this.revisions.get(key)) throw new Error("Inputs changed during preview. Please retry.");
    this.reviews.set(key, { folder, input, plan, preview, created: false, selectedTop });
    await vscode.window.showTextDocument(preview, { preview: true, viewColumn: vscode.ViewColumn.Beside });
    return plan;
  }

  private async checked(review: Review): Promise<SlangPlan> {
    if (!this.current(review)) throw new Error("Project changed. Preview Slang inputs again.");
    if (!(await this.matchesCreatedFiles(review))) throw new Error("Generated Slang configuration changed. Preview again.");
    if (vscode.workspace.textDocuments.some(d => d.isDirty && /\.(s?vh?|vl|xpr|f|fl)$/i.test(d.fileName)
        && vscode.workspace.getWorkspaceFolder(d.uri)?.uri.toString() === review.folder.uri.toString())) {
      throw new Error("Save modified HDL and project files before analyzing disk contents.");
    }
    const plan = await makeSlangPlan(review.input);
    if (!this.current(review) || plan.fingerprint !== review.plan.fingerprint) throw new Error("Inputs changed. Preview again.");
    return plan;
  }

  private async create(): Promise<void> {
    const folder = await this.folder();
    const review = folder && this.reviews.get(folder.uri.toString());
    if (!review || review.preview !== vscode.window.activeTextEditor?.document) {
      throw new Error("Open an unmodified Slang preview first.");
    }
    await createSlangConfig(review.plan, () => this.checked(review));
    review.created = true;
    if (this.services.runningBackend(review.folder.uri.toString()) === "slang") await this.services.restart(review.folder.uri);
    void vscode.window.showInformationMessage("Slang files created. Check Doctor for the server build path.");
  }

  private async showEvidence(uri?:vscode.Uri) {
    const folder=await this.folder(uri);
    const review=folder && this.reviews.get(folder.uri.toString());
    if(!review?.evidence) throw new Error("Run Elaborate Slang Instances first.");
    const batch=review.evidence.batch;
    const target=review.input.source.kind==="xpr" ? review.input.source.target : "design";
    const comparison=await this.projects.coreProject(review.folder.uri,target)
      .then(report=>compareInputs(review.plan,review.evidence!,report))
      .catch(error=>({unavailable:String(error)}));
    if(review.evidence.batch!==batch)throw new Error("A new batch started. Inspect it again.");
    if("differences" in comparison && comparison.differences.length && this.current(review))this.invalidate(review.folder.uri);
    const evidence=structuredClone(review.evidence);
    if(!this.current(review)) evidence.state="stale";
    const snapshot={...evidence, comparison, roots:evidence.state==="compiled" ? review.design?.roots : undefined,
      unresolvedReasons:review.design?.unresolved, compilationSource:review.plan.source,
      defines:review.plan.defines, includeDirectories:review.plan.includes, origins:review.plan.origins};
    const key=vscode.Uri.from({scheme:"one-hdl-slang",path:"/compilation.json",query:evidence.batch+"-"+Date.now()});
    this.previews.set(key.toString(),JSON.stringify(snapshot,null,2));
    const doc=await vscode.workspace.openTextDocument(key);
    await vscode.window.showTextDocument(doc,{preview:true,viewColumn:vscode.ViewColumn.Beside});
    return snapshot;
  }

  public async compiler(folder:vscode.WorkspaceFolder):Promise<string> {
    const cli=vscode.workspace.getConfiguration("OneHDL",folder.uri).get<string>("validation.slang.path","").trim();
    const resolved=cli ? resolveValidationExecutable({backendId:"slang",configuration:{enabled:true,executable:cli}})
      : await this.resolveTool("slang","slang");
    if(!resolved.executable)throw new Error(resolved.diagnostic ?? "Set OneHDL.validation.slang.path to Slang CLI.");
    return resolved.executable;
  }

  private async elaborate(uri?: vscode.Uri, preprocess = false) {
    const folder = await this.folder(uri);
    if (!folder) return;
    const key = folder.uri.toString();
    const review = this.reviews.get(key);
    if (!review) throw new Error("Run Preview Slang Inputs first.");
    if (preprocess) review.job?.abort();
    else this.invalidate(folder.uri);
    const job = review.job = new AbortController();
    try {
      const plan = await this.checked(review);
      const design = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification,
        title: (preprocess ? "Slang · expanding macros in " : "Slang · compiling ") + folder.name, cancellable: true }, async (_,token) => {
        const cancellation = token.onCancellationRequested(() => job.abort());
        try {
          if (plan.issues.length) throw new Error(plan.issues.join("\n"));
          const executable = await this.compiler(folder);
          job.signal.throwIfAborted();
          if (preprocess) return await preprocessSlang(plan,executable,job.signal);
          const result=await compileBatch(plan,executable,job.signal,evidence=>{review.evidence=evidence;});
          return result.design;
        }
        finally { cancellation.dispose(); }
      });
      await this.checked(review);
      if (job.signal.aborted || review.job !== job) return;
      if (typeof design === "string") {
        const output = vscode.Uri.from({ scheme:"one-hdl-slang", path:"/expanded.sv", query:String(Date.now()) });
        this.previews.set(output.toString(), design);
        const doc = await vscode.workspace.openTextDocument(output);
        if (review.job !== job || job.signal.aborted) return;
        await vscode.window.showTextDocument(doc, { preview:true, viewColumn:vscode.ViewColumn.Beside });
        return output;
      }
      review.staleTarget = undefined;
      review.design = design;
      this.changes.fire();
      await this.projects.showElaboration(review.folder);
      return { roots: design.roots, unresolved: design.unresolved, signals: design.signals.size,
        evidence: structuredClone(review.evidence) };
    } catch (error) {
      if (!preprocess && review.job===job && review.evidence?.state==="compiled") review.evidence.state="stale";
      if (!job.signal.aborted) throw error;
      return undefined;
    } finally { if (review.job === job) review.job = undefined; }
  }

  private async browse(uri: vscode.Uri | undefined, factory: boolean, query?: string) {
    const folder = await this.folder(uri);
    if (!folder) return;
    const key = folder.uri.toString();
    const review = this.reviews.get(key);
    if (!review) throw new Error("Run Preview Slang Inputs first.");
    const design = review.design;
    const revision = this.revisions.get(key);
    const plan = await this.checked(review);
    const index = design?.semantics;
    const symbols = [...(index?.symbols.values() ?? [])];
    const valid = () => this.current(review) && review.design === design && this.revisions.get(key) === revision;
    const item = (loc: SemanticLocation) => ({
      label: loc.label, description: loc.relation, detail: path.relative(plan.root,loc.site.file) + ":" + loc.site.line, loc,
    });
    let results: SemanticLocation[];
    if (factory) {
      // Source view works even before a UVM library can be elaborated.
      const files = new Set([...plan.files, ...symbols.map(s => s.site.file),
        ...(this.projects.compilationContext(folder.uri)?.orderedSources ?? []).map(s => s.path).filter(f => /\.svh$/i.test(f))]);
      const base = await realpath(plan.root);
      results = [];
      await vscode.window.withProgress({ location:vscode.ProgressLocation.Notification, cancellable:true,
        title:"UVM · finding factory sites" }, async (_,token) => {
        for (const file of files) {
          if (token.isCancellationRequested || !valid()) throw new vscode.CancellationError();
          if (!/\.s?v[h]?$/i.test(file) || !isWithinRoot(plan.root,file) || !isWithinRoot(base,await realpath(file))) continue;
          const info = await stat(file);
          if (!info.isFile() || info.size > 4*1024*1024) throw new Error("Cannot scan UVM source: " + file);
          results.push(...factorySites(file,await readFile(file,"utf8")));
        }
      });
      const names = new Set(results.map(r => r.label.split("#")[0].split("::").pop()?.trim()));
      results.push(...symbols.filter(s => /Class/.test(s.relation) && names.has(s.label.split("::").pop())));
      if (query !== undefined) results = results.filter(r => r.label === query);
    } else {
      if (!index) throw new Error("Run Elaborate Slang Instances first.");
      if (index.truncated) void vscode.window.showWarningMessage("Slang symbol limit reached. Results are partial.");
      if (query !== undefined) {
        if (!valid()) return;
        return symbols.filter(s => s.label === query).flatMap(s => relatedLocations(index,s.id));
      }
      const picked = await vscode.window.showQuickPick(symbols.map(s => ({ ...item(s), id:s.id })), {
        title:"SystemVerilog · select a symbol", matchOnDescription:true, matchOnDetail:true,
      });
      if (!picked || !valid()) return;
      results = relatedLocations(index,picked.id);
    }
    if (!valid()) return;
    if (query !== undefined) return results;
    if (!results.length) {
      void vscode.window.showInformationMessage("No UVM factory sites found in the selected inputs.");
      return;
    }
    const choice = await vscode.window.showQuickPick(results.map(item), {
      title:factory ? "UVM · source candidates and compiled classes" : "SystemVerilog · hierarchy, members and references",
      matchOnDescription:true, matchOnDetail:true,
    });
    if (choice && valid()) {
      await this.checked(review);
      if (valid()) await this.openSite(review,choice.loc.site);
    }
    return undefined;
  }

  private async trace(item?: SlangRow | vscode.Uri, signal?: string) {
    const row = item && !(item instanceof vscode.Uri) && item.review ? item : undefined;
    const folder = row?.review.folder ?? await this.folder(item instanceof vscode.Uri ? item : undefined);
    const review = folder && this.reviews.get(folder.uri.toString());
    if (!review?.design || (row && row.review !== review) || !this.current(review)) throw new Error("Run Elaborate Slang Instances first.");
    const design = review.design;
    let selected = row?.signal ?? signal;
    if (!selected) {
      const options = [...design.signals.values()].filter(s => !row?.scope || s.scope === row.scope.path);
      selected = (await vscode.window.showQuickPick(options.map(s => ({ label: s.path, description: `${s.direction ?? "local"} · ${s.width ?? "?"} bits` })),
        { title: "Trace an instance signal" }))?.label;
    }
    if (!selected || review.design !== design) return;
    review.trace = traceInstance(design, selected);
    this.changes.fire();
    await this.projects.showElaboration(review.folder);
    return review.trace;
  }

  public async traceFromSource(uri: vscode.Uri, signal: string, owner?: string): Promise<boolean> {
    const review = this.reviews.get(vscode.workspace.getWorkspaceFolder(uri)?.uri.toString() ?? "");
    if (!review?.design || !this.current(review)) return false;
    const options = [...review.design.signals.values()].filter(s => s.name === signal && s.site && pathsEqual(s.site.file,uri.fsPath)
      && (!owner || this.scopeType(review.design!.roots, s.scope) === owner));
    if (!options.length) return false;
    const selected = options.length === 1 ? options[0].path
      : await vscode.window.showQuickPick(options.map(o => o.path), { title: "Select the elaborated instance" });
    if (selected) await this.trace(uri, selected);
    return true;
  }

  private scopeType(nodes: Scope[], name: string): string | undefined {
    for (const node of nodes) {
      if (name === node.path) return node.type;
      if (name.startsWith(node.path + ".") || name.startsWith(node.path + "[")) return this.scopeType(node.children,name);
    }
    return undefined;
  }

  private async open(row: SlangRow, site = row.site): Promise<void> {
    if (!site || !row.review.design || !this.current(row.review)) return;
    await this.openSite(row.review, site);
  }

  private async openSite(review: Review, site: Site): Promise<void> {
    const uri = review.folder.uri.with({ path: vscode.Uri.file(site.file).path });
    const document = await vscode.workspace.openTextDocument(uri);
    const line = Math.max(0,Math.min(site.line-1,document.lineCount-1));
    const column = Buffer.from(document.lineAt(line).text).subarray(0,site.column-1).toString().length;
    const point = new vscode.Position(line,column);
    await vscode.window.showTextDocument(document, { selection: new vscode.Range(point,point), preview:true });
  }

  public staleTarget(folder: vscode.WorkspaceFolder) {
    return this.reviews.get(folder.uri.toString())?.staleTarget;
  }

  public target(folder: vscode.WorkspaceFolder): "design" | "simulation" | undefined {
    const review = this.reviews.get(folder.uri.toString());
    // onRootChanged and the file watchers invalidate the review. Calling reports()
    // during rendering would re-register the roots and schedule another render.
    if (!review?.design) return undefined;
    const source = review.input.source;
    return source.kind === "xpr" ? source.target : "design";
  }

  public getTreeItem(row: SlangRow): vscode.TreeItem {
    const leaf = row.scope?.kind === "UninstantiatedDef" || (!row.children?.length && !row.scope);
    const expand = !row.signalGroup && (!row.scope || (!row.scope.parent && row.review.design?.roots.length === 1));
    const item = new vscode.TreeItem(row.label, leaf ? vscode.TreeItemCollapsibleState.None
      : expand ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed);
    item.description = row.description;
    if (row.scope || row.signalGroup) {
      item.id = JSON.stringify(["slang", row.review.folder.uri.toString(), row.scope?.path ?? row.signalGroup, Boolean(row.signalGroup)]);
    }
    item.tooltip = [row.scope?.path ?? row.label,row.description,row.site && `${row.site.file}:${row.site.line}`,"Slang CLI · structural connectivity"].filter(Boolean).join("\n");
    item.contextValue = row.scope ? "slangScope" : row.signalGroup ? "slangInfo" : row.signal ? "slangSignal" : "slangInfo";
    item.iconPath = new vscode.ThemeIcon(row.scope
      ? (row.scope.parent ? "symbol-method" : "symbol-module")
      : row.signalGroup ? "symbol-field" : row.signal ? "symbol-variable" : "symbol-reference");
    if (row.site) item.command = { command: "OneHDL.slang.open", title: "Open source", arguments: [row] };
    return item;
  }

  public scopeChildren({ review, scope: parent }: Pick<SlangRow, "review" | "scope">): SlangRow[] {
    const design = review.design;
    if (!design) return [];
    return (parent?.children ?? design.roots).map(scope => {
      const name = scope.parent ? scope.path.slice(scope.parent.length).replace(/^\./u, "") : scope.path;
      const file = scope.definition?.file ?? scope.site?.file;
      return { review, scope, label: scope.type && scope.type !== name ? name + " : " + scope.type : name,
        site: scope.site ?? scope.definition,
        description: [file && path.basename(file), scope.kind === "UninstantiatedDef" ? "unresolved" : "",
          ...scope.parameters].filter(Boolean).join(" · ") };
    });
  }

  public getChildren(row?: SlangRow, folder?: vscode.WorkspaceFolder): SlangRow[] {
    if (row?.children) return row.children;
    const rows: SlangRow[] = [];
    for (const review of row ? [row.review] : this.reviews.values()) {
      if (folder && review.folder.uri.toString() !== folder.uri.toString()) continue;
      const { design,trace } = review;
      if (!design) continue;
      const display = (name: string) => {
        const signal = design.signals.get(name);
        return `${signal?.direction ?? "local"} ${signal?.width ?? "?"} bit`;
      };
      if (!row && trace) {
        const children: SlangRow[] = trace.links.map(({edge,role,depth}) => ({
          review, label: `${edge.from}${edge.fromSlice ?? ""} ${edge.bidirectional ? "↔" : "→"} ${edge.to}${edge.toSlice ?? ""}`,
          description: `${role} · hop ${depth} · ${edge.source} · ${display(edge.from)} / ${display(edge.to)}`,
          site: edge.site ?? design.signals.get(edge.to)?.site,
        }));
        for (const label of trace.reasons) children.push({review,label});
        if (!children.length) children.push({review,label:"No resolved structural links"});
        rows.push({review,label:"Trace · "+trace.start, description:String(children.length),children});
      }
      rows.push(...this.scopeChildren({ review, scope: row?.scope }));
      if (row?.scope) {
        const children: SlangRow[] = [];
        for (const s of design.signals.values()) if (s.scope === row.scope.path) {
          children.push({review, signal:s.path, label:s.name, description:`${s.direction ?? "local"} · ${s.width ?? "?"} bits`,site:s.site});
        }
        if (children.length) rows.push({review, label:vscode.env.language.startsWith("zh") ? "信号" : "Signals",
          description:String(children.length), signalGroup:row.scope.path, children});
      } else if (design.unresolved.length) rows.push({review,label:"Unresolved · "+review.folder.name,
        children: design.unresolved.map(label => ({review,label}))});
    }
    return rows;
  }
}
