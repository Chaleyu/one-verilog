const vscode = require("vscode");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  activateExtensionFromRoot,
} = require("../host/assert-extension-root.cjs");

const delay = (milliseconds) =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

async function waitFor(probe, label, timeout = 20_000) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    last = await probe();
    if (last) return last;
    await delay(50);
  }
  throw new Error(`Timed out waiting for ${label}: ${JSON.stringify(last)}`);
}

function pathsFromEnvironment() {
  const names = [
    "HDL_VALIDATION_EXTENSION_ROOT",
    "HDL_VALIDATION_SV_ROOT",
    "HDL_VALIDATION_SV_FILE",
    "HDL_VALIDATION_SV_BROKEN",
    "HDL_VALIDATION_SV_LARGE",
    "HDL_VALIDATION_SV_LARGE_FILES",
    "HDL_VALIDATION_VHDL_ROOT",
    "HDL_VALIDATION_VHDL_PACKAGE",
    "HDL_VALIDATION_VHDL_FILE",
    "HDL_VALIDATION_VHDL_BROKEN_ROOT",
    "HDL_VALIDATION_VHDL_BROKEN",
    "HDL_VALIDATION_VHDL_UNICODE_ROOT",
    "HDL_VALIDATION_VHDL_UNICODE_PACKAGE_FILE",
    "HDL_VALIDATION_VHDL_UNICODE_FILE",
    "HDL_VALIDATION_GHDL",
    "HDL_VALIDATION_GHDL_VERSION",
    "HDL_VALIDATION_GHDL_VERSION_OUTPUT",
    "HDL_VALIDATION_OUTPUT",
  ];
  for (const name of names) {
    assert.ok(process.env[name], `Missing environment variable ${name}`);
  }
  return {
    extensionRoot: path.resolve(process.env.HDL_VALIDATION_EXTENSION_ROOT),
    svRoot: path.resolve(process.env.HDL_VALIDATION_SV_ROOT),
    svFile: path.resolve(process.env.HDL_VALIDATION_SV_FILE),
    svBroken: path.resolve(process.env.HDL_VALIDATION_SV_BROKEN),
    svLarge: path.resolve(process.env.HDL_VALIDATION_SV_LARGE),
    svLargeFiles: JSON.parse(process.env.HDL_VALIDATION_SV_LARGE_FILES),
    vhdlRoot: path.resolve(process.env.HDL_VALIDATION_VHDL_ROOT),
    vhdlPackage: path.resolve(process.env.HDL_VALIDATION_VHDL_PACKAGE),
    vhdlFile: path.resolve(process.env.HDL_VALIDATION_VHDL_FILE),
    vhdlBrokenRoot: path.resolve(
      process.env.HDL_VALIDATION_VHDL_BROKEN_ROOT,
    ),
    vhdlBroken: path.resolve(process.env.HDL_VALIDATION_VHDL_BROKEN),
    vhdlUnicodeRoot: path.resolve(
      process.env.HDL_VALIDATION_VHDL_UNICODE_ROOT,
    ),
    vhdlUnicodePackage: path.resolve(
      process.env.HDL_VALIDATION_VHDL_UNICODE_PACKAGE_FILE,
    ),
    vhdlUnicodeFile: path.resolve(
      process.env.HDL_VALIDATION_VHDL_UNICODE_FILE,
    ),
    ghdl: path.resolve(process.env.HDL_VALIDATION_GHDL),
    ghdlVersion: process.env.HDL_VALIDATION_GHDL_VERSION,
    ghdlVersionOutput: process.env.HDL_VALIDATION_GHDL_VERSION_OUTPUT,
    output: path.resolve(process.env.HDL_VALIDATION_OUTPUT),
  };
}

function rootByFolder(folderName) {
  const folder = vscode.workspace.workspaceFolders?.find(
    (candidate) => candidate.name === folderName,
  );
  assert.ok(folder, `Workspace folder ${folderName} not found`);
  return folder;
}

function normalizedFsPath(value) {
  const normalized = path.normalize(path.resolve(value));
  return process.platform === "win32"
    ? normalized.toLowerCase()
    : normalized;
}

function sameFsPath(left, right) {
  return normalizedFsPath(left) === normalizedFsPath(right);
}

function compilationContext(root, files, generation) {
  const rootPath = root.fsPath ?? root.uri.fsPath;
  return {
    generation,
    orderedFiles: files.map((file) => ({
      path: file.path,
      language: file.language,
    })),
    includeDirectories: [
      path.join(rootPath, "include"),
    ],
    defines: ["VALIDATION_HOST_TEST"],
    libraries: files.some((file) => file.language === "vhdl")
      ? [{
        name: "work",
        dependencies: [],
        files: files
          .filter((file) => file.language === "vhdl")
          .map((file) => file.path),
      }]
      : [],
    complete: true,
  };
}

function listArtifacts(root) {
  const pending = [root];
  const artifacts = [];
  while (pending.length > 0) {
    const directory = pending.pop();
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const candidate = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (/^(?:xsim|webtalk).*\.dir$/i.test(entry.name)) {
          artifacts.push(candidate);
          continue;
        }
        if (![".git", ".vscode"].includes(entry.name)) pending.push(candidate);
      } else if (/^(?:xvlog|xvhdl|xsim|webtalk).*\.(?:log|dir|pb|jou)$/i.test(entry.name)) {
        artifacts.push(candidate);
      }
    }
  }
  return artifacts;
}

function validationHostDocument(document, folder) {
  assert.ok(
    ["verilog", "systemverilog", "vhdl"].includes(document.languageId),
    `Unsupported host document language: ${document.languageId}`,
  );
  return {
    uri: document.uri.toString(),
    fsPath: document.uri.fsPath,
    rootKey: folder.uri.toString(),
    languageId: document.languageId,
    version: document.version,
    isDirty: document.isDirty,
  };
}

function availabilityFor(api, folder, backendId) {
  return api.validation
    .availability(folder.uri.toString())
    .find((item) => item.backendId === backendId);
}

function commandValue(args, option) {
  const index = args.indexOf(option);
  return index >= 0 ? args[index + 1] : undefined;
}

function ghdlWorkLibrary(args) {
  return args.find((argument) => argument.startsWith("--work="))
    ?.slice("--work=".length);
}

function ghdlWorkDirectory(args) {
  return args.find((argument) => argument.startsWith("--workdir="))
    ?.slice("--workdir=".length);
}

function assertTransientWorkDirectory(result) {
  assert.ok(result.workDirectory, "Validation result has no work directory");
  assert.equal(result.workDirectoryRemoved, true);
  assert.equal(fs.existsSync(result.workDirectory), false);
}

exports.run = async function run() {
  const paths = pathsFromEnvironment();
  const svFolder = rootByFolder("sv-a");
  const vhdlFolder = rootByFolder("vhdl-a");
  const vhdlBrokenFolder = rootByFolder("vhdl-broken");
  const vhdlUnicodeFolder = rootByFolder("vhdl-unicode");
  const manifest = JSON.parse(
    fs.readFileSync(path.join(paths.extensionRoot, "package.json"), "utf8"),
  );
  const extension = vscode.extensions.getExtension(
    `${manifest.publisher}.${manifest.name}`,
  );
  assert.ok(extension, "Extension was not loaded");
  const expectedExtensionRoot =
    process.env.HDL_VALIDATION_EXPECTED_EXTENSION_ROOT;
  const api = expectedExtensionRoot
    ? (await activateExtensionFromRoot({
      extensionId: `${manifest.publisher}.${manifest.name}`,
      extensionRoot: expectedExtensionRoot,
    })).api
    : await extension.activate();
  assert.ok(api?.validation, "Validation extension API is missing");
  const globalCommands = await vscode.commands.getCommands(true);
  for (const command of [
    "hdlToolkit.validation.runDocument",
    "hdlToolkit.validation.runAll",
    "hdlToolkit.validation.stop",
    "hdlToolkit.validation.availability",
  ]) {
    assert.ok(
      globalCommands.includes(command),
      `Global validation command missing: ${command}`,
    );
  }
  const { ValidationController } = require(
    path.join(paths.extensionRoot, "dist", "features", "ValidationController.js"),
  );
  let controller;
  try {
    assert.equal(svFolder.uri.fsPath.toLowerCase(), paths.svRoot.toLowerCase());
    assert.equal(vhdlFolder.uri.fsPath.toLowerCase(), paths.vhdlRoot.toLowerCase());
    assert.equal(
      vhdlBrokenFolder.uri.fsPath.toLowerCase(),
      paths.vhdlBrokenRoot.toLowerCase(),
    );
    assert.equal(
      vhdlUnicodeFolder.uri.fsPath.toLowerCase(),
      paths.vhdlUnicodeRoot.toLowerCase(),
    );

    const sharedVhdlContext = await waitFor(() => {
      const report = api.projects.reports().find((item) =>
        item.root === vhdlFolder.uri.toString());
      const context = report?.status === "ready"
        ? api.projects.compilationContext(vhdlFolder.uri)
        : undefined;
      return context?.vhdlLibraries.length === 2 ? context : undefined;
    }, "shared VHDL package-to-rtl project context");
    assert.equal(sharedVhdlContext.truncated, false);
    assert.equal(
      sharedVhdlContext.diagnostics.some((diagnostic) =>
        diagnostic.severity === "error"),
      false,
    );
    assert.deepEqual(
      sharedVhdlContext.vhdlLibraries.map((library) => library.name),
      ["pkg", "rtl"],
    );
    assert.deepEqual(
      sharedVhdlContext.vhdlLibraries[0].files.map(normalizedFsPath),
      [paths.vhdlPackage].map(normalizedFsPath),
    );
    assert.deepEqual(
      sharedVhdlContext.vhdlLibraries[1].dependencies,
      ["pkg"],
    );
    assert.deepEqual(
      sharedVhdlContext.vhdlLibraries[1].files.map(normalizedFsPath),
      [paths.vhdlFile].map(normalizedFsPath),
    );

    const sharedBrokenContext = await waitFor(() => {
      const report = api.projects.reports().find((item) =>
        item.root === vhdlBrokenFolder.uri.toString());
      const context = report?.status === "ready"
        ? api.projects.compilationContext(vhdlBrokenFolder.uri)
        : undefined;
      return context?.vhdlLibraries.length === 1 ? context : undefined;
    }, "shared broken VHDL project context");
    assert.equal(sharedBrokenContext.truncated, false);
    assert.equal(
      sharedBrokenContext.diagnostics.some((diagnostic) =>
        diagnostic.severity === "error"),
      false,
    );
    assert.deepEqual(
      sharedBrokenContext.vhdlLibraries.map((library) => library.name),
      ["rtl"],
    );
    assert.deepEqual(
      sharedBrokenContext.vhdlLibraries[0].files.map(normalizedFsPath),
      [paths.vhdlBroken].map(normalizedFsPath),
    );

    const sharedUnicodeContext = await waitFor(() => {
      const report = api.projects.reports().find((item) =>
        item.root === vhdlUnicodeFolder.uri.toString());
      const context = report?.status === "ready"
        ? api.projects.compilationContext(vhdlUnicodeFolder.uri)
        : undefined;
      return context?.vhdlLibraries.length === 2 ? context : undefined;
    }, "shared Unicode VHDL project context");
    assert.equal(sharedUnicodeContext.truncated, false);
    assert.equal(
      sharedUnicodeContext.diagnostics.some((diagnostic) =>
        diagnostic.severity === "error"),
      false,
    );
    assert.deepEqual(
      sharedUnicodeContext.vhdlLibraries.map((library) => library.name),
      ["pkg", "rtl"],
    );
    assert.deepEqual(
      sharedUnicodeContext.vhdlLibraries[0].files.map(normalizedFsPath),
      [paths.vhdlUnicodePackage].map(normalizedFsPath),
    );
    assert.deepEqual(
      sharedUnicodeContext.vhdlLibraries[1].files.map(normalizedFsPath),
      [paths.vhdlUnicodeFile].map(normalizedFsPath),
    );

    const contexts = new Map([
      [svFolder.uri.toString(), compilationContext(svFolder, [
        { path: paths.svFile, language: "systemverilog" },
      ], 1)],
    ]);
    const veribleFilterChanges = [];
    controller = new ValidationController({
      projectInputProvider: async (root) => contexts.get(root.key),
      maxConcurrency: 2,
      backendTimeoutMs: 30_000,
      onVeribleDiagnosticsChanged: (enabled) => {
        veribleFilterChanges.push(enabled);
      },
    });
    assert.equal(
      typeof controller.commandHandlers().runAll,
      "function",
    );

    const initialAvailability = controller.availability();
    const svAvailability = initialAvailability.filter((item) =>
      item.rootKey === svFolder.uri.toString());
    const vhdlAvailability = initialAvailability.filter((item) =>
      item.rootKey === vhdlFolder.uri.toString());
    const availabilityById = new Map(
      svAvailability.map((item) => [item.backendId, item]),
    );
    const vhdlById = new Map(
      vhdlAvailability.map((item) => [item.backendId, item]),
    );
    assert.equal(availabilityById.get("verible-syntax").state, "available");
    assert.equal(availabilityById.get("xvlog").state, "available");
    assert.equal(availabilityById.get("vlog").state, "disabled");
    assert.equal(availabilityById.get("vlog").descriptor.commercial, true);
    assert.equal(availabilityById.get("vlog").descriptor.runtimeVerification.status, "unverified");
    assert.equal(vhdlById.get("xvhdl").state, "available");
    assert.equal(vhdlById.get("ghdl").state, "available");
    assert.equal(paths.ghdlVersion, "6.0.0");
    assert.match(paths.ghdlVersionOutput, /^GHDL 6\.0\.0\b/u);

    const validUri = vscode.Uri.file(paths.svFile);
    const validDocument = await vscode.workspace.openTextDocument(validUri);
    await vscode.window.showTextDocument(validDocument);
    await waitFor(() => {
      const report = api.projects.reports().find((item) =>
        item.root === svFolder.uri.toString());
      return report?.status === "ready" ? report : undefined;
    }, "global project compilation context");
    const svConfiguration = vscode.workspace.getConfiguration(
      "hdlToolkit",
      svFolder.uri,
    );
    const vhdlConfiguration = vscode.workspace.getConfiguration(
      "hdlToolkit",
      vhdlFolder.uri,
    );
    const vhdlBrokenConfiguration = vscode.workspace.getConfiguration(
      "hdlToolkit",
      vhdlBrokenFolder.uri,
    );
    const vhdlUnicodeConfiguration = vscode.workspace.getConfiguration(
      "hdlToolkit",
      vhdlUnicodeFolder.uri,
    );
    await svConfiguration.update(
      "validation.verible-syntax.enabled",
      true,
      vscode.ConfigurationTarget.WorkspaceFolder,
    );
    await svConfiguration.update(
      "validation.xvlog.enabled",
      true,
      vscode.ConfigurationTarget.WorkspaceFolder,
    );
    await svConfiguration.update(
      "validation.xvhdl.enabled",
      false,
      vscode.ConfigurationTarget.WorkspaceFolder,
    );
    await vhdlConfiguration.update(
      "validation.verible-syntax.enabled",
      false,
      vscode.ConfigurationTarget.WorkspaceFolder,
    );
    await vhdlConfiguration.update(
      "validation.xvlog.enabled",
      false,
      vscode.ConfigurationTarget.WorkspaceFolder,
    );
    await vhdlConfiguration.update(
      "validation.xvhdl.enabled",
      true,
      vscode.ConfigurationTarget.WorkspaceFolder,
    );
    const visibleAvailability = await vscode.commands.executeCommand(
      "hdlToolkit.validation.availability",
    );
    assert.ok(
      Array.isArray(visibleAvailability) && visibleAvailability.length > 0,
      "Availability command did not preserve its structured report result",
    );
    const availabilityEditor = vscode.window.activeTextEditor;
    assert.ok(availabilityEditor, "Availability command opened no report");
    assert.equal(availabilityEditor.document.languageId, "plaintext");
    const availabilityText = availabilityEditor.document.getText();
    const availabilityRootSv = visibleAvailability.filter((item) =>
      item.rootKey === svFolder.uri.toString());
    const availabilityRootVhdl = visibleAvailability.filter((item) =>
      item.rootKey === vhdlFolder.uri.toString());
    assert.ok(availabilityRootSv.length > 0);
    assert.ok(availabilityRootVhdl.length > 0);
    assert.equal(
      availabilityRootSv.find((item) =>
        item.backendId === "verible-syntax")?.enabled,
      true,
    );
    assert.equal(
      availabilityRootSv.find((item) =>
        item.backendId === "xvlog")?.enabled,
      true,
    );
    assert.equal(
      availabilityRootVhdl.find((item) =>
        item.backendId === "verible-syntax")?.enabled,
      false,
    );
    assert.equal(
      availabilityRootVhdl.find((item) =>
        item.backendId === "xvlog")?.enabled,
      false,
    );
    assert.equal(
      availabilityRootVhdl.find((item) =>
        item.backendId === "xvhdl")?.enabled,
      true,
    );
    assert.ok(
      availabilityText.toLowerCase().includes(paths.svRoot.toLowerCase()),
    );
    assert.ok(
      availabilityText.toLowerCase().includes(paths.vhdlRoot.toLowerCase()),
    );
    assert.match(availabilityText, /enabled: (?:yes|no)/);
    assert.match(availabilityText, /state: [a-z-]+/);
    assert.match(availabilityText, /tool: /);
    assert.match(availabilityText, /lastRun: never/);
    assert.match(availabilityText, /purpose: (?:syntax|lint|compile-only)/);
    assert.match(availabilityText, /runtimeVerification: (?:verified|unverified)/);
    assert.match(availabilityText, /does not prove synthesis equivalence/);
    const availabilityReportUri =
      availabilityEditor.document.uri.toString();
    await vscode.commands.executeCommand(
      "workbench.action.revertAndCloseActiveEditor",
    );
    await waitFor(
      () => !vscode.workspace.textDocuments.some((document) =>
        document.uri.toString() === availabilityReportUri),
      "closed availability report",
    );
    const documentsBeforeApiAvailability =
      vscode.workspace.textDocuments.length;
    const apiAvailability = api.validation.availability();
    assert.ok(Array.isArray(apiAvailability));
    assert.equal(
      apiAvailability.some((item) =>
        item.rootKey === svFolder.uri.toString()),
      true,
    );
    await delay(50);
    assert.equal(
      vscode.workspace.textDocuments.length,
      documentsBeforeApiAvailability,
      "API availability must not open a report document",
    );

    const filteredAvailability = await vscode.commands.executeCommand(
      "hdlToolkit.validation.availability",
      svFolder.uri.toString(),
    );
    assert.ok(Array.isArray(filteredAvailability) && filteredAvailability.length > 0);
    assert.ok(filteredAvailability.every((item) =>
      item.rootKey === svFolder.uri.toString()));
    const filteredEditor = vscode.window.activeTextEditor;
    assert.ok(filteredEditor, "Filtered availability command opened no report");
    assert.equal(filteredEditor.document.languageId, "plaintext");
    const filteredText = filteredEditor.document.getText();
    assert.ok(filteredText.toLowerCase().includes(paths.svRoot.toLowerCase()));
    assert.equal(
      filteredText.toLowerCase().includes(paths.vhdlRoot.toLowerCase()),
      false,
      "Filtered availability report must not include another root",
    );
    const filteredApi = api.validation.availability(svFolder.uri.toString());
    assert.ok(filteredApi.every((item) =>
      item.rootKey === svFolder.uri.toString()));
    const filteredReportUri = filteredEditor.document.uri.toString();
    await vscode.commands.executeCommand(
      "workbench.action.revertAndCloseActiveEditor",
    );
    await waitFor(
      () => !vscode.workspace.textDocuments.some((document) =>
        document.uri.toString() === filteredReportUri),
      "closed filtered availability report",
    );

    const firstVersion = validDocument.version;
    const manual = await controller.validateDocument(validUri);
    const manualByBackend = new Map(manual.map((item) => [item.backendId, item]));
    assert.equal(
      manualByBackend.get("verible-syntax")?.state,
      "completed",
      JSON.stringify(manualByBackend.get("verible-syntax")),
    );
    assert.equal(
      manualByBackend.get("xvlog")?.state,
      "completed",
      JSON.stringify(manualByBackend.get("xvlog")),
    );
    assert.equal(
      manualByBackend.get("verible-syntax")?.result?.workDirectoryRemoved,
      true,
    );
    assert.equal(
      manualByBackend.get("xvlog")?.result?.workDirectoryRemoved,
      true,
    );
    assert.ok(
      manualByBackend.get("xvlog").result.invocations[0].forwardedArgs
        .includes(paths.svFile),
      "The path containing spaces and CJK text must reach xvlog as one argv value",
    );
    assert.deepEqual(listArtifacts(paths.svRoot), []);

    const editor = vscode.window.activeTextEditor;
    assert.ok(editor);
    await editor.edit((edit) => {
      edit.insert(new vscode.Position(0, 0), "// saved validation trigger\n");
    });
    await validDocument.save();
    const savedRun = await waitFor(() => {
      const reports = controller.availability(validUri);
      const xvlog = reports.find((item) => item.backendId === "xvlog");
      return xvlog?.lastRun?.requestVersion > 1 ? xvlog.lastRun : undefined;
    }, "save-triggered xvlog run");
    assert.ok(savedRun.requestVersion > 1);
    assert.ok(validDocument.version > firstVersion);

    const brokenUri = vscode.Uri.file(paths.svBroken);
    contexts.set(
      svFolder.uri.toString(),
      compilationContext(svFolder, [
        { path: paths.svBroken, language: "systemverilog" },
      ], 2),
    );
    const brokenDocument = await vscode.workspace.openTextDocument(brokenUri);
    await vscode.window.showTextDocument(brokenDocument);
    const brokenOutcomes = await controller.validateDocument(brokenUri);
    assert.ok(brokenOutcomes.some((item) =>
      item.backendId === "verible-syntax"
      && item.diagnostics.length > 0));
    assert.ok(brokenOutcomes.some((item) =>
      item.backendId === "xvlog"
      && item.diagnostics.length > 0));
    let published = vscode.languages.getDiagnostics(brokenUri);
    assert.ok(published.some((item) => item.source === "verible-syntax"));
    assert.ok(published.some((item) => item.source === "xvlog"));

    controller.clearBackend(brokenUri, "xvlog");
    published = vscode.languages.getDiagnostics(brokenUri);
    assert.ok(published.some((item) => item.source === "verible-syntax"));
    assert.equal(
      published.some((item) => item.source === "xvlog"),
      false,
      "Clearing xvlog must not clear verible-syntax",
    );

    controller.setVeribleDiagnosticsEnabled(true, validUri);
    assert.equal(controller.isVeribleDiagnosticsEnabled(validUri), true);
    controller.setVeribleDiagnosticsEnabled(false, validUri);
    assert.equal(controller.isVeribleDiagnosticsEnabled(validUri), false);
    assert.deepEqual(veribleFilterChanges, [true, false]);

    const vhdlUri = vscode.Uri.file(paths.vhdlFile);
    const vhdlDocument = await vscode.workspace.openTextDocument(vhdlUri);
    await vscode.window.showTextDocument(vhdlDocument);
    await vhdlConfiguration.update(
      "validation.ghdl.enabled",
      true,
      vscode.ConfigurationTarget.WorkspaceFolder,
    );
    await waitFor(() => {
      const ghdl = availabilityFor(api, vhdlFolder, "ghdl");
      const xvhdl = availabilityFor(api, vhdlFolder, "xvhdl");
      return ghdl?.enabled === true
        && ghdl.state === "available"
        && xvhdl?.enabled === true
        && xvhdl.state === "available";
    }, "simultaneous xvhdl and GHDL availability");

    const vhdlOutcomes = await api.validation.runDocument(
      validationHostDocument(vhdlDocument, vhdlFolder),
    );
    const xvhdl = vhdlOutcomes.find((item) => item.backendId === "xvhdl");
    const ghdl = vhdlOutcomes.find((item) => item.backendId === "ghdl");
    assert.equal(xvhdl?.state, "completed", JSON.stringify(xvhdl));
    assert.equal(ghdl?.state, "completed", JSON.stringify(ghdl));
    assert.deepEqual(
      xvhdl.result.invocations.map((invocation) =>
        commandValue(invocation.forwardedArgs, "--work")),
      ["pkg", "rtl"],
    );
    assert.deepEqual(
      ghdl.result.invocations.map((invocation) =>
        ghdlWorkLibrary(invocation.args)),
      ["pkg", "rtl"],
    );
    const ghdlDirectories = ghdl.result.invocations.map((invocation) =>
      ghdlWorkDirectory(invocation.args));
    assert.ok(
      ghdlDirectories.every((directory) =>
        typeof directory === "string" && directory.length > 0),
      `GHDL invocations must expose a work directory: ${JSON.stringify(ghdlDirectories)}`,
    );
    assert.equal(new Set(ghdlDirectories).size, 1);
    for (const invocation of ghdl.result.invocations) {
      assert.ok(
        invocation.args.includes(`-P${ghdlDirectories[0]}`),
        `GHDL invocation is missing its named-library search path: ${JSON.stringify(invocation.args)}`,
      );
    }
    assertTransientWorkDirectory(xvhdl.result);
    assertTransientWorkDirectory(ghdl.result);
    assert.deepEqual(listArtifacts(paths.vhdlRoot), []);

    const vhdlBrokenUri = vscode.Uri.file(paths.vhdlBroken);
    const vhdlBrokenDocument = await vscode.workspace.openTextDocument(
      vhdlBrokenUri,
    );
    await vscode.window.showTextDocument(vhdlBrokenDocument);
    const brokenVhdlOutcomes = await api.validation.runDocument(
      validationHostDocument(vhdlBrokenDocument, vhdlBrokenFolder),
    );
    const brokenXvhdl = brokenVhdlOutcomes.find((item) =>
      item.backendId === "xvhdl");
    const brokenGhdl = brokenVhdlOutcomes.find((item) =>
      item.backendId === "ghdl");
    assert.equal(brokenXvhdl?.state, "failed", JSON.stringify(brokenXvhdl));
    assert.equal(brokenGhdl?.state, "failed", JSON.stringify(brokenGhdl));
    assert.ok(brokenXvhdl && brokenXvhdl.diagnostics.length > 0);
    assert.ok(brokenGhdl && brokenGhdl.diagnostics.length > 0);
    assertTransientWorkDirectory(brokenXvhdl.result);
    assertTransientWorkDirectory(brokenGhdl.result);
    let vhdlPublished = vscode.languages.getDiagnostics(vhdlBrokenUri);
    assert.ok(vhdlPublished.some((item) => item.source === "xvhdl"));
    assert.ok(vhdlPublished.some((item) => item.source === "ghdl"));

    await vhdlBrokenConfiguration.update(
      "validation.ghdl.enabled",
      false,
      vscode.ConfigurationTarget.WorkspaceFolder,
    );
    await waitFor(() => {
      const report = availabilityFor(api, vhdlBrokenFolder, "ghdl");
      return report?.enabled === false && report.state === "disabled";
    }, "GHDL toggle off");
    await waitFor(() => {
      const diagnostics = vscode.languages.getDiagnostics(vhdlBrokenUri);
      return diagnostics.some((item) => item.source === "xvhdl")
        && !diagnostics.some((item) => item.source === "ghdl");
    }, "GHDL-only diagnostic clear");

    await vhdlBrokenConfiguration.update(
      "validation.ghdl.enabled",
      true,
      vscode.ConfigurationTarget.WorkspaceFolder,
    );
    await waitFor(() =>
      availabilityFor(api, vhdlBrokenFolder, "ghdl")?.enabled === true,
    "GHDL toggle on");
    const repeatedBrokenOutcomes = await api.validation.runDocument(
      validationHostDocument(vhdlBrokenDocument, vhdlBrokenFolder),
    );
    const repeatedBrokenGhdl = repeatedBrokenOutcomes.find((item) =>
      item.backendId === "ghdl");
    assert.equal(
      repeatedBrokenGhdl?.state,
      "failed",
      JSON.stringify(repeatedBrokenGhdl),
    );
    assert.ok(repeatedBrokenGhdl.diagnostics.length > 0);
    await vhdlBrokenConfiguration.update(
      "validation.xvhdl.enabled",
      false,
      vscode.ConfigurationTarget.WorkspaceFolder,
    );
    await waitFor(() => {
      const report = availabilityFor(api, vhdlBrokenFolder, "xvhdl");
      return report?.enabled === false && report.state === "disabled";
    }, "xvhdl toggle off");
    vhdlPublished = vscode.languages.getDiagnostics(vhdlBrokenUri);
    assert.ok(vhdlPublished.some((item) => item.source === "ghdl"));
    assert.equal(vhdlPublished.some((item) => item.source === "xvhdl"), false);
    await vhdlBrokenConfiguration.update(
      "validation.xvhdl.enabled",
      true,
      vscode.ConfigurationTarget.WorkspaceFolder,
    );

    const unicodeUri = vscode.Uri.file(paths.vhdlUnicodeFile);
    const unicodeDocument = await vscode.workspace.openTextDocument(unicodeUri);
    await vscode.window.showTextDocument(unicodeDocument);

    await vhdlUnicodeConfiguration.update(
      "validation.ghdl.enabled",
      false,
      vscode.ConfigurationTarget.WorkspaceFolder,
    );
    await vhdlUnicodeConfiguration.update(
      "validation.xvhdl.enabled",
      true,
      vscode.ConfigurationTarget.WorkspaceFolder,
    );
    await waitFor(() => {
      const xvhdl = availabilityFor(api, vhdlUnicodeFolder, "xvhdl");
      const ghdl = availabilityFor(api, vhdlUnicodeFolder, "ghdl");
      return xvhdl?.enabled === true
        && xvhdl.state === "available"
        && ghdl?.enabled === false
        && ghdl.state === "disabled";
    }, "Unicode xvhdl-only availability");
    const unicodeXvhdlOutcomes = await api.validation.runDocument(
      validationHostDocument(unicodeDocument, vhdlUnicodeFolder),
    );
    const unicodeXvhdl = unicodeXvhdlOutcomes.find((item) =>
      item.backendId === "xvhdl");
    assert.equal(
      unicodeXvhdl?.state,
      "completed",
      JSON.stringify(unicodeXvhdl),
    );
    assert.equal(
      unicodeXvhdlOutcomes.some((item) => item.backendId === "ghdl"),
      false,
    );
    assert.deepEqual(
      unicodeXvhdl.result.invocations.map((invocation) =>
        commandValue(invocation.forwardedArgs, "--work")),
      ["pkg", "rtl"],
    );
    assertTransientWorkDirectory(unicodeXvhdl.result);
    assert.deepEqual(listArtifacts(paths.vhdlUnicodeRoot), []);

    await vhdlUnicodeConfiguration.update(
      "validation.xvhdl.enabled",
      false,
      vscode.ConfigurationTarget.WorkspaceFolder,
    );
    await vhdlUnicodeConfiguration.update(
      "validation.ghdl.enabled",
      true,
      vscode.ConfigurationTarget.WorkspaceFolder,
    );
    await waitFor(() => {
      const xvhdl = availabilityFor(api, vhdlUnicodeFolder, "xvhdl");
      const ghdl = availabilityFor(api, vhdlUnicodeFolder, "ghdl");
      return xvhdl?.enabled === false
        && xvhdl.state === "disabled"
        && ghdl?.enabled === true
        && ghdl.state === "available";
    }, "Unicode GHDL-only availability");
    assert.equal(paths.ghdlVersion, "6.0.0");
    const unicodeOutcomes = await api.validation.runDocument(
      validationHostDocument(unicodeDocument, vhdlUnicodeFolder),
    );
    const unicodeGhdl = unicodeOutcomes.find((item) =>
      item.backendId === "ghdl");
    assert.equal(
      unicodeOutcomes.some((item) => item.backendId === "xvhdl"),
      false,
    );
    assert.equal(unicodeGhdl?.state, "failed", JSON.stringify(unicodeGhdl));
    assert.equal(unicodeGhdl.result.failure?.code, "exit");
    assert.equal(unicodeGhdl.result.exitCode, 1);
    assert.deepEqual(
      unicodeGhdl.result.commandOutputs.map((output) => output.exitCode),
      [0, 1],
    );
    assert.ok(unicodeGhdl.diagnostics.some((diagnostic) =>
      diagnostic.source === "ghdl"
      && typeof diagnostic.path === "string"
      && sameFsPath(diagnostic.path, paths.vhdlUnicodeFile)));
    assertTransientWorkDirectory(unicodeGhdl.result);
    await vhdlUnicodeConfiguration.update(
      "validation.xvhdl.enabled",
      true,
      vscode.ConfigurationTarget.WorkspaceFolder,
    );

    const largeUri = vscode.Uri.file(paths.svLarge);
    contexts.set(
      svFolder.uri.toString(),
      compilationContext(svFolder, [
        ...paths.svLargeFiles.map((file) => ({
          path: file,
          language: "systemverilog",
        })),
      ], 3),
    );
    const largeDocument = await vscode.workspace.openTextDocument(largeUri);
    await vscode.window.showTextDocument(largeDocument);
    const validationDirectoriesBefore = new Set(
      fs.readdirSync(os.tmpdir())
        .filter((name) => name.startsWith("one-verilog-validation-")),
    );
    const largeRun = controller.validateDocument(largeUri);
    const startedWorkDirectory = await waitFor(() => {
      const current = fs.readdirSync(os.tmpdir())
        .filter((name) => name.startsWith("one-verilog-validation-"))
        .find((name) =>
          !validationDirectoriesBefore.has(name)
          && fs.existsSync(path.join(os.tmpdir(), name, "xvlog.pb")));
      return current ? path.join(os.tmpdir(), current) : undefined;
    }, "xvlog large compile start", 10_000);
    const responsePath = path.join(startedWorkDirectory, "xvlog-files.f");
    assert.equal(fs.existsSync(responsePath), true);
    assert.equal(
      fs.readFileSync(responsePath, "utf8").trimEnd().split(/\r?\n/u).length,
      500,
    );
    controller.stop(largeUri, "xvlog");
    const largeOutcomes = await largeRun;
    const stoppedXvlog = largeOutcomes.find((item) =>
      item.backendId === "xvlog");
    assert.ok(
      stoppedXvlog
      && (stoppedXvlog.state === "cancelled" || stoppedXvlog.state === "stale"),
      JSON.stringify(stoppedXvlog),
    );
    const finalAvailability = controller.availability();
    assert.ok(finalAvailability.some((item) =>
      item.rootKey === svFolder.uri.toString()
      && item.backendId === "verible-syntax"),
    JSON.stringify(finalAvailability));
    assert.ok(finalAvailability.some((item) =>
      item.rootKey === vhdlFolder.uri.toString()
      && item.backendId === "xvhdl"),
    JSON.stringify(finalAvailability));

    fs.writeFileSync(paths.output, JSON.stringify({
      passed: true,
      vscodeVersion: vscode.version,
      extensionPath: extension.extensionPath,
      simultaneousBackends: {
        verilog: ["verible-syntax", "xvlog"],
        vhdl: ["xvhdl", "ghdl"],
      },
      globalBackends: initialAvailability.map((item) => ({
        backendId: item.backendId,
        state: item.state,
      })),
      globalCommands: [
        "validation.runDocument",
        "validation.runAll",
        "validation.stop",
        "validation.availability",
      ],
      saveTrigger: true,
      independentDiagnosticClear: true,
      availabilityReport: {
        visible: true,
        perRootBackendState: true,
        apiStructuredResultPreserved: true,
        closedAndCleaned: true,
      },
      backendToggle: "Per-root backend toggles and independent diagnostic cleanup verified",
      cancellation: stoppedXvlog.state,
      mixedRoots: true,
      vhdl: {
        backends: ["xvhdl", "ghdl"],
        sharedProjectPlan: "native vhdl_ls.toml package-to-rtl libraries",
        libraryOrder: ["pkg", "rtl"],
        independentDiagnosticClear: true,
        independentToggles: ["ghdl", "xvhdl"],
        workingDirectoriesRemoved: true,
        unicodeXvhdl: {
          state: unicodeXvhdl.state,
          libraryOrder: ["pkg", "rtl"],
          workDirectoryRemoved: unicodeXvhdl.result.workDirectoryRemoved,
        },
      },
      ghdl: {
        executable: paths.ghdl,
        version: paths.ghdlVersion,
        versionProbe: paths.ghdlVersionOutput,
        hostOrchestration: "completed",
        unicodeBoundary: {
          testedVersion: paths.ghdlVersion,
          state: unicodeGhdl.state,
          failureCode: unicodeGhdl.result.failure?.code,
          expectedFailureObserved: true,
          countedAsSuccessfulValidation: false,
        },
      },
      sourcePath: paths.svFile,
      toolArtifacts: "work directories removed",
      questa: "not installed; descriptor remains unverified",
    }, null, 2));
  } catch (error) {
    fs.writeFileSync(paths.output, JSON.stringify({
      passed: false,
      vscodeVersion: vscode.version,
      error: String(error),
      stack: error.stack,
      workspaceFolders: vscode.workspace.workspaceFolders?.map((folder) =>
        folder.uri.toString()),
    }, null, 2));
    throw error;
  } finally {
    controller?.dispose();
  }
};
