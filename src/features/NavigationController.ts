import { open } from "node:fs/promises";
import * as path from "node:path";
import * as vscode from "vscode";
import { completeHdl, type HdlCompletionKind } from "../navigation/HdlCompletion";
import { buildOutlineSymbols, type OutlineKind, type OutlineSymbol } from "../navigation/Outline";
import { completeVhdl } from "../navigation/VhdlCompletion";
import { parseNavigationSource, resolveNavigationSymbol } from "../navigation/NavigationIndex";
import type { NavigationLanguage, NavigationSource, SymbolTarget } from "../navigation/SourceModel";
import { discoverProjectSources } from "../project/FileDiscovery";
import { loadNativeProjectConfiguration } from "../project/NativeProjectConfiguration";
import { LanguageClientManager } from "../lsp/LanguageClientManager";

const MAX_SOURCE_BYTES = 2 * 1024 * 1024;
const MAX_PROJECT_BYTES = 32 * 1024 * 1024;
const LANGUAGES = new Set(["verilog", "systemverilog", "vhdl"]);
const SOURCE_GLOB = "**/*.{v,vh,vl,sv,svh,vhd,vhdl}";
const COMPLETION_KINDS: Readonly<Record<HdlCompletionKind, vscode.CompletionItemKind>> = {
  module: vscode.CompletionItemKind.Module,
  interface: vscode.CompletionItemKind.Interface,
  program: vscode.CompletionItemKind.Module,
  package: vscode.CompletionItemKind.Module,
  port: vscode.CompletionItemKind.Field,
  signal: vscode.CompletionItemKind.Variable,
  parameter: vscode.CompletionItemKind.Constant,
  instance: vscode.CompletionItemKind.Variable,
  modport: vscode.CompletionItemKind.Property,
  modportMember: vscode.CompletionItemKind.Field,
  type: vscode.CompletionItemKind.Struct,
  function: vscode.CompletionItemKind.Function,
  task: vscode.CompletionItemKind.Method,
  variable: vscode.CompletionItemKind.Variable,
  constant: vscode.CompletionItemKind.Constant,
  unknown: vscode.CompletionItemKind.Text,
};
/** Local scope members are preferred over global modules and the least specific kinds. */
const COMPLETION_SORT_PRIORITY: Readonly<Record<HdlCompletionKind, number>> = {
  parameter: 0, port: 1, modport: 2, modportMember: 3, signal: 4, variable: 5,
  instance: 6, type: 7, function: 8, task: 9, constant: 10,
  module: 11, interface: 12, program: 13, package: 14, unknown: 15,
};
const OUTLINE_SYMBOL_KINDS: Readonly<Record<OutlineKind, vscode.SymbolKind>> = {
  module: vscode.SymbolKind.Module,
  class: vscode.SymbolKind.Class,
  namespace: vscode.SymbolKind.Namespace,
  interface: vscode.SymbolKind.Interface,
  field: vscode.SymbolKind.Field,
  constant: vscode.SymbolKind.Constant,
  variable: vscode.SymbolKind.Variable,
  type: vscode.SymbolKind.Struct,
  function: vscode.SymbolKind.Function,
  method: vscode.SymbolKind.Method,
  enumMember: vscode.SymbolKind.EnumMember,
  object: vscode.SymbolKind.Object,
};

interface RootCache {
  readonly generation: number;
  readonly files: Promise<readonly NavigationSource[]>;
}

/** Built-in source navigation, with native semantic results taking precedence. */
export class NavigationController implements vscode.Disposable {
  private readonly subscriptions: vscode.Disposable[] = [];
  private readonly caches = new Map<string, RootCache>();
  private readonly generations = new Map<string, number>();
  private disposed = false;

  public constructor(private readonly services: LanguageClientManager, private readonly log: (message: string) => void) {
    const selector = [...LANGUAGES].flatMap(language => ["file", "vscode-remote", "untitled"].map(scheme => ({ language, scheme })));
    this.services.setNavigationFallback({
      definition: (document, position, token) => this.definition(document, position, token),
      hover: (document, position, token) => this.hover(document, position, token),
    });
    const watcher = vscode.workspace.createFileSystemWatcher(SOURCE_GLOB);
    const configurationWatcher = vscode.workspace.createFileSystemWatcher("**/{verible.filelist,*.f,*.fl}");
    this.subscriptions.push(
      vscode.languages.registerDefinitionProvider(selector, {
        provideDefinition: (document, position, token) => this.services.hasNavigationCapability(document, "definition")
          ? undefined : this.definition(document, position, token),
      }),
      vscode.languages.registerHoverProvider(selector, {
        provideHover: (document, position, token) => this.services.hasNavigationCapability(document, "hover")
          ? undefined : this.hover(document, position, token),
      }),
      vscode.languages.registerCompletionItemProvider(selector, {
        provideCompletionItems: (document, position, token) => this.services.hasNavigationCapability(document, "completion")
          ? undefined : this.completion(document, position, token),
      }, ".", ":"),
      vscode.languages.registerDocumentSymbolProvider(
        selector.filter(item => item.language === "vhdl"),
        {
          provideDocumentSymbols: (document, token) => this.outline(document, token),
        },
      ),
      watcher, watcher.onDidCreate(uri => this.invalidate(uri)), watcher.onDidChange(uri => this.invalidate(uri)),
      watcher.onDidDelete(uri => this.invalidate(uri)),
      configurationWatcher,
      configurationWatcher.onDidCreate(() => this.clear()),
      configurationWatcher.onDidChange(() => this.clear()),
      configurationWatcher.onDidDelete(() => this.clear()),
      vscode.workspace.onDidChangeTextDocument(event => this.invalidate(event.document.uri)),
      vscode.workspace.onDidCloseTextDocument(document => this.invalidate(document.uri)),
      vscode.workspace.onDidChangeWorkspaceFolders(() => this.clear()),
      vscode.workspace.onDidChangeConfiguration(event => {
        if (event.affectsConfiguration("OneVerilog.project")) this.clear();
      }),
    );
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.services.setNavigationFallback(undefined);
    for (const subscription of this.subscriptions) subscription.dispose();
    this.clear();
  }

  private clear(): void {
    for (const root of this.caches.keys()) this.generations.set(root, (this.generations.get(root) ?? 0) + 1);
    this.caches.clear();
  }

  private invalidate(uri: vscode.Uri): void {
    const root = vscode.workspace.getWorkspaceFolder(uri)?.uri.toString() ?? uri.toString();
    this.generations.set(root, (this.generations.get(root) ?? 0) + 1);
    this.caches.delete(root);
  }

  private async definition(document: vscode.TextDocument, position: vscode.Position, token: vscode.CancellationToken): Promise<vscode.Location[]> {
    const results = await this.resolve(document, position, token);
    return results.map(({ source, symbol }) => new vscode.Location(vscode.Uri.parse(source.uri),
      this.range(source.text, symbol.start, symbol.end)));
  }

  private async completion(document: vscode.TextDocument, position: vscode.Position, token: vscode.CancellationToken): Promise<vscode.CompletionItem[]> {
    const sources = await this.sources(document, token);
    if (!sources.length) return [];
    const wordRange = document.getWordRangeAtPosition(position, document.languageId === "vhdl"
      ? /[A-Za-z][A-Za-z0-9_]*/u : /[A-Za-z_][A-Za-z0-9_$]*/u);
    const offset = document.offsetAt(position);
    const completions = document.languageId === "vhdl"
      ? completeVhdl(sources[0], offset, sources)
      : completeHdl(sources[0], offset, sources);
    return completions.map(({ target: { source, symbol }, kind }) => {
      const item = new vscode.CompletionItem(symbol.name, COMPLETION_KINDS[kind]);
      // Stable ordering independent of provider/project enumeration order.
      item.sortText = `${String(COMPLETION_SORT_PRIORITY[kind]).padStart(2, "0")}${symbol.name}`;
      item.detail = `${kind} · Source index · ${path.basename(vscode.Uri.parse(source.uri).fsPath)}`;
      const description = new vscode.MarkdownString();
      description.appendCodeblock(symbol.declaration.slice(0, 8_000), source.language);
      if (symbol.documentation) description.appendText(`\n${symbol.documentation}`);
      item.documentation = description;
      if (wordRange) item.range = wordRange;
      return item;
    });
  }

  private async outline(document: vscode.TextDocument, token: vscode.CancellationToken): Promise<vscode.DocumentSymbol[]> {
    const sources = await this.sources(document, token);
    if (!sources.length || sources[0].language !== "vhdl") return [];
    return buildOutlineSymbols(sources[0]).map(node => this.documentSymbol(sources[0].text, node));
  }

  private documentSymbol(text: string, node: OutlineSymbol): vscode.DocumentSymbol {
    const symbol = new vscode.DocumentSymbol(
      node.name,
      node.detail ?? "",
      OUTLINE_SYMBOL_KINDS[node.kind],
      this.range(text, node.start, node.end),
      this.range(text, node.selectionStart, node.selectionEnd),
    );
    symbol.children = node.children.map(child => this.documentSymbol(text, child));
    return symbol;
  }

  private async hover(document: vscode.TextDocument, position: vscode.Position, token: vscode.CancellationToken): Promise<vscode.Hover | undefined> {
    const results = await this.resolve(document, position, token);
    // A hover must not hide ambiguous declarations behind an arbitrary choice.
    if (results.length !== 1) return undefined;
    const { source, symbol } = results[0];
    const markdown = new vscode.MarkdownString();
    markdown.appendCodeblock(symbol.declaration.slice(0, 8_000), source.language);
    const dimensions = [...symbol.declaration.matchAll(/\[[^\]]+\]/gu)]
      .map((match) => match[0]);
    if (dimensions.length > 0) {
      markdown.appendMarkdown(`\n\nDimensions: \`${[...new Set(dimensions)].slice(0, 8).join(" ")}\``);
    }
    const overrides = /#\s*\(([\s\S]*?)\)/u.exec(symbol.declaration)?.[1]?.trim();
    if (overrides !== undefined && overrides.length > 0) {
      markdown.appendMarkdown(`\n\nInstance parameter overrides: \`${overrides.slice(0, 500)}\``);
    }
    if (symbol.documentation) markdown.appendText(`\n${symbol.documentation}`);
    markdown.appendText(`\n${path.basename(vscode.Uri.parse(source.uri).fsPath)}`);
    const word = document.getWordRangeAtPosition(position, /\\[^\s]+|[A-Za-z_$][A-Za-z0-9_$]*/u);
    return new vscode.Hover(markdown, word);
  }

  private async resolve(document: vscode.TextDocument, position: vscode.Position, token: vscode.CancellationToken): Promise<readonly SymbolTarget[]> {
    const sources = await this.sources(document, token);
    if (!sources.length) return [];
    const results = resolveNavigationSymbol(sources[0], document.offsetAt(position), sources);
    return results.filter((item, index) => results.findIndex(other => other.source.uri === item.source.uri && other.symbol.start === item.symbol.start) === index);
  }

  private async sources(document: vscode.TextDocument, token: vscode.CancellationToken, retry = true): Promise<readonly NavigationSource[]> {
    if (this.disposed || token.isCancellationRequested || !LANGUAGES.has(document.languageId)) return [];
    if (Buffer.byteLength(document.getText()) > MAX_SOURCE_BYTES) return [];
    const version = document.version;
    const folder = vscode.workspace.getWorkspaceFolder(document.uri);
    const root = folder?.uri.toString() ?? document.uri.toString();
    const generation = this.generations.get(root) ?? 0;
    try {
      let files: readonly NavigationSource[] = [];
      if (folder && ["file", "vscode-remote"].includes(folder.uri.scheme)) {
        let cache = this.caches.get(root);
        if (!cache || cache.generation !== generation) {
          cache = { generation, files: this.loadProject(folder, generation) };
          this.caches.set(root, cache);
        }
        files = await cache.files;
      }
      if (this.disposed || token.isCancellationRequested || document.version !== version) return [];
      if ((this.generations.get(root) ?? 0) !== generation) {
        // A watcher may invalidate an in-flight read after an editor change.
        // Read the new generation once; never return the superseded index or
        // loop indefinitely while a generator keeps changing the workspace.
        return retry ? this.sources(document, token, false) : [];
      }
      const current = parseNavigationSource(document.uri.toString(), document.getText(), document.languageId as NavigationLanguage);
      return [current, ...files.filter(file => file.uri !== current.uri)];
    } catch (error) {
      this.caches.delete(root);
      this.log(`Source navigation failed: ${error instanceof Error ? error.message : String(error)}`);
      return [];
    }
  }

  private async loadProject(folder: vscode.WorkspaceFolder, generation: number): Promise<readonly NavigationSource[]> {
    const configuration = await loadNativeProjectConfiguration({ root: folder.uri.fsPath });
    const exclude = vscode.workspace.getConfiguration("OneVerilog", folder.uri).get<string[]>("project.exclude", []);
    const project = await discoverProjectSources({ root: folder.uri.fsPath, configuration, exclude, maxFiles: 5_000 });
    if (project.truncated) this.log(`Source navigation reached its file limit in ${folder.name}. Narrow the project file set.`);
    const result: NavigationSource[] = [];
    let totalBytes = 0;
    for (const file of project.sources) {
      if (this.disposed || (this.generations.get(folder.uri.toString()) ?? 0) !== generation) break;
      const uri = folder.uri.scheme === "vscode-remote"
        ? folder.uri.with({ path: file.path.replaceAll("\\", "/"), query: "", fragment: "" }) : vscode.Uri.file(file.path);
      const owner = vscode.workspace.getWorkspaceFolder(uri);
      if (owner && owner.uri.toString() !== folder.uri.toString()) continue;
      const document = vscode.workspace.textDocuments.find(openDocument => openDocument.uri.toString() === uri.toString());
      const text = await this.readSource(file.path, document);
      if (text === undefined) continue;
      totalBytes += Buffer.byteLength(text);
      if (totalBytes > MAX_PROJECT_BYTES) {
        this.log(`Source navigation reached its source size budget in ${folder.name}. Narrow the project file set.`);
        break;
      }
      result.push(parseNavigationSource(uri.toString(), text, file.language));
    }
    return result;
  }

  private async readSource(filePath: string, document?: vscode.TextDocument): Promise<string | undefined> {
    try {
      if (document) {
        const text = document.getText();
        return Buffer.byteLength(text) <= MAX_SOURCE_BYTES ? text : undefined;
      }
      const handle = await open(filePath, "r");
      try {
        const metadata = await handle.stat();
        if (!metadata.isFile()) return undefined;
        if (metadata.size > MAX_SOURCE_BYTES) {
          this.log(`Source navigation skipped oversized file: ${filePath}`);
          return undefined;
        }
        // One extra byte detects growth after stat without an unbounded allocation.
        const bytes = Buffer.alloc(MAX_SOURCE_BYTES + 1);
        let count = 0;
        while (count < bytes.length) {
          const read = await handle.read(bytes, count, bytes.length - count, count);
          if (read.bytesRead === 0) break;
          count += read.bytesRead;
        }
        return count <= MAX_SOURCE_BYTES ? bytes.subarray(0, count).toString("utf8") : undefined;
      } finally { await handle.close(); }
    } catch (error) {
      this.log(`Source navigation skipped unreadable file ${filePath}: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  }

  private range(text: string, start: number, end: number): vscode.Range {
    const position = (offset: number): vscode.Position => {
      const lines = text.slice(0, offset).split("\n");
      return new vscode.Position(lines.length - 1, lines.at(-1)?.length ?? 0);
    };
    return new vscode.Range(position(start), position(end));
  }
}
