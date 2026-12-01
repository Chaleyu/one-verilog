import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as vscode from "vscode";

import {
  indexXdcFiles,
  xdcConstraintsForPort,
  type XdcPortConstraint,
  type XdcSourceFile,
} from "../constraints/XdcIndex";
import type { CstPort } from "../project/VeribleCst";
import type { ProjectWorkspaceController } from "./ProjectWorkspaceController";

const LANGUAGES = ["verilog", "systemverilog", "vhdl"] as const;

interface XdcFileCache {
  readonly mtimeMs: number;
  readonly text: string;
}

/** Adds XDC pin/clock facts to top-level HDL ports without executing Tcl. */
export class ConstraintNavigationController implements vscode.Disposable {
  private readonly subscriptions: vscode.Disposable[] = [];
  private readonly cache = new Map<string, XdcFileCache>();
  private readonly selector = LANGUAGES.map((language) => ({
    language,
    scheme: "file",
  }));
  private disposed = false;

  public constructor(
    private readonly projects: ProjectWorkspaceController,
    private readonly log: (message: string) => void,
  ) {
    const watcher = vscode.workspace.createFileSystemWatcher(
      "**/*.{xdc,sdc,ucf}",
    );
    this.subscriptions.push(
      watcher,
      watcher.onDidChange((uri) => this.cache.delete(path.resolve(uri.fsPath))),
      watcher.onDidCreate((uri) => this.cache.delete(path.resolve(uri.fsPath))),
      watcher.onDidDelete((uri) => this.cache.delete(path.resolve(uri.fsPath))),
      vscode.languages.registerDefinitionProvider(this.selector, {
        provideDefinition: (document, position, token) =>
          this.definition(document, position, token),
      }),
      vscode.languages.registerHoverProvider(this.selector, {
        provideHover: (document, position, token) =>
          this.hover(document, position, token),
      }),
    );
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const subscription of this.subscriptions.splice(0).reverse()) {
      subscription.dispose();
    }
  }

  private async definition(
    document: vscode.TextDocument,
    position: vscode.Position,
    token: vscode.CancellationToken,
  ): Promise<vscode.Location[]> {
    const context = await this.contextAt(document, position, token);
    if (context === undefined) return [];
    return context.constraints.flatMap((constraint) =>
      constraint.locations.map((location) => new vscode.Location(
        vscode.Uri.file(location.path),
        new vscode.Position(location.line - 1, Math.max(0, location.column - 1)),
      )));
  }

  private async hover(
    document: vscode.TextDocument,
    position: vscode.Position,
    token: vscode.CancellationToken,
  ): Promise<vscode.Hover | undefined> {
    const context = await this.contextAt(document, position, token);
    if (context === undefined) return undefined;
    const markdown = new vscode.MarkdownString();
    markdown.appendMarkdown(`**Top port \`${context.port.name}\` XDC constraints**`);
    for (const constraint of context.constraints) {
      if (constraint.packagePin !== undefined) {
        markdown.appendMarkdown(`\n\nPACKAGE_PIN: \`${constraint.packagePin.value}\``);
      }
      if (constraint.iostandard !== undefined) {
        markdown.appendMarkdown(`\n\nIOSTANDARD: \`${constraint.iostandard.value}\``);
      }
      if (constraint.clock !== undefined) {
        markdown.appendMarkdown(
          `\n\nClock: \`${constraint.clock.name ?? "(unnamed)"}\` period \`${constraint.clock.periodNs ?? "?"}\` ns`,
        );
      }
      for (const location of constraint.locations) {
        markdown.appendMarkdown(
          `\n\n- ${path.basename(location.path)}:${String(location.line)}`,
        );
      }
    }
    const word = document.getWordRangeAtPosition(position, /[A-Za-z_][A-Za-z0-9_$]*/u);
    return new vscode.Hover(markdown, word);
  }

  private async contextAt(
    document: vscode.TextDocument,
    position: vscode.Position,
    token: vscode.CancellationToken,
  ): Promise<{
    readonly port: CstPort;
    readonly constraints: readonly XdcPortConstraint[];
  } | undefined> {
    if (this.disposed || token.isCancellationRequested) return undefined;
    const range = document.getWordRangeAtPosition(
      position,
      /[A-Za-z_][A-Za-z0-9_$]*/u,
    );
    if (range === undefined) return undefined;
    const word = document.getText(range);
    const top = this.projects.topDeclaration(document.uri);
    if (top === undefined) return undefined;
    const port = top.ports.find((candidate) =>
      top.language === "vhdl"
        ? candidate.name.toLowerCase() === word.toLowerCase()
        : candidate.name === word);
    if (port === undefined) return undefined;
    const files = this.projects.vivadoConstraintFiles(document.uri);
    if (files.length === 0) return undefined;
    const index = indexXdcFiles(await this.readFiles(files));
    if (token.isCancellationRequested) return undefined;
    return {
      port,
      constraints: xdcConstraintsForPort(index, port.name),
    };
  }

  private async readFiles(paths: readonly string[]): Promise<readonly XdcSourceFile[]> {
    const files: XdcSourceFile[] = [];
    for (const filePath of paths) {
      try {
        const metadata = await fs.stat(filePath);
        if (!metadata.isFile()) continue;
        const cached = this.cache.get(path.resolve(filePath));
        if (cached?.mtimeMs === metadata.mtimeMs) {
          files.push({ path: filePath, text: cached.text });
          continue;
        }
        const text = await fs.readFile(filePath, "utf8");
        this.cache.set(path.resolve(filePath), {
          mtimeMs: metadata.mtimeMs,
          text,
        });
        files.push({ path: filePath, text });
      } catch (error) {
        this.log(`XDC constraint read failed for ${filePath}: ${
          error instanceof Error ? error.message : String(error)
        }`);
      }
    }
    return files;
  }
}
