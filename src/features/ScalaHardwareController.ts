import { fileURLToPath } from "node:url";
import * as vscode from "vscode";
import { nativeUri, type Location } from "../project/CoreProject";
import { isWithinRoot } from "../project/PathUtils";
import type { LiveHierarchyController } from "./LiveHierarchyController";

type Span = Location["range"];
type SymbolInfo = {
  name: string; detail?: string; kind: number; range: Span; selectionRange: Span; children?: SymbolInfo[];
};
type HoverInfo = { contents: { value: string }; range: Span };
type Completion = { label: string; detail?: string; insertText?: string; kind: number };
type Item = SymbolInfo & { uri: string; data: number };
type Call = { fromRanges: Span[]; from: Item; to: Item };

function range(span: Span): vscode.Range {
  return new vscode.Range(span.start.line, span.start.character, span.end.line, span.end.character);
}

function symbol(info: SymbolInfo): vscode.DocumentSymbol {
  const result = new vscode.DocumentSymbol(info.name, info.detail ?? "", info.kind - 1,
    range(info.range), range(info.selectionRange));
  result.children = info.children?.map(symbol) ?? [];
  return result;
}

function localUri(origin: vscode.Uri, uri: string): vscode.Uri | undefined {
  const root = vscode.workspace.getWorkspaceFolder(origin);
  if (!root || !uri.startsWith("file:")) return;
  const path = fileURLToPath(uri);
  if (!isWithinRoot(root.uri.fsPath, path)) return;
  const local = root.uri.with({ path: vscode.Uri.file(path).path });
  return vscode.workspace.getWorkspaceFolder(local)?.uri.toString() === root.uri.toString() ? local : undefined;
}

function at(doc: vscode.TextDocument, position?: vscode.Position) {
  return { textDocument: { uri: nativeUri(doc.uri.fsPath) }, position };
}

/** Scala syntax, diagnostics and refactorings stay with the user's Scala extension. */
export class ScalaHardwareController implements vscode.Disposable {
  private readonly listeners: vscode.Disposable[];
  private readonly items = new WeakMap<vscode.CallHierarchyItem, { item: Item; doc: vscode.TextDocument }>();

  constructor(private readonly live: LiveHierarchyController) {
    const scala: vscode.DocumentSelector = [{ language: "scala" }, { language: "plaintext", pattern: "**/*.scala" }];
    const mapped = [...scala, { language: "verilog" }, { language: "systemverilog" }];
    const api = vscode.languages;
    this.listeners = [
      api.registerDocumentSymbolProvider(scala, {
        provideDocumentSymbols: (doc, token) => this.symbols(doc, token),
      }, { label: "One HDL" }),
      api.registerDefinitionProvider(scala, {
        provideDefinition: (doc, pos, token) => this.locations(doc, pos, "definition", token),
      }),
      api.registerReferenceProvider(scala, {
        provideReferences: (doc, pos, context, token) => this.locations(doc, pos, "references", token, context),
      }),
      api.registerImplementationProvider(mapped, {
        provideImplementation: (doc, pos, token) => this.locations(doc, pos, "implementation", token),
      }),
      api.registerHoverProvider(scala, {
        provideHover: async (doc, pos, token) => {
          const hit = await live.hardware<HoverInfo>(doc, "textDocument/hover", at(doc, pos), token);
          if (hit) return new vscode.Hover(new vscode.MarkdownString().appendCodeblock(hit.contents.value, "scala"), range(hit.range));
          return undefined;
        },
      }),
      api.registerCompletionItemProvider(scala, {
        provideCompletionItems: async (doc, pos, token) => {
          const hits = await live.hardware<Completion[]>(doc, "textDocument/completion", at(doc, pos), token);
          return hits?.map(hit => {
            const item = new vscode.CompletionItem(hit.label, hit.kind - 1);
            item.detail = hit.detail;
            item.insertText = hit.insertText;
            return item;
          });
        },
      }, "."),
      vscode.commands.registerCommand("OneHDL.scala.hierarchy", (uri?: vscode.Uri, pos?: vscode.Position) => {
        if (!uri) return this.browseHierarchy();
        const doc = vscode.workspace.textDocuments.find(d => d.uri.toString() === uri.toString());
        return doc && pos ? this.hierarchy(doc, pos) : undefined;
      }),
      vscode.commands.registerCommand("OneHDL.scala.structure", () => this.browse()),
      vscode.commands.registerCommand("OneHDL.scala.rtl", () => this.jump()),
    ];
    // VS Code dispatches call hierarchy to a single provider. Never compete
    // with Metals for Scala, regardless of which extension activates first.
    let provider: vscode.Disposable | undefined;
    const sync = () => {
      if (vscode.extensions.getExtension("scalameta.metals")) {
        provider?.dispose();
        provider = undefined;
      } else {
        provider ??= this.registerHierarchy(scala);
      }
    };
    this.listeners.push(vscode.extensions.onDidChange(sync), new vscode.Disposable(() => provider?.dispose()));
    sync();
  }

  private registerHierarchy(selector: vscode.DocumentSelector) {
    return vscode.languages.registerCallHierarchyProvider(selector, {
      prepareCallHierarchy: (doc, pos, token) => this.prepare(doc, pos, token),
      provideCallHierarchyIncomingCalls: async (item, token) => {
        const calls = await this.calls(item, "incomingCalls", token);
        return calls.flatMap(({ target, spans }) => new vscode.CallHierarchyIncomingCall(target, spans));
      },
      provideCallHierarchyOutgoingCalls: async (item, token) => {
        const calls = await this.calls(item, "outgoingCalls", token);
        return calls.flatMap(({ target, spans }) => new vscode.CallHierarchyOutgoingCall(target, spans));
      },
    });
  }

  private async prepare(doc: vscode.TextDocument, pos: vscode.Position, token?: vscode.CancellationToken) {
    const hits = await this.live.hardware<Item[]>(doc, "textDocument/prepareCallHierarchy", at(doc, pos), token);
    return hits?.flatMap(hit => this.item(doc, hit) ?? []);
  }

  private async hierarchy(doc: vscode.TextDocument, pos: vscode.Position) {
    if (!doc.uri.path.endsWith(".scala")) return;
    const version = doc.version;
    const root = (await this.prepare(doc, pos))?.[0];
    if (!root) return;
    const [incoming, outgoing] = await Promise.all([
      this.calls(root, "incomingCalls"), this.calls(root, "outgoingCalls"),
    ]);
    return !doc.isClosed && doc.version === version ? { root, incoming, outgoing } : undefined;
  }

  private async browseHierarchy() {
    const editor = vscode.window.activeTextEditor;
    if (!editor) return;
    const doc = editor.document, pos = editor.selection.active, version = doc.version;
    const current = () => editor === vscode.window.activeTextEditor && !doc.isClosed &&
      version === doc.version && pos.isEqual(editor.selection.active) && vscode.workspace.isTrusted;
    const load = async () => {
      const tree = await this.hierarchy(doc, pos);
      if (!tree) return;
      const choices = [];
      for (const direction of ["incoming", "outgoing"] as const) {
        for (const { target, spans } of tree[direction]) {
          const parent = direction === "incoming" ? target : tree.root;
          const label = (direction === "incoming" ? "$(arrow-up) Parent · " : "$(arrow-down) Child · ") + target.name;
          choices.push({ label, description: target.detail, uri: target.uri, range: target.selectionRange });
          for (const span of spans) {
            const site = vscode.workspace.asRelativePath(parent.uri) + ":" + (span.start.line + 1);
            choices.push({ label: "$(symbol-reference) " + parent.name + " → " +
              (direction === "incoming" ? tree.root.name : target.name), description: site, uri: parent.uri, range: span });
          }
        }
      }
      return { name: tree.root.name, choices };
    };
    const tree = await load();
    if (!current()) return;
    if (!tree?.choices.length) {
      void vscode.window.showInformationMessage("One HDL · Place the cursor on a Chisel or SpinalHDL module with known instances.");
      return;
    }
    const pick = await vscode.window.showQuickPick(tree.choices, {
      title: "One HDL · " + tree.name + " · Hardware hierarchy", matchOnDescription: true,
    });
    if (!pick || !current()) return;
    // A parent or child in another file may have changed while the picker was open.
    const fresh = await load();
    if (current() && fresh?.name === tree.name && fresh.choices.some(hit =>
      hit.label === pick.label && hit.uri.toString() === pick.uri.toString() && hit.range.isEqual(pick.range))) {
      await vscode.window.showTextDocument(pick.uri, { selection: pick.range });
    }
  }

  private async symbols(doc: vscode.TextDocument, token?: vscode.CancellationToken) {
    const list = await this.live.hardware<SymbolInfo[]>(doc, "textDocument/documentSymbol", at(doc), token);
    return list?.map(symbol);
  }

  private item(doc: vscode.TextDocument, item: Item) {
    const uri = localUri(doc.uri, item.uri);
    if (!uri) return;
    const result = new vscode.CallHierarchyItem(item.kind - 1, item.name, item.detail ?? "", uri,
      range(item.range), range(item.selectionRange));
    this.items.set(result, { doc, item });
    return result;
  }

  private async calls(key: vscode.CallHierarchyItem, method: "incomingCalls" | "outgoingCalls", token?: vscode.CancellationToken) {
    const stored = this.items.get(key);
    if (!stored) return [];
    const { doc, item } = stored;
    const result = await this.live.hardware<Call[]>(doc, "callHierarchy/" + method, { item }, token);
    return (result ?? []).flatMap(call => {
      const target = this.item(doc, method === "incomingCalls" ? call.from : call.to);
      return target ? [{ target, spans: call.fromRanges.map(range) }] : [];
    });
  }

  private async locations(doc: vscode.TextDocument, pos: vscode.Position, method: "references" | "definition" | "implementation",
    token?: vscode.CancellationToken, context?: vscode.ReferenceContext) {
    const hits = await this.live.hardware<Location | Location[]>(doc, "textDocument/" + method, { ...at(doc, pos), context }, token);
    if (!hits) return undefined;
    return (Array.isArray(hits) ? hits : [hits]).flatMap(hit => {
      const uri = localUri(doc.uri, hit.uri);
      return uri ? [new vscode.Location(uri, range(hit.range))] : [];
    });
  }

  private async browse() {
    const editor = vscode.window.activeTextEditor;
    if (!editor || !editor.document.uri.path.endsWith(".scala")) return;
    const doc = editor.document, version = doc.version;
    const symbols = await this.symbols(doc);
    if (!symbols?.length) {
      void vscode.window.showInformationMessage("One HDL · No Scala hardware declarations. Check workspace trust and the Core version.");
      return;
    }
    const choices = symbols.flatMap(s => [s, ...s.children].map(child => ({
      label: child === s ? s.name : s.name + "." + child.name, description: child.detail, target: child.selectionRange,
    })));
    const choice = await vscode.window.showQuickPick(choices, { title: "One HDL · Chisel / SpinalHDL", matchOnDescription: true });
    if (choice && !doc.isClosed && doc.version === version && vscode.window.activeTextEditor === editor) {
      editor.selection = new vscode.Selection(choice.target.start, choice.target.end);
      editor.revealRange(choice.target);
    }
  }

  private async jump() {
    const editor = vscode.window.activeTextEditor;
    if (!editor) return;
    const pos = editor.selection.active;
    const hits = await this.locations(editor.document, pos, "implementation");
    if (editor !== vscode.window.activeTextEditor || !pos.isEqual(editor.selection.active)) return;
    if (hits?.length) {
      await vscode.commands.executeCommand("editor.action.goToLocations", editor.document.uri, pos, hits, "peek");
    } else {
      void vscode.window.showInformationMessage("One HDL · No matching source location. Check .onehdl-map.json, source comments and saved files.");
    }
  }

  dispose(): void {
    for (const listener of this.listeners) listener.dispose();
  }
}
