const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const vscode = require("vscode");

const delay = (milliseconds) =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

async function waitFor(probe, label, timeout = 30_000) {
  const deadline = Date.now() + timeout;
  let value;
  while (Date.now() < deadline) {
    value = await probe();
    if (value) return value;
    await delay(100);
  }
  throw new Error(`Timed out waiting for ${label}: ${JSON.stringify(value)}`);
}

function requiredEnvironment(name) {
  const value = process.env[name];
  assert.ok(value, `Missing environment variable ${name}`);
  return path.resolve(value);
}

function nativeVersion(executable, cwd) {
  const result = spawnSync(executable, ["--version"], {
    cwd,
    encoding: "utf8",
    shell: false,
    windowsHide: true,
  });
  assert.equal(
    result.status,
    0,
    `Native version failed: ${result.stdout}\n${result.stderr}`,
  );
  return `${result.stdout}\n${result.stderr}`;
}

exports.run = async function run() {
  const extensionRoot = requiredEnvironment("HDL_TOOLS_EXTENSION_ROOT");
  const repoRoot = requiredEnvironment("HDL_TOOLS_REPO_ROOT");
  const expectedExtensionRoot =
    process.env.HDL_TOOLS_EXPECTED_EXTENSION_ROOT;
  const testMode = expectedExtensionRoot
    ? "installed-vsix"
    : "repository-development";
  const storageRoot = requiredEnvironment("HDL_TOOLS_STORAGE");
  const currentArchive = requiredEnvironment("HDL_TOOLS_CURRENT_ARCHIVE");
  const previousArchive = requiredEnvironment("HDL_TOOLS_PREVIOUS_ARCHIVE");
  const veribleArchive = requiredEnvironment("HDL_TOOLS_VERIBLE_ARCHIVE");
  const outputPath = requiredEnvironment("HDL_TOOLS_OUTPUT");
  const {
    activateExtensionFromRoot,
  } = require(path.join(
    repoRoot,
    "test",
    "host",
    "assert-extension-root.cjs",
  ));
  const { ToolInstallationController, TOOL_INSTALLATION_COMMAND_IDS } = require(
    path.join(extensionRoot, "dist/features/ToolInstallationController.js"),
  );
  const output = vscode.window.createOutputChannel("One Verilog tools host test");
  const controller = new ToolInstallationController({
    extensionUri: vscode.Uri.file(extensionRoot),
    globalStorageUri: vscode.Uri.file(storageRoot),
  }, {
    outputChannel: output,
    fetch: async () => {
      throw new Error("host test must not download implicitly");
    },
  });
  const checks = [];
  try {
    assert.equal(
      path.resolve(controller.cacheRoot).toLowerCase(),
      path.resolve(storageRoot, "tools").toLowerCase(),
    );
    const previews = await controller.preview();
    const vhdlPreview = previews.find((item) => item.descriptor.id === "vhdl-ls");
    assert.ok(vhdlPreview);
    assert.equal(vhdlPreview.descriptor.version, "v0.88.0");
    assert.equal(vhdlPreview.platformKey, "win32-x64");
    assert.match(vhdlPreview.asset.url, /^https:\/\/github\.com\/VHDL-LS\/rust_hdl/u);
    assert.match(vhdlPreview.asset.sha256, /^[a-f0-9]{64}$/u);
    checks.push("local manifest preview with version, source, platform, SHA");

    const previousInstall = await controller.installTools({
      selections: [{
        toolId: "vhdl-ls",
        version: "v0.87.0",
        archivePath: previousArchive,
      }],
      interactive: false,
    });
    assert.equal(previousInstall.cancelled, false);
    assert.equal(previousInstall.outcomes[0].success, true);
    assert.equal(previousInstall.outcomes[0].installed.version, "v0.87.0");
    assert.match(
      nativeVersion(
        previousInstall.outcomes[0].installed.executables[0].path,
        storageRoot,
      ),
      /vhdl_ls 0\.87\.0/u,
    );
    checks.push("real v0.87 installation in VS Code extension host");

    let cancelAtActivation = true;
    const eventSubscription = controller.onDidChange((event) => {
      if (
        cancelAtActivation
        && event.operation === "install"
        && event.phase === "progress"
        && event.progress?.phase === "activating"
      ) {
        cancelAtActivation = false;
        assert.equal(controller.cancelActiveOperation(), true);
      }
    });
    const cancelled = await controller.installTools({
      selections: [{
        toolId: "vhdl-ls",
        version: "v0.88.0",
        archivePath: currentArchive,
      }],
      interactive: false,
    });
    eventSubscription.dispose();
    assert.equal(cancelled.cancelled, true);
    assert.equal(cancelled.outcomes[0].cancelled, true);
    const afterCancel = await controller.status("vhdl-ls");
    assert.equal(afterCancel.active.version, "v0.87.0");
    assert.equal(afterCancel.verified, true);
    checks.push("activating cancellation preserves active version");

    const failed = await controller.installTools({
      selections: [{
        toolId: "vhdl-ls",
        version: "v0.88.0",
        archivePath: path.join(storageRoot, "missing.zip"),
      }],
      interactive: false,
    });
    assert.equal(failed.outcomes[0].success, false);
    assert.equal((await controller.status("vhdl-ls")).active.version, "v0.87.0");
    checks.push("failed install preserves previous active version");

    const currentInstall = await controller.installTools({
      selections: [{
        toolId: "vhdl-ls",
        version: "v0.88.0",
        archivePath: currentArchive,
      }],
      interactive: false,
    });
    assert.equal(currentInstall.outcomes[0].success, true);
    assert.equal(currentInstall.outcomes[0].installed.version, "v0.88.0");
    assert.match(
      nativeVersion(
        currentInstall.outcomes[0].installed.executables[0].path,
        storageRoot,
      ),
      /vhdl_ls 0\.88\.0/u,
    );
    checks.push("real v0.88 installation in VS Code extension host");

    const rollback = await controller.rollback("vhdl-ls");
    assert.equal(rollback.rolledBack, true);
    assert.equal(rollback.installed.version, "v0.87.0");
    const status = await controller.status("vhdl-ls");
    const verification = await controller.verify("vhdl-ls");
    assert.equal(status.verified, true);
    assert.equal(verification.verified, true);
    assert.equal(status.active.version, "v0.87.0");
    checks.push("real rollback and status/verification contract");

    const resolved = await controller.resolveTool(
      "vhdl-ls",
      "vhdl_ls",
      { environment: { PATH: "" } },
    );
    assert.equal(resolved.source, "cache");
    assert.match(resolved.executable, /v0\.87\.0/u);
    assert.match(
      nativeVersion(resolved.executable, storageRoot),
      /vhdl_ls 0\.87\.0/u,
    );
    const invalidExplicit = await controller.resolveTool(
      "vhdl-ls",
      "vhdl_ls",
      {
        explicitDirectory: path.join(storageRoot, "missing-explicit"),
        environment: { PATH: "" },
      },
    );
    assert.equal(invalidExplicit.executable, undefined);
    assert.equal(invalidExplicit.source, undefined);
    assert.match(invalidExplicit.diagnostic, /not a readable directory/u);
    const explicitDirectory = path.join(storageRoot, "explicit-tools");
    fs.mkdirSync(explicitDirectory, { recursive: true });
    const explicitExecutable = path.join(explicitDirectory, "vhdl_ls.exe");
    fs.copyFileSync(resolved.executable, explicitExecutable);
    const explicit = await controller.resolveTool(
      "vhdl-ls",
      "vhdl_ls",
      {
        explicitDirectory,
        environment: { PATH: "" },
      },
    );
    assert.equal(explicit.source, "explicit");
    assert.equal(explicit.executable, explicitExecutable);
    checks.push("explicit path > verified cache and invalid explicit path does not fall back");

    let offlineFetchCalls = 0;
    const offline = new ToolInstallationController({
      extensionUri: vscode.Uri.file(extensionRoot),
      globalStorageUri: vscode.Uri.file(storageRoot),
    }, {
      outputChannel: output,
      fetch: async () => {
        offlineFetchCalls += 1;
        throw new Error("offline");
      },
    });
    try {
      const offlineInstall = await offline.installTools({
        selections: [{
          toolId: "vhdl-ls",
          version: "v0.87.0",
        }],
        offline: true,
        interactive: false,
      });
      assert.equal(offlineInstall.outcomes[0].success, true);
      assert.equal(offlineInstall.outcomes[0].changed, false);
      const offlineResolved = await offline.resolveTool(
        "vhdl-ls",
        "vhdl_ls",
        { environment: { PATH: "" } },
      );
      assert.equal(offlineResolved.source, "cache");
      assert.equal(offlineFetchCalls, 0);
    } finally {
      offline.dispose();
    }
    checks.push("offline verified cache installation and resolver");

    controller.registerCommands();
    const registered = await vscode.commands.getCommands(true);
    for (const commandId of Object.values(TOOL_INSTALLATION_COMMAND_IDS)) {
      assert.ok(registered.includes(commandId), commandId);
    }
    assert.equal(
      await vscode.commands.executeCommand(
        TOOL_INSTALLATION_COMMAND_IDS.cancel,
      ),
      false,
    );
    checks.push("all command IDs registered; idle cancel is explicit");

    controller.dispose();
    output.dispose();
    const manifest = JSON.parse(
      fs.readFileSync(path.join(extensionRoot, "package.json"), "utf8"),
    );
    const extension = vscode.extensions.getExtension(
      `${manifest.publisher}.${manifest.name}`,
    );
    assert.ok(extension, "Extension was not loaded");
    const activated = expectedExtensionRoot
      ? await activateExtensionFromRoot({
        extensionId: `${manifest.publisher}.${manifest.name}`,
        extensionRoot: expectedExtensionRoot,
      })
      : { extension, api: await extension.activate() };
    const api = activated.api;
    assert.equal(extension.packageJSON.version, manifest.version);
    assert.ok(api?.tools, "Tool installation API is missing");
    const globalInstall = await api.tools.installTools({
      selections: [
        {
          toolId: "verible",
          archivePath: veribleArchive,
        },
        {
          toolId: "vhdl-ls",
          version: "v0.88.0",
          archivePath: currentArchive,
        },
      ],
      interactive: false,
    });
    assert.equal(globalInstall.cancelled, false);
    assert.equal(globalInstall.outcomes.every((item) => item.success), true);
    const globalVerible = await api.tools.resolveTool(
      "verible",
      "verible-verilog-format",
      { environment: { PATH: "" } },
    );
    assert.equal(globalVerible.source, "cache");
    assert.match(globalVerible.executable, /verible-verilog-format\.exe$/iu);
    const globalVhdl = await api.tools.resolveTool(
      "vhdl-ls",
      "vhdl_ls",
      { environment: { PATH: "" } },
    );
    assert.equal(globalVhdl.source, "cache");
    assert.match(globalVhdl.executable, /vhdl_ls\.exe$/iu);
    checks.push("global extension API installs and resolves verified caches");

    const folder = vscode.workspace.workspaceFolders?.[0];
    assert.ok(folder);
    const svPath = path.join(folder.uri.fsPath, "cache_format.sv");
    fs.writeFileSync(svPath, [
      "module cache_format;",
      "logic value;",
      "assign value=1'b1;",
      "endmodule",
      "",
    ].join("\n"));
    const svUri = vscode.Uri.file(svPath);
    const svDocument = await vscode.workspace.openTextDocument(svUri);
    await vscode.window.showTextDocument(svDocument);
    const formatEdits = await api.formatDocument(
      svDocument,
      { tabSize: 2, insertSpaces: true },
    );
    assert.ok(formatEdits.length > 0, "Formatter did not use the verified cache");
    checks.push("FormatCoordinator resolves the verified cache");

    const project = await waitFor(() => {
      const report = api.projects.reports().find((item) =>
        item.root === folder.uri.toString());
      return report?.status === "ready" && report.declarations > 0
        ? report
        : undefined;
    }, "cached Verible project index");
    assert.ok(project.sources > 0);
    checks.push("Project indexing resolves the verified cache");

    const vhdlPath = path.join(folder.uri.fsPath, "cache_language.vhd");
    fs.writeFileSync(vhdlPath, [
      "entity cache_language is",
      "end entity;",
      "architecture rtl of cache_language is",
      "begin",
      "end architecture;",
      "",
    ].join("\n"));
    const vhdlDocument = await vscode.workspace.openTextDocument(
      vscode.Uri.file(vhdlPath),
    );
    await vscode.window.showTextDocument(vhdlDocument);
    await api.languageServices.ensureDocument(vhdlDocument);
    assert.equal(vhdlDocument.languageId, "vhdl");
    assert.ok(!api.languageServices.reports().some(item => item.family === "vhdl"),
      "Installing VHDL-LS must not start a VHDL language service");
    await api.languageServices.ensureDocument(svDocument);
    const veribleService = await waitFor(() => api.languageServices.reports().find(item =>
      item.root === folder.uri.toString()
      && item.family === "verible"
      && item.state === "running"), "cached Verible language service");
    assert.equal(veribleService.source, "cache");
    checks.push("Verible LS uses the verified cache and VHDL stays on static navigation");

    const doctor = await vscode.commands.executeCommand("OneVerilog.doctor");
    assert.equal(doctor.verible.source, "cache");
    assert.equal(
      doctor.languageServices.services.some((item) =>
        item.family === "verible"
        && item.state === "running"
        && item.source === "cache"),
      true,
    );
    assert.equal(
      doctor.tools.some((item) =>
        item.descriptor.id === "verible" && item.verified === true),
      true,
    );
    checks.push("Doctor reports cache-backed format, LSP, and tool status");

    assert.ok(
      controller.cacheRoot.toLowerCase().startsWith(storageRoot.toLowerCase()),
    );
    const globalApiStart = checks.indexOf(
      "global extension API installs and resolves verified caches",
    );
    assert.notEqual(globalApiStart, -1);
    fs.writeFileSync(outputPath, JSON.stringify({
      passed: true,
      testMode,
      vscodeVersion: vscode.version,
      extensionPath: extension.extensionPath,
      extensionVersion: extension.packageJSON.version,
      checks,
      cacheRoot: controller.cacheRoot,
      activeVersion: status.active.version,
      resolvedExecutable: resolved.executable,
      fixtureSources: {
        repoRoot,
        currentArchive,
        previousArchive,
        veribleArchive,
      },
      coverage: {
        mode: testMode,
        executedChecks: checks,
        installedRootClassChecks:
          testMode === "installed-vsix"
            ? checks.slice(0, globalApiStart)
            : [],
        repositoryClassChecks:
          testMode === "repository-development"
            ? checks.slice(0, globalApiStart)
            : [],
        actualExtensionApiChecks: checks.slice(globalApiStart),
        interactiveUiStubs: [],
        skippedChecks: [],
        classProbeRoot: extensionRoot,
        note:
          "All tools-host checks execute in development and installed modes without cross-extension UI stubs.",
      },
    }, null, 2));
  } catch (error) {
    fs.writeFileSync(outputPath, JSON.stringify({
      passed: false,
      testMode,
      extensionRoot,
      repoRoot,
      error: error.stack ?? String(error),
      checks,
    }, null, 2));
    throw error;
  } finally {
    controller.dispose();
    output.dispose();
  }
};
