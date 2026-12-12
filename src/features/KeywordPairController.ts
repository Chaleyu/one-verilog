import * as vscode from "vscode";

import {
  findKeywordPair,
  keywordAt,
  type KeywordPairMatch,
} from "../navigation/KeywordPairs";
import { parseNavigationSource } from "../navigation/NavigationIndex";
import type { NavigationLanguage, NavigationSource } from "../navigation/SourceModel";

const SELECTOR = ["verilog", "systemverilog"] as const;
const DOUBLE_CLICK_MS = 450;

interface CachedSource {
  readonly version: number;
  readonly source: NavigationSource;
}

/**
 * Highlight the matching block keyword and jump to it on a double click.
 * Parsing is lazy, version-cached, and only runs for Verilog/SystemVerilog.
 */
export class KeywordPairController implements vscode.Disposable {
  private readonly subscriptions: vscode.Disposable[] = [];
  private readonly cache = new Map<string, CachedSource>();
  private readonly decoration: vscode.TextEditorDecorationType;
  private lastClick: { readonly uri: string; readonly offset: number; readonly at: number } | undefined;

  public constructor() {
    this.decoration = vscode.window.createTextEditorDecorationType({
      backgroundColor: new vscode.ThemeColor("editor.wordHighlightBackground"),
      borderColor: new vscode.ThemeColor("editor.wordHighlightBorder"),
      borderStyle: "solid",
      borderWidth: "1px",
      overviewRulerColor: new vscode.ThemeColor("editorOverviewRuler.findMatchForeground"),
      overviewRulerLane: vscode.OverviewRulerLane.Center,
    });
    this.subscriptions.push(
      this.decoration,
      vscode.window.onDidChangeTextEditorSelection((event) => this.onSelection(event)),
      vscode.window.onDidChangeActiveTextEditor((editor) => {
        this.clear(editor);
      }),
      vscode.workspace.onDidChangeTextDocument((event) => {
        this.cache.delete(event.document.uri.toString());
      }),
      vscode.commands.registerCommand("OneVerilog.keywordPair.jump", () => {
        const editor = vscode.window.activeTextEditor;
        if (editor !== undefined) void this.jump(editor);
      }),
    );
  }

  public dispose(): void {
    for (const subscription of this.subscriptions.splice(0).reverse()) subscription.dispose();
    this.cache.clear();
  }

  private onSelection(event: vscode.TextEditorSelectionChangeEvent): void {
    const editor = event.textEditor;
    if (!SELECTOR.includes(editor.document.languageId as typeof SELECTOR[number])) {
      this.clear(editor);
      return;
    }
    const selection = event.selections[0];
    if (selection === undefined || !selection.isEmpty) {
      this.clear(editor);
      return;
    }
    const source = this.source(editor.document);
    const cursor = editor.document.offsetAt(selection.active);
    const hit = keywordAt(source, cursor);
    if (hit === undefined) {
      this.clear(editor);
      return;
    }
    const pair = findKeywordPair(source, cursor);
    if (pair === undefined) {
      this.clear(editor);
      return;
    }
    const ranges = [
      rangeFor(editor.document, pair.opener.line, pair.opener.column, pair.opener.keyword.length),
      rangeFor(editor.document, pair.closer.line, pair.closer.column, pair.closer.keyword.length),
    ];
    editor.setDecorations(this.decoration, ranges);
    if (event.kind === vscode.TextEditorSelectionChangeKind.Mouse) {
      const previous = this.lastClick;
      this.lastClick = { uri: editor.document.uri.toString(), offset: cursor, at: Date.now() };
      if (previous !== undefined
        && previous.uri === this.lastClick.uri
        && previous.offset === cursor
        && this.lastClick.at - previous.at <= DOUBLE_CLICK_MS) {
        this.lastClick = undefined;
        void this.jumpToPair(editor, pair);
      }
    }
  }

  private source(document: vscode.TextDocument): NavigationSource {
    const key = document.uri.toString();
    const cached = this.cache.get(key);
    if (cached?.version === document.version) return cached.source;
    const source = parseNavigationSource(key, document.getText(), document.languageId as NavigationLanguage);
    this.cache.set(key, { version: document.version, source });
    return source;
  }

  private async jump(editor: vscode.TextEditor): Promise<void> {
    if (!SELECTOR.includes(editor.document.languageId as typeof SELECTOR[number])) return;
    const source = this.source(editor.document);
    const pair = findKeywordPair(source, editor.document.offsetAt(editor.selection.active));
    if (pair !== undefined) await this.jumpToPair(editor, pair);
  }

  private async jumpToPair(editor: vscode.TextEditor, pair: KeywordPairMatch): Promise<void> {
    const cursor = editor.document.offsetAt(editor.selection.active);
    const target = cursor < pair.closer.offset ? pair.closer : pair.opener;
    const position = new vscode.Position(target.line, target.column);
    editor.selection = new vscode.Selection(position, position);
    editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
    // Keep the just-created pair visible after the selection change handler runs.
    const ranges = [
      rangeFor(editor.document, pair.opener.line, pair.opener.column, pair.opener.keyword.length),
      rangeFor(editor.document, pair.closer.line, pair.closer.column, pair.closer.keyword.length),
    ];
    editor.setDecorations(this.decoration, ranges);
  }

  private clear(editor: vscode.TextEditor | undefined): void {
    editor?.setDecorations(this.decoration, []);
  }
}

function rangeFor(_document: vscode.TextDocument, line: number, column: number, length: number): vscode.Range {
  const start = new vscode.Position(line, column);
  return new vscode.Range(start, new vscode.Position(line, column + length));
}
