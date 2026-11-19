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
  ProjectCompilationContext,
  ProjectSourceFile,
} from "./project/ProjectTypes";
import type { ProjectInitializationPreview } from "./project/ProjectInitialization";
import { VeribleStaticIndexer } from "./project/VeribleStaticIndexer";
import type {
  ValidationCompilationContext as ValidationHostCompilationContext,
  ValidationHostRoot,
} from "./validation-host/types";
import {
  WaveformController,
  type WaveformExportFormat,
  type WaveformOpenOptions,
  type WaveformPanelReport,
  type WaveformSkin,
  type WaveformTestActionOptions,
} from "./waveform/host";

let outputChannel: vscode.OutputChannel | undefined;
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
    readonly auditVivadoProject: (
      resource?: vscode.Uri,
    ) => ReturnType<ProjectWorkspaceController["auditVivadoProject"]>;
    readonly showVivadoCompileDatabase: (
      resource?: vscode.Uri,
    ) => ReturnType<ProjectWorkspaceController["showVivadoCompileDatabase"]>;
    readonly previewRename: (
      resource?: vscode.Uri,
    ) => ReturnType<ProjectWorkspaceController["previewRename"]>;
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

export function activate(context: vscode.ExtensionContext): VerilogToolkitApi {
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
  log("Formatting providers loaded: Verilog, SystemVerilog, VHDL.");
  log("Language services start lazily per workspace root and language family.");

  coordinator.registerFormattingProviders(context);
  projectController = new ProjectWorkspaceController(
    context,
    channel,
    log,
    () => new VeribleStaticIndexer(resolveInstalledTool),
  );
  const projects = projectController;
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
    veribleDiagnosticsEnabled: (resource) =>
      vscode.workspace
        .getConfiguration("hdlToolkit", resource)
        .get<boolean>("validation.verible.enabled", true),
    log,
  });
  const validation = validationController;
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
    vscode.commands.registerCommand("hdlToolkit.showLog", () => channel.show(true)),
    vscode.commands.registerCommand("hdlToolkit.doctor", async () => {
      try {
        const report = {
          ...await coordinator.createDoctorReport(),
          languageServices: await services.doctor(),
          projects: projects.reports(),
          tools: await tools.preview(),
        };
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
      auditVivadoProject: (resource) => projects.auditVivadoProject(resource),
      showVivadoCompileDatabase: (resource) =>
        projects.showVivadoCompileDatabase(resource),
      previewRename: (resource) => projects.previewRename(resource),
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
  projectController?.dispose();
  projectController = undefined;
  formatCoordinator?.dispose();
  formatCoordinator = undefined;
  outputChannel?.dispose();
  outputChannel = undefined;
}
