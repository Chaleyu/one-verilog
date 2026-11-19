import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import * as path from "node:path";
import * as vscode from "vscode";
import {
  createMigrationPreview,
  defaultTestbenchName,
  generateHdlTestbench,
  generateSimulationTaskForDeclaration,
  instantiateHdl,
  renderInstantiationWithSignals,
  targetFromStaticDeclaration,
  generationError,
  type GenerationDiagnostic,
  type GenerationLanguage,
  type HdlTestbenchOptions,
  type InstantiationOptions,
  type SimulationToolchain,
  type MigrationPreview,
  type MigrationPreviewEntry,
} from "../generation";
import type {
  ProjectCompilationContext,
  ProjectSourceFile,
  StaticDeclaration,
} from "../project/ProjectTypes";
import {
  ExistingFileError,
  writeExclusiveFile,
} from "./ExclusiveFileWriter";
import type { ProjectRootReport } from "./ProjectWorkspaceController";
import { declarationUnavailableMessage } from "../generation/availability";

export interface GenerationProjectAccess {
  readonly reports: () => readonly ProjectRootReport[];
  readonly refresh: (resource?: vscode.Uri) => Promise<readonly ProjectRootReport[]>;
  readonly declarations: (resource?: vscode.Uri) => readonly StaticDeclaration[];
  readonly sources: (resource?: vscode.Uri) => readonly ProjectSourceFile[];
  readonly compilationContext: (
    resource?: vscode.Uri,
  ) => ProjectCompilationContext | undefined;
}

export interface GenerationInvocation {
  /** Selects the owning workspace root. Active-editor ownership is used when omitted. */
  readonly resource?: vscode.Uri;
  /** A stable declaration ID is preferred when names are duplicated within a root. */
  readonly declarationId?: string;
  /** A convenience for command/API callers when the declaration name is unique in the root. */
  readonly declarationName?: string;
  /** Explicitly includes target-port signal declarations before the instantiation. */
  readonly includeCompanionSignals?: boolean;
  readonly instantiation?: InstantiationOptions;
  readonly testbench?: HdlTestbenchOptions;
}

export interface GeneratedPreview {
  readonly kind: "instantiation" | "testbench" | "simulation-task" | "migration";
  readonly content: string;
  readonly suggestedFileName: string;
  readonly language: string;
  readonly rootUri?: vscode.Uri;
  readonly declaration?: StaticDeclaration;
  readonly diagnostics: readonly GenerationDiagnostic[];
  /** Preview documents are always untitled until the user explicitly saves them. */
  readonly document: vscode.TextDocument;
  readonly writesSettings: false;
  readonly startsTask: false;
}

interface DeclarationSelection {
  readonly folder: vscode.WorkspaceFolder;
  readonly declaration: StaticDeclaration;
}

interface GeneratedInstantiation {
  readonly selection: DeclarationSelection;
  readonly content: string;
  readonly diagnostics: readonly GenerationDiagnostic[];
}

interface InsertionTarget {
  readonly previewUri: string;
  readonly rootUri: string;
  readonly targetUri: vscode.Uri;
  readonly targetVersion: number;
  readonly targetSelection: vscode.Selection;
  readonly sourcePath: string;
  readonly sourceVersion?: number;
  readonly sourceHash: string;
}

type ConfigurationValue =
  | { readonly present: true; readonly value: unknown }
  | { readonly present: false };

interface MigrationSource {
  readonly sourceKey: string;
  readonly targetKey: string;
  readonly evidence: string;
  readonly transform: (value: unknown) => unknown;
}

interface UnsupportedMigrationSource {
  readonly sourceKey: string;
  readonly evidence: string;
  readonly reason: string;
}

interface MigrationSourceCandidate {
  readonly sourceKey: string;
  readonly value: unknown;
  readonly transformed: unknown;
  readonly targetKey: string;
  readonly evidence: string;
}

/**
 * Keys below were checked against the fixed upstream package manifests or
 * checked-in schemas recorded by the development research process:
 * - chipsalliance/verible contributes verible.path and verible.arguments.
 * - mshr-h/vscode-verilog-hdl-support contributes the language-server and
 *   formatter keys listed here.
 * - hankhsu1996/vscode-better-systemverilog-syntax contributes no settings.
 * - VHDL-LS/rust_hdl has no VS Code package.json in the source archive and is
 *   documented as a language server; no extension keys are inferred from it.
 * A source is read only when this explicit preview command runs.
 */
const SUPPORTED_MIGRATION_SOURCES: readonly MigrationSource[] = [
  {
    sourceKey: "verible.path",
    targetKey: "hdlToolkit.verible.path",
    evidence: "chipsalliance/verible package.json",
    transform: deriveVeribleDirectory,
  },
  {
    sourceKey: "verible.arguments",
    targetKey: "hdlToolkit.verible.serverArgs",
    evidence: "chipsalliance/verible package.json",
    transform: requireStringArray,
  },
  {
    sourceKey: "verilog.languageServer.veribleVerilogLs.path",
    targetKey: "hdlToolkit.verible.path",
    evidence: "mshr-h/vscode-verilog-hdl-support package.json",
    transform: deriveVeribleDirectory,
  },
  {
    sourceKey: "verilog.formatting.veribleVerilogFormatter.path",
    targetKey: "hdlToolkit.verible.path",
    evidence: "mshr-h/vscode-verilog-hdl-support package.json",
    transform: deriveVeribleDirectory,
  },
  {
    sourceKey: "verilog.languageServer.rustHdl.path",
    targetKey: "hdlToolkit.vhdlLs.path",
    evidence: "mshr-h/vscode-verilog-hdl-support package.json",
    transform: requireString,
  },
];

const UNSUPPORTED_MIGRATION_SOURCES: readonly UnsupportedMigrationSource[] = [
  {
    sourceKey: "verilog.languageServer.veribleVerilogLs.arguments",
    evidence: "mshr-h/vscode-verilog-hdl-support package.json",
    reason:
      "The old setting is one command-line string while hdlToolkit.verible.serverArgs is an argv array; no shell-token conversion is inferred.",
  },
  {
    sourceKey: "verilog.formatting.veribleVerilogFormatter.arguments",
    evidence: "mshr-h/vscode-verilog-hdl-support package.json",
    reason:
      "The old formatter arguments are one shell-like string and are not safely convertible to hdlToolkit.verible.formatArgs.",
  },
  {
    sourceKey: "verilog.languageServer.rustHdl.arguments",
    evidence: "mshr-h/vscode-verilog-hdl-support package.json",
    reason:
      "The new VHDL-LS integration has no equivalent configurable server argument setting.",
  },
  {
    sourceKey: "verilog.languageServer.veribleVerilogLs.enabled",
    evidence: "mshr-h/vscode-verilog-hdl-support package.json",
    reason:
      "The old switch controls only Verible, while hdlToolkit.languageServices.enabled controls both language-service families.",
  },
  {
    sourceKey: "verilog.languageServer.rustHdl.enabled",
    evidence: "mshr-h/vscode-verilog-hdl-support package.json",
    reason:
      "The old switch controls only VHDL-LS, while hdlToolkit.languageServices.enabled controls both language-service families.",
  },
];

function requireString(value: unknown): string {
  if (typeof value !== "string" || value.includes("\0")) {
    throw new Error("The old setting is not a valid string path.");
  }
  return value;
}

function requireStringArray(value: unknown): readonly string[] {
  if (!Array.isArray(value)
    || value.some((item) => typeof item !== "string" || item.includes("\0"))) {
    throw new Error("The old setting is not a valid string array.");
  }
  return [...value] as readonly string[];
}

function deriveVeribleDirectory(value: unknown): string {
  const executable = requireString(value).trim();
  if (!executable || (!executable.includes("/") && !executable.includes("\\"))) {
    return "";
  }
  return path.dirname(executable);
}

function isNativeWorkspace(uri: vscode.Uri): boolean {
  return uri.scheme === "file" || uri.scheme === "vscode-remote";
}

function sameFsPath(left: string, right: string): boolean {
  const normalize = (value: string): string => {
    const resolved = path.normalize(path.resolve(value));
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  return normalize(left) === normalize(right);
}

function taskPath(root: string, filePath: string): string {
  const relative = path.relative(path.resolve(root), path.resolve(filePath));
  if (!relative) return "${workspaceFolder}";
  if (!path.isAbsolute(relative)) {
    return `\${workspaceFolder}/${relative.replace(/\\/g, "/")}`;
  }
  return filePath.replace(/\\/g, "/");
}

function fileNameBase(name: string): string {
  return name
    .trim()
    .replace(/^\\+|\\+$/g, "")
    .replace(/[<>:"/\\|?*\0-\x1f]/g, "_")
    .replace(/\s+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "")
    || "generated";
}

function extensionFor(language: GenerationLanguage): string {
  return language === "vhdl" ? ".vhd" : language === "systemverilog" ? ".sv" : ".v";
}

function untitledLanguage(language: GenerationLanguage): string {
  return language === "systemverilog"
    ? "systemverilog"
    : language === "vhdl"
      ? "vhdl"
      : "verilog";
}

function diagnosticsText(
  diagnostics: readonly GenerationDiagnostic[],
): string {
  return diagnostics
    .map((diagnostic) => `${diagnostic.severity}: ${diagnostic.message}`)
    .join("\n");
}

function uniqueValue(values: readonly unknown[]): unknown {
  const stable = (value: unknown): string => JSON.stringify(value);
  const first = stable(values[0]);
  return values.every((value) => stable(value) === first) ? values[0] : undefined;
}

export class GenerationController implements vscode.Disposable {
  private readonly commandSubscriptions: vscode.Disposable[] = [];
  private insertionTarget: InsertionTarget | undefined;
  private disposed = false;

  public constructor(
    private readonly projects: GenerationProjectAccess,
    private readonly channel: vscode.OutputChannel,
    private readonly log: (message: string) => void,
  ) {
    this.registerCommands();
    this.clearInsertionTarget();
    this.commandSubscriptions.push(
      vscode.workspace.onDidCloseTextDocument((document) => {
        if (this.insertionTarget?.previewUri === document.uri.toString()) {
          this.clearInsertionTarget();
        }
      }),
    );
  }

  public declarations(resource?: vscode.Uri): readonly StaticDeclaration[] {
    const folder = this.directWorkspaceFolder(resource);
    if (!folder) return [];
    return this.projects.declarations(folder.uri)
      .filter((declaration) =>
        declaration.kind === "module" || declaration.kind === "entity");
  }

  public async previewInstantiation(
    invocation: GenerationInvocation = {},
  ): Promise<GeneratedPreview | undefined> {
    return await this.previewInstantiationInternal(invocation, false);
  }

  private async previewInstantiationInternal(
    invocation: GenerationInvocation,
    promptForCompanionSignals: boolean,
  ): Promise<GeneratedPreview | undefined> {
    const generated = await this.generateInstantiation(
      invocation,
      promptForCompanionSignals,
    );
    if (!generated) return undefined;
    const insertion = await this.captureInsertionTarget(generated.selection);
    const preview = await this.openPreview({
      kind: "instantiation",
      content: generated.content,
      suggestedFileName: `${fileNameBase(generated.selection.declaration.name)}_inst${extensionFor(
        generated.selection.declaration.language,
      )}`,
      language: untitledLanguage(generated.selection.declaration.language),
      rootUri: generated.selection.folder.uri,
      declaration: generated.selection.declaration,
      diagnostics: generated.diagnostics,
    }, insertion ? vscode.ViewColumn.Beside : undefined);
    if (insertion) {
      this.setInsertionTarget({
        ...insertion,
        previewUri: preview.document.uri.toString(),
      });
    }
    return preview;
  }

  public async copyInstantiation(
    invocation: GenerationInvocation = {},
  ): Promise<boolean> {
    return await this.copyInstantiationInternal(invocation, false);
  }

  private async copyInstantiationInternal(
    invocation: GenerationInvocation,
    promptForCompanionSignals: boolean,
  ): Promise<boolean> {
    const generated = await this.generateInstantiation(
      invocation,
      promptForCompanionSignals,
    );
    if (!generated) return false;
    try {
      await vscode.env.clipboard.writeText(generated.content);
      this.log(
        `Copied ${generated.selection.declaration.name} instantiation to the VSCode clipboard.`,
      );
      void vscode.window.showInformationMessage(
        `Copied ${generated.selection.declaration.name} instantiation. No source file was edited.`,
      );
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.log(`Instantiation clipboard write failed: ${message}`);
      void vscode.window.showErrorMessage(
        `The instantiation was generated but could not be copied: ${message}`,
      );
      return false;
    }
  }

  public async insertInstantiationPreview(): Promise<boolean> {
    const target = this.insertionTarget;
    if (!target) {
      void vscode.window.showWarningMessage(
        "Generate an instantiation preview first. The preview must remain open for insertion.",
      );
      return false;
    }
    const previewDocument = vscode.workspace.textDocuments.find((document) =>
      document.uri.toString() === target.previewUri);
    if (!previewDocument || previewDocument.isClosed) {
      this.clearInsertionTarget();
      void vscode.window.showWarningMessage(
        "The instantiation preview is closed. Generate it again before inserting.",
      );
      return false;
    }

    const owner = vscode.workspace.getWorkspaceFolder(target.targetUri);
    if (!owner || owner.uri.toString() !== target.rootUri) {
      void vscode.window.showWarningMessage(
        "The insertion target no longer belongs to the workspace root that generated this preview.",
      );
      return false;
    }
    const editor = vscode.window.visibleTextEditors.find((candidate) =>
      candidate.document.uri.toString() === target.targetUri.toString());
    if (!editor) {
      void vscode.window.showWarningMessage(
        "The insertion target editor is no longer open. The preview was not inserted.",
      );
      return false;
    }
    if (editor.document.version !== target.targetVersion) {
      void vscode.window.showWarningMessage(
        `${path.basename(target.targetUri.fsPath)} changed after this preview was generated. The preview was not inserted.`,
      );
      return false;
    }
    if (!editor.selection.isEqual(target.targetSelection)) {
      void vscode.window.showWarningMessage(
        `${path.basename(target.targetUri.fsPath)} selection changed after this preview was generated. Reselect the insertion point and generate a new preview.`,
      );
      return false;
    }

    try {
      const sourceDocument = this.openDocumentForPath(target.sourcePath);
      if (sourceDocument
        && target.sourceVersion !== undefined
        && sourceDocument.version !== target.sourceVersion) {
        void vscode.window.showWarningMessage(
          `${path.basename(target.sourcePath)} changed after this preview was generated. The preview was not inserted.`,
        );
        return false;
      }
      const sourceBytes = await readFile(target.sourcePath);
      const sourceHash = createHash("sha256").update(sourceBytes).digest("hex");
      if (sourceHash !== target.sourceHash) {
        void vscode.window.showWarningMessage(
          `${path.basename(target.sourcePath)} changed after this preview was generated. The preview was not inserted.`,
        );
        return false;
      }
      const content = previewDocument.getText();
      if (!content.trim()) {
        void vscode.window.showWarningMessage(
          "The instantiation preview is empty. Nothing was inserted.",
        );
        return false;
      }
      const applied = await editor.edit((builder) => {
        builder.replace(target.targetSelection, content);
      }, {
        undoStopBefore: true,
        undoStopAfter: true,
      });
      if (!applied) {
        void vscode.window.showWarningMessage(
          "VSCode rejected the insertion edit. The target file was not changed.",
        );
        return false;
      }
      this.clearInsertionTarget();
      this.log(
        `Inserted reviewed instantiation into ${target.targetUri.fsPath}; the document remains unsaved.`,
      );
      void vscode.window.showInformationMessage(
        `Inserted instantiation into ${path.basename(target.targetUri.fsPath)}. The file is unsaved and can be undone.`,
      );
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.log(`Instantiation insertion failed: ${message}`);
      void vscode.window.showErrorMessage(
        `The instantiation was not inserted: ${message}`,
      );
      return false;
    }
  }

  public async previewTestbench(
    invocation: GenerationInvocation = {},
  ): Promise<GeneratedPreview | undefined> {
    const selection = await this.selectDeclaration(invocation);
    if (!selection) return undefined;
    const generated = generateHdlTestbench(selection.declaration, {
      ...invocation.testbench,
      lineEnding:
        invocation.testbench?.lineEnding
        ?? this.preferredLineEnding(selection.folder),
    });
    if (!generated.ok) {
      await this.reportGenerationFailure("Generate Testbench", generated.diagnostics);
      return undefined;
    }
    return await this.openPreview({
      kind: "testbench",
      content: generated.content,
      suggestedFileName: `${fileNameBase(
        defaultTestbenchName(
          selection.declaration.name,
          selection.declaration.language,
        ),
      )}${extensionFor(selection.declaration.language)}`,
      language: untitledLanguage(selection.declaration.language),
      rootUri: selection.folder.uri,
      declaration: selection.declaration,
      diagnostics: generated.diagnostics,
    });
  }

  public async previewSimulationTask(
    invocation: GenerationInvocation = {},
  ): Promise<GeneratedPreview | undefined> {
    const selection = await this.selectDeclaration(invocation);
    if (!selection) return undefined;
    const context = this.projects.compilationContext(selection.folder.uri);
    if (!context) {
      await this.reportGenerationFailure("Generate Simulation Task", [
        generationError(
          "incomplete-compilation-context",
          `No indexed compilation context is available for ${selection.folder.name}. Refresh the static hierarchy and run the command again.`,
        ),
      ]);
      return undefined;
    }
    if (context.truncated) {
      await this.reportGenerationFailure("Generate Simulation Task", [
        generationError(
          "incomplete-compilation-context",
          `The source list for ${selection.folder.name} is truncated. No task template was generated because it could omit required compilation inputs.`,
        ),
      ]);
      return undefined;
    }

    const languageSources = context.orderedSources.filter((source) =>
      selection.declaration.language === "vhdl"
        ? source.language === "vhdl"
        : source.language !== "vhdl");
    if (languageSources.length === 0) {
      await this.reportGenerationFailure("Generate Simulation Task", [
        generationError(
          "incomplete-compilation-context",
          `The indexed ${selection.declaration.language} source set for ${selection.folder.name} is empty. No runnable-looking task was generated.`,
        ),
      ]);
      return undefined;
    }

    const blockingDiagnostics = context.diagnostics.filter((diagnostic) => {
      const diagnosticPath = diagnostic.filePath;
      if (diagnostic.code === "macro-unresolved"
        && diagnosticPath
        && context.compilerFilelists.some((filelist) =>
          sameFsPath(filelist.path, diagnosticPath))) {
        return false;
      }
      return diagnostic.severity === "error"
        || diagnostic.code === "unsupported-option"
        || diagnostic.code === "compiler-filelist"
        || diagnostic.code === "filelist"
        || diagnostic.code === "vhdl-library"
        || diagnostic.code === "unresolved-include"
        || diagnostic.code === "macro-unresolved";
    });
    if (blockingDiagnostics.length > 0) {
      await this.reportGenerationFailure(
        "Generate Simulation Task",
        blockingDiagnostics.map((diagnostic) =>
          generationError(
            "incomplete-compilation-context",
            diagnostic.message,
          )),
      );
      return undefined;
    }

    const files = languageSources.map((source) =>
      taskPath(selection.folder.uri.fsPath, source.path));
    const sourceLibraries = selection.declaration.language === "vhdl"
      ? Object.fromEntries(languageSources.map((source, index) => [
        files[index],
        source.libraryNames ?? [],
      ]))
      : undefined;
    const topSource = languageSources.find((source) =>
      sameFsPath(source.path, selection.declaration.filePath));
    const topLibraries = topSource?.libraryNames ?? [];
    if (topLibraries.length > 1) {
      await this.reportGenerationFailure("Generate Simulation Task", [
        generationError(
          "incomplete-compilation-context",
          `${selection.declaration.name} belongs to multiple VHDL libraries in the indexed project. No top library was guessed.`,
          "language",
        ),
      ]);
      return undefined;
    }
    const configuration = vscode.workspace.getConfiguration("hdlToolkit", selection.folder.uri);
    const configuredToolchain = configuration
      .get<SimulationToolchain>("generation.simulationToolchain", "auto");
    const toolPaths = {
      ...(configuration.get<string>("simulation.iverilogPath", "").trim() === ""
        ? {} : { iverilog: configuration.get<string>("simulation.iverilogPath", "").trim() }),
      ...(configuration.get<string>("simulation.vvpPath", "").trim() === ""
        ? {} : { vvp: configuration.get<string>("simulation.vvpPath", "").trim() }),
      ...(configuration.get<string>("simulation.ghdlPath", "").trim() === ""
        ? {} : { ghdl: configuration.get<string>("simulation.ghdlPath", "").trim() }),
      ...(configuration.get<string>("simulation.xvlogPath", "").trim() === ""
        ? {} : { xvlog: configuration.get<string>("simulation.xvlogPath", "").trim() }),
      ...(configuration.get<string>("simulation.xvhdlPath", "").trim() === ""
        ? {} : { xvhdl: configuration.get<string>("simulation.xvhdlPath", "").trim() }),
      ...(configuration.get<string>("simulation.xelabPath", "").trim() === ""
        ? {} : { xelab: configuration.get<string>("simulation.xelabPath", "").trim() }),
      ...(configuration.get<string>("simulation.xsimPath", "").trim() === ""
        ? {} : { xsim: configuration.get<string>("simulation.xsimPath", "").trim() }),
    };
    const generated = generateSimulationTaskForDeclaration(
      selection.declaration,
      files,
      {
        includeDirectories: context.includeDirectories.map((directory) =>
          taskPath(selection.folder.uri.fsPath, directory)),
        defines: context.defines,
        sourceLibraries,
        topLibrary: topLibraries[0],
        ...(configuredToolchain === "auto" ? {} : { toolchain: configuredToolchain }),
        ...(Object.keys(toolPaths).length === 0 ? {} : { toolPaths }),
      },
    );
    if (!generated.ok) {
      await this.reportGenerationFailure("Generate Simulation Task", generated.diagnostics);
      return undefined;
    }
    return await this.openPreview({
      kind: "simulation-task",
      content: generated.content,
      suggestedFileName: ".vscode/tasks.json",
      language: "json",
      rootUri: selection.folder.uri,
      declaration: selection.declaration,
      diagnostics: generated.diagnostics,
    });
  }

  /**
   * Read old configuration values only for this explicit command and return a
   * side-effect-free preview. It never uses configuration.update.
   */
  public async previewConfigurationMigration(): Promise<GeneratedPreview | undefined> {
    const document = vscode.window.activeTextEditor?.document;
    const resource = document && !document.isUntitled && !document.isClosed
      ? vscode.workspace.getWorkspaceFolder(document.uri)?.uri
      : undefined;
    const configured = new Map<string, unknown>();
    const unsupportedConfigured = new Map<string, unknown>();
    for (const source of SUPPORTED_MIGRATION_SOURCES) {
      const explicit = this.explicitConfigurationValue(source.sourceKey, resource);
      if (explicit.present) configured.set(source.sourceKey, explicit.value);
    }
    for (const source of UNSUPPORTED_MIGRATION_SOURCES) {
      const explicit = this.explicitConfigurationValue(source.sourceKey, resource);
      if (explicit.present) unsupportedConfigured.set(source.sourceKey, explicit.value);
    }
    if (configured.size === 0 && unsupportedConfigured.size === 0) {
      void vscode.window.showInformationMessage(
        "No explicitly configured migration source keys were found. Global and workspace settings were left unchanged.",
      );
      return undefined;
    }

    const candidatesByTarget = new Map<string, MigrationSourceCandidate[]>();
    for (const source of SUPPORTED_MIGRATION_SOURCES) {
      if (!configured.has(source.sourceKey)) continue;
      const value = configured.get(source.sourceKey);
      let transformed: unknown;
      try {
        transformed = source.transform(value);
      } catch {
        unsupportedConfigured.set(source.sourceKey, value);
        continue;
      }
      const candidates = candidatesByTarget.get(source.targetKey) ?? [];
      candidates.push({
        sourceKey: source.sourceKey,
        value,
        transformed,
        targetKey: source.targetKey,
        evidence: source.evidence,
      });
      candidatesByTarget.set(source.targetKey, candidates);
    }

    const rules: {
      readonly sourceKey: string;
      readonly targetKey: string;
    }[] = [];
    const targetConflicts: MigrationPreviewEntry[] = [];
    for (const [targetKey, candidates] of candidatesByTarget) {
      const agreed = uniqueValue(candidates.map((candidate) => candidate.transformed));
      if (candidates.length > 1 && agreed === undefined) {
        for (const candidate of candidates) {
          targetConflicts.push({
            sourceKey: candidate.sourceKey,
            targetKey,
            sourceValue: candidate.value,
            proposedValue: candidate.transformed,
            status: "conflict",
            message:
              `Multiple verified upstream keys would produce different values for ${targetKey}; no value was selected. Evidence: ${candidate.evidence}.`,
          });
        }
        continue;
      }
      rules.push({
        sourceKey: candidates[0].sourceKey,
        targetKey,
      });
    }

    const sourceSettings = Object.fromEntries([
      ...configured,
      ...unsupportedConfigured,
    ]);
    const existingTargetSettings: Record<string, unknown> = {};
    for (const targetKey of new Set(rules.map((rule) => rule.targetKey))) {
      const explicit = this.explicitConfigurationValue(targetKey, resource);
      if (explicit.present) existingTargetSettings[targetKey] = explicit.value;
    }
    const result = createMigrationPreview({
      sourceSettings,
      rules,
      existingTargetSettings,
    });
    if (!result.ok) {
      await this.reportGenerationFailure(
        "Migrate Configuration Preview",
        result.diagnostics,
      );
      return undefined;
    }

    const conflictingKeys = new Set(
      targetConflicts.map((entry) => entry.sourceKey),
    );
    const entries: MigrationPreviewEntry[] = result.content.entries
      .filter((entry) =>
        !(entry.status === "unsupported" && conflictingKeys.has(entry.sourceKey)));
    for (const source of UNSUPPORTED_MIGRATION_SOURCES) {
      if (!unsupportedConfigured.has(source.sourceKey)) continue;
      const index = entries.findIndex((entry) =>
        entry.sourceKey === source.sourceKey && entry.status === "unsupported");
      const entry: MigrationPreviewEntry = {
        sourceKey: source.sourceKey,
        sourceValue: unsupportedConfigured.get(source.sourceKey),
        status: "unsupported",
        message: `${source.reason} Evidence: ${source.evidence}.`,
      };
      if (index >= 0) entries[index] = entry;
      else entries.push(entry);
    }
    entries.push(...targetConflicts);
    const preview: MigrationPreview = {
      ...result.content,
      entries,
      complete:
        result.content.complete
        && unsupportedConfigured.size === 0
        && targetConflicts.length === 0,
      writesFiles: false,
    };
    const content = `${JSON.stringify({
      warning:
        "Preview only. This command does not update global, workspace, or workspace-folder settings.",
      configurationScope: resource
        ? { kind: "workspace-folder", uri: resource.toString() }
        : { kind: "workspace-and-global" },
      upstreamEvidence: [
        "chipsalliance/verible package.json",
        "mshr-h/vscode-verilog-hdl-support package.json",
        "hankhsu1996/vscode-better-systemverilog-syntax package.json contributes no configuration",
        "VHDL-LS/rust_hdl archive contains no VS Code package.json; no extension keys were inferred",
      ],
      ...preview,
    }, null, 2)}\n`;
    return await this.openPreview({
      kind: "migration",
      content,
      suggestedFileName: "hdlToolkit-configuration-migration.json",
      language: "json",
      diagnostics: result.diagnostics,
    });
  }

  /**
   * Save only when this method is explicitly invoked (or the user clicks the
   * preview action). The write is exclusive and cannot replace an existing file.
   */
  public async savePreview(
    preview: GeneratedPreview,
    destination?: vscode.Uri,
    showDialog = true,
  ): Promise<boolean> {
    let target = destination;
    if (!target && showDialog) {
      const root = preview.rootUri?.fsPath;
      const defaultUri = root
        ? vscode.Uri.file(path.join(root, preview.suggestedFileName))
        : vscode.Uri.file(preview.suggestedFileName);
      target = await vscode.window.showSaveDialog({
        defaultUri,
        saveLabel: "Create Generated File",
        title: "Save generated file (existing files are never overwritten)",
      });
    }
    if (!target) return false;
    if (target.scheme !== "file" && target.scheme !== "vscode-remote") {
      void vscode.window.showWarningMessage(
        "Generated files can be saved only to a local or native remote file URI.",
      );
      return false;
    }

    try {
      const content = preview.document.isClosed
        ? preview.content
        : preview.document.getText();
      await writeExclusiveFile(
        target,
        Buffer.from(content, "utf8"),
      );
      this.log(`Saved generated ${preview.kind} preview as ${target.fsPath}.`);
      void vscode.window.showInformationMessage(
        `Created ${path.basename(target.fsPath)}. No source file was edited.`,
      );
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.log(`Generated-file save failed: ${message}`);
      void vscode.window.showWarningMessage(
        error instanceof ExistingFileError
          ? `${path.basename(target.fsPath)} already exists. The generated preview was not saved.`
          : `The generated file was not saved: ${message}`,
      );
      return false;
    }
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearInsertionTarget();
    for (const subscription of this.commandSubscriptions.reverse()) {
      subscription.dispose();
    }
    this.commandSubscriptions.length = 0;
  }

  private registerCommands(): void {
    this.commandSubscriptions.push(
      vscode.commands.registerCommand(
        "hdlToolkit.generateInstantiation",
        () => this.previewInstantiationInternal({}, true),
      ),
      vscode.commands.registerCommand(
        "hdlToolkit.copyInstantiation",
        () => this.copyInstantiationInternal({}, true),
      ),
      vscode.commands.registerCommand(
        "hdlToolkit.insertInstantiationPreview",
        () => this.insertInstantiationPreview(),
      ),
      vscode.commands.registerCommand(
        "hdlToolkit.generateTestbench",
        () => this.previewTestbench(),
      ),
      vscode.commands.registerCommand(
        "hdlToolkit.generateSimulationTask",
        () => this.previewSimulationTask(),
      ),
      vscode.commands.registerCommand(
        "hdlToolkit.previewConfigurationMigration",
        () => this.previewConfigurationMigration(),
      ),
    );
  }

  private async generateInstantiation(
    invocation: GenerationInvocation,
    promptForCompanionSignals: boolean,
  ): Promise<GeneratedInstantiation | undefined> {
    const selection = await this.selectDeclaration(invocation);
    if (!selection) return undefined;
    const lineEnding =
      invocation.instantiation?.lineEnding
      ?? this.preferredLineEnding(selection.folder);
    const generated = instantiateHdl(selection.declaration, {
      ...invocation.instantiation,
      lineEnding,
    });
    if (!generated.ok) {
      await this.reportGenerationFailure(
        "Generate Instantiation",
        generated.diagnostics,
      );
      return undefined;
    }
    const includeCompanionSignals = await this.resolveCompanionSignals(
      invocation,
      selection,
      promptForCompanionSignals,
    );
    if (includeCompanionSignals === undefined) return undefined;
    let content = generated.content;
    const diagnostics = [...generated.diagnostics];
    if (includeCompanionSignals) {
      const target = targetFromStaticDeclaration(selection.declaration);
      if (!target.ok) {
        await this.reportGenerationFailure(
          "Generate Instantiation with companion signals",
          target.diagnostics,
        );
        return undefined;
      }
      const signals = renderInstantiationWithSignals(target.content, {
        ...invocation.instantiation,
        lineEnding,
      });
      if (!signals.ok) {
        await this.reportGenerationFailure(
          "Generate Instantiation with companion signals",
          signals.diagnostics,
        );
        return undefined;
      }
      diagnostics.push(...signals.diagnostics);
      content = signals.content;
    }
    return {
      selection,
      content,
      diagnostics,
    };
  }

  private async resolveCompanionSignals(
    invocation: GenerationInvocation,
    selection: DeclarationSelection,
    promptForCompanionSignals: boolean,
  ): Promise<boolean | undefined> {
    if (invocation.includeCompanionSignals !== undefined) {
      return invocation.includeCompanionSignals;
    }
    if (!promptForCompanionSignals) return false;
    const picked = await vscode.window.showQuickPick(
      [
        {
          label: "$(symbol-variable) Include companion signal declarations",
          description: "Add target-port declarations before the instance",
          includeCompanionSignals: true,
        },
        {
          label: "$(code) Instantiation only",
          description: "Generate only the named target instantiation",
          includeCompanionSignals: false,
        },
      ],
      {
        title: `Instantiate ${selection.declaration.name}`,
        placeHolder: "Choose whether to include companion signal declarations",
      },
    );
    return picked?.includeCompanionSignals;
  }

  private async captureInsertionTarget(
    selection: DeclarationSelection,
  ): Promise<Omit<InsertionTarget, "previewUri"> | undefined> {
    const editor = vscode.window.activeTextEditor;
    if (!editor) return undefined;
    const owner = vscode.workspace.getWorkspaceFolder(editor.document.uri);
    if (!owner || owner.uri.toString() !== selection.folder.uri.toString()) {
      return undefined;
    }
    const sourceDocument = this.openDocumentForPath(
      selection.declaration.filePath,
    );
    try {
      const sourceBytes = await readFile(selection.declaration.filePath);
      return {
        rootUri: selection.folder.uri.toString(),
        targetUri: editor.document.uri,
        targetVersion: editor.document.version,
        targetSelection: new vscode.Selection(
          editor.selection.anchor,
          editor.selection.active,
        ),
        sourcePath: selection.declaration.filePath,
        sourceVersion: sourceDocument?.version,
        sourceHash: createHash("sha256").update(sourceBytes).digest("hex"),
      };
    } catch (error) {
      this.log(
        `Instantiation insertion target was not captured: ${String(error)}`,
      );
      return undefined;
    }
  }

  private openDocumentForPath(filePath: string): vscode.TextDocument | undefined {
    return vscode.workspace.textDocuments.find((document) =>
      (document.uri.scheme === "file" || document.uri.scheme === "vscode-remote")
      && sameFsPath(document.uri.fsPath, filePath));
  }

  private setInsertionTarget(target: InsertionTarget): void {
    this.insertionTarget = target;
    void vscode.commands.executeCommand(
      "setContext",
      "oneVerilog.instantiationPreviewAvailable",
      true,
    ).then(undefined, (error: unknown) => {
      this.log(`Instantiation insertion context update failed: ${String(error)}`);
    });
  }

  private clearInsertionTarget(): void {
    this.insertionTarget = undefined;
    void vscode.commands.executeCommand(
      "setContext",
      "oneVerilog.instantiationPreviewAvailable",
      false,
    ).then(undefined, (error: unknown) => {
      this.log(`Instantiation insertion context clear failed: ${String(error)}`);
    });
  }

  private async selectDeclaration(
    invocation: GenerationInvocation,
  ): Promise<DeclarationSelection | undefined> {
    const folder = await this.chooseWorkspaceFolder(invocation.resource);
    if (!folder) return undefined;
    try {
      await this.ensureProjectIndex(folder);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.log(`Generation project selection failed: ${message}`);
      void vscode.window.showErrorMessage(message);
      return undefined;
    }
    let declarations = this.projects.declarations(folder.uri)
      .filter((declaration) =>
        declaration.kind === "module" || declaration.kind === "entity");
    if (declarations.length === 0) {
      this.reportUnavailableDeclaration(folder, invocation.declarationName ?? invocation.declarationId);
      return undefined;
    }

    let declaration: StaticDeclaration | undefined;
    if (invocation.declarationId) {
      declaration = declarations.find((candidate) =>
        candidate.id === invocation.declarationId);
      if (!declaration) {
        this.reportUnavailableDeclaration(folder, invocation.declarationId);
        return undefined;
      }
    } else if (invocation.declarationName) {
      declarations = declarations.filter((candidate) =>
        candidate.name === invocation.declarationName);
      if (declarations.length > 1) {
        void vscode.window.showWarningMessage(
          `${invocation.declarationName} is ambiguous in ${folder.name}. Provide a declaration ID instead.`,
        );
        return undefined;
      }
      declaration = declarations[0];
      if (!declaration) {
        this.reportUnavailableDeclaration(folder, invocation.declarationName);
        return undefined;
      }
    } else if (declarations.length === 1) {
      declaration = declarations[0];
    } else {
      const picked = await vscode.window.showQuickPick(
        declarations.map((candidate) => ({
          label: candidate.name,
          description:
            `${candidate.kind} · ${path.relative(folder.uri.fsPath, candidate.filePath)}`,
          detail: "Declaration from this workspace root only",
          declaration: candidate,
        })),
        {
          title: `Generate from ${folder.name}`,
          placeHolder: "Choose a module or VHDL entity declaration",
          matchOnDescription: true,
        },
      );
      declaration = picked?.declaration;
    }
    if (!declaration) return undefined;

    const dirty = vscode.workspace.textDocuments.find((document) =>
      document.isDirty
      && (document.uri.scheme === "file" || document.uri.scheme === "vscode-remote")
      && sameFsPath(document.uri.fsPath, declaration!.filePath));
    if (dirty) {
      void vscode.window.showWarningMessage(
        `${path.basename(declaration.filePath)} has unsaved changes. Save it explicitly, wait for the static index to refresh, and run the command again. The extension will not save or edit source files for you.`,
      );
      return undefined;
    }
    return { folder, declaration };
  }

  private reportUnavailableDeclaration(folder: vscode.WorkspaceFolder, requested?: string): void {
    const report = this.projects.reports().find((candidate) => candidate.root === folder.uri.toString());
    const message = declarationUnavailableMessage(folder.name, requested,
      report?.status === "missing-tool", vscode.workspace.isTrusted);
    this.log(`Generation unavailable: ${message}`);
    void vscode.window.showWarningMessage(message);
  }

  private async chooseWorkspaceFolder(
    resource?: vscode.Uri,
  ): Promise<vscode.WorkspaceFolder | undefined> {
    const direct = this.directWorkspaceFolder(resource);
    if (direct) return direct;
    const roots = (vscode.workspace.workspaceFolders ?? [])
      .filter((folder) => isNativeWorkspace(folder.uri));
    if (roots.length === 0) {
      void vscode.window.showWarningMessage(
        "Generation requires an open local or native remote workspace root.",
      );
      return undefined;
    }
    if (roots.length === 1) return roots[0];
    return await vscode.window.showWorkspaceFolderPick({
      placeHolder: "Choose the workspace root to index and generate from",
    });
  }

  private directWorkspaceFolder(
    resource?: vscode.Uri,
  ): vscode.WorkspaceFolder | undefined {
    const uri = resource ?? vscode.window.activeTextEditor?.document.uri;
    if (uri) {
      const owner = vscode.workspace.getWorkspaceFolder(uri);
      if (owner && isNativeWorkspace(owner.uri)) return owner;
    }
    const roots = (vscode.workspace.workspaceFolders ?? [])
      .filter((folder) => isNativeWorkspace(folder.uri));
    return roots.length === 1 ? roots[0] : undefined;
  }

  private async ensureProjectIndex(folder: vscode.WorkspaceFolder): Promise<void> {
    let report = this.projects.reports().find((candidate) =>
      candidate.root === folder.uri.toString());
    if (!report
      || report.status === "idle"
      || report.status === "indexing"
      || report.status === "failed"
      || report.status === "cancelled") {
      await this.projects.refresh(folder.uri);
      report = this.projects.reports().find((candidate) =>
        candidate.root === folder.uri.toString());
    }
    if (!report || (report.status !== "ready" && report.status !== "missing-tool")) {
      throw new Error(
        `The static project index for ${folder.name} is ${report?.status ?? "unavailable"}.`,
      );
    }
    if (report.truncated) {
      void vscode.window.showWarningMessage(
        `${folder.name} reached the configured project file limit; only indexed declarations are offered.`,
      );
    }
  }

  private preferredLineEnding(folder: vscode.WorkspaceFolder): "\n" | "\r\n" {
    const value = vscode.workspace
      .getConfiguration("files", folder.uri)
      .get<string>("eol", "auto");
    return value === "\r\n" ? "\r\n" : "\n";
  }

  private async openPreview(
    input: Omit<GeneratedPreview, "document" | "writesSettings" | "startsTask">,
    viewColumn?: vscode.ViewColumn,
  ): Promise<GeneratedPreview> {
    const document = await vscode.workspace.openTextDocument({
      content: input.content,
      language: input.language,
    });
    await vscode.window.showTextDocument(document, {
      preview: true,
      preserveFocus: false,
      ...(viewColumn ? { viewColumn } : {}),
    });
    const preview: GeneratedPreview = {
      ...input,
      document,
      writesSettings: false,
      startsTask: false,
    };
    const actions = input.kind === "instantiation" && viewColumn
      ? ["Insert Preview", "Save Generated File"]
      : ["Save Generated File"];
    void vscode.window.showInformationMessage(
      `Generated preview is unsaved.${
        input.kind === "simulation-task" ? " No task was started." : ""
      } Review it before inserting or saving; existing files are never overwritten.`,
      ...actions,
    ).then(async (action) => {
      if (action === "Insert Preview") {
        await this.insertInstantiationPreview();
      } else if (action === "Save Generated File") {
        await this.savePreview(preview);
      }
    });
    return preview;
  }

  private async reportGenerationFailure(
    command: string,
    diagnostics: readonly GenerationDiagnostic[],
  ): Promise<void> {
    const details = diagnosticsText(diagnostics);
    this.log(`${command} failed:\n${details}`);
    this.channel.appendLine(`${command} failed:\n${details}`);
    const first = diagnostics[0]?.message ?? "The declaration could not be generated safely.";
    void vscode.window.showErrorMessage(
      `${command}: ${first}${diagnostics.length > 1
        ? ` (${String(diagnostics.length - 1)} more diagnostic${diagnostics.length > 2 ? "s" : ""} in Show Log)`
        : ""}`,
    );
  }

  private explicitConfigurationValue(
    key: string,
    resource: vscode.Uri | undefined,
  ): ConfigurationValue {
    const inspection = vscode.workspace.getConfiguration(undefined, resource).inspect<unknown>(key);
    if (!inspection) return { present: false };
    if (resource && inspection.workspaceFolderValue !== undefined) {
      return { present: true, value: inspection.workspaceFolderValue };
    }
    if (inspection.workspaceValue !== undefined) {
      return { present: true, value: inspection.workspaceValue };
    }
    if (inspection.globalValue !== undefined) {
      return { present: true, value: inspection.globalValue };
    }
    return { present: false };
  }
}
