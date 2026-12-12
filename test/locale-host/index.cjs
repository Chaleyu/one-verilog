const vscode = require("vscode");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {
  activateExtensionFromRoot,
  normalizedPath,
} = require("../host/assert-extension-root.cjs");

function requiredEnvironment(name) {
  const value = process.env[name];
  assert.ok(value, `Missing environment variable ${name}`);
  return value;
}

function commandTitle(manifest, commandId) {
  const command = manifest.contributes?.commands?.find(
    (item) => item.command === commandId,
  );
  assert.ok(command, `Localized manifest command missing: ${commandId}`);
  return command.title;
}

function containerTitle(manifest, containerId) {
  const containers = Object.values(
    manifest.contributes?.viewsContainers ?? {},
  ).flat();
  const container = containers.find((item) => item.id === containerId);
  assert.ok(container, `Localized manifest view container missing: ${containerId}`);
  return container.title;
}

function viewName(manifest, viewId) {
  const views = Object.values(manifest.contributes?.views ?? {}).flat();
  const view = views.find((item) => item.id === viewId);
  assert.ok(view, `Localized manifest view missing: ${viewId}`);
  return view.name;
}

function settingDescription(manifest, settingId) {
  const description =
    manifest.contributes?.configuration?.properties?.[settingId]?.description;
  assert.equal(typeof description, "string");
  return description;
}

function resolvedManifestString(value, label) {
  assert.equal(typeof value, "string", `${label} must be a string`);
  assert.ok(value.trim(), `${label} cannot be empty`);
  assert.doesNotMatch(value, /^%.*%$/u, `${label} was not resolved by VS Code NLS`);
  return value;
}

function resolvedCommandTitle(value, label) {
  if (typeof value === "string") {
    return {
      form: "string",
      value: resolvedManifestString(value, label),
      original: undefined,
    };
  }
  assert.equal(
    value !== null && typeof value === "object" && !Array.isArray(value),
    true,
    `${label} must be a string or localized command title object`,
  );
  assert.equal(typeof value.value, "string", `${label}.value must be a string`);
  assert.equal(
    typeof value.original,
    "string",
    `${label}.original must be a string`,
  );
  resolvedManifestString(value.value, `${label}.value`);
  resolvedManifestString(value.original, `${label}.original`);
  return {
    form: "localized-object",
    value: value.value,
    original: value.original,
  };
}

exports.run = async function run() {
  const extensionRoot = path.resolve(
    requiredEnvironment("HDL_LOCALE_EXTENSION_ROOT"),
  );
  const expectedExtensionRoot = path.resolve(
    requiredEnvironment("HDL_LOCALE_EXPECTED_EXTENSION_ROOT"),
  );
  const output = requiredEnvironment("HDL_LOCALE_OUTPUT");
  const expectedLanguage = requiredEnvironment("HDL_LOCALE_EXPECTED_LANGUAGE");
  const hostMode = requiredEnvironment("HDL_LOCALE_HOST_MODE");
  const manifest = JSON.parse(
    fs.readFileSync(path.join(extensionRoot, "package.json"), "utf8"),
  );
  const fallbackNls = JSON.parse(
    fs.readFileSync(path.join(extensionRoot, "package.nls.json"), "utf8"),
  );
  const extensionId = `${manifest.publisher}.${manifest.name}`;
  const extension = vscode.extensions.getExtension(extensionId);
  const languagePackExtension = vscode.extensions.getExtension(
    "ms-ceintl.vscode-language-pack-zh-hans",
  );
  assert.ok(extension, `Extension was not loaded: ${extensionId}`);

  try {
    assert.equal(vscode.workspace.isTrusted, false, "Locale checks use a restricted workspace");
    const activated = hostMode === "installed-vsix"
      ? await activateExtensionFromRoot({
        extensionId,
        extensionRoot: expectedExtensionRoot,
      })
      : {
        api: await extension.activate(),
        extension,
      };
    if (hostMode !== "installed-vsix") {
      assert.equal(
        normalizedPath(extension.extensionPath),
        normalizedPath(expectedExtensionRoot),
        "Development extensionPath does not match the repository root",
      );
      assert.equal(
        normalizedPath(extension.extensionUri.fsPath),
        normalizedPath(expectedExtensionRoot),
        "Development extensionUri does not match the repository root",
      );
    }
    assert.ok(activated.api, "Extension API is missing");
    assert.equal(vscode.env.language, expectedLanguage);
    assert.equal(
      path.resolve(extension.extensionPath),
      expectedExtensionRoot,
    );

    const localizedManifest = extension.packageJSON;
    assert.equal(localizedManifest.name, manifest.name);
    assert.equal(localizedManifest.displayName, "One Verilog");

    const localizedCommands = localizedManifest.contributes?.commands ?? [];
    const localizedContainers = Object.values(
      localizedManifest.contributes?.viewsContainers ?? {},
    ).flat();
    const localizedViews = Object.values(
      localizedManifest.contributes?.views ?? {},
    ).flat();
    const localizedSettings = Object.entries(
      localizedManifest.contributes?.configuration?.properties ?? {},
    );
    const ids = (items, key) => items.map((item) => item[key]).sort();
    assert.deepEqual(
      ids(localizedCommands, "command"),
      ids(manifest.contributes.commands, "command"),
    );
    assert.deepEqual(
      ids(localizedContainers, "id"),
      ids(Object.values(manifest.contributes.viewsContainers).flat(), "id"),
    );
    assert.deepEqual(
      ids(localizedViews, "id"),
      ids(Object.values(manifest.contributes.views).flat(), "id"),
    );
    assert.deepEqual(
      localizedSettings.map(([key]) => key).sort(),
      Object.keys(manifest.contributes.configuration.properties).sort(),
    );

    for (const command of localizedCommands) {
      const sourceCommand = manifest.contributes.commands.find(
        (item) => item.command === command.command,
      );
      assert.ok(sourceCommand);
      const match = /^%([^%]+)%$/u.exec(sourceCommand.title);
      assert.ok(match, `Source command title is not an NLS key: ${command.command}`);
      const originalTitle = fallbackNls[match[1]];
      assert.equal(typeof originalTitle, "string");
      const title = resolvedCommandTitle(
        command.title,
        `command ${command.command} title`,
      );
      if (expectedLanguage === "zh-cn") {
        assert.equal(title.form, "localized-object");
        assert.equal(title.original, originalTitle);
        assert.notEqual(title.value, title.original);
      } else {
        assert.equal(title.form, "string");
        assert.equal(title.value, originalTitle);
        assert.equal(title.original, undefined);
      }
      assert.equal(command.category, "One Verilog");
    }
    for (const container of localizedContainers) {
      resolvedManifestString(
        container.title,
        `view container ${container.id} title`,
      );
    }
    for (const view of localizedViews) {
      resolvedManifestString(view.name, `view ${view.id} name`);
    }
    for (const [key, setting] of localizedSettings) {
      resolvedManifestString(
        setting.description,
        `setting ${key} description`,
      );
    }

    assert.equal(localizedManifest.contributes.configuration.title, "One Verilog");
    const config = vscode.workspace.getConfiguration("OneVerilog");
    for (const [key] of localizedSettings) {
      assert.match(key, /^OneVerilog[.]/u);
      assert.ok(config.inspect(key.slice("OneVerilog.".length)), "Unregistered setting: " + key);
    }
    const registeredCommands = await vscode.commands.getCommands(true);
    for (const command of manifest.contributes.commands) {
      assert.ok(
        registeredCommands.includes(command.command),
        `Command was not registered: ${command.command}`,
      );
    }

    const expectedLabels = expectedLanguage === "zh-cn"
      ? {
        command: {
          value: "重启语言服务",
          original: "Restart Language Services",
          form: "localized-object",
        },
        container: "波形",
        view: "HDL 静态层次",
        setting: "用于 SVA 采样的显式 SystemVerilog 时钟信号。留空时会交互询问，除非波形元数据提供了该信息。",
      }
      : {
        command: {
          value: "Restart Language Services",
          original: undefined,
          form: "string",
        },
        container: "Waveform",
        view: "HDL Static Hierarchy",
        setting: "Explicit SystemVerilog clock signal used for SVA sampling. Empty asks interactively unless waveform metadata supplies it.",
      };
    const commandSample = resolvedCommandTitle(
      commandTitle(localizedManifest, "OneVerilog.restartLanguageServices"),
      "sample command title",
    );
    assert.deepEqual(commandSample, expectedLabels.command);
    assert.equal(
      containerTitle(localizedManifest, "OneVerilog-waveform"),
      expectedLabels.container,
    );
    assert.equal(
      viewName(localizedManifest, "OneVerilog.project"),
      expectedLabels.view,
    );
    assert.equal(
      settingDescription(
        localizedManifest,
        "OneVerilog.sva.sampling.clock",
      ),
      expectedLabels.setting,
    );

    fs.writeFileSync(output, JSON.stringify({
      passed: true,
      verificationScope:
        "vscode.env.language, localized extension.packageJSON, and command registration",
      visibleUiVerified: false,
      hostMode,
      workspaceTrusted: vscode.workspace.isTrusted,
      language: vscode.env.language,
      languagePackLoaded: Boolean(languagePackExtension),
      languagePackPath: languagePackExtension?.extensionPath,
      extensionId,
      extensionVersion: extension.packageJSON.version,
      extensionPath: extension.extensionPath,
      localizedManifest: {
        commands: localizedCommands.length,
        viewContainers: localizedContainers.length,
        views: localizedViews.length,
        settingDescriptions: localizedSettings.length,
        command: commandSample,
        container: expectedLabels.container,
        view: expectedLabels.view,
        setting: expectedLabels.setting,
      },
      registeredCommands: manifest.contributes.commands.map(
        (command) => command.command,
      ),
    }, null, 2));
  } catch (error) {
    fs.writeFileSync(output, JSON.stringify({
      passed: false,
      verificationScope:
        "vscode.env.language, localized extension.packageJSON, and command registration",
      visibleUiVerified: false,
      hostMode,
      language: vscode.env.language,
      languagePackLoaded: Boolean(languagePackExtension),
      languagePackPath: languagePackExtension?.extensionPath,
      extensionRoot,
      expectedExtensionRoot,
      error: String(error),
      stack: error.stack,
    }, null, 2));
    throw error;
  }
};
