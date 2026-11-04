const { execFile } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { promisify } = require("node:util");
const vscode = require("vscode");

const execFileAsync = promisify(execFile);
const REQUEST_FILE = "wsl-host-request.json";

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function testHookMilliseconds(request, name) {
  const value = request.testHooks?.[name];
  if (value === undefined) return 0;
  if (
    typeof value !== "number"
    || !Number.isSafeInteger(value)
    || value < 0
    || value > 120_000
  ) {
    throw new Error(`${name} must be an integer from 0 to 120000.`);
  }
  return value;
}

function writeJsonAtomic(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temporary = `${filePath}.${String(process.pid)}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  fs.renameSync(temporary, filePath);
}

function findRequest() {
  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    const candidate = path.join(folder.uri.fsPath, REQUEST_FILE);
    if (fs.existsSync(candidate)) {
      return {
        folder,
        path: candidate,
        value: JSON.parse(fs.readFileSync(candidate, "utf8")),
      };
    }
  }
  return undefined;
}

async function waitFor(predicate, description, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await delay(150);
  }
  throw new Error(`Timed out waiting for ${description}.`);
}

function linuxPath(value, label) {
  if (
    typeof value !== "string"
    || !value.startsWith("/")
    || /^[A-Za-z]:[\\/]/.test(value)
  ) {
    throw new Error(`${label} is not a Linux path: ${String(value)}`);
  }
  return value;
}

function definitionUris(result) {
  if (!Array.isArray(result)) return [];
  return result
    .filter((entry) => entry !== null && typeof entry === "object")
    .map((entry) => entry.targetUri ?? entry.uri)
    .filter((uri) => uri instanceof vscode.Uri);
}

function definitionResponseEvidence(result) {
  if (!Array.isArray(result)) return [];
  return result
    .filter((entry) => entry !== null && typeof entry === "object")
    .map((entry) => {
      const uri = entry.targetUri ?? entry.uri;
      const range = entry.targetSelectionRange
        ?? entry.targetRange
        ?? entry.range;
      return {
        uri: uri instanceof vscode.Uri ? uri.toString() : null,
        fsPath: uri instanceof vscode.Uri ? uri.fsPath : null,
        range: range === undefined
          ? null
          : {
              start: {
                line: range.start.line,
                character: range.start.character,
              },
              end: {
                line: range.end.line,
                character: range.end.character,
              },
            },
      };
    });
}

function reportPlain(report) {
  return {
    root: report.root,
    family: report.family,
    state: report.state,
    executable: report.executable,
    source: report.source,
    standardLibraries: report.standardLibraries,
    pid: report.pid,
    restarts: report.restarts,
    generation: report.generation,
    diagnostic: report.diagnostic,
    serverInfo: report.serverInfo,
    registeredFormattingFeatures: report.registeredFormattingFeatures,
  };
}

function textEditEvidence(edit) {
  return {
    start: {
      line: edit.range.start.line,
      character: edit.range.start.character,
    },
    end: {
      line: edit.range.end.line,
      character: edit.range.end.character,
    },
    newTextLength: edit.newText.length,
  };
}

function relativeSourcePaths(root, sources) {
  return sources.map((source) =>
    path.relative(root, source.path).replaceAll(path.sep, "/"));
}

function validationHostDocument(document, folder) {
  return {
    uri: document.uri.toString(),
    fsPath: document.uri.fsPath,
    rootKey: folder.uri.toString(),
    languageId: document.languageId,
    version: document.version,
    isDirty: document.isDirty,
  };
}

async function runAcceptance(requestFile) {
  const request = requestFile.value;
  const checks = [];
  const evidence = {
    requestPath: requestFile.path,
    startedAt: new Date().toISOString(),
  };
  const check = (id, condition, detail) => {
    const passed = condition === true;
    checks.push({ id, passed, detail });
    if (!passed) {
      throw new Error(
        `${id}: ${typeof detail === "string" ? detail : "check failed"}`,
      );
    }
  };

  try {
    check(
      "protocol.version",
      request.protocolVersion === 1,
      "Unsupported request protocol.",
    );
    const beforeResultDelayMs = testHookMilliseconds(
      request,
      "beforeResultDelayMs",
    );
    if (beforeResultDelayMs > 0) {
      await delay(beforeResultDelayMs);
    }
    if (typeof request.testHooks?.forceFailureMessage === "string") {
      throw new Error(request.testHooks.forceFailureMessage);
    }
    check("remote.platform", process.platform === "linux", process.platform);
    check(
      "remote.expectedMode",
      (request.expected.expectedRemoteName === "wsl"
        && request.expected.extensionLoadMode === "isolatedExtensionsDir")
        || (request.expected.expectedRemoteName === "ssh-remote"
          && request.expected.extensionLoadMode === "ownedRemoteExtensions"),
      JSON.stringify({
        remoteName: request.expected.expectedRemoteName,
        extensionLoadMode: request.expected.extensionLoadMode,
      }),
    );
    check(
      "remote.remoteName",
      vscode.env.remoteName === request.expected.expectedRemoteName,
      String(vscode.env.remoteName),
    );
    if (request.expected.workspaceTrusted !== undefined) {
      check(
        "remote.workspaceTrusted",
        vscode.workspace.isTrusted === request.expected.workspaceTrusted,
        vscode.workspace.isTrusted === request.expected.workspaceTrusted
          ? String(vscode.workspace.isTrusted)
          : `Workspace trust does not match the required ${String(request.expected.workspaceTrusted)} state. Trust must be handled manually; this runner does not grant it.`,
      );
    }
    check(
      "remote.vscodeVersion",
      vscode.version === request.expected.serverVersion,
      `${vscode.version} != ${request.expected.serverVersion}`,
    );
    const executionPath = fs.realpathSync(process.execPath);
    check(
      "remote.executionPath",
      executionPath === request.expected.serverNode
        || process.execPath === request.expected.serverNode,
      `${process.execPath} -> ${executionPath}; expected ${request.expected.serverNode}`,
    );
    linuxPath(executionPath, "Extension-host Node");
    check(
      "remote.home",
      process.env.HOME === request.expected.remoteHome,
      `${String(process.env.HOME)} != ${String(request.expected.remoteHome)}`,
    );
    linuxPath(
      /** @type {string} */ (process.env.HOME),
      "Remote extension-host HOME",
    );

    const product = vscode.extensions.getExtension(request.expected.productId);
    check(
      "extension.present",
      product !== undefined,
      "Product extension is unavailable.",
    );
    const productKinds = product.packageJSON.extensionKind;
    check(
      "extension.workspaceKind",
      Array.isArray(productKinds) && productKinds.includes("workspace"),
      JSON.stringify(productKinds),
    );
    check(
      "extension.workspaceKindApi",
      product.extensionKind === vscode.ExtensionKind.Workspace,
      String(product.extensionKind),
    );
    check("extension.id", product.id === request.expected.productId, product.id);
    check(
      "extension.version",
      product.packageJSON.version === request.expected.productVersion,
      String(product.packageJSON.version),
    );
    check(
      "extension.path",
      path.resolve(product.extensionPath)
        === path.resolve(request.expected.productExtensionPath),
      `${product.extensionPath} != ${request.expected.productExtensionPath}`,
    );
    check(
      "extension.loadMode",
      request.expected.extensionLoadMode === "isolatedExtensionsDir"
        || request.expected.extensionLoadMode === "ownedRemoteExtensions",
      product.extensionPath,
    );
    const extensionRootReal = fs.realpathSync(request.expected.extensionRoot);
    const productExtensionPathReal = fs.realpathSync(product.extensionPath);
    const productExtensionUriReal = fs.realpathSync(
      product.extensionUri.fsPath,
    );
    const harnessExtensionPathReal = fs.realpathSync(
      vscode.extensions.getExtension(request.expected.harnessId)
        ?.extensionPath
        ?? request.expected.harnessExtensionPath,
    );
    const harnessExtensionUriReal = fs.realpathSync(
      vscode.extensions.getExtension(request.expected.harnessId)
        ?.extensionUri.fsPath
        ?? request.expected.harnessExtensionPath,
    );
    check(
      "extension.extensionUri",
      productExtensionUriReal === productExtensionPathReal,
      `${productExtensionUriReal} != ${productExtensionPathReal}`,
    );
    check(
      "extension.noNodeModules",
      !fs.existsSync(path.join(productExtensionPathReal, "node_modules")),
      productExtensionPathReal,
    );
    check(
      "extension.extensionRoot",
      request.expected.extensionLoadMode === "ownedRemoteExtensions"
        ? path.dirname(productExtensionPathReal) === extensionRootReal
          && path.dirname(harnessExtensionPathReal) === extensionRootReal
        : process.env.VSCODE_EXTENSIONS === request.expected.extensionRoot,
      {
        mode: request.expected.extensionLoadMode,
        environment: process.env.VSCODE_EXTENSIONS ?? null,
        productPath: productExtensionPathReal,
        productUri: productExtensionUriReal,
        harnessPath: harnessExtensionPathReal,
        root: extensionRootReal,
      },
    );
    if (request.expected.extensionLoadMode === "isolatedExtensionsDir") {
      check(
        "extension.notGlobal",
        !productExtensionPathReal.startsWith(
          `${fs.realpathSync(request.expected.remoteExtensionsDir)}/`,
        ),
        productExtensionPathReal,
      );
    }
    const harness = vscode.extensions.getExtension(request.expected.harnessId);
    check(
      "harness.present",
      harness !== undefined,
      "Harness extension is unavailable from the extension host.",
    );
    check(
      "harness.version",
      harness.packageJSON.version === request.expected.harnessVersion,
      String(harness.packageJSON.version),
    );
    check(
      "harness.extensionPath",
      path.resolve(harness.extensionPath)
        === path.resolve(request.expected.harnessExtensionPath),
      `${harness.extensionPath} != ${request.expected.harnessExtensionPath}`,
    );
    check(
      "harness.extensionUri",
      harnessExtensionUriReal === harnessExtensionPathReal,
      `${harnessExtensionUriReal} != ${harnessExtensionPathReal}`,
    );
    check(
      "harness.noNodeModules",
      !fs.existsSync(path.join(harnessExtensionPathReal, "node_modules")),
      harnessExtensionPathReal,
    );
    check(
      "extension.sameRoot",
      path.dirname(productExtensionPathReal) === extensionRootReal
        && path.dirname(harnessExtensionPathReal) === extensionRootReal,
      JSON.stringify({
        root: extensionRootReal,
        product: productExtensionPathReal,
        productUri: productExtensionUriReal,
        harness: harnessExtensionPathReal,
        harnessUri: harnessExtensionUriReal,
      }),
    );
    linuxPath(product.extensionPath, "Product extension path");
    const api = await product.activate();
    check(
      "extension.activated",
      typeof api === "object" && api !== null,
      typeof api,
    );

    evidence.remote = {
      platform: process.platform,
      architecture: process.arch,
      remoteName: vscode.env.remoteName,
      workspaceTrusted: vscode.workspace.isTrusted,
      executionPath,
      vscodeVersion: vscode.version,
      home: process.env.HOME,
      distro: request.expected.distro,
      serverVersion: request.expected.serverVersion,
      serverNode: request.expected.serverNode,
    };
    evidence.extension = {
      id: product.id,
      version: product.packageJSON.version,
      extensionPath: product.extensionPath,
      extensionUri: productExtensionUriReal,
      extensionKind: product.extensionKind,
      loadMode: request.expected.extensionLoadMode,
      extensionRoot: request.expected.extensionRoot,
      extensionRootReal,
      vsCodeExtensionsEnvironment: process.env.VSCODE_EXTENSIONS ?? null,
      vsixSha256: request.expected.productVsixSha256,
    };
    evidence.harness = {
      id: harness.id,
      version: harness.packageJSON.version,
      extensionPath: harness.extensionPath,
      extensionUri: harnessExtensionUriReal,
      extensionPathReal: harnessExtensionPathReal,
    };

    const folders = vscode.workspace.workspaceFolders ?? [];
    check("workspace.rootCount", folders.length === 2, String(folders.length));
    const rootOne = folders.find((folder) =>
      folder.name === request.expected.roots.one.name);
    const rootTwo = folders.find((folder) =>
      folder.name === request.expected.roots.two.name);
    check(
      "workspace.rootOne",
      rootOne !== undefined,
      request.expected.roots.one.name,
    );
    check(
      "workspace.rootTwo",
      rootTwo !== undefined,
      request.expected.roots.two.name,
    );
    check(
      "workspace.requestedRemoteUris",
      request.expected.roots.one.uri.startsWith("vscode-remote://")
        && request.expected.roots.two.uri.startsWith("vscode-remote://"),
      `${request.expected.roots.one.uri}, ${request.expected.roots.two.uri}`,
    );
    check(
      "workspace.hostFolderSchemes",
      (rootOne.uri.scheme === "file" || rootOne.uri.scheme === "vscode-remote")
        && (rootTwo.uri.scheme === "file" || rootTwo.uri.scheme === "vscode-remote"),
      `${rootOne.uri.scheme}, ${rootTwo.uri.scheme}`,
    );
    linuxPath(rootOne.uri.fsPath, "Root one");
    linuxPath(rootTwo.uri.fsPath, "Root two");
    const rootOneReal = fs.realpathSync(rootOne.uri.fsPath);
    const rootTwoReal = fs.realpathSync(rootTwo.uri.fsPath);
    check(
      "workspace.rootPaths",
      rootOneReal === fs.realpathSync(request.expected.roots.one.path)
        && rootTwoReal === fs.realpathSync(request.expected.roots.two.path),
      JSON.stringify({
        actual: [rootOneReal, rootTwoReal],
        expected: [
          fs.realpathSync(request.expected.roots.one.path),
          fs.realpathSync(request.expected.roots.two.path),
        ],
      }),
    );
    if (rootOne.uri.scheme === "vscode-remote"
      || rootTwo.uri.scheme === "vscode-remote") {
      check(
        "workspace.remoteAuthority",
        typeof request.expected.expectedRemoteAuthority === "string"
          && rootOne.uri.authority
            === request.expected.expectedRemoteAuthority
          && rootTwo.uri.authority
            === request.expected.expectedRemoteAuthority,
        JSON.stringify({
          actual: [rootOne.uri.authority, rootTwo.uri.authority],
          expected: request.expected.expectedRemoteAuthority,
        }),
      );
    }
    evidence.workspace = {
      rootOneUri: rootOne.uri.toString(),
      rootTwoUri: rootTwo.uri.toString(),
      rootOneReal,
      rootTwoReal,
      expectedRemoteAuthority:
        request.expected.expectedRemoteAuthority ?? null,
    };

    const sourceUri = (folder, relativePath) =>
      vscode.Uri.joinPath(folder.uri, ...relativePath.split("/"));
    const [
      topOneDocument,
      topTwoDocument,
      entityOneDocument,
      entityTwoDocument,
    ] = await Promise.all([
      vscode.workspace.openTextDocument(
        sourceUri(rootOne, request.expected.roots.one.top),
      ),
      vscode.workspace.openTextDocument(
        sourceUri(rootTwo, request.expected.roots.two.top),
      ),
      vscode.workspace.openTextDocument(
        sourceUri(rootOne, request.expected.roots.one.entity),
      ),
      vscode.workspace.openTextDocument(
        sourceUri(rootTwo, request.expected.roots.two.entity),
      ),
    ]);

    await api.projects.refresh(rootOne.uri);
    await api.projects.refresh(rootTwo.uri);
    const reports = api.projects.reports();
    const reportOne = reports.find((report) =>
      report.root === rootOne.uri.toString());
    const reportTwo = reports.find((report) =>
      report.root === rootTwo.uri.toString());
    check(
      "project.report.one",
      reportOne?.status === "ready",
      JSON.stringify(reportOne),
    );
    check(
      "project.report.two",
      reportTwo?.status === "ready",
      JSON.stringify(reportTwo),
    );
    check(
      "project.report.generations",
      reportOne.generation > 0 && reportTwo.generation > 0,
      JSON.stringify({
        one: reportOne.generation,
        two: reportTwo.generation,
      }),
    );

    const sourcesOne = api.projects.sources(rootOne.uri);
    const sourcesTwo = api.projects.sources(rootTwo.uri);
    const pathsOne = relativeSourcePaths(rootOne.uri.fsPath, sourcesOne);
    const pathsTwo = relativeSourcePaths(rootTwo.uri.fsPath, sourcesTwo);
    check(
      "project.sources.one",
      JSON.stringify(pathsOne) === JSON.stringify(request.expected.roots.one.sources),
      JSON.stringify(pathsOne),
    );
    check(
      "project.sources.two",
      JSON.stringify(pathsTwo) === JSON.stringify(request.expected.roots.two.sources),
      JSON.stringify(pathsTwo),
    );

    const contextOne = api.projects.compilationContext(rootOne.uri);
    const contextTwo = api.projects.compilationContext(rootTwo.uri);
    check("context.one", contextOne !== undefined, "Missing root-one context.");
    check("context.two", contextTwo !== undefined, "Missing root-two context.");
    const contextPathsOne = relativeSourcePaths(
      rootOne.uri.fsPath,
      contextOne.orderedSources,
    );
    const contextPathsTwo = relativeSourcePaths(
      rootTwo.uri.fsPath,
      contextTwo.orderedSources,
    );
    check(
      "context.order.one",
      JSON.stringify(contextPathsOne)
        === JSON.stringify(request.expected.roots.one.sources),
      JSON.stringify(contextPathsOne),
    );
    check(
      "context.order.two",
      JSON.stringify(contextPathsTwo)
        === JSON.stringify(request.expected.roots.two.sources),
      JSON.stringify(contextPathsTwo),
    );

    const allSourcePaths = [...sourcesOne, ...sourcesTwo]
      .map((source) => source.path);
    for (const decoy of request.expected.decoys) {
      check(
        `project.decoy.absent:${decoy}`,
        !allSourcePaths.some((sourcePath) => sourcePath.endsWith(decoy)),
        decoy,
      );
    }

    const libraryOne = contextOne.vhdlLibraries.find((library) =>
      library.name === "work");
    const libraryTwo = contextTwo.vhdlLibraries.find((library) =>
      library.name === "work");
    check(
      "vhdl.library.one",
      libraryOne?.files.length === 1,
      JSON.stringify(libraryOne),
    );
    check(
      "vhdl.library.two",
      libraryTwo?.files.length === 1,
      JSON.stringify(libraryTwo),
    );
    check(
      "vhdl.library.file.one",
      libraryOne.files[0]
        === sourceUri(rootOne, request.expected.roots.one.entity).fsPath,
      libraryOne.files[0],
    );
    check(
      "vhdl.library.file.two",
      libraryTwo.files[0]
        === sourceUri(rootTwo, request.expected.roots.two.entity).fsPath,
      libraryTwo.files[0],
    );

    const declarationsOne = api.generation.declarations(rootOne.uri);
    const declarationsTwo = api.generation.declarations(rootTwo.uri);
    const declarationNames = (declarations) =>
      declarations.map((item) => item.name).sort();
    check(
      "declarations.one",
      JSON.stringify(declarationNames(declarationsOne))
        === JSON.stringify([
          "remote_validation_probe",
          "root_one_entity",
          "root_one_top",
          "shared_entity",
          "shared_name",
        ]),
      JSON.stringify(declarationNames(declarationsOne)),
    );
    check(
      "declarations.two",
      JSON.stringify(declarationNames(declarationsTwo))
        === JSON.stringify([
          "root_two_entity",
          "root_two_top",
          "shared_entity",
          "shared_name",
        ]),
      JSON.stringify(declarationNames(declarationsTwo)),
    );

    await api.projects.setTop(rootOne.uri, "root_one_top");
    await api.projects.setTop(rootTwo.uri, "root_two_top");
    const hierarchyOne = api.projects.hierarchy(rootOne.uri);
    const hierarchyTwo = api.projects.hierarchy(rootTwo.uri);
    check(
      "hierarchy.one",
      hierarchyOne.some((node) => node.label === "root_one_top"),
      JSON.stringify(hierarchyOne),
    );
    check(
      "hierarchy.two",
      hierarchyTwo.some((node) => node.label === "root_two_top"),
      JSON.stringify(hierarchyTwo),
    );

    const contributions = product.packageJSON.contributes?.views ?? {};
    const contributedViewIds = Object.values(contributions)
      .flatMap((items) => Array.isArray(items)
        ? items.map((item) => item?.id).filter(Boolean)
        : []);
    const commandIds = await vscode.commands.getCommands(true);
    check(
      "views.hierarchyContributed",
      contributedViewIds.includes("hdlToolkit.project"),
      JSON.stringify(contributedViewIds),
    );
    check(
      "views.filesContributed",
      contributedViewIds.includes("hdlToolkit.projectFiles"),
      JSON.stringify(contributedViewIds),
    );
    check(
      "views.hierarchyFocus",
      commandIds.includes("hdlToolkit.project.focus"),
      JSON.stringify(commandIds.filter((id) => id.startsWith("hdlToolkit.project"))),
    );
    check(
      "views.filesFocus",
      commandIds.includes("hdlToolkit.projectFiles.focus"),
      JSON.stringify(commandIds.filter((id) => id.startsWith("hdlToolkit.projectFiles"))),
    );
    await vscode.commands.executeCommand("workbench.view.explorer");
    await vscode.commands.executeCommand("hdlToolkit.project.focus");
    await vscode.commands.executeCommand("hdlToolkit.projectFiles.focus");

    const {
      ProjectFileTreeDataProvider,
    } = require(path.join(
      product.extensionPath,
      "dist",
      "features",
      "ProjectFileTreeProvider.js",
    ));
    const fileTree = new ProjectFileTreeDataProvider();
    const fileTreeManager = (folder) => ({
      snapshot: () => {
        const project = api.projects.reports().find((report) =>
          report.root === folder.uri.toString());
        return project ?? {
          root: folder.uri.toString(),
          generation: 0,
          status: "missing-tool",
        };
      },
      compilationContext: () =>
        api.projects.compilationContext(folder.uri),
    });
    let projectFileTreeEvidence;
    try {
      fileTree.setProjects([
        { manager: fileTreeManager(rootOne), folder: rootOne },
        { manager: fileTreeManager(rootTwo), folder: rootTwo },
      ]);
      const fileRoots = fileTree.getChildren();
      const flattenItems = (rootItem) => {
        const items = [];
        const visit = (item) => {
          items.push(item);
          for (const child of fileTree.getChildren(item)) visit(child);
        };
        visit(rootItem);
        return items;
      };
      const fileRootOne = fileRoots.find((item) =>
        item.folder.uri.toString() === rootOne.uri.toString());
      const fileRootTwo = fileRoots.find((item) =>
        item.folder.uri.toString() === rootTwo.uri.toString());
      check(
        "projectFiles.treeRoots",
        fileRoots.length === 2
          && fileRootOne !== undefined
          && fileRootTwo !== undefined,
        JSON.stringify(fileRoots.map((item) => item.label)),
      );
      const fileItemsOne = flattenItems(fileRootOne);
      const fileItemsTwo = flattenItems(fileRootTwo);
      const sourceLabels = (items) => items
        .filter((item) =>
          item.contextValue === "hdlToolkit.projectFilesSource")
        .map((item) => item.label)
        .sort();
      const sourceLabelsOne = sourceLabels(fileItemsOne);
      const sourceLabelsTwo = sourceLabels(fileItemsTwo);
      check(
        "projectFiles.sources.one",
        ["root_one_entity.vhd", "root_one_top.sv", "shared.sv"]
          .every((label) => sourceLabelsOne.includes(label)),
        JSON.stringify(sourceLabelsOne),
      );
      check(
        "projectFiles.sources.two",
        ["root_two_entity.vhd", "root_two_top.sv", "shared.sv"]
          .every((label) => sourceLabelsTwo.includes(label)),
        JSON.stringify(sourceLabelsTwo),
      );
      const sharedItemOne = fileItemsOne.find((item) =>
        item.contextValue === "hdlToolkit.projectFilesSource"
        && item.label === "shared.sv");
      check(
        "projectFiles.sourceCommand",
        sharedItemOne?.command?.command === "hdlToolkit.openProjectLocation",
        JSON.stringify(sharedItemOne?.command),
      );
      await vscode.commands.executeCommand(
        sharedItemOne.command.command,
        ...sharedItemOne.command.arguments,
      );
      await waitFor(() => {
        const active = vscode.window.activeTextEditor;
        return active !== undefined
          && path.resolve(active.document.uri.fsPath)
            === path.resolve(sharedItemOne.resourceUri.fsPath)
          ? active
          : undefined;
      }, "project file-tree source navigation");
      check(
        "projectFiles.navigation",
        vscode.window.activeTextEditor?.document.uri.fsPath
          === sharedItemOne.resourceUri.fsPath,
        vscode.window.activeTextEditor?.document.uri.fsPath,
      );
      projectFileTreeEvidence = {
        rootLabels: fileRoots.map((item) => item.label),
        sourcesOne: sourceLabelsOne,
        sourcesTwo: sourceLabelsTwo,
        navigationSource: sharedItemOne.resourceUri.fsPath,
        activeEditor: vscode.window.activeTextEditor?.document.uri.fsPath,
      };
    } finally {
      fileTree.dispose();
    }

    evidence.project = {
      reports,
      sources: { one: pathsOne, two: pathsTwo },
      compilationContexts: {
        one: {
          root: contextOne.root,
          orderedSources: contextPathsOne,
          includeDirectories: contextOne.includeDirectories,
          defines: contextOne.defines,
          vhdlLibraries: contextOne.vhdlLibraries,
        },
        two: {
          root: contextTwo.root,
          orderedSources: contextPathsTwo,
          includeDirectories: contextTwo.includeDirectories,
          defines: contextTwo.defines,
          vhdlLibraries: contextTwo.vhdlLibraries,
        },
      },
      declarations: {
        one: declarationNames(declarationsOne),
        two: declarationNames(declarationsTwo),
      },
      hierarchyLabels: {
        one: hierarchyOne.map((node) => node.label),
        two: hierarchyTwo.map((node) => node.label),
      },
      views: {
        contributed: ["hdlToolkit.project", "hdlToolkit.projectFiles"],
        focusCommandsExecuted: true,
      },
      fileTree: projectFileTreeEvidence,
    };

    for (const name of ["runDocument", "stop", "availability"]) {
      check(
        `validation.api.${name}`,
        typeof api.validation?.[name] === "function",
        typeof api.validation?.[name],
      );
    }
    const validationProbeUri = sourceUri(
      rootOne,
      "rtl/validation_probe.sv",
    );
    const validationProbeDocument =
      await vscode.workspace.openTextDocument(validationProbeUri);
    const validationProbeEditor =
      await vscode.window.showTextDocument(validationProbeDocument);
    const validationConfiguration = vscode.workspace.getConfiguration(
      "hdlToolkit",
      rootOne.uri,
    );
    const setValidationBackend = async (backendId, enabled) => {
      await validationConfiguration.update(
        `validation.${backendId}.enabled`,
        enabled,
        vscode.ConfigurationTarget.WorkspaceFolder,
      );
    };
    const validationAvailability = (backendId) =>
      api.validation.availability(rootOne.uri.toString()).find((item) =>
        item.backendId === backendId);
    const waitForValidationAvailability = (backendId, enabled) =>
      waitFor(() => {
        const report = validationAvailability(backendId);
        return report?.enabled === enabled
          && report.state === (enabled ? "available" : "disabled")
          ? report
          : undefined;
      }, `${backendId} availability ${enabled ? "on" : "off"}`);
    const expectedVerilator = request.expected.validationTools?.verilator;
    const refreshProjectAfterSave = async (
      generationBeforeSave,
      checkId,
      description,
    ) => {
      check(
        `${checkId}.generation`,
        Number.isSafeInteger(generationBeforeSave),
        String(generationBeforeSave),
      );
      await waitFor(() => {
        const report = api.projects.reports().find((item) =>
          item.root === rootOne.uri.toString());
        return report?.status === "ready"
          && report.generation > generationBeforeSave
          ? report
          : undefined;
      }, `${description} save-triggered refresh`);
      const refreshedReports = await api.projects.refresh(rootOne.uri);
      const refreshedReport = refreshedReports.find((item) =>
        item.root === rootOne.uri.toString());
      check(
        checkId,
        refreshedReport?.status === "ready",
        JSON.stringify(refreshedReport),
      );
    };
    const publishedDiagnostics = () =>
      vscode.languages.getDiagnostics(validationProbeUri);
    const assertRemoteDiagnostics = (outcomes) => {
      const byBackend = new Map(outcomes.map((outcome) => [
        outcome.backendId,
        outcome,
      ]));
      for (const backendId of ["iverilog", "slang"]) {
        const outcome = byBackend.get(backendId);
        check(
          `validation.run.${backendId}`,
          outcome?.state === "failed"
            && outcome.published === true
            && outcome.diagnostics.length > 0
            && outcome.diagnostics.every((diagnostic) =>
              diagnostic.source === backendId
              && path.resolve(diagnostic.path)
                === path.resolve(validationProbeUri.fsPath))
            && outcome.result?.workDirectoryRemoved === true
            && outcome.result.workDirectory !== undefined
            && !fs.existsSync(outcome.result.workDirectory),
          JSON.stringify(outcome),
        );
      }
    };

    await setValidationBackend("iverilog", true);
    await setValidationBackend("slang", true);
    const iverilogAvailability =
      await waitForValidationAvailability("iverilog", true);
    const slangAvailability =
      await waitForValidationAvailability("slang", true);
    for (const [backendId, availability] of [
      ["iverilog", iverilogAvailability],
      ["slang", slangAvailability],
    ]) {
      check(
        `validation.availability.${backendId}`,
        availability.executable
          === request.expected.validationTools[backendId].executable,
        JSON.stringify(availability),
      );
      linuxPath(
        availability.executable,
        `${backendId} validation executable`,
      );
    }
    const positiveValidation = await api.validation.runDocument(
      validationHostDocument(validationProbeDocument, rootOne),
    );
    check(
      "validation.positive",
      positiveValidation.length === 2
        && positiveValidation.every((outcome) =>
          outcome.state === "completed"
          && outcome.diagnostics.length === 0
          && outcome.result?.invocations?.length > 0
          && outcome.result.invocations.every((invocation) =>
            invocation.executable
              === request.expected.validationTools[outcome.backendId]
                .executable
              && invocation.cwd.startsWith("/"))
          && outcome.result?.workDirectoryRemoved === true
          && outcome.result.workDirectory !== undefined
          && !fs.existsSync(outcome.result.workDirectory)),
      JSON.stringify(positiveValidation),
    );

    await setValidationBackend("iverilog", false);
    await setValidationBackend("slang", false);
    await waitForValidationAvailability("iverilog", false);
    await waitForValidationAvailability("slang", false);
    const positiveSource = validationProbeDocument.getText();
    const invalidSource = [
      "module remote_validation_probe(output logic data_o);",
      "  missing_validation_module u_missing (.data_o(data_o));",
      "endmodule",
      "",
    ].join("\n");
    try {
      const generationBeforeNegative = api.projects.reports().find((item) =>
        item.root === rootOne.uri.toString())?.generation;
      check("validation.edit", await validationProbeEditor.edit((edit) => {
        edit.replace(
          new vscode.Range(
            validationProbeDocument.positionAt(0),
            validationProbeDocument.positionAt(
              positiveSource.length,
            ),
          ),
          invalidSource,
        );
      }), "Unable to edit validation probe.");
      check(
        "validation.save",
        await validationProbeDocument.save(),
        "Unable to save validation probe.",
      );
      await refreshProjectAfterSave(
        generationBeforeNegative,
        "validation.projectRefresh",
        "Icarus/Slang negative",
      );
      await setValidationBackend("iverilog", true);
      await setValidationBackend("slang", true);
      await waitForValidationAvailability("iverilog", true);
      await waitForValidationAvailability("slang", true);

      const failingValidation = await api.validation.runDocument(
        validationHostDocument(validationProbeDocument, rootOne),
      );
      assertRemoteDiagnostics(failingValidation);
      await waitFor(() => {
        const diagnostics = publishedDiagnostics();
        return diagnostics.some((item) => item.source === "iverilog")
          && diagnostics.some((item) => item.source === "slang")
          ? diagnostics
          : undefined;
      }, "published Icarus and Slang diagnostics");

      api.validation.stop(rootOne.uri.toString(), "slang");
      await waitFor(() => {
        const diagnostics = publishedDiagnostics();
        return diagnostics.some((item) => item.source === "iverilog")
          && !diagnostics.some((item) => item.source === "slang");
      }, "independent API stop for Slang diagnostics");

      const secondFailingValidation = await api.validation.runDocument(
        validationHostDocument(validationProbeDocument, rootOne),
      );
      assertRemoteDiagnostics(secondFailingValidation);
      await setValidationBackend("slang", false);
      await waitForValidationAvailability("slang", false);
      await waitFor(() => {
        const diagnostics = publishedDiagnostics();
        return diagnostics.some((item) => item.source === "iverilog")
          && !diagnostics.some((item) => item.source === "slang");
      }, "Slang WorkspaceFolder toggle cleanup");

      await setValidationBackend("slang", true);
      await waitForValidationAvailability("slang", true);
      const thirdFailingValidation = await api.validation.runDocument(
        validationHostDocument(validationProbeDocument, rootOne),
      );
      assertRemoteDiagnostics(thirdFailingValidation);
      await setValidationBackend("iverilog", false);
      await waitForValidationAvailability("iverilog", false);
      await waitFor(() => {
        const diagnostics = publishedDiagnostics();
        return diagnostics.some((item) => item.source === "slang")
          && !diagnostics.some((item) => item.source === "iverilog");
      }, "Icarus WorkspaceFolder toggle cleanup");
    } finally {
      await setValidationBackend("slang", false);
      await setValidationBackend("iverilog", false);
      const generationBeforeRestore = api.projects.reports().find((item) =>
        item.root === rootOne.uri.toString())?.generation;
      await validationProbeEditor.edit((edit) => {
        edit.replace(
          new vscode.Range(
            validationProbeDocument.positionAt(0),
            validationProbeDocument.positionAt(
              validationProbeDocument.getText().length,
            ),
          ),
          positiveSource,
        );
      });
      await validationProbeDocument.save();
      await refreshProjectAfterSave(
        generationBeforeRestore,
        "validation.restoreProject",
        "Icarus/Slang restore",
      );
    }
    evidence.validation = {
      mode: "public extension API in Remote-WSL host",
      tools: request.expected.validationTools,
      positive: positiveValidation.map((outcome) => ({
        backendId: outcome.backendId,
        state: outcome.state,
        workDirectoryRemoved: outcome.result?.workDirectoryRemoved,
      })),
      negative: "Icarus and Slang both failed with original remote paths",
      independentStop: "Slang diagnostics cleared while Icarus remained",
      workspaceFolderToggles: {
        slangOffPreservedIverilog: true,
        iverilogOffPreservedSlang: true,
      },
    };

    if (expectedVerilator !== undefined) {
      check(
        "validation.verilator.environment.root",
        process.env.VERILATOR_ROOT === expectedVerilator.root,
        `${String(process.env.VERILATOR_ROOT)} != ${expectedVerilator.root}`,
      );
      check(
        "validation.verilator.environment.perl5lib",
        process.env.PERL5LIB === expectedVerilator.perl5lib,
        `${String(process.env.PERL5LIB)} != ${expectedVerilator.perl5lib}`,
      );
      const wslEnvEntries = (process.env.WSLENV ?? "").split(":")
        .filter(Boolean);
      check(
        "validation.verilator.environment.wslenv",
        wslEnvEntries.filter((entry) =>
          /^VERILATOR_ROOT(?:\/|$)/iu.test(entry)).length === 1
        && wslEnvEntries.filter((entry) =>
          /^PERL5LIB(?:\/|$)/iu.test(entry)).length === 1,
        String(process.env.WSLENV),
      );

      await setValidationBackend("verilator", true);
      const verilatorAvailability = await waitForValidationAvailability(
        "verilator",
        true,
      );
      check(
        "validation.verilator.available",
        verilatorAvailability.executable
          === expectedVerilator.executable,
        JSON.stringify(verilatorAvailability),
      );
      linuxPath(
        verilatorAvailability.executable,
        "Verilator validation executable",
      );

      const verilatorPositive = await api.validation.runDocument(
        validationHostDocument(validationProbeDocument, rootOne),
      );
      const positiveVerilator = verilatorPositive.find((outcome) =>
        outcome.backendId === "verilator");
      check(
        "validation.verilator.positive",
        verilatorPositive.length === 1
          && positiveVerilator?.state === "completed"
          && positiveVerilator.diagnostics.length === 0
          && positiveVerilator.result?.invocations?.length > 0
          && positiveVerilator.result.invocations.every((invocation) =>
            invocation.executable === expectedVerilator.executable
            && invocation.cwd.startsWith("/")
            && invocation.args.includes("--top-module")
            && invocation.args[
              invocation.args.indexOf("--top-module") + 1
            ] === expectedVerilator.topModule)
          && positiveVerilator.result.workDirectoryRemoved === true
          && positiveVerilator.result.workDirectory !== undefined
          && !fs.existsSync(positiveVerilator.result.workDirectory),
        JSON.stringify(verilatorPositive),
      );

      await setValidationBackend("verilator", false);
      await waitForValidationAvailability("verilator", false);
      const verilatorPositiveSource = validationProbeDocument.getText();
      try {
        const generationBeforeNegative = api.projects.reports().find((item) =>
          item.root === rootOne.uri.toString())?.generation;
        check(
          "validation.verilator.edit",
          await validationProbeEditor.edit((edit) => {
            edit.replace(
              new vscode.Range(
                validationProbeDocument.positionAt(0),
                validationProbeDocument.positionAt(
                  verilatorPositiveSource.length,
                ),
              ),
              invalidSource,
            );
          }),
          "Unable to edit Verilator validation probe.",
        );
        check(
          "validation.verilator.save",
          await validationProbeDocument.save(),
          "Unable to save Verilator validation probe.",
        );
        await refreshProjectAfterSave(
          generationBeforeNegative,
          "validation.verilator.negative.projectRefresh",
          "Verilator negative",
        );

        await setValidationBackend("verilator", true);
        await waitForValidationAvailability("verilator", true);
        const verilatorNegative = await api.validation.runDocument(
          validationHostDocument(validationProbeDocument, rootOne),
        );
        const negativeVerilator = verilatorNegative.find((outcome) =>
          outcome.backendId === "verilator");
        check(
          "validation.verilator.negative",
          verilatorNegative.length === 1
            && negativeVerilator?.state === "failed"
            && negativeVerilator.published === true
            && negativeVerilator.diagnostics.length > 0
            && negativeVerilator.diagnostics.every((diagnostic) =>
              diagnostic.source === "verilator"
              && path.resolve(diagnostic.path)
                === path.resolve(validationProbeUri.fsPath))
            && negativeVerilator.result !== undefined
            && negativeVerilator.result?.exitCode !== 0
            && negativeVerilator.result.workDirectoryRemoved === true
            && negativeVerilator.result.workDirectory !== undefined
            && !fs.existsSync(negativeVerilator.result.workDirectory),
          JSON.stringify(verilatorNegative),
        );
        await waitFor(
          () => publishedDiagnostics().some((item) =>
            item.source === "verilator"),
          "published Verilator diagnostics",
        );

        await setValidationBackend("verilator", false);
        await waitForValidationAvailability("verilator", false);
        await waitFor(
          () => !publishedDiagnostics().some((item) =>
            item.source === "verilator"),
          "Verilator-only diagnostic clear",
        );
        evidence.verilatorValidation = {
          available: verilatorAvailability,
          positive: {
            state: positiveVerilator.state,
            invocations: positiveVerilator.result.invocations,
            workDirectoryRemoved:
              positiveVerilator.result.workDirectoryRemoved,
          },
          negative: {
            state: negativeVerilator.state,
            diagnostics: negativeVerilator.diagnostics,
            workDirectoryRemoved:
              negativeVerilator.result.workDirectoryRemoved,
          },
          disabledClearedDiagnostics: true,
        };
      } finally {
        await setValidationBackend("verilator", false);
        const generationBeforeRestore = api.projects.reports().find((item) =>
          item.root === rootOne.uri.toString())?.generation;
        await validationProbeEditor.edit((edit) => {
          edit.replace(
            new vscode.Range(
              validationProbeDocument.positionAt(0),
              validationProbeDocument.positionAt(
                validationProbeDocument.getText().length,
              ),
            ),
            verilatorPositiveSource,
          );
        });
        await validationProbeDocument.save();
        await refreshProjectAfterSave(
          generationBeforeRestore,
          "validation.verilator.restore.projectRefresh",
          "Verilator restore",
        );
      }
    }

    await api.languageServices.ensureDocument(topOneDocument);
    await api.languageServices.ensureDocument(topTwoDocument);
    const lspReports = await waitFor(() => {
      const current = api.languageServices.reports();
      const one = current.find((report) =>
        report.family === "verible"
        && report.root === rootOne.uri.toString());
      const two = current.find((report) =>
        report.family === "verible"
        && report.root === rootTwo.uri.toString());
      return one?.state === "running" && two?.state === "running"
        ? { one, two, reports: current }
        : undefined;
    }, "both root-specific Verible language servers");
    check(
      "lsp.one",
      lspReports.one.pid !== undefined,
      JSON.stringify(reportPlain(lspReports.one)),
    );
    check(
      "lsp.two",
      lspReports.two.pid !== undefined,
      JSON.stringify(reportPlain(lspReports.two)),
    );
    check(
      "lsp.distinctPids",
      lspReports.one.pid !== lspReports.two.pid,
      `${String(lspReports.one.pid)}, ${String(lspReports.two.pid)}`,
    );
    linuxPath(lspReports.one.executable, "Root-one Verible executable");
    linuxPath(lspReports.two.executable, "Root-two Verible executable");
    await api.languageServices.ensureDocument(entityOneDocument);
    await api.languageServices.ensureDocument(entityTwoDocument);
    const checkVhdlMissingReports = (reports) => {
      for (const report of [reports.one, reports.two]) {
        check(
          `vhdlLs.isolated:${report.root}`,
          report.diagnostic?.includes(request.expected.vhdlLsIsolationPath) === true,
          report.diagnostic,
        );
        check(
          `vhdlLs.noFallback:${report.root}`,
          /No fallback|not an executable file/i.test(report.diagnostic ?? ""),
          report.diagnostic,
        );
      }
    };
    let vhdlRealReports;
    let vhdlMissingReports;
    if (request.expected.realVhdlLs) {
      vhdlRealReports = await waitFor(() => {
        const current = api.languageServices.reports();
        const one = current.find((report) =>
          report.family === "vhdl"
          && report.root === rootOne.uri.toString());
        const two = current.find((report) =>
          report.family === "vhdl"
          && report.root === rootTwo.uri.toString());
        return one?.state === "running" && two?.state === "running"
          ? { one, two, reports: current }
          : undefined;
      }, "both root-specific VHDL-LS 0.88 services");
      for (const [label, report] of [
        ["one", vhdlRealReports.one],
        ["two", vhdlRealReports.two],
      ]) {
        check(
          `vhdlLs.real.${label}`,
          report.pid !== undefined
            && path.resolve(report.executable)
              === path.resolve(request.expected.realVhdlLs.executable)
            && report.source === "explicit"
            && report.standardLibraries
              === path.posix.join(
                request.expected.realVhdlLs.libraries,
                "vhdl_ls.toml",
              ),
          JSON.stringify(reportPlain(report)),
        );
      }
      check(
        "vhdlLs.real.distinctPids",
        vhdlRealReports.one.pid !== vhdlRealReports.two.pid,
        `${String(vhdlRealReports.one.pid)}, ${String(vhdlRealReports.two.pid)}`,
      );
    } else {
      vhdlMissingReports = await waitFor(() => {
        const current = api.languageServices.reports();
        const one = current.find((report) =>
          report.family === "vhdl"
          && report.root === rootOne.uri.toString());
        const two = current.find((report) =>
          report.family === "vhdl"
          && report.root === rootTwo.uri.toString());
        return one?.state === "missing" && two?.state === "missing"
          ? { one, two, reports: current }
          : undefined;
      }, "isolated missing-tool reports for both VHDL services");
      checkVhdlMissingReports(vhdlMissingReports);
    }

    const queryDefinition = async (
      document,
      needle,
      idPrefix,
      lineNeedle = needle,
    ) => {
      const lineIndex = document.getText().split(/\r?\n/)
        .findIndex((line) => line.includes(lineNeedle));
      check(
        `${idPrefix}.instanceLine`,
        lineIndex >= 0,
        document.uri.toString(),
      );
      const line = document.lineAt(lineIndex);
      const position = new vscode.Position(
        lineIndex,
        Math.max(0, line.text.indexOf(needle)),
      );
      const uris = await waitFor(async () => {
        const result = await vscode.commands.executeCommand(
          "vscode.executeDefinitionProvider",
          document.uri,
          position,
        );
        const found = definitionUris(result);
        return found.length > 0 ? { found, result } : undefined;
      }, `definition from ${document.uri.toString()}`);
      return {
        uris: uris.found,
        response: definitionResponseEvidence(uris.result),
      };
    };
    const findDefinition = async (
      document,
      needle,
      expectedPath,
      forbiddenPath,
      idPrefix = "definition",
      lineNeedle = needle,
    ) => {
      const { uris } = await queryDefinition(
        document,
        needle,
        idPrefix,
        lineNeedle,
      );
      check(
        `${idPrefix}.sameRoot:${path.basename(document.uri.fsPath)}`,
        uris.some((uri) =>
          path.resolve(uri.fsPath) === path.resolve(expectedPath)),
        JSON.stringify(uris.map((uri) => uri.fsPath)),
      );
      check(
        `${idPrefix}.noCrossRoot:${path.basename(document.uri.fsPath)}`,
        uris.every((uri) =>
          path.resolve(uri.fsPath) !== path.resolve(forbiddenPath)),
        JSON.stringify(uris.map((uri) => uri.fsPath)),
      );
      return uris.map((uri) => uri.fsPath);
    };
    const definitionOne = await findDefinition(
      topOneDocument,
      "shared_name",
      sourceUri(rootOne, "rtl/shared.sv").fsPath,
      sourceUri(rootTwo, "rtl/shared.sv").fsPath,
    );
    const definitionTwo = await findDefinition(
      topTwoDocument,
      "shared_name",
      sourceUri(rootTwo, "rtl/shared.sv").fsPath,
      sourceUri(rootOne, "rtl/shared.sv").fsPath,
    );
    let vhdlDefinitionOne;
    let vhdlDefinitionTwo;
    let vhdlStdlibDefinitionOne;
    let vhdlStdlibDefinitionTwo;
    if (request.expected.realVhdlLs) {
      vhdlDefinitionOne = await findDefinition(
        entityOneDocument,
        "shared_entity",
        sourceUri(rootOne, request.expected.roots.one.entity).fsPath,
        sourceUri(rootTwo, request.expected.roots.two.entity).fsPath,
        "vhdlDefinition",
        "architecture rtl of shared_entity",
      );
      vhdlDefinitionTwo = await findDefinition(
        entityTwoDocument,
        "shared_entity",
        sourceUri(rootTwo, request.expected.roots.two.entity).fsPath,
        sourceUri(rootOne, request.expected.roots.one.entity).fsPath,
        "vhdlDefinition",
        "architecture rtl of shared_entity",
      );
      const standardLibraryRoot = path.posix.normalize(
        request.expected.realVhdlLs.libraries,
      );
      vhdlStdlibDefinitionOne = await queryDefinition(
        entityOneDocument,
        "std_logic",
        "vhdlStdlib.one",
        "data_i:in std_logic",
      );
      vhdlStdlibDefinitionTwo = await queryDefinition(
        entityTwoDocument,
        "std_logic",
        "vhdlStdlib.two",
        "data_i:in std_logic",
      );
      for (const [label, definition] of [
        ["one", vhdlStdlibDefinitionOne],
        ["two", vhdlStdlibDefinitionTwo],
      ]) {
        const target = definition.uris.find((uri) => {
          const targetPath = path.posix.normalize(uri.fsPath);
          const relative = path.posix.relative(standardLibraryRoot, targetPath);
          return relative !== ""
            && relative !== ".."
            && !relative.startsWith("../")
            && !path.posix.isAbsolute(relative)
            && path.posix.basename(targetPath) === "std_logic_1164.vhdl";
        });
        check(
          `vhdlStdlib.readOnly.${label}`,
          target !== undefined && fs.existsSync(target.fsPath),
          JSON.stringify(definition.response),
        );
      }
      await vscode.workspace.getConfiguration("hdlToolkit").update(
        "vhdlLs.path",
        request.expected.vhdlLsIsolationPath,
        vscode.ConfigurationTarget.Workspace,
      );
      await vscode.window.showTextDocument(entityOneDocument, {
        preview: false,
        preserveFocus: false,
      });
      await vscode.commands.executeCommand("hdlToolkit.restartLanguageServices");
      await vscode.window.showTextDocument(entityTwoDocument, {
        preview: false,
        preserveFocus: false,
      });
      await vscode.commands.executeCommand("hdlToolkit.restartLanguageServices");
      vhdlMissingReports = await waitFor(() => {
        const current = api.languageServices.reports();
        const one = current.find((report) =>
          report.family === "vhdl"
          && report.root === rootOne.uri.toString());
        const two = current.find((report) =>
          report.family === "vhdl"
          && report.root === rootTwo.uri.toString());
        return one?.state === "missing" && two?.state === "missing"
          ? { one, two, reports: current }
          : undefined;
      }, "isolated missing-tool reports after real VHDL-LS");
      checkVhdlMissingReports(vhdlMissingReports);
    }
    evidence.languageServices = {
      reports: lspReports.reports.map(reportPlain),
      definitions: { one: definitionOne, two: definitionTwo },
      ...(vhdlRealReports === undefined
        ? {}
        : {
            vhdlLsReal: {
              tool: request.expected.realVhdlLs,
              reports: [
                reportPlain(vhdlRealReports.one),
                reportPlain(vhdlRealReports.two),
              ],
            },
            vhdlDefinitions: {
              one: vhdlDefinitionOne,
              two: vhdlDefinitionTwo,
            },
            vhdlStdlibDefinitions: {
              libraries: request.expected.realVhdlLs.libraries,
              one: vhdlStdlibDefinitionOne,
              two: vhdlStdlibDefinitionTwo,
            },
          }),
      vhdlLsIsolation: {
        path: request.expected.vhdlLsIsolationPath,
        reports: [
          reportPlain(vhdlMissingReports.one),
          reportPlain(vhdlMissingReports.two),
        ],
        globalVhdlLsCommand: request.expected.globalVhdlLsCommand,
      },
    };

    const verilogEdits = await api.formatDocument(topOneDocument, {
      tabSize: 2,
      insertSpaces: true,
    });
    check(
      "format.verilog.nonEmpty",
      verilogEdits.length > 0,
      String(verilogEdits.length),
    );
    check(
      "format.verilog.spacePath",
      topOneDocument.uri.fsPath.includes("root one α &"),
      topOneDocument.uri.fsPath,
    );
    const plainVerilogDocument = await vscode.workspace.openTextDocument(
      sourceUri(rootOne, "rtl/plain_verilog.v"),
    );
    check(
      "format.plainVerilog.languageId",
      plainVerilogDocument.languageId === "verilog",
      plainVerilogDocument.languageId,
    );
    const plainVerilogEdits = await api.formatDocument(plainVerilogDocument, {
      tabSize: 2,
      insertSpaces: true,
    });
    check(
      "format.plainVerilog.nonEmpty",
      plainVerilogEdits.length > 0,
      String(plainVerilogEdits.length),
    );
    const plainVerilogWorkspaceEdit = new vscode.WorkspaceEdit();
    plainVerilogWorkspaceEdit.set(
      plainVerilogDocument.uri,
      plainVerilogEdits,
    );
    check(
      "format.plainVerilog.apply",
      await vscode.workspace.applyEdit(plainVerilogWorkspaceEdit),
      "Unable to apply plain Verilog formatting edits.",
    );
    check(
      "format.plainVerilog.text",
      /assign value = 1'b1;/u.test(plainVerilogDocument.getText()),
      plainVerilogDocument.getText(),
    );
    const vhdlEdits = await api.formatDocument(entityOneDocument, {
      tabSize: 2,
      insertSpaces: true,
    });
    check(
      "format.vhdl.nonEmpty",
      vhdlEdits.length > 0,
      String(vhdlEdits.length),
    );
    evidence.formatting = {
      verilog: {
        document: topOneDocument.uri.fsPath,
        edits: verilogEdits.map(textEditEvidence),
      },
      plainVerilog: {
        document: plainVerilogDocument.uri.fsPath,
        languageId: plainVerilogDocument.languageId,
        edits: plainVerilogEdits.map(textEditEvidence),
        formattedText: plainVerilogDocument.getText(),
      },
      vhdl: {
        document: entityOneDocument.uri.fsPath,
        edits: vhdlEdits.map(textEditEvidence),
      },
    };

    const waveformRoot = path.join(rootOne.uri.fsPath, "wsl-waveform");
    const exportRoot = path.join(waveformRoot, "exports");
    fs.mkdirSync(exportRoot, { recursive: true });
    const jwavePath = path.join(waveformRoot, "remote-timing.jwave");
    fs.writeFileSync(jwavePath, `${JSON.stringify({
      signal: [
        { name: "clk", wave: "p...." },
        { name: "rst_n", wave: "1...." },
        { name: "req", wave: "01..0", node: ".a..." },
        { name: "ack", wave: "00010", node: "...b." },
      ],
      edge: ["a->b req_ack"],
      clock: { signal: "clk", edge: "posedge" },
      reset: { signal: "rst_n", active: "low" },
    }, null, 2)}\n`, "utf8");
    const jwaveUri = vscode.Uri.file(jwavePath);
    const jwaveDocument = await vscode.workspace.openTextDocument(jwaveUri);
    const waveformReport = await api.waveform.open(jwaveUri, {
      live: false,
    });
    check(
      "waveform.jwaveBottomWebview",
      waveformReport?.surface === "bottom-panel"
        && waveformReport.visible === true
        && waveformReport.render?.svg.startsWith("<svg") === true
        && /<path\b/.test(waveformReport.render.svg)
        && waveformReport.render.width > 0
        && waveformReport.render.height > 0
        && waveformReport.render.canGenerateSva === true,
      JSON.stringify({
        surface: waveformReport?.surface,
        visible: waveformReport?.visible,
        render: waveformReport?.render,
      }),
    );
    const waveformThemeTheme = waveformReport.render.colorTheme;
    check(
      "waveform.transparentTheme",
      waveformReport.render.backgroundTransparent === true
        && waveformReport.render.contrastRatio >= 4.5
        && [
          "light",
          "dark",
          "high-contrast-light",
          "high-contrast-dark",
        ].includes(waveformThemeTheme),
      JSON.stringify({
        colorTheme: waveformThemeTheme,
        backgroundTransparent:
          waveformReport.render.backgroundTransparent,
        contrastRatio: waveformReport.render.contrastRatio,
      }),
    );
    const pngPath = path.join(exportRoot, "remote-timing.png");
    const svgPath = path.join(exportRoot, "remote-timing.svg");
    check(
      "waveform.pngExport",
      await api.waveform.export(jwaveUri, "png", vscode.Uri.file(pngPath))
        && fs.existsSync(pngPath),
      pngPath,
    );
    const png = fs.readFileSync(pngPath);
    linuxPath(pngPath, "Waveform PNG");
    check(
      "waveform.pngClientCanvas",
      png.length > 32
        && JSON.stringify([...png.subarray(0, 8)])
          === JSON.stringify([137, 80, 78, 71, 13, 10, 26, 10])
        && png.toString("ascii", 12, 16) === "IHDR"
        && png.readUInt32BE(16) >= waveformReport.render.width
        && png.readUInt32BE(20) >= waveformReport.render.height,
      JSON.stringify({
        bytes: png.length,
        width: png.length > 32 ? png.readUInt32BE(16) : 0,
        height: png.length > 32 ? png.readUInt32BE(20) : 0,
      }),
    );
    check(
      "waveform.svgExport",
      await api.waveform.export(jwaveUri, "svg", vscode.Uri.file(svgPath))
        && fs.existsSync(svgPath),
      svgPath,
    );
    const svg = fs.readFileSync(svgPath, "utf8");
    linuxPath(svgPath, "Waveform SVG");
    check(
      "waveform.svgRemoteFile",
      svg.startsWith("<svg")
        && /<path\b/.test(svg)
        && !/<(?:script|iframe|foreignobject|image)\b/i.test(svg),
      svg.slice(0, 160),
    );
    const pngBeforeExclusive = fs.readFileSync(pngPath);
    const svgBeforeExclusive = fs.readFileSync(svgPath, "utf8");
    const pngOverwrite = await api.waveform.export(
      jwaveUri,
      "png",
      vscode.Uri.file(pngPath),
    );
    const svgOverwrite = await api.waveform.export(
      jwaveUri,
      "svg",
      vscode.Uri.file(svgPath),
    );
    check(
      "waveform.exclusiveTarget",
      pngOverwrite === false
        && svgOverwrite === false
        && fs.readFileSync(pngPath).equals(pngBeforeExclusive)
        && fs.readFileSync(svgPath, "utf8") === svgBeforeExclusive,
      JSON.stringify({ pngOverwrite, svgOverwrite }),
    );

    const sampling = {
      clockSignal: "clk",
      clockEdge: "posedge",
      period: 1,
      phase: 0,
    };
    const reset = { signal: "rst_n", active: "low" };
    const signalDeclarations = ["req", "ack", "clk", "rst_n"].map((name) => ({
      name,
      width: 1,
    }));
    const svaInvocation = {
      resource: jwaveUri,
      sampling,
      reset,
      useMetadata: false,
      wrapInModule: true,
      moduleName: "wsl_remote_sva",
      signalDeclarations,
    };
    const svaControllerPath = path.join(
      product.extensionPath,
      "dist",
      "features",
      "SvaController.js",
    );
    const { SvaController } = require(svaControllerPath);
    const installedSvaController = new SvaController({
      log: () => undefined,
      settings: () => ({ resetEnabled: false }),
    });
    let svaPreview;
    let svaExport;
    let svaOverwrite;
    const svaPath = path.join(waveformRoot, "wsl_remote_sva.sv");
    let svaBeforeExclusive;
    try {
      svaPreview = await installedSvaController.generateSvaPreview(
        svaInvocation,
      );
      check(
        "sva.explicitSuccess",
        svaPreview.ok === true
          && typeof svaPreview.preview === "string"
          && svaPreview.preview.includes(
            "Waveform metadata adoption was explicitly disabled.",
          )
          && !/Adopted (?:clock|reset) metadata/.test(svaPreview.preview),
        JSON.stringify({
          ok: svaPreview.ok,
          message: svaPreview.message,
        }),
      );
      check(
        "sva.explicitWrapper",
        /module\s+wsl_remote_sva\b/.test(svaPreview.preview)
          && /@\(posedge clk\)/.test(svaPreview.preview)
          && /\brst_n\b/.test(svaPreview.preview)
          && /\bassert property\b/.test(svaPreview.preview)
          && /endmodule\b/.test(svaPreview.preview),
        svaPreview.preview.slice(0, 800),
      );
      svaExport = await installedSvaController.exportSva({
        ...svaInvocation,
        destination: vscode.Uri.file(svaPath),
      });
      check(
        "sva.exportRemote",
        svaExport.ok === true
          && svaExport.cancelled === false
          && fs.existsSync(svaPath)
          && fs.readFileSync(svaPath, "utf8")
            === svaExport.preview?.preview,
        JSON.stringify({
          ok: svaExport.ok,
          message: svaExport.message,
          path: svaPath,
        }),
      );
      linuxPath(svaPath, "SVA export");
      svaBeforeExclusive = fs.readFileSync(svaPath, "utf8");
      svaOverwrite = await installedSvaController.exportSva({
        ...svaInvocation,
        destination: vscode.Uri.file(svaPath),
      });
      check(
        "sva.exclusiveTarget",
        svaOverwrite.ok === false
          && svaOverwrite.cancelled === false
          && /already exists/i.test(svaOverwrite.message)
          && fs.readFileSync(svaPath, "utf8") === svaBeforeExclusive,
        JSON.stringify({
          ok: svaOverwrite.ok,
          message: svaOverwrite.message,
        }),
      );
    } finally {
      installedSvaController.dispose();
    }
    const veribleSyntaxPath = path.join(
      request.expected.veribleDirectory,
      "verible-verilog-syntax",
    );
    linuxPath(veribleSyntaxPath, "Linux Verible syntax");
    const syntaxResult = await execFileAsync(
      veribleSyntaxPath,
      ["--export_json", "--printtree", svaPath],
      {
        encoding: "utf8",
        maxBuffer: 8 * 1024 * 1024,
        timeout: 20_000,
      },
    );
    check(
      "sva.veribleSyntax",
      syntaxResult.stdout.includes("wsl_remote_sva")
        && syntaxResult.stdout.length > 0,
      syntaxResult.stdout.slice(0, 800),
    );
    evidence.remoteWaveformSva = {
      jwave: jwavePath,
      jwaveVersion: jwaveDocument.version,
      waveform: {
        surface: waveformReport.surface,
        visible: waveformReport.visible,
        svgLength: waveformReport.render.svg.length,
        width: waveformReport.render.width,
        height: waveformReport.render.height,
        colorTheme: waveformReport.render.colorTheme,
        backgroundTransparent:
          waveformReport.render.backgroundTransparent,
        contrastRatio: waveformReport.render.contrastRatio,
        pngPath,
        pngBytes: png.length,
        svgPath,
      },
      sva: {
        probe: "installed-root SvaController",
        controllerPath: svaControllerPath,
        installedRootClassProbes: [
          "sva.explicitSuccess",
          "sva.explicitWrapper",
          "sva.exportRemote",
          "sva.exclusiveTarget",
        ],
        realToolChecks: ["sva.veribleSyntax"],
        globalSvaInteractive: "not tested",
        invocation: {
          resource: jwaveUri.toString(),
          sampling,
          reset,
          useMetadata: false,
          wrapInModule: true,
          moduleName: "wsl_remote_sva",
          signalDeclarations,
        },
        sampling,
        reset,
        moduleName: "wsl_remote_sva",
        previewLength: svaPreview.preview.length,
        path: svaPath,
        exportMessage: svaExport.message,
        exclusiveTargetMessage: svaOverwrite.message,
        bytesPreservedAfterExclusive:
          fs.readFileSync(svaPath, "utf8") === svaBeforeExclusive,
        syntax: {
          executable: veribleSyntaxPath,
          stdoutLength: syntaxResult.stdout.length,
        },
      },
      clipboard: "not tested",
    };

    const installerPath = path.join(
      product.extensionPath,
      "dist",
      "tools",
      "installer.js",
    );
    const manifestPath = path.join(
      product.extensionPath,
      "resources",
      "tools",
      "manifest.json",
    );
    check("cache.installerPresent", fs.existsSync(installerPath), installerPath);
    check("cache.manifestPresent", fs.existsSync(manifestPath), manifestPath);
    const installerModule = require(installerPath);
    check(
      "cache.installerExport",
      typeof installerModule.ToolInstaller === "function",
      typeof installerModule.ToolInstaller,
    );
    const installer = new installerModule.ToolInstaller({
      manifestPath,
      storageRoot: request.cacheRoot,
      platform: "linux",
      arch: "x64",
      linuxLibc: "gnu",
    });
    const manifest = await installer.manifestSummary();
    const descriptor = manifest.tools.find((tool) => tool.id === "verible");
    check(
      "cache.version",
      descriptor?.version === request.expected.veribleVersion,
      `${String(descriptor?.version)} != ${request.expected.veribleVersion}`,
    );
    const installed = await installer.install("verible", {
      version: request.expected.veribleVersion,
      archivePath: request.expected.veribleArchivePath,
      offline: true,
    });
    const verified = await installer.verifyCache("verible");
    check(
      "cache.verified",
      verified.verified === true,
      verified.verified ? "verified" : verified.diagnostic,
    );
    const resolution = await installer.resolveExecutable({
      toolId: "verible",
      executableName: "verible-verilog-format",
    });
    check("cache.source", resolution.source === "cache", String(resolution.source));
    linuxPath(resolution.executable, "Cached Verible formatter");
    const versionResult = await execFileAsync(
      resolution.executable,
      ["--version"],
      {
        encoding: "utf8",
        maxBuffer: 4 * 1024 * 1024,
        timeout: 10_000,
      },
    );
    check(
      "cache.versionProbe",
      versionResult.stdout.includes(request.expected.veribleVersion),
      versionResult.stdout.trim(),
    );
    linuxPath(request.cacheRoot, "Run-local cache");
    evidence.managedCache = {
      manifestPath,
      archivePath: request.expected.veribleArchivePath,
      storageRoot: request.cacheRoot,
      changed: installed.changed,
      installed: installed.installed,
      verification: verified,
      resolution,
      versionOutput: versionResult.stdout.trim(),
    };

    const { runPinCheckRemoteProbe } = require("./pincheck-probe.cjs");
    await runPinCheckRemoteProbe({ rootOne, rootTwo, product, api, check, evidence });

    const linuxPaths = [
      process.execPath,
      product.extensionPath,
      rootOne.uri.fsPath,
      rootTwo.uri.fsPath,
      lspReports.one.executable,
      lspReports.two.executable,
      ...(request.expected.realVhdlLs === undefined
        ? []
        : [
            request.expected.realVhdlLs.executable,
            request.expected.realVhdlLs.libraries,
          ]),
      resolution.executable,
      installed.installed.readyPath,
      request.cacheRoot,
    ];
    check(
      "paths.allLinux",
      linuxPaths.every((value) =>
        value.startsWith("/") && !/^[A-Za-z]:[\\/]/.test(value)),
      JSON.stringify(linuxPaths),
    );
    evidence.paths = linuxPaths;
    evidence.timings = {
      startedAt: evidence.startedAt,
      completedAt: new Date().toISOString(),
    };

    return {
      protocolVersion: 1,
      passed: true,
      checks,
      evidence,
    };
  } catch (error) {
    return {
      protocolVersion: 1,
      passed: false,
      checks,
      evidence,
      failure: error instanceof Error
        ? { message: error.message, stack: error.stack }
        : { message: String(error) },
      completedAt: new Date().toISOString(),
    };
  }
}

async function activate() {
  const requestFile = findRequest();
  if (!requestFile) return;
  let result;
  try {
    result = await runAcceptance(requestFile);
  } catch (error) {
    result = {
      protocolVersion: 1,
      passed: false,
      checks: [],
      evidence: {},
      failure: {
        message: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : undefined,
      },
      completedAt: new Date().toISOString(),
    };
  } finally {
    try {
      writeJsonAtomic(requestFile.value.resultPath, result);
      const holdAfterResultMs = testHookMilliseconds(
        requestFile.value,
        "holdAfterResultMs",
      );
      if (holdAfterResultMs > 0) {
        await delay(holdAfterResultMs);
      }
    } finally {
      void vscode.commands.executeCommand("workbench.action.quit");
    }
  }
}

exports.activate = () => {
  setTimeout(() => {
    void activate();
  }, 0);
};

exports.deactivate = () => {};
