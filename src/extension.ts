import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { promisify } from "node:util";
import * as vscode from "vscode";
import { FormatCoordinator } from "./format/FormatCoordinator";
import {
  GenerationController,
  type GeneratedPreview,
  type GenerationInvocation,
} from "./features/GenerationController";
import {
  ProjectWorkspaceController,
  type ProjectRootReport,
} from "./features/ProjectWorkspaceController";
import { registerProjectContextTool } from "./features/ProjectContextTool";
import { ConstraintNavigationController } from "./features/ConstraintNavigationController";
import { FormattingController } from "./features/FormattingController";
import { StaticRulesController } from "./features/StaticRulesController";
import { HierarchyNavigationController } from "./features/HierarchyNavigationController";
import { KeywordPairController } from "./features/KeywordPairController";
import { VendorConstraintsController } from "./features/VendorConstraintsController";
import { SlangController } from "./features/SlangController";
import { SignalTraceController } from "./features/SignalTraceController";
import {
  UcfConversionFeature,
  type UcfConversionFeatureHandlers,
} from "./features/UcfConversionFeature";
import {
  SvaController,
  SVA_COMMAND_IDS,
} from "./features/SvaController";
import {
  ValidationController,
  VALIDATION_COMMAND_IDS,
  type ValidationControllerCommandHandlers,
} from "./features/ValidationController";
import {
  ToolInstallationController,
  type ToolInstallationCommandHandlers,
} from "./features/ToolInstallationController";
import {
  VivadoCompletionController,
  type VivadoCompletionCommandHandlers,
  type VivadoHelpSnapshot,
} from "./features/VivadoCompletionController";
import { PinCheckController } from "./features/PinCheckController";
import { NavigationController } from "./features/NavigationController";
import { LanguageClientManager, type LanguageServiceReport } from "./lsp/LanguageClientManager";
import type { SvaControllerCommandHandlers } from "./sva-host/types";
import type {
  HierarchyNode,
  ParsedDesignFile,
  ProjectCompilationContext,
  ProjectSourceFile,
} from "./project/ProjectTypes";
import type { ProjectInitializationPreview } from "./project/ProjectInitialization";
import { VeribleStaticIndexer } from "./project/VeribleStaticIndexer";
import { DeclarationCache } from "./project/DeclarationCache";
import type {
  ValidationCompilationContext as ValidationHostCompilationContext,
  ValidationHostRoot,
} from "./validation-host/types";
import { parseIpTemplate, renderIpTemplate } from "./generation/IpTemplate";
import { parseVcd } from "./waveform/vcd/VcdParser";
import { convertVcdToJwave } from "./waveform/vcd/VcdToJwave";
import { parseFst } from "./waveform/fst/FstParser";
import { convertFstToJwave } from "./waveform/fst/FstToJwave";
import {
  createBaseline,
  createDiagnosticsReport,
  filterAgainstBaseline,
  parseBaseline,
  renderMarkdown as renderDiagnosticsMarkdown,
  serializeBaseline,
  type DiagnosticsInputDiagnostic,
  type DiagnosticsReport,
} from "./validation/DiagnosticsReport";
import {
  WaveformController,
  type WaveformExportFormat,
  type WaveformOpenOptions,
  type WaveformPanelReport,
  type WaveformSkin,
  type WaveformTestActionOptions,
} from "./waveform/host";

let outputChannel: vscode.OutputChannel | undefined;
let constraintNavigationController: ConstraintNavigationController | undefined;
let keywordPairController: KeywordPairController | undefined;
let formattingController: FormattingController | undefined;
let staticRulesController: StaticRulesController | undefined;
let hierarchyNavigationController: HierarchyNavigationController | undefined;
let vendorConstraintsController: VendorConstraintsController | undefined;
let signalTraceController: SignalTraceController | undefined;
let formatCoordinator: FormatCoordinator | undefined;
let ucfConversionController: UcfConversionFeature | undefined;
let generationController: GenerationController | undefined;
let languageClientManager: LanguageClientManager | undefined;
let navigationController: NavigationController | undefined;
let pinCheckController: PinCheckController | undefined;
let projectController: ProjectWorkspaceController | undefined;
let svaController: SvaController | undefined;
let toolInstallationController: ToolInstallationController | undefined;
let validationController: ValidationController | undefined;
let vivadoCompletionController: VivadoCompletionController | undefined;
let waveformController: WaveformController | undefined;
let declarationCache: DeclarationCache | undefined;
let extensionContext: vscode.ExtensionContext | undefined;
const execFileAsync = promisify(execFile);
const DECLARATION_CACHE_FILE = "declaration-cache.json";

function loadDeclarationCache(context: vscode.ExtensionContext): DeclarationCache {
  const cache = new DeclarationCache({
    maxEntries: 8_192,
    toolVersion: String(context.extension.packageJSON.version),
  });
  try {
    const file = path.join(context.globalStorageUri.fsPath, DECLARATION_CACHE_FILE);
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as {
      readonly toolVersion?: string;
      readonly entries?: readonly {
        readonly path: string;
        readonly stamp: { readonly mtimeMs?: number; readonly size?: number; readonly hash?: string };
        readonly value: unknown;
      }[];
    };
    if (parsed.toolVersion !== String(context.extension.packageJSON.version)) return cache;
    for (const entry of parsed.entries ?? []) {
      if (typeof entry.path !== "string" || entry.value === undefined) continue;
      cache.put(entry.path, entry.stamp, entry.value as ParsedDesignFile);
    }
  } catch {
    // A missing or stale cache is an expected cold start.
  }
  return cache;
}

function saveDeclarationCache(context: vscode.ExtensionContext, cache: DeclarationCache | undefined): void {
  if (cache === undefined) return;
  try {
    fs.mkdirSync(context.globalStorageUri.fsPath, { recursive: true });
    const file = path.join(context.globalStorageUri.fsPath, DECLARATION_CACHE_FILE);
    fs.writeFileSync(file, `${JSON.stringify({
      version: 1,
      toolVersion: String(context.extension.packageJSON.version),
      entries: cache.entries(),
    })}\n`, "utf8");
  } catch {
    // A read-only or full storage area must not break activation/deactivation.
  }
}

export interface VerilogToolkitApi {
  readonly logUri?: vscode.Uri;
  readonly languageServices: {
    readonly ensureDocument: (document: vscode.TextDocument) => Promise<void>;
    readonly reports: () => readonly LanguageServiceReport[];
  };
  readonly formatDocument: (
    document: vscode.TextDocument,
    options: vscode.FormattingOptions,
    token?: vscode.CancellationToken,
  ) => Promise<vscode.TextEdit[]>;
  readonly formatRange: (
    document: vscode.TextDocument,
    range: vscode.Range,
    options: vscode.FormattingOptions,
    token?: vscode.CancellationToken,
  ) => Promise<vscode.TextEdit[]>;
  readonly constraints: UcfConversionFeatureHandlers;
  readonly projects: {
    readonly reports: () => readonly ProjectRootReport[];
    readonly refresh: (resource?: vscode.Uri) => Promise<readonly ProjectRootReport[]>;
    readonly hierarchy: (resource?: vscode.Uri) => readonly HierarchyNode[];
    readonly sources: (
      resource?: vscode.Uri,
    ) => readonly ProjectSourceFile[];
    readonly compilationContext: (
      resource?: vscode.Uri,
    ) => ProjectCompilationContext | undefined;
    readonly setTop: (resource: vscode.Uri | undefined, declaration: string) => Promise<void>;
    readonly clearTop: (resource?: vscode.Uri) => Promise<void>;
    readonly initializePreviews: (resource?: vscode.Uri) => Promise<readonly ProjectInitializationPreview[]>;
    readonly openVivadoProject: (
      uri: vscode.Uri,
    ) => ReturnType<ProjectWorkspaceController["openVivadoProject"]>;
    readonly clearVivadoProject: (resource?: vscode.Uri) => Promise<void>;
    readonly showVivadoProjectSummary: (
      resource?: vscode.Uri,
    ) => ReturnType<ProjectWorkspaceController["showVivadoProjectSummary"]>;
    readonly showTestImpact: (
      resource?: vscode.Uri,
    ) => ReturnType<ProjectWorkspaceController["showTestImpact"]>;
    readonly affectedTestbenches: (
      resource?: vscode.Uri,
    ) => ReturnType<ProjectWorkspaceController["affectedTestbenches"]>;
    readonly exportHierarchyDocumentation: (
      resource?: vscode.Uri,
    ) => ReturnType<ProjectWorkspaceController["exportHierarchyDocumentation"]>;
    readonly showVivadoRepairTcl: (
      resource?: vscode.Uri,
    ) => ReturnType<ProjectWorkspaceController["showVivadoRepairTcl"]>;
    readonly showBlockDesignSummaries: (
      resource?: vscode.Uri,
    ) => ReturnType<ProjectWorkspaceController["showBlockDesignSummaries"]>;
    readonly auditVivadoProject: (
      resource?: vscode.Uri,
    ) => ReturnType<ProjectWorkspaceController["auditVivadoProject"]>;
    readonly showVivadoCompileDatabase: (
      resource?: vscode.Uri,
    ) => ReturnType<ProjectWorkspaceController["showVivadoCompileDatabase"]>;
    readonly previewRename: (
      resource?: vscode.Uri,
    ) => ReturnType<ProjectWorkspaceController["previewRename"]>;
    readonly previewAddPort: () => ReturnType<ProjectWorkspaceController["previewAddPort"]>;
  };
  readonly generation: {
    readonly declarations: (resource?: vscode.Uri) => ReturnType<GenerationController["declarations"]>;
    readonly previewInstantiation: (
      invocation?: GenerationInvocation,
    ) => Promise<GeneratedPreview | undefined>;
    readonly copyInstantiation: (
      invocation?: GenerationInvocation,
    ) => Promise<boolean>;
    readonly insertInstantiationPreview: () => Promise<boolean>;
    readonly previewTestbench: (
      invocation?: GenerationInvocation,
    ) => Promise<GeneratedPreview | undefined>;
    readonly previewSimulationTask: (
      invocation?: GenerationInvocation,
    ) => Promise<GeneratedPreview | undefined>;
    readonly previewConfigurationMigration: () => Promise<GeneratedPreview | undefined>;
    readonly savePreview: (
      preview: GeneratedPreview,
      destination?: vscode.Uri,
    ) => Promise<boolean>;
  };
  readonly sva: SvaControllerCommandHandlers;
  readonly tools: Omit<
    ToolInstallationCommandHandlers,
    "installTools" | "status" | "verify" | "rollback"
  > & {
    readonly installTools: ToolInstallationController["installTools"];
    readonly preview: ToolInstallationController["preview"];
    readonly status: ToolInstallationController["status"];
    readonly verify: ToolInstallationController["verify"];
    readonly rollback: ToolInstallationController["rollback"];
    readonly cancelActiveOperation: ToolInstallationController[
      "cancelActiveOperation"
    ];
    readonly resolveTool: ToolInstallationController["resolveTool"];
  };
  readonly validation: ValidationControllerCommandHandlers;
  readonly vivado: VivadoCompletionCommandHandlers & {
    readonly snapshotHelp: () => Promise<VivadoHelpSnapshot | undefined>;
  };
  readonly waveform: {
    readonly open: (
      resource?: vscode.Uri,
      options?: WaveformOpenOptions,
    ) => Promise<WaveformPanelReport | undefined>;
    readonly openEditor: (
      resource?: vscode.Uri,
      options?: WaveformOpenOptions,
    ) => Promise<WaveformPanelReport | undefined>;
    readonly toggleLive: (
      resource?: vscode.Uri,
    ) => Promise<WaveformPanelReport | undefined>;
    readonly close: (resource?: vscode.Uri) => void;
    readonly reports: () => readonly WaveformPanelReport[];
    readonly diagnostics: (
      resource?: vscode.Uri,
    ) => readonly vscode.Diagnostic[];
    readonly setOptions: (
      resource: vscode.Uri,
      skin: WaveformSkin,
    ) => Promise<WaveformPanelReport | undefined>;
    readonly export: (
      resource: vscode.Uri,
      format: WaveformExportFormat,
      destination: vscode.Uri,
    ) => Promise<boolean>;
    readonly simulateAction: (
      resource: vscode.Uri,
      action:
        | "copy-image"
        | "export-png"
        | "export-svg"
        | "generate-sva"
        | "reveal"
        | "host-sva-request",
      options?: WaveformTestActionOptions,
    ) => Promise<void>;
  };
}

function formatLogLine(message: string): string {
  return `[${new Date().toISOString()}] ${message}`;
}

async function validationInputForRoot(
  projects: ProjectWorkspaceController,
  root: ValidationHostRoot,
): Promise<ValidationHostCompilationContext | undefined> {
  const resource = vscode.Uri.parse(root.uri);
  let report = projects.reports().find((candidate) =>
    candidate.root === root.uri);
  if (!report
    || report.status === "idle"
    || report.status === "indexing"
    || report.status === "failed"
    || report.status === "cancelled") {
    await projects.refresh(resource);
    report = projects.reports().find((candidate) =>
      candidate.root === root.uri);
  }
  const context = projects.compilationContext(resource);
  if (!context || !report || report.generation <= 0) return undefined;
  const blocking = context.diagnostics.find((diagnostic) =>
    diagnostic.severity === "error");
  return {
    generation: report.generation,
    orderedFiles: context.orderedSources.map((source) => ({
      path: source.path,
      language: source.language,
    })),
    includeDirectories: context.includeDirectories,
    defines: context.defines,
    libraries: context.vhdlLibraries.map((library) => ({
      name: library.name,
      dependencies: library.dependencies,
      files: library.files,
    })),
    complete: !context.truncated && blocking === undefined,
    ...(context.truncated || blocking
      ? {
          reason: context.truncated
            ? "The indexed compilation context is truncated."
            : blocking?.message,
        }
      : {}),
  };
}

const DIAGNOSTICS_BASELINE_KEY = "hdlToolkit.validation.baseline";

function collectWorkspaceDiagnostics(): DiagnosticsInputDiagnostic[] {
  const severity = (value: vscode.DiagnosticSeverity): "error" | "warning" | "information" | "hint" => {
    switch (value) {
      case vscode.DiagnosticSeverity.Error: return "error";
      case vscode.DiagnosticSeverity.Warning: return "warning";
      case vscode.DiagnosticSeverity.Information: return "information";
      default: return "hint";
    }
  };
  const code = (value: vscode.Diagnostic["code"]): string | undefined => {
    if (typeof value === "string" || typeof value === "number") return String(value);
    return value === undefined ? undefined : String(value.value);
  };
  return vscode.languages.getDiagnostics().flatMap(([uri, diagnostics]) =>
    diagnostics.map((diagnostic) => ({
      source: diagnostic.source ?? "vscode",
      filePath: uri.fsPath,
      line: diagnostic.range.start.line + 1,
      column: diagnostic.range.start.character + 1,
      endLine: diagnostic.range.end.line + 1,
      endColumn: diagnostic.range.end.character + 1,
      severity: severity(diagnostic.severity),
      ...(code(diagnostic.code) === undefined ? {} : { code: code(diagnostic.code) }),
      message: diagnostic.message,
    })));
}

function workspaceDiagnosticsReport(): DiagnosticsReport {
  return createDiagnosticsReport({
    diagnostics: collectWorkspaceDiagnostics(),
    tool: {
      name: "one-verilog",
      version: vscode.extensions.getExtension("chale.one-verilog")?.packageJSON.version as string | undefined,
    },
  });
}

async function showDiagnosticsMarkdown(content: string): Promise<void> {
  const document = await vscode.workspace.openTextDocument({
    language: "markdown",
    content,
  });
  await vscode.window.showTextDocument(document, { preview: true });
}

export function activate(context: vscode.ExtensionContext): VerilogToolkitApi {
  extensionContext = context;
  outputChannel = vscode.window.createOutputChannel("one-verilog");
  const channel = outputChannel;
  const log = (message: string): void => {
    channel.appendLine(formatLogLine(message));
  };
  toolInstallationController = new ToolInstallationController(context, {
    outputChannel: channel,
  });
  const tools = toolInstallationController;
  const toolHandlers = tools.commandHandlers();
  const resolveInstalledTool = (
    toolId: string,
    executableName: string,
    explicitDirectory?: string,
  ) => tools.resolveTool(toolId, executableName, {
    ...(explicitDirectory === undefined ? {} : { explicitDirectory }),
  });
  formatCoordinator = new FormatCoordinator(log, {
    resolveTool: resolveInstalledTool,
  });
  const coordinator = formatCoordinator;

  languageClientManager = new LanguageClientManager(
    channel,
    log,
    resolveInstalledTool,
  );
  const services = languageClientManager;
  navigationController = new NavigationController(services, log);
  context.subscriptions.push(navigationController);
  services.activate();
  log("Activating one-verilog M3 language services.");
  log("Activating one-verilog M4 project hierarchy.");
  log(`Extension version: ${String(context.extension.packageJSON.version)}`);
  log(`VS Code version: ${vscode.version}`);
  log(`Extension host: ${process.platform}/${process.arch}`);
  log("Formatting providers loaded: Verilog, SystemVerilog.");
  log("Language services start lazily per workspace root and language family.");

  coordinator.registerFormattingProviders(context);
  declarationCache = loadDeclarationCache(context);
  const cacheTimer = setInterval(() => {
    saveDeclarationCache(context, declarationCache);
  }, 30_000);
  cacheTimer.unref();
  context.subscriptions.push({ dispose: () => clearInterval(cacheTimer) });
  projectController = new ProjectWorkspaceController(
    context,
    channel,
    log,
    () => new VeribleStaticIndexer(resolveInstalledTool, declarationCache),
  );
  const projects = projectController;
  constraintNavigationController = new ConstraintNavigationController(projects, log);
  context.subscriptions.push(constraintNavigationController);
  keywordPairController = new KeywordPairController();
  context.subscriptions.push(keywordPairController);
  formattingController = new FormattingController(log);
  context.subscriptions.push(formattingController);
  staticRulesController = new StaticRulesController();
  context.subscriptions.push(staticRulesController);
  hierarchyNavigationController = new HierarchyNavigationController(projects, log);
  context.subscriptions.push(hierarchyNavigationController);
  vendorConstraintsController = new VendorConstraintsController(projects, log);
  context.subscriptions.push(vendorConstraintsController);
  const slang = new SlangController(projects, services, resolveInstalledTool);
  context.subscriptions.push(slang);
  signalTraceController = new SignalTraceController(projects, (uri, name, owner) => slang.traceFromSource(uri, name, owner));
  context.subscriptions.push(signalTraceController);
  const projectContextTool = registerProjectContextTool(projects);
  if (projectContextTool) context.subscriptions.push(projectContextTool);
  ucfConversionController = new UcfConversionFeature(projects, log);
  const ucf = ucfConversionController;
  const ucfHandlers = ucf.handlers();
  generationController = new GenerationController(projects, channel, log);
  const generation = generationController;
  svaController = new SvaController({ log });
  const sva = svaController;
  const svaCommands = sva.commandHandlers();
  waveformController = new WaveformController(
    context,
    log,
    sva.createWaveformSvaHandler(),
  );
  const waveform = waveformController;
  validationController = new ValidationController({
    projectInputProvider: (root) =>
      validationInputForRoot(projects, root),
    projectWorkspace: projects,
    currentProjectGeneration: (resource) =>
      projects.reports().find((report) =>
        report.root === (resource ?? vscode.window.activeTextEditor?.document.uri)
          ?.toString())?.generation,
    slangServerRunning: (root) => services.runningBackend(root) === "slang",
    resolveTool: resolveInstalledTool,
    hasEmbeddedTool: id => tools.hasEmbeddedTool(id),
    veribleDiagnosticsEnabled: (resource) =>
      vscode.workspace
        .getConfiguration("hdlToolkit", resource)
        .get<boolean>("validation.verible.enabled", true),
    log,
  });
  const validation = validationController;
  context.subscriptions.push(services.onBackendChange(uri => {
    if (services.runningBackend(uri.toString()) === "slang"
        && !vscode.workspace.getConfiguration("hdlToolkit", uri).get<boolean>("validation.slang.enabled", false)) {
      validation.clearBackend(uri, "slang");
    }
  }));
  const validationCommands = validation.commandHandlers();
  vivadoCompletionController = new VivadoCompletionController({
    extensionUri: context.extensionUri,
    log,
  });
  const vivado = vivadoCompletionController;
  vivado.register();
  const vivadoCommands = vivado.commandHandlers();
  pinCheckController = new PinCheckController({
    extensionUri: context.extensionUri,
    outputChannel: channel,
  }, log);

  context.subscriptions.push(
    channel,
    tools,
    ...tools.registerCommands(),
    coordinator,
    ucf,
    ...ucf.registerCommands(),
    services,
    projects,
    generation,
    sva,
    validation,
    vivado,
    pinCheckController,
    waveform,
    tools.onDidChange((event) => {
      if (
        event.phase !== "completed"
        || (event.operation !== "install" && event.operation !== "rollback")
      ) {
        return;
      }
      void projects.refresh();
      void services.restart();
    }),
    vscode.commands.registerCommand(
      SVA_COMMAND_IDS.generate,
      svaCommands.generateSva,
    ),
    vscode.commands.registerCommand(
      SVA_COMMAND_IDS.export,
      svaCommands.exportSva,
    ),
    vscode.commands.registerCommand(
      SVA_COMMAND_IDS.spiTemplate,
      svaCommands.createSpiWaveTemplate,
    ),
    vscode.commands.registerCommand(
      VALIDATION_COMMAND_IDS.runDocument,
      validationCommands.runDocument,
    ),
    vscode.commands.registerCommand(
      VALIDATION_COMMAND_IDS.runAll,
      validationCommands.runAll,
    ),
    vscode.commands.registerCommand(
      VALIDATION_COMMAND_IDS.stop,
      validationCommands.stop,
    ),
    vscode.commands.registerCommand(
      VALIDATION_COMMAND_IDS.availability,
      (rootKey?: string) => validation.showAvailabilityReport(rootKey),
    ),
    vscode.commands.registerCommand("hdlToolkit.restartLanguageServices", async () => {
      await services.restart(vscode.window.activeTextEditor?.document.uri);
      return services.reports();
    }),
    vscode.commands.registerCommand("hdlToolkit.vivado.runLint", async () => {
      const rootKey = projects.vivadoRootKey();
      if (rootKey === undefined) {
        void vscode.window.showWarningMessage(
          "Bind a Vivado .xpr project before running project lint.",
        );
        return [];
      }
      const outcomes = await validationCommands.runAll(rootKey);
      const failed = outcomes.filter((outcome) => outcome.state === "failed");
      const completed = outcomes.filter((outcome) => outcome.state === "completed");
      void vscode.window.showInformationMessage(
        `Vivado validation: ${String(completed.length)} completed, ${String(failed.length)} failed.`,
      );
      return outcomes;
    }),
    vscode.commands.registerCommand("hdlToolkit.generateIpInstantiation", async () => {
      const active = vscode.window.activeTextEditor?.document.uri;
      const activeTemplate = active !== undefined
        && /\.(?:veo|vho)$/iu.test(active.fsPath)
        ? active
        : undefined;
      let target = activeTemplate;
      if (target === undefined) {
        const found = await vscode.workspace.findFiles("**/*.{veo,vho}", "**/{node_modules,.git}/**", 100);
        if (found.length === 0) {
          void vscode.window.showWarningMessage(
            "No .veo or .vho template was found in this workspace. Open one or generate the IP output products in Vivado first.",
          );
          return undefined;
        }
        if (found.length === 1) {
          target = found[0];
        } else {
          const selected = await vscode.window.showQuickPick(
            found.map((uri) => ({ label: path.basename(uri.fsPath), detail: uri.fsPath, uri })),
            { title: "Select Vivado IP instantiation template" },
          );
          target = selected?.uri;
        }
      }
      if (target === undefined) return undefined;
      const text = await fs.promises.readFile(target.fsPath, "utf8");
      const template = parseIpTemplate(text, target.fsPath);
      const instanceName = await vscode.window.showInputBox({
        prompt: `Instance name for ${template.moduleName}`,
        value: template.defaultInstanceName ?? `${template.moduleName}_inst`,
        validateInput: (value) => /^[A-Za-z_][A-Za-z0-9_$]*$/u.test(value.trim())
          ? undefined
          : "Enter a valid Verilog identifier.",
      });
      if (instanceName === undefined) return undefined;
      if (template.language === "vhdl") {
        void vscode.window.showWarningMessage(
          "VHDL IP instantiation templates are not supported. Use a Verilog .veo template or view the .vho file with syntax highlighting only.",
        );
        return undefined;
      }
      let rendered;
      try {
        rendered = renderIpTemplate(template, instanceName);
      } catch (error) {
        void vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
        return undefined;
      }
      const document = await vscode.workspace.openTextDocument({
        language: "systemverilog",
        content: `${rendered.content}\n`,
      });
      await vscode.window.showTextDocument(document, { preview: true });
      for (const diagnostic of template.diagnostics) {
        void vscode.window.showWarningMessage(diagnostic);
      }
      void vscode.window.showInformationMessage(
        `IP template ${path.basename(target.fsPath)} opened as ${rendered.instanceName}. Review before use.`,
      );
      return rendered;
    }),
    vscode.commands.registerCommand("hdlToolkit.project.runAffectedTest", async () => {
      const affected = projects.affectedTestbenches();
      if (affected.length === 0) {
        void vscode.window.showInformationMessage(
          "No testbench depends on the active file through resolved static instances.",
        );
        return false;
      }
      const selected = await vscode.window.showQuickPick(
        affected.map((item) => ({
          label: item.name,
          description: item.chainText,
          detail: item.filePath,
          item,
        })),
        { title: "Run affected testbench", placeHolder: "Select a testbench to compile and run" },
      );
      if (!selected) return false;
      const preview = await generation.previewSimulationTask({
        declarationId: selected.item.declarationId,
        resource: vscode.Uri.file(selected.item.filePath),
      });
      if (!preview) return false;
      let template: { readonly tasks?: readonly {
        readonly label: string;
        readonly command: string;
        readonly args?: readonly string[];
        readonly options?: { readonly cwd?: string };
      }[] };
      try {
        template = JSON.parse(preview.content) as typeof template;
      } catch (error) {
        void vscode.window.showErrorMessage(
          `Simulation task preview is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
        );
        return false;
      }
      const tasks = template.tasks ?? [];
      if (tasks.length === 0) {
        void vscode.window.showWarningMessage("The simulation task preview contains no tasks.");
        return false;
      }
      for (const item of tasks) {
        const execution = new vscode.Task(
          { type: "one-verilog-simulation", task: item.label },
          vscode.TaskScope.Workspace,
          item.label,
          "one-verilog",
          new vscode.ProcessExecution(
            item.command,
            [...(item.args ?? [])],
            item.options?.cwd === undefined ? {} : { cwd: item.options.cwd },
          ),
          [],
        );
        execution.presentationOptions = {
          reveal: vscode.TaskRevealKind.Always,
          panel: vscode.TaskPanelKind.Dedicated,
          clear: true,
        };
        const running = await vscode.tasks.executeTask(execution);
        await new Promise<void>((resolve) => {
          const listener = vscode.tasks.onDidEndTask((event) => {
            if (event.execution !== running) return;
            listener.dispose();
            resolve();
          });
        });
      }
      void vscode.window.showInformationMessage(
        `Affected testbench ${selected.item.name} finished. Review the terminal output.`,
      );
      return true;
    }),
    vscode.commands.registerCommand("hdlToolkit.project.generateAffectedTestTask", async () => {
      const affected = projects.affectedTestbenches();
      if (affected.length === 0) {
        void vscode.window.showInformationMessage(
          "No testbench depends on the active file through resolved static instances.",
        );
        return undefined;
      }
      const selected = await vscode.window.showQuickPick(
        affected.map((item) => ({
          label: item.name,
          description: item.chainText,
          detail: item.filePath,
          item,
        })),
        { title: "Affected testbenches", placeHolder: "Select a testbench for a simulation task preview" },
      );
      if (!selected) return undefined;
      return generation.previewSimulationTask({
        declarationId: selected.item.declarationId,
        resource: vscode.Uri.file(selected.item.filePath),
      });
    }),
    vscode.commands.registerCommand("hdlToolkit.validation.showReport", async () => {
      const report = workspaceDiagnosticsReport();
      await showDiagnosticsMarkdown(renderDiagnosticsMarkdown(report));
      return report;
    }),
    vscode.commands.registerCommand("hdlToolkit.validation.createBaseline", async () => {
      const report = workspaceDiagnosticsReport();
      const baseline = createBaseline(report.diagnostics, {
        root: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
      });
      await context.workspaceState.update(
        DIAGNOSTICS_BASELINE_KEY,
        serializeBaseline(baseline),
      );
      void vscode.window.showInformationMessage(
        `Diagnostics baseline saved with ${String(baseline.entries.length)} entr${baseline.entries.length === 1 ? "y" : "ies"}.`,
      );
      return baseline;
    }),
    vscode.commands.registerCommand("hdlToolkit.validation.showNewDiagnostics", async () => {
      const stored = context.workspaceState.get<string>(DIAGNOSTICS_BASELINE_KEY);
      if (stored === undefined) {
        void vscode.window.showWarningMessage(
          "No diagnostics baseline is stored. Run Create Diagnostics Baseline first.",
        );
        return undefined;
      }
      const parsed = parseBaseline(stored);
      if (!parsed.ok) {
        void vscode.window.showErrorMessage(
          `Stored diagnostics baseline is invalid: ${parsed.errors.join(" ")}`,
        );
        return undefined;
      }
      const report = workspaceDiagnosticsReport();
      const filtered = filterAgainstBaseline(report.diagnostics, parsed.baseline);
      const newReport = createDiagnosticsReport({
        diagnostics: filtered.new,
        backends: report.backends,
        tool: report.tool,
      });
      await showDiagnosticsMarkdown([
        "# New Diagnostics Since Baseline",
        "",
        `- current: ${String(filtered.counts.current)}`,
        `- baseline: ${String(filtered.counts.baseline)}`,
        `- new: ${String(filtered.counts.new)}`,
        `- resolved: ${String(filtered.counts.resolved)}`,
        `- unchanged: ${String(filtered.counts.unchanged)}`,
        "",
        renderDiagnosticsMarkdown(newReport),
      ].join("\n"));
      return filtered;
    }),
    vscode.commands.registerCommand("hdlToolkit.waveform.showVcd", async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor || !editor.document.uri.fsPath.toLowerCase().endsWith(".vcd")) {
        void vscode.window.showWarningMessage("Open a .vcd file first.");
        return undefined;
      }
      const parsed = parseVcd(editor.document.getText());
      const document = parsed.document;
      const lines = [
        "# VCD Summary",
        "",
        `File: \`${editor.document.uri.fsPath}\``,
        `Valid: ${parsed.ok ? "yes" : "no"}`,
        `Timescale: ${document?.header.timescale?.text ?? "unknown"}`,
        `Signals: ${String(document?.signals().length ?? 0)}`,
        `Time steps: ${String(document?.times().length ?? 0)}`,
        `Changes: see signal table`,
        `Truncated: ${document?.truncated ? "yes" : "no"}`,
        "",
        "## Signals",
        "",
        "| Name | Width | Type | Changes |",
        "| --- | ---: | --- | ---: |",
      ];
      for (const signal of document?.signals().slice(0, 500) ?? []) {
        lines.push(`| ${signal.name.replaceAll("|", "\|")} | ${String(signal.width)} | ${signal.type} | ${String(document?.changes(signal).length ?? 0)} |`);
      }
      if ((document?.signals().length ?? 0) > 500) {
        lines.push("", "Signal table truncated at 500 entries.");
      }
      if (parsed.diagnostics.length > 0) {
        lines.push("", "## Diagnostics", "");
        for (const item of parsed.diagnostics.slice(0, 50)) {
          lines.push(`- ${item.severity}: ${item.message} (line ${String(item.line)})`);
        }
      }
      lines.push("", "This view is read-only. FST/waveform-panel rendering is not claimed by this command.");
      const preview = await vscode.workspace.openTextDocument({
        language: "markdown",
        content: lines.join("\n"),
      });
      await vscode.window.showTextDocument(preview, { preview: true });
      return parsed;
    }),
    vscode.commands.registerCommand("hdlToolkit.waveform.openVcdWaveform", async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor || !editor.document.uri.fsPath.toLowerCase().endsWith(".vcd")) {
        void vscode.window.showWarningMessage("Open a .vcd file first.");
        return undefined;
      }
      const parsed = parseVcd(editor.document.getText());
      if (parsed.document === undefined) {
        void vscode.window.showWarningMessage(
          `VCD could not be parsed: ${parsed.diagnostics[0]?.message ?? "unknown error"}`,
        );
        return undefined;
      }
      const converted = convertVcdToJwave(parsed.document, {
        title: path.basename(editor.document.uri.fsPath),
      });
      const directory = context.globalStorageUri.fsPath;
      await fs.promises.mkdir(directory, { recursive: true });
      const target = path.join(
        directory,
        `vcd-preview-${String(Date.now())}.jwave`,
      );
      await fs.promises.writeFile(target, `${JSON.stringify(converted.document, null, 2)}\n`, "utf8");
      const report = await waveform.open(vscode.Uri.file(target));
      void vscode.window.showInformationMessage(
        `VCD schematic waveform opened (${String(converted.signalCount)} signals, ${String(converted.steps)} columns${
          converted.truncated ? ", truncated" : ""
        }).`,
      );
      return report;
    }),
    vscode.commands.registerCommand("hdlToolkit.waveform.openFst", async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor || !editor.document.uri.fsPath.toLowerCase().endsWith(".fst")) {
        void vscode.window.showWarningMessage("Open a .fst file first.");
        return undefined;
      }
      const directory = context.globalStorageUri.fsPath;
      await fs.promises.mkdir(directory, { recursive: true });
      const bytes = await fs.promises.readFile(editor.document.uri.fsPath);
      const native = parseFst(new Uint8Array(bytes));
      if (native.ok && native.document !== undefined) {
        const converted = convertFstToJwave(native.document, {
          title: path.basename(editor.document.uri.fsPath),
        });
        const target = path.join(directory, `fst-preview-${String(Date.now())}.jwave`);
        await fs.promises.writeFile(target, `${JSON.stringify(converted.document, null, 2)}\n`, "utf8");
        const report = await waveform.open(vscode.Uri.file(target));
        void vscode.window.showInformationMessage(
          `FST parsed natively and opened as a schematic waveform (${String(converted.signalCount)} signals, ${String(converted.steps)} columns).`,
        );
        return report;
      }
      const unsupported = native.diagnostics.some((item) =>
        item.code === "unsupported-header"
        || item.code === "unsupported-hierarchy"
        || item.code === "unsupported-compression");
      if (!unsupported) {
        void vscode.window.showWarningMessage(
          `FST could not be parsed: ${native.diagnostics[0]?.message ?? "unknown error"}`,
        );
        return undefined;
      }
      const vcdPath = path.join(directory, `fst-preview-${String(Date.now())}.vcd`);
      try {
        await execFileAsync("fst2vcd", [editor.document.uri.fsPath, vcdPath], {
          timeout: 30_000,
          maxBuffer: 64 * 1024 * 1024,
        });
      } catch (error) {
        void vscode.window.showWarningMessage(
          `FST is unsupported by the native reader (${native.diagnostics[0]?.message ?? "unknown format"}) and fst2vcd is unavailable: ${error instanceof Error ? error.message : String(error)}`,
        );
        return undefined;
      }
      const text = await fs.promises.readFile(vcdPath, "utf8");
      const parsed = parseVcd(text);
      if (parsed.document === undefined) {
        void vscode.window.showWarningMessage(
          `fst2vcd produced an unreadable VCD: ${parsed.diagnostics[0]?.message ?? "unknown error"}`,
        );
        return undefined;
      }
      const converted = convertVcdToJwave(parsed.document, {
        title: path.basename(editor.document.uri.fsPath),
      });
      const target = path.join(directory, `fst-preview-${String(Date.now())}.jwave`);
      await fs.promises.writeFile(target, `${JSON.stringify(converted.document, null, 2)}\n`, "utf8");
      const report = await waveform.open(vscode.Uri.file(target));
      void vscode.window.showInformationMessage(
        `FST converted via external fst2vcd fallback and opened as a schematic waveform (${String(converted.signalCount)} signals).`,
      );
      return report;
    }),
    vscode.commands.registerCommand("hdlToolkit.showLog", () => channel.show(true)),
    vscode.commands.registerCommand("hdlToolkit.doctor", async () => {
      try {
        const report = {
          ...await coordinator.createDoctorReport(),
          languageServices: await services.doctor(),
          slangProjects: await slang.reports(),
          projects: projects.reports(),
          tools: vscode.workspace.isTrusted ? await tools.preview() : [],
        };
        log(`Slang projects: ${JSON.stringify(report.slangProjects)}`);
        channel.show(true);
        const message =
          report.verible.status === "available"
            ? `Verible ${report.verible.version ?? ""} is available.`
            : `Verible is ${report.verible.status}. See the one-verilog log for details.`;
        if (report.verible.status === "available") {
          void vscode.window.showInformationMessage(message);
        } else {
          void vscode.window.showWarningMessage(message);
        }
        return report;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        log(`Doctor command failed: ${message}`);
        channel.show(true);
        void vscode.window.showErrorMessage(
          `one-verilog Doctor failed: ${message}`,
        );
        return undefined;
      }
    }),
  );

  return {
    logUri: context.logUri,
    languageServices: {
      ensureDocument: (document) => services.ensureDocument(document),
      reports: () => services.reports(),
    },
    formatDocument: async (document, options, token) => {
      if (token !== undefined) {
        return await coordinator.formatDocument(document, options, token);
      }
      const cancellation = new vscode.CancellationTokenSource();
      try {
        return await coordinator.formatDocument(
          document,
          options,
          cancellation.token,
        );
      } finally {
        cancellation.dispose();
      }
    },
    formatRange: async (document, range, options, token) => {
      if (token !== undefined) {
        return await coordinator.formatRange(
          document,
          range,
          options,
          token,
        );
      }
      const cancellation = new vscode.CancellationTokenSource();
      try {
        return await coordinator.formatRange(
          document,
          range,
          options,
          cancellation.token,
        );
      } finally {
        cancellation.dispose();
      }
    },
    constraints: ucfHandlers,
    projects: {
      reports: () => projects.reports(),
      refresh: (resource) => projects.refresh(resource),
      hierarchy: (resource) => projects.hierarchy(resource),
      sources: (resource) => projects.sources(resource),
      compilationContext: (resource) =>
        projects.compilationContext(resource),
      setTop: (resource, declaration) => projects.setTop(resource, declaration),
      clearTop: (resource) => projects.clearTop(resource),
      initializePreviews: (resource) => projects.initializeProjectPreviews(resource),
      openVivadoProject: (uri) => projects.openVivadoProject(uri),
      clearVivadoProject: (resource) => projects.clearVivadoProject(resource),
      showVivadoProjectSummary: (resource) =>
        projects.showVivadoProjectSummary(resource),
      showTestImpact: (resource) => projects.showTestImpact(resource),
      affectedTestbenches: (resource) => projects.affectedTestbenches(resource),
      exportHierarchyDocumentation: (resource) =>
        projects.exportHierarchyDocumentation(resource),
      showVivadoRepairTcl: (resource) => projects.showVivadoRepairTcl(resource),
      showBlockDesignSummaries: (resource) =>
        projects.showBlockDesignSummaries(resource),
      auditVivadoProject: (resource) => projects.auditVivadoProject(resource),
      showVivadoCompileDatabase: (resource) =>
        projects.showVivadoCompileDatabase(resource),
      previewRename: (resource) => projects.previewRename(resource),
      previewAddPort: () => projects.previewAddPort(),
    },
    generation: {
      declarations: (resource) => generation.declarations(resource),
      previewInstantiation: (invocation) => generation.previewInstantiation(invocation),
      copyInstantiation: (invocation) =>
        generation.copyInstantiation(invocation),
      insertInstantiationPreview: () =>
        generation.insertInstantiationPreview(),
      previewTestbench: (invocation) => generation.previewTestbench(invocation),
      previewSimulationTask: (invocation) => generation.previewSimulationTask(invocation),
      previewConfigurationMigration: () => generation.previewConfigurationMigration(),
      savePreview: (preview, destination) =>
        generation.savePreview(preview, destination),
    },
    sva: svaCommands,
    tools: {
      ...toolHandlers,
      installTools: (request = {}) => tools.installTools(request),
      preview: () => tools.preview(),
      status: (toolId) => tools.status(toolId),
      verify: (toolId, options) => tools.verify(toolId, options),
      rollback: (toolId, options) => tools.rollback(toolId, options),
      cancelActiveOperation: () => tools.cancelActiveOperation(),
      resolveTool: (toolId, executableName, options) =>
        tools.resolveTool(toolId, executableName, options),
    },
    validation: validationCommands,
    vivado: {
      ...vivadoCommands,
      snapshotHelp: () => vivado.snapshotHelp(),
    },
    waveform: {
      open: (resource, options) => waveform.open(resource, options),
      openEditor: (resource, options) => waveform.openEditor(resource, options),
      toggleLive: (resource) => waveform.toggleLive(resource),
      close: (resource) => waveform.close(resource),
      reports: () => waveform.reports(),
      diagnostics: (resource) => waveform.diagnosticsFor(resource),
      setOptions: (resource, skin) =>
        waveform.setOptions(resource, skin),
      export: (resource, format, destination) =>
        waveform.export(resource, format, destination),
      simulateAction: (resource, action, options) =>
        waveform.simulateAction(resource, action, options),
    },
  };
}

export async function deactivate(): Promise<void> {
  navigationController?.dispose();
  navigationController = undefined;
  await languageClientManager?.shutdown();
  languageClientManager = undefined;
  waveformController?.dispose();
  if (extensionContext !== undefined) {
    saveDeclarationCache(extensionContext, declarationCache);
  }
  declarationCache?.clear();
  declarationCache = undefined;
  waveformController = undefined;
  svaController?.dispose();
  svaController = undefined;
  validationController?.dispose();
  validationController = undefined;
  pinCheckController?.dispose();
  pinCheckController = undefined;
  vivadoCompletionController?.dispose();
  vivadoCompletionController = undefined;
  ucfConversionController?.dispose();
  ucfConversionController = undefined;
  toolInstallationController?.dispose();
  toolInstallationController = undefined;
  generationController?.dispose();
  generationController = undefined;
  constraintNavigationController?.dispose();
  constraintNavigationController = undefined;
  keywordPairController?.dispose();
  keywordPairController = undefined;
  formattingController?.dispose();
  formattingController = undefined;
  staticRulesController?.dispose();
  staticRulesController = undefined;
  hierarchyNavigationController?.dispose();
  hierarchyNavigationController = undefined;
  vendorConstraintsController?.dispose();
  vendorConstraintsController = undefined;
  signalTraceController?.dispose();
  signalTraceController = undefined;
  projectController?.dispose();
  projectController = undefined;
  formatCoordinator?.dispose();
  formatCoordinator = undefined;
  outputChannel?.dispose();
  outputChannel = undefined;
}
