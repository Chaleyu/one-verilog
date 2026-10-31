const vscode = require("vscode");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const delay = (milliseconds) =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

async function waitFor(probe, label, timeout = 25_000) {
  const deadline = Date.now() + timeout;
  let value;
  while (Date.now() < deadline) {
    value = await probe();
    if (value) return value;
    await delay(100);
  }
  throw new Error(`Timed out: ${label}; last=${JSON.stringify(value)}`);
}

function samePath(left, right) {
  const normalize = (value) => {
    const resolved = path.normalize(path.resolve(value));
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  return normalize(left) === normalize(right);
}

function requireFolder(name) {
  const folder = vscode.workspace.workspaceFolders?.find(
    (candidate) => candidate.name === name,
  );
  assert.ok(folder, `Workspace folder missing: ${name}`);
  return folder;
}

function toWslPath(value) {
  const normalized = value.replace(/\\/g, "/");
  const drive = /^([A-Za-z]):\/(.*)$/u.exec(normalized);
  return drive ? `/mnt/${drive[1].toLowerCase()}/${drive[2]}` : normalized;
}

function executeTaskCommand(workspacePath, task) {
  assert.ok(task, "Simulation task is missing");
  const expandedArgs = task.args.map((argument) =>
    argument.replaceAll("${workspaceFolder}", process.platform === "win32"
      ? toWslPath(workspacePath)
      : workspacePath));
  const result = process.platform === "win32"
    ? spawnSync(
      "wsl.exe",
      ["-e", task.command, ...expandedArgs],
      { encoding: "utf8", timeout: 30_000 },
    )
    : spawnSync(
      task.command,
      expandedArgs,
      { encoding: "utf8", timeout: 30_000 },
    );
  assert.equal(
    result.status,
    0,
    `${task.label} failed: ${result.stderr ?? result.stdout ?? result.error}`,
  );
}

exports.run = async function run() {
  const extensionRoot = process.env.HDL_GENERATION_ROOT;
  const output = process.env.HDL_GENERATION_OUTPUT;
  const rootAPath = process.env.HDL_GENERATION_ROOT_A;
  const rootBPath = process.env.HDL_GENERATION_ROOT_B;
  const checks = [];
  let api;

  try {
    assert.ok(extensionRoot, "HDL_GENERATION_ROOT is required");
    assert.ok(output, "HDL_GENERATION_OUTPUT is required");
    assert.ok(rootAPath && rootBPath, "Generation roots are required");
    await waitFor(
      () => vscode.workspace.workspaceFolders?.length === 2,
      "two workspace roots",
    );

    const manifest = JSON.parse(
      fs.readFileSync(path.join(extensionRoot, "package.json"), "utf8"),
    );
    const extensionId = `${manifest.publisher}.${manifest.name}`;
    const extension = vscode.extensions.getExtension(extensionId);
    assert.ok(extension, `Development extension not found: ${extensionId}`);
    assert.equal(extension.id, "local.one-verilog");
    assert.equal(extension.packageJSON.name, "one-verilog");
    assert.equal(extension.packageJSON.displayName, "one-verilog");
    const activated = await extension.activate();
    api = activated ?? extension.exports;
    assert.ok(api?.generation, "Generation API is not exported");
    checks.push("activation/API");

    const commands = await vscode.commands.getCommands(true);
    for (const command of [
      "hdlToolkit.generateInstantiation",
      "hdlToolkit.copyInstantiation",
      "hdlToolkit.insertInstantiationPreview",
      "hdlToolkit.generateTestbench",
      "hdlToolkit.generateSimulationTask",
      "hdlToolkit.previewConfigurationMigration",
    ]) {
      assert.ok(commands.includes(command), `Command not registered: ${command}`);
    }
    checks.push("manifest commands");

    const rootA = requireFolder("root-a");
    const rootB = requireFolder("root-b");
    await waitFor(() => {
      const reports = api.projects.reports();
      const first = reports.find((report) => report.root === rootA.uri.toString());
      const second = reports.find((report) => report.root === rootB.uri.toString());
      return first?.status === "ready"
        && first.declarations >= 2
        && second?.status === "ready"
        && second.declarations >= 2;
    }, "both per-root static indexes");

    const declarationsA = api.generation.declarations(rootA.uri);
    const declarationsB = api.generation.declarations(rootB.uri);
    assert.ok(declarationsA.some((item) => item.name === "root_a_only"));
    assert.ok(!declarationsA.some((item) => item.name === "root_b_only"));
    assert.ok(declarationsB.some((item) => item.name === "root_b_only"));
    assert.ok(!declarationsB.some((item) => item.name === "root_a_only"));
    assert.ok(
      declarationsA.some((item) => item.name === "same_name")
      && declarationsB.some((item) => item.name === "same_name"),
      "Same-name declarations should remain isolated by root",
    );
    checks.push("per-root declarations");

    await vscode.commands.executeCommand("workbench.action.closeAllEditors");
    const originalWorkspaceFolderPick = vscode.window.showWorkspaceFolderPick;
    const documentsBeforeCancel = vscode.workspace.textDocuments.length;
    try {
      vscode.window.showWorkspaceFolderPick = async () => undefined;
      assert.equal(
        await api.generation.previewInstantiation(),
        undefined,
        "Multi-root generation must not select the first root",
      );
    } finally {
      vscode.window.showWorkspaceFolderPick = originalWorkspaceFolderPick;
    }
    assert.equal(
      vscode.workspace.textDocuments.length,
      documentsBeforeCancel,
      "Cancelling root selection must not open or edit a document",
    );
    checks.push("multi-root cancellation");

    const rootASourcePath = path.join(rootAPath, "alpha.sv");
    const rootBSourcePath = path.join(rootBPath, "beta.sv");
    const rootBSourceDocument = await vscode.workspace.openTextDocument(rootBSourcePath);
    await vscode.window.showTextDocument(rootBSourceDocument);
    const rootBSourceBefore = fs.readFileSync(rootBSourcePath, "utf8");
    const rootBBufferBefore = rootBSourceDocument.getText();
    const rootBPreview = await api.generation.previewInstantiation({
      resource: rootBSourceDocument.uri,
      declarationName: "same_name",
      instantiation: {
        parameterOverrides: { DEPTH: "DEPTH" },
      },
    });
    assert.ok(rootBPreview, "Second-root instantiation was not generated");
    assert.equal(rootBPreview.document.uri.scheme, "untitled");
    assert.equal(rootBPreview.writesSettings, false);
    assert.equal(rootBPreview.startsTask, false);
    assert.match(rootBPreview.document.getText(), /\.DEPTH\(DEPTH\)/);
    assert.match(rootBPreview.document.getText(), /\.value\(value\)/);
    assert.doesNotMatch(rootBPreview.document.getText(), /\.data\(data\)/);
    assert.equal(fs.readFileSync(rootBSourcePath, "utf8"), rootBSourceBefore);
    assert.equal(rootBSourceDocument.getText(), rootBBufferBefore);
    checks.push("second-root untitled preview");

    const rootBDeclaration = declarationsB.find((item) => item.name === "same_name");
    assert.ok(rootBDeclaration, "Second-root declaration ID missing");

    const documentsBeforeCopy = vscode.workspace.textDocuments.length;
    assert.equal(
      await api.generation.copyInstantiation({
        resource: rootBSourceDocument.uri,
        declarationId: rootBDeclaration.id,
      }),
      true,
      "Copy Instantiation failed",
    );
    const copiedInstantiation = await vscode.env.clipboard.readText();
    assert.match(copiedInstantiation, /same_name/);
    assert.match(copiedInstantiation, /\.value\(value\)/);
    assert.equal(
      vscode.workspace.textDocuments.length,
      documentsBeforeCopy,
      "Copy Instantiation must not open an extra preview document",
    );
    checks.push("explicit clipboard-only instantiation copy");

    const insertionPath = path.join(rootBPath, "insertion_target.sv");
    const insertionOriginal = [
      "module insertion_target;",
      "  // insertion point",
      "endmodule",
      "",
    ].join("\n");
    fs.writeFileSync(insertionPath, insertionOriginal);
    const insertionDocument = await vscode.workspace.openTextDocument(insertionPath);
    let insertionEditor = await vscode.window.showTextDocument(
      insertionDocument,
      { preview: false, preserveFocus: false },
    );
    const insertionPoint = new vscode.Position(1, 2);
    const originalSelection = new vscode.Selection(insertionPoint, insertionPoint);
    insertionEditor.selection = originalSelection;

    const insertPreview = await api.generation.previewInstantiation({
      resource: rootBSourceDocument.uri,
      declarationId: rootBDeclaration.id,
    });
    assert.ok(insertPreview, "Reviewed insertion preview was not generated");
    assert.ok(
      vscode.window.visibleTextEditors.some((editor) =>
        editor.document.uri.toString() === insertionDocument.uri.toString()),
      "The captured insertion target should remain visible beside the preview",
    );
    const rootASourceDocument = await vscode.workspace.openTextDocument(rootASourcePath);
    const rootASourceBeforeInsert = rootASourceDocument.getText();
    await vscode.window.showTextDocument(rootASourceDocument);
    assert.equal(
      await api.generation.insertInstantiationPreview(),
      true,
      "Reviewed instantiation was not inserted",
    );
    assert.match(insertionDocument.getText(), /same_name/);
    assert.match(insertionDocument.getText(), /\.value\(value\)/);
    assert.equal(insertionDocument.isDirty, true);
    assert.equal(fs.readFileSync(insertionPath, "utf8"), insertionOriginal);
    assert.equal(rootASourceDocument.getText(), rootASourceBeforeInsert);

    await vscode.window.showTextDocument(insertPreview.document);
    await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
    await vscode.commands.executeCommand("workbench.action.focusFirstEditorGroup");
    insertionEditor = await vscode.window.showTextDocument(insertionDocument);
    await waitFor(
      () => vscode.window.activeTextEditor?.document.uri.toString()
        === insertionDocument.uri.toString(),
      "insertion target focus before undo",
    );
    await delay(100);
    await vscode.commands.executeCommand("undo");
    await waitFor(
      () => insertionDocument.getText() === insertionOriginal,
      "single-step insertion undo",
    );
    assert.equal(fs.readFileSync(insertionPath, "utf8"), insertionOriginal);
    checks.push("captured target insert, active-editor isolation, and single undo");

    insertionEditor = await vscode.window.showTextDocument(insertionDocument);
    insertionEditor.selection = originalSelection;
    const changedSelectionPreview = await api.generation.previewInstantiation({
      resource: rootBSourceDocument.uri,
      declarationId: rootBDeclaration.id,
    });
    assert.ok(changedSelectionPreview);
    insertionEditor.selection = new vscode.Selection(
      new vscode.Position(0, 0),
      new vscode.Position(0, 0),
    );
    const beforeSelectionRejection = insertionDocument.getText();
    assert.equal(await api.generation.insertInstantiationPreview(), false);
    assert.equal(insertionDocument.getText(), beforeSelectionRejection);
    await vscode.window.showTextDocument(changedSelectionPreview.document);
    await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
    checks.push("changed target selection rejects insertion");

    insertionEditor.selection = originalSelection;
    insertionEditor = await vscode.window.showTextDocument(insertionDocument);
    insertionEditor.selection = originalSelection;
    const changedTargetPreview = await api.generation.previewInstantiation({
      resource: rootBSourceDocument.uri,
      declarationId: rootBDeclaration.id,
    });
    assert.ok(changedTargetPreview);
    insertionEditor = await vscode.window.showTextDocument(insertionDocument);
    assert.equal(
      await insertionEditor.edit((builder) => {
        builder.insert(new vscode.Position(0, 0), "// target changed after preview\n");
      }),
      true,
    );
    const beforeTargetVersionRejection = insertionDocument.getText();
    assert.equal(await api.generation.insertInstantiationPreview(), false);
    assert.equal(insertionDocument.getText(), beforeTargetVersionRejection);
    await vscode.commands.executeCommand("undo");
    await waitFor(
      () => insertionDocument.getText() === insertionOriginal,
      "target edit undo after rejected insert",
    );
    await vscode.window.showTextDocument(changedTargetPreview.document);
    await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
    checks.push("changed target document rejects insertion");

    insertionEditor = await vscode.window.showTextDocument(insertionDocument);
    insertionEditor.selection = originalSelection;
    const changedSourcePreview = await api.generation.previewInstantiation({
      resource: rootBSourceDocument.uri,
      declarationId: rootBDeclaration.id,
    });
    assert.ok(changedSourcePreview);
    await vscode.window.showTextDocument(rootBSourceDocument);
    assert.equal(
      await vscode.window.activeTextEditor.edit((builder) => {
        builder.insert(new vscode.Position(0, 0), "// source changed after preview\n");
      }),
      true,
    );
    const beforeSourceRejection = insertionDocument.getText();
    assert.equal(await api.generation.insertInstantiationPreview(), false);
    assert.equal(insertionDocument.getText(), beforeSourceRejection);
    await vscode.window.activeTextEditor.edit((builder) => {
      builder.replace(
        new vscode.Range(
          rootBSourceDocument.positionAt(0),
          rootBSourceDocument.positionAt(rootBSourceDocument.getText().length),
        ),
        rootBSourceBefore,
      );
    });
    assert.equal(await rootBSourceDocument.save(), true);
    assert.equal(fs.readFileSync(rootBSourcePath, "utf8"), rootBSourceBefore);
    await vscode.window.showTextDocument(changedSourcePreview.document);
    await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
    checks.push("changed declaration source rejects insertion");

    const executeGenerationCommand = async (command) => {
      await vscode.window.showTextDocument(rootBSourceDocument);
      const originalQuickPick = vscode.window.showQuickPick;
      try {
        vscode.window.showQuickPick = async (items) => items.find(
          (item) => item?.declaration?.id === rootBDeclaration.id,
        );
        return await vscode.commands.executeCommand(command);
      } finally {
        vscode.window.showQuickPick = originalQuickPick;
      }
    };
    const commandInstantiation = await executeGenerationCommand(
      "hdlToolkit.generateInstantiation",
    );
    const commandTestbench = await executeGenerationCommand(
      "hdlToolkit.generateTestbench",
    );
    const commandSimulationTask = await executeGenerationCommand(
      "hdlToolkit.generateSimulationTask",
    );
    assert.ok(commandInstantiation?.document.getText()?.length > 0);
    assert.match(commandTestbench?.document.getText(), /same_name_tb/);
    assert.ok(JSON.parse(commandSimulationTask?.document.getText()).tasks.length > 0);
    checks.push("command handlers");

    const rootAPreview = await api.generation.previewInstantiation({
      resource: vscode.Uri.file(rootASourcePath),
      declarationName: "same_name",
      instantiation: {
        parameterOverrides: { WIDTH: "WIDTH" },
      },
    });
    assert.ok(rootAPreview, "First-root instantiation was not generated");
    assert.match(rootAPreview.document.getText(), /\.WIDTH\(WIDTH\)/);
    assert.match(rootAPreview.document.getText(), /\.data\(data\)/);
    assert.doesNotMatch(rootAPreview.document.getText(), /\.value\(value\)/);
    checks.push("same-name root isolation");

    const testbench = await api.generation.previewTestbench({
      resource: rootBSourceDocument.uri,
      declarationName: "same_name",
    });
    assert.ok(testbench, "Testbench preview was not generated");
    assert.equal(testbench.document.uri.scheme, "untitled");
    assert.match(testbench.document.getText(), /module same_name_tb;/);
    assert.match(testbench.document.getText(), /TODO: Add stimulus/);
    assert.doesNotMatch(testbench.document.getText(), /\balways\b|\binitial\b/);
    checks.push("editable testbench skeleton");

    const taskPreview = await api.generation.previewSimulationTask({
      resource: rootBSourceDocument.uri,
      declarationName: "same_name",
    });
    assert.ok(taskPreview, "Simulation task preview was not generated");
    const taskDocument = JSON.parse(taskPreview.document.getText());
    assert.equal(taskDocument.version, "2.0.0");
    assert.ok(taskDocument.tasks.length > 0);
    assert.ok(
      taskDocument.tasks.every((task) => task.runOptions === undefined),
      "Generated tasks must not request automatic execution",
    );
    const compileTask = taskDocument.tasks.find(
      (task) => task.label === "Compile same_name",
    );
    const runTask = taskDocument.tasks.find(
      (task) => task.label === "Simulate same_name",
    );
    assert.ok(compileTask, "Icarus compile task is missing");
    assert.ok(runTask, "Icarus run task is missing");
    assert.ok(compileTask.args.includes("-I${workspaceFolder}/include"));
    assert.ok(compileTask.args.includes("-DFILELIST_FROM_FILELIST=1"));
    const compileSources = compileTask.args.filter(
      (argument) => /\.(?:v|sv)$/u.test(argument),
    );
    assert.deepEqual(
      compileSources.map((source) => path.posix.basename(source)),
      ["filelist_dependency.sv", "legacy_helper.v", "beta.sv"],
      "The task must preserve Verilog-family order and omit VHDL from Icarus",
    );
    assert.equal(
      compileTask.args[compileTask.args.indexOf("-o") + 1],
      "${workspaceFolder}/simulation-same_name.vvp",
    );
    assert.equal(fs.existsSync(path.join(rootBPath, ".vscode", "tasks.json")), false);
    await delay(300);
    assert.equal(
      fs.existsSync(path.join(rootBPath, "simulation-same_name.vvp")),
      false,
      "Generating a task template must not start a simulation",
    );
    executeTaskCommand(rootBPath, compileTask);
    assert.equal(
      fs.existsSync(path.join(rootBPath, "simulation-same_name.vvp")),
      true,
      "Explicit test execution should compile the generated Icarus argv",
    );
    executeTaskCommand(rootBPath, runTask);
    checks.push(
      "mixed-root native filelist task filtered, ordered, and explicitly executed",
    );

    await vscode.window.showTextDocument(rootBSourceDocument);
    const dirtyDocument = vscode.window.activeTextEditor.document;
    const dirtyEdit = await vscode.window.activeTextEditor.edit((builder) => {
      builder.insert(new vscode.Position(0, 0), "// unsaved index source\n");
    });
    assert.equal(dirtyEdit, true);
    assert.equal(dirtyDocument.isDirty, true);
    assert.equal(fs.readFileSync(rootBSourcePath, "utf8"), rootBSourceBefore);
    const previewFromDirty = await api.generation.previewInstantiation({
      resource: dirtyDocument.uri,
      declarationName: "same_name",
    });
    assert.equal(previewFromDirty, undefined);
    assert.equal(dirtyDocument.isDirty, true, "Generation must not save the source");
    assert.equal(fs.readFileSync(rootBSourcePath, "utf8"), rootBSourceBefore);
    await vscode.window.activeTextEditor.edit((builder) => {
      const full = new vscode.Range(
        dirtyDocument.positionAt(0),
        dirtyDocument.positionAt(dirtyDocument.getText().length),
      );
      builder.replace(full, rootBSourceBefore);
    });
    assert.equal(await dirtyDocument.save(), true);
    assert.equal(fs.readFileSync(rootBSourcePath, "utf8"), rootBSourceBefore);
    const previewAfterExplicitSave = await api.generation.previewInstantiation({
      resource: dirtyDocument.uri,
      declarationName: "same_name",
    });
    assert.ok(previewAfterExplicitSave, "Saved source should be usable again");
    checks.push("dirty source rejected then explicit save");

    const newGeneratedPath = path.join(rootBPath, "generated_leaf.sv");
    assert.equal(fs.existsSync(newGeneratedPath), false);
    await vscode.window.showTextDocument(previewAfterExplicitSave.document);
    assert.equal(
      await vscode.window.activeTextEditor.edit((builder) => {
        builder.insert(
          previewAfterExplicitSave.document.positionAt(
            previewAfterExplicitSave.document.getText().length,
          ),
          "// reviewed in the untitled preview\n",
        );
      }),
      true,
    );
    const reviewedPreviewContent = previewAfterExplicitSave.document.getText();
    assert.equal(
      await api.generation.savePreview(
        previewAfterExplicitSave,
        vscode.Uri.file(newGeneratedPath),
      ),
      true,
    );
    assert.equal(
      fs.readFileSync(newGeneratedPath, "utf8"),
      reviewedPreviewContent,
    );
    checks.push("editable explicit exclusive create");

    const existingPath = path.join(rootBPath, "existing.sv");
    const existingContent = "module existing_untouched; endmodule\n";
    fs.writeFileSync(existingPath, existingContent);
    assert.equal(
      await api.generation.savePreview(
        previewAfterExplicitSave,
        vscode.Uri.file(existingPath),
      ),
      false,
    );
    assert.equal(fs.readFileSync(existingPath, "utf8"), existingContent);
    checks.push("existing file unchanged");

    const originalSaveDialog = vscode.window.showSaveDialog;
    try {
      vscode.window.showSaveDialog = async () => undefined;
      assert.equal(await api.generation.savePreview(previewAfterExplicitSave), false);
    } finally {
      vscode.window.showSaveDialog = originalSaveDialog;
    }
    checks.push("save cancellation");

    const oldArguments = ["--old-verible-option"];
    const oldVhdlPath = path.join(rootBPath, "tools", "vhdl_ls.exe");
    const sourceBefore = JSON.stringify([
      vscode.workspace.getConfiguration().inspect("verible.path"),
      vscode.workspace.getConfiguration().inspect("verible.arguments"),
      vscode.workspace.getConfiguration().inspect(
        "verilog.languageServer.rustHdl.path",
      ),
    ]);
    const newBefore = JSON.stringify([
      vscode.workspace.getConfiguration().inspect("hdlToolkit.verible.path"),
      vscode.workspace.getConfiguration().inspect("hdlToolkit.verible.serverArgs"),
      vscode.workspace.getConfiguration().inspect("hdlToolkit.vhdlLs.path"),
    ]);

    const migration = await vscode.commands.executeCommand(
      "hdlToolkit.previewConfigurationMigration",
    );
    assert.ok(migration, "Migration preview was not generated");
    assert.equal(migration.document.uri.scheme, "untitled");
    assert.equal(migration.writesSettings, false);
    const migrationJson = JSON.parse(migration.document.getText());
    assert.equal(migrationJson.writesFiles, false);
    assert.equal(
      migrationJson.proposedSettings["hdlToolkit.verible.serverArgs"][0],
      oldArguments[0],
    );
    assert.equal(
      migrationJson.proposedSettings["hdlToolkit.vhdlLs.path"],
      oldVhdlPath,
    );
    assert.ok(
      migrationJson.upstreamEvidence.some((line) =>
        line.includes("better-systemverilog")),
    );
    assert.ok(
      migrationJson.upstreamEvidence.some((line) =>
        line.includes("rust_hdl")),
    );
    assert.equal(
      JSON.stringify([
        vscode.workspace.getConfiguration().inspect("verible.path"),
        vscode.workspace.getConfiguration().inspect("verible.arguments"),
        vscode.workspace.getConfiguration().inspect(
          "verilog.languageServer.rustHdl.path",
        ),
      ]),
      sourceBefore,
      "Migration preview must not change source settings",
    );
    assert.equal(
      JSON.stringify([
        vscode.workspace.getConfiguration().inspect("hdlToolkit.verible.path"),
        vscode.workspace.getConfiguration().inspect("hdlToolkit.verible.serverArgs"),
        vscode.workspace.getConfiguration().inspect("hdlToolkit.vhdlLs.path"),
      ]),
      newBefore,
      "Migration preview must not write target settings",
    );
    checks.push("migration preview settings unchanged");

    fs.writeFileSync(output, JSON.stringify({
      passed: true,
      vscodeVersion: vscode.version,
      extensionPath: extension.extensionPath,
      checks,
    }, null, 2));
  } catch (error) {
    fs.writeFileSync(output, JSON.stringify({
      passed: false,
      vscodeVersion: vscode.version,
      error: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : undefined,
      checks,
      workspaceFolders: vscode.workspace.workspaceFolders?.map(
        (folder) => folder.uri.toString(),
      ),
      projects: api?.projects?.reports?.(),
      compilationContexts: (vscode.workspace.workspaceFolders ?? []).map(
        (folder) => api?.projects?.compilationContext?.(folder.uri),
      ),
    }, null, 2));
    throw error;
  }
};
