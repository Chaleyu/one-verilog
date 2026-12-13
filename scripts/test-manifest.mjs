import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { validateInternalIncludes } from "./grammar-tools.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const readJson = async (path) => JSON.parse(await readFile(join(root, path), "utf8"));
const hashFile = async (path) => createHash("sha256")
  .update(await readFile(join(root, path)))
  .digest("hex");
const manifest = await readJson("package.json");
// Additions are compatible. Removals and setting type changes need a new major.
const baseline = await readJson("test/contract-1.json");
assert.equal(manifest.publisher + "." + manifest.name, "chale.one-hdl");
assert.equal(manifest.displayName, "One HDL");
const publicCommands = new Set(manifest.contributes.commands.map(item => item.command));
for (const command of baseline.commands) assert.ok(publicCommands.has(command), command);
for (const [key, type] of Object.entries(baseline.settings)) {
  assert.deepEqual(manifest.contributes.configuration.properties[key]?.type, type, key);
}
const coreCargo = await readFile(join(root, "core/Cargo.toml"), "utf8");
assert.equal(coreCargo.match(/^version = "([^"]+)"$/m)?.[1], manifest.version, "Core version mismatch");
const repository = new URL(manifest.repository.url);
assert.equal(repository.protocol, "https:");
assert.equal(repository.hostname, "github.com");
const repositoryBase = repository.href.replace(/\.git$/u, "");
assert.equal(manifest.homepage, repositoryBase + "#readme");
assert.equal(manifest.bugs.url, repositoryBase + "/issues");
assert.ok(manifest.description.trim(), "Marketplace description is required");
assert.ok(manifest.categories.includes("Programming Languages"));
assert.ok(manifest.keywords.length > 0 && manifest.keywords.length <= 30);
const keywords = manifest.keywords.map(word => word.trim().toLowerCase());
assert.ok(!keywords.includes("") && new Set(keywords).size === keywords.length,
  "Marketplace keywords must be nonempty and unique");
const minimumVSCode = manifest.engines.vscode.replace(/^\^/u, "");
for (const file of ["README.md", "docs/user-guide.zh-CN.md", "docs/user-guide.en.md"]) {
  const guide = await readFile(join(root, file), "utf8");
  assert.ok(guide.includes(repositoryBase + "/releases/tag/v" + manifest.version),
    file + " must link to the current GitHub release");
  assert.ok(guide.includes("VS Code " + minimumVSCode), file + " must document the VS Code minimum version");
}
const changelog = await readFile(join(root, "CHANGELOG.md"), "utf8");
const contributes = manifest.contributes ?? {};
const [englishNls, simplifiedChineseNls] = await Promise.all([
  readJson("package.nls.json"),
  readJson("package.nls.zh-cn.json"),
]);

const nlsKeyFromValue = (value, label) => {
  assert.equal(typeof value, "string", `${label} must be a string`);
  const match = /^%([^%]+)%$/u.exec(value);
  assert.ok(match, `${label} must be a manifest NLS placeholder`);
  return match[1];
};
const nlsReferences = [
  ...(contributes.commands ?? []).map((command) =>
    nlsKeyFromValue(command.title, `commands.${command.command}.title`)),
  ...contributes.viewsWelcome.map(item => nlsKeyFromValue(item.contents, item.view)),
  ...Object.values(contributes.viewsContainers ?? {}).flat().map((container) =>
    nlsKeyFromValue(
      container.title,
      `viewsContainers.${container.id}.title`,
    )),
  ...Object.values(contributes.views ?? {}).flat().map((view) =>
    nlsKeyFromValue(view.name, `views.${view.id}.name`)),
  ...Object.entries(contributes.configuration?.properties ?? {}).map(
    ([key, property]) =>
      nlsKeyFromValue(
        property.description,
        `configuration.${key}.description`,
      ),
  ),
];
const uniqueNlsReferences = [...new Set(nlsReferences)].sort();
assert.equal(nlsReferences.length, 162, "Expected 162 localized manifest strings");
assert.equal(
  new Set(nlsReferences).size,
  nlsReferences.length,
  "Manifest NLS placeholders must be unique",
);
assert.deepEqual(
  Object.keys(englishNls).sort(),
  uniqueNlsReferences,
  "English NLS keys must exactly cover manifest placeholders",
);
assert.deepEqual(
  Object.keys(simplifiedChineseNls).sort(),
  uniqueNlsReferences,
  "Simplified Chinese NLS keys must exactly cover manifest placeholders",
);
for (const key of uniqueNlsReferences) {
  assert.equal(
    typeof englishNls[key],
    "string",
    `English NLS value must be a string: ${key}`,
  );
  assert.ok(englishNls[key].trim(), `English NLS value cannot be empty: ${key}`);
  assert.equal(
    typeof simplifiedChineseNls[key],
    "string",
    `Simplified Chinese NLS value must be a string: ${key}`,
  );
  assert.ok(
    simplifiedChineseNls[key].trim(),
    `Simplified Chinese NLS value cannot be empty: ${key}`,
  );
}

const displayBrand = "One HDL";
assert.equal(manifest.name, "one-hdl");
assert.match(manifest.name, /^[a-z0-9][a-z0-9-]*$/i, "VSIX name must be a dot-free slug");
assert.equal(manifest.displayName, displayBrand);
assert.equal(manifest.icon, "resources/icon.png");
const icon = await readFile(join(root, manifest.icon));
assert.equal(icon.subarray(0, 8).toString("hex"), "89504e470d0a1a0a", "Expected a PNG extension icon");
assert.deepEqual([icon.readUInt32BE(16), icon.readUInt32BE(20)], [256, 256]);
assert.equal(icon[25], 6, "The extension icon must be an RGBA PNG");
assert.equal(`${manifest.publisher}.${manifest.name}`, "chale.one-hdl");
assert.equal(contributes.configuration?.title, displayBrand);
for (const { command } of contributes.commands) {
  assert.match(command, /^OneHDL[.]/u, "Unexpected command namespace: " + command);
}
for (const key of Object.keys(contributes.configuration.properties)) {
  assert.match(key, /^OneHDL[.]/u, "Unexpected setting namespace: " + key);
}
assert.ok(
  contributes.commands?.every((command) => command.category === displayBrand),
  "Every contributed command must use the One HDL display brand",
);
assert.equal(manifest.main, "./dist/extension.js");
assert.ok(manifest.scripts?.package, "package script must exist");
assert.ok(manifest.scripts?.["test:grammar"], "grammar test script must exist");
assert.ok(manifest.scripts?.["test:integration"], "integration test script must exist");
assert.ok(manifest.scripts?.["test:verible"], "real Verible test script must exist");
assert.ok(manifest.scripts?.["test:project"], "project test script must exist");
assert.ok(manifest.scripts?.["test:generation"], "generation test script must exist");
assert.ok(
  manifest.scripts?.["test:generation-host"],
  "generation host test script must exist",
);
assert.ok(manifest.scripts?.["test:sva"], "SVA test script must exist");
assert.ok(
  manifest.scripts?.["test:sva-host"],
  "SVA host test script must exist",
);
assert.ok(
  manifest.scripts?.["test:validation"],
  "validation test script must exist",
);
assert.ok(
  manifest.scripts?.["test:pincheck"],
  "pin-check test script must exist",
);
assert.ok(
  manifest.scripts?.["test:pincheck-host"],
  "pin-check host test script must exist",
);
assert.ok(
  manifest.scripts?.["test:validation-host"],
  "validation host test script must exist",
);
assert.ok(manifest.scripts?.["test:tools"], "tool distribution test script must exist");
assert.ok(
  manifest.scripts?.["test:tools-host"],
  "tool installation host test script must exist",
);
assert.ok(manifest.scripts?.["test:vivado"], "Vivado test script must exist");
assert.ok(
  manifest.scripts?.["test:vivado-host"],
  "Vivado host test script must exist",
);
assert.ok(
  manifest.scripts?.["test:constraints"],
  "constraint conversion test script must exist",
);
assert.ok(
  manifest.scripts?.["test:constraints-host"],
  "constraint conversion host test script must exist",
);
assert.ok(manifest.scripts?.["test:waveform"], "waveform test script must exist");
assert.ok(
  manifest.scripts?.["test:waveform-host"],
  "waveform host test script must exist",
);
assert.match(
  manifest.scripts?.test,
  /test:generation(?:\s|$)/,
  "the main test aggregate must include generation tests",
);
assert.match(
  manifest.scripts?.test,
  /test:sva(?:\s|$)/,
  "the main test aggregate must include SVA tests",
);
assert.match(
  manifest.scripts?.test,
  /test:validation(?:\s|$)/,
  "the main test aggregate must include validation tests",
);
assert.match(
  manifest.scripts?.test,
  /test:tools(?:\s|$)/,
  "the main test aggregate must include tool distribution tests",
);
assert.match(
  manifest.scripts?.test,
  /test:constraints(?:\s|$)/,
  "the main test aggregate must include constraint conversion tests",
);
assert.match(
  manifest.scripts?.check,
  /test:generation-host/,
  "the check aggregate must include the generation host suite",
);
assert.match(
  manifest.scripts?.check,
  /test:sva-host/,
  "the check aggregate must include the SVA host suite",
);
assert.match(
  manifest.scripts?.check,
  /test:validation-host/,
  "the check aggregate must include the validation host suite",
);
assert.match(
  manifest.scripts?.check,
  /test:tools-host/,
  "the check aggregate must include the tool installation host suite",
);
assert.match(
  manifest.scripts?.check,
  /test:vivado-host/,
  "the check aggregate must include the Vivado host suite",
);
assert.match(
  manifest.scripts?.check,
  /test:constraints-host/,
  "the check aggregate must include the constraint conversion host suite",
);
assert.match(
  manifest.scripts?.test,
  /test:waveform(?:\s|$)/,
  "the main test aggregate must include waveform tests",
);
assert.match(
  manifest.scripts?.check,
  /test:waveform-host/,
  "the check aggregate must include the waveform host suite",
);
assert.match(
  manifest.scripts?.["test:project"],
  /test\/project\/compilation-plan\.test\.mjs/,
  "project tests must include compilation planning",
);
assert.match(
  manifest.scripts?.["test:project"],
  /test\/project\/project-file-tree\.test\.mjs/,
  "project tests must include the project file tree",
);
const stableSemverPattern =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u;
assert.match(
  manifest.version,
  stableSemverPattern,
  "package version must be stable major.minor.patch",
);
const releases = [...changelog.matchAll(/^##\s+(\S+)\s+-\s+\d{4}-\d{2}-\d{2}\s*$/gmu)].map(match => match[1]);
assert.equal(new Set(releases).size, releases.length, "Each release must have a single CHANGELOG entry");
const latestChangelogVersion = releases[0];
assert.ok(latestChangelogVersion, "CHANGELOG must start with a dated version");
assert.match(
  latestChangelogVersion,
  stableSemverPattern,
  "latest CHANGELOG version must be stable major.minor.patch",
);
assert.equal(
  manifest.version,
  latestChangelogVersion,
  "package version must match the latest CHANGELOG version",
);
assert.deepEqual(manifest.extensionKind, ["workspace"]);
assert.equal(manifest.dependencies?.["vscode-languageclient"], "9.0.1");
assert.equal(manifest.dependencies?.wavedrom, "3.7.0");
assert.equal(manifest.dependencies?.["@vscode/codicons"], "0.0.46-24");
assert.ok(manifest.scripts.compile.includes("bundle-lsp"));
assert.ok(manifest.scripts.compile.includes("bundle-waveform"));
assert.ok(manifest.scripts["check-types"].includes("waveform/webview/tsconfig.json"));
assert.equal(manifest.activationEvents.includes("onCommand:OneHDL.doctor"), true);
assert.ok(
  contributes.commands?.some((command) => command.command === "OneHDL.doctor"),
  "doctor command contribution",
);
for (const command of [
  "OneHDL.initializeProject",
  "OneHDL.refreshHierarchy",
  "OneHDL.setTop",
  "OneHDL.clearTop",
  "OneHDL.generateInstantiation",
  "OneHDL.copyInstantiation",
  "OneHDL.insertInstantiationPreview",
  "OneHDL.convertUcfToXdc",
  "OneHDL.saveConvertedXdc",
  "OneHDL.generateTestbench",
  "OneHDL.generateSimulationTask",
  "OneHDL.previewConfigurationMigration",
  "OneHDL.openWaveformPreview",
  "OneHDL.openWaveformPreviewInEditor",
  "OneHDL.toggleWaveformLivePreview",
  "OneHDL.generateSvaFromWaveform",
  "OneHDL.exportSvaFromWaveform",
  "OneHDL.createSpiWaveTemplate",
  "OneHDL.validation.runDocument",
  "OneHDL.validation.runAll",
  "OneHDL.validation.stop",
  "OneHDL.validation.availability",
  "OneHDL.pinCheck.check",
  "OneHDL.pinCheck.query",
  "OneHDL.pinCheck.prepare",
  "OneHDL.pinCheck.run",
  "OneHDL.pinCheck.savePrepared",
  "OneHDL.pinCheck.stop",
  "OneHDL.installTools",
  "OneHDL.toolStatus",
  "OneHDL.verifyTools",
  "OneHDL.rollbackTool",
  "OneHDL.cancelToolOperation",
  "OneHDL.slang.evidence",
  "OneHDL.core.designHierarchy",
  "OneHDL.core.checkProject",
  "OneHDL.core.report",
  "OneHDL.core.restart",
  "OneHDL.scala.structure",
  "OneHDL.scala.hierarchy",
  "OneHDL.scala.rtl",
  "OneHDL.core.definition",
  "OneHDL.core.references",
  "OneHDL.showVivadoHelp",
  "OneHDL.vivadoHelp.goBack",
  "OneHDL.vivadoHelp.goForward",
  "OneHDL.vivadoHelp.toggleLanguage",
]) {
  assert.ok(
    contributes.commands?.some((item) => item.command === command),
    `missing command contribution: ${command}`,
  );
}
for (const command of [
  "OneHDL.generateInstantiation",
  "OneHDL.copyInstantiation",
  "OneHDL.insertInstantiationPreview",
  "OneHDL.convertUcfToXdc",
  "OneHDL.saveConvertedXdc",
  "OneHDL.generateTestbench",
  "OneHDL.generateSimulationTask",
  "OneHDL.previewConfigurationMigration",
  "OneHDL.openWaveformPreview",
  "OneHDL.openWaveformPreviewInEditor",
  "OneHDL.toggleWaveformLivePreview",
  "OneHDL.generateSvaFromWaveform",
  "OneHDL.exportSvaFromWaveform",
  "OneHDL.createSpiWaveTemplate",
  "OneHDL.validation.runDocument",
  "OneHDL.validation.runAll",
  "OneHDL.validation.stop",
  "OneHDL.validation.availability",
  "OneHDL.pinCheck.check",
  "OneHDL.pinCheck.query",
  "OneHDL.pinCheck.prepare",
  "OneHDL.pinCheck.run",
  "OneHDL.pinCheck.savePrepared",
  "OneHDL.pinCheck.stop",
  "OneHDL.installTools",
  "OneHDL.toolStatus",
  "OneHDL.verifyTools",
  "OneHDL.rollbackTool",
  "OneHDL.cancelToolOperation",
  "OneHDL.slang.evidence",
  "OneHDL.core.designHierarchy",
  "OneHDL.core.checkProject",
  "OneHDL.core.report",
  "OneHDL.core.restart",
  "OneHDL.scala.structure",
  "OneHDL.scala.hierarchy",
  "OneHDL.scala.rtl",
  "OneHDL.core.definition",
  "OneHDL.core.references",
  "OneHDL.showVivadoHelp",
  "OneHDL.vivadoHelp.goBack",
  "OneHDL.vivadoHelp.goForward",
  "OneHDL.vivadoHelp.toggleLanguage",
]) {
  assert.ok(
    manifest.activationEvents.includes(`onCommand:${command}`),
    `missing activation event: ${command}`,
  );
}
const waveformEditorMenu = contributes.menus?.["editor/title"]?.find(
  (item) => item.command === "OneHDL.openWaveformPreview",
);
assert.equal(waveformEditorMenu?.when, "resourceExtname == .jwave");
const editableHdlWhen =
  "resourceScheme =~ /^(file|vscode-remote)$/ && editorLangId =~ /^(verilog|systemverilog)$/";
const editorContextMenus = contributes.menus?.["editor/context"];
assert.ok(
  editorContextMenus?.some((item) =>
    item.command === "OneHDL.generateInstantiation"
    && item.when === editableHdlWhen),
  "Generate Instantiation must be discoverable from the HDL editor context menu",
);
assert.ok(
  editorContextMenus?.some((item) =>
    item.command === "OneHDL.copyInstantiation"
    && item.when === editableHdlWhen),
  "Copy Instantiation must be discoverable from the HDL editor context menu",
);
assert.ok(
  editorContextMenus?.some((item) =>
    item.command === "OneHDL.insertInstantiationPreview"
    && item.when?.includes("OneHDL.instantiationPreviewAvailable")),
  "Insert Instantiation Preview must be context-menu gated to reviewed previews",
);
assert.equal(contributes.formatters, undefined, "JSON formatter must remain built-in");
assert.equal(
  contributes.commands?.find((item) =>
    item.command === "OneHDL.generateInstantiation")?.icon,
  "$(symbol-snippet)",
);
assert.equal(
  contributes.commands?.find((item) =>
    item.command === "OneHDL.copyInstantiation")?.icon,
  "$(copy)",
);
assert.equal(
  contributes.commands?.find((item) =>
    item.command === "OneHDL.insertInstantiationPreview")?.icon,
  "$(insert)",
);
assert.equal(
  contributes.commands?.find((item) =>
    item.command === "OneHDL.convertUcfToXdc")?.icon,
  "$(arrow-swap)",
);
assert.equal(
  contributes.commands?.find((item) =>
    item.command === "OneHDL.saveConvertedXdc")?.icon,
  "$(save)",
);
assert.equal(
  contributes.commands?.find((item) =>
    item.command === "OneHDL.openWaveformPreview")?.icon,
  "$(pulse)",
);
assert.equal(
  contributes.commands?.find((item) =>
    item.command === "OneHDL.openWaveformPreviewInEditor")?.icon,
  "$(pulse)",
);
assert.equal(
  contributes.commands?.find((item) =>
    item.command === "OneHDL.toggleWaveformLivePreview")?.icon,
  "$(pulse)",
);
assert.equal(
  contributes.commands?.find((item) =>
    item.command === "OneHDL.generateSvaFromWaveform")?.icon,
  "$(checklist)",
);
assert.equal(
  contributes.commands?.find((item) =>
    item.command === "OneHDL.exportSvaFromWaveform")?.icon,
  "$(export)",
);
assert.equal(
  contributes.commands?.find((item) =>
    item.command === "OneHDL.createSpiWaveTemplate")?.icon,
  "$(beaker)",
);
assert.equal(
  contributes.commands?.find((item) =>
    item.command === "OneHDL.validation.runDocument")?.icon,
  "$(check)",
);
assert.equal(
  contributes.commands?.find((item) =>
    item.command === "OneHDL.installTools")?.icon,
  "$(cloud-download)",
);
assert.equal(
  contributes.commands?.find((item) =>
    item.command === "OneHDL.verifyTools")?.icon,
  "$(verified)",
);
assert.equal(
  contributes.commands?.find((item) =>
    item.command === "OneHDL.showVivadoHelp")?.icon,
  "$(book)",
);
const jwaveLanguage = contributes.languages?.find(
  (item) => item.id === "json" && item.extensions?.includes(".jwave"),
);
assert.ok(jwaveLanguage, "the JSON language must add the .jwave extension");
assert.deepEqual(jwaveLanguage.extensions, [".jwave"]);
assert.equal(
  contributes.jsonValidation?.some((item) =>
    item.fileMatch === "*.jwave"
    && item.url === "./resources/schemas/jwave.schema.json"),
  true,
  "JWave JSON schema contribution",
);
await readJson("resources/schemas/jwave.schema.json");
await readFile(join(root, "resources/waveform/THIRD_PARTY_NOTICES.md"), "utf8");
assert.ok(contributes.keybindings.some(binding =>
  binding.command === "OneHDL.project.jumpToSelected" && binding.key === "F7" &&
  binding.when === "focusedView == OneHDL.project && listFocus && !inputFocus"),
  "F7 must only open the selected node in the focused project tree");
assert.deepEqual(contributes.views.explorer, [{
  id: "OneHDL.project",
  name: "%view.OneHDL.project.name%",
  when: "workspaceFolderCount > 0",
}], "One native Explorer tree for design, files and trace");
for (const item of [...contributes.menus["view/title"], ...contributes.menus["view/item/context"]]) {
  if (item.command.startsWith("OneHDL.slang.")) {
    assert.match(item.when, /^view == OneHDL\.project && isWorkspaceTrusted/);
  }
}
for (const mode of ["showFiles", "showHierarchy", "showStatic"]) {
  assert.ok(contributes.menus["view/title"].some(item =>
    item.command === "OneHDL.project." + mode && item.when.startsWith("view == OneHDL.project")));
}
assert.ok(
  contributes.viewsContainers?.panel?.some((container) =>
    container.id === "OneHDL-waveform"
    && container.title === "%viewContainer.OneHDL-waveform.title%"
    && container.icon === "resources/waveform/pulse.svg"),
  "missing Waveform bottom panel container",
);
await readFile(join(root, "resources/waveform/pulse.svg"), "utf8");
await readFile(join(root, "resources/vivado/book.svg"), "utf8");
await readJson("resources/vivado/catalog-2024.2.json");
await readJson("resources/vivado/help-en-2024.2.json");
await readJson("resources/vivado/help-zh-cn-2024.2.json");
await readJson("resources/vivado/provenance.json");
await readFile(join(root, "resources/vivado/LICENSE.Gladtbam-MIT"), "utf8");
await readFile(join(root, "resources/vivado/NOTICE.md"), "utf8");
assert.ok(
  contributes.views?.["OneHDL-waveform"]?.some((view) =>
    view.type === "webview"
    && view.id === "OneHDL.waveformView"
    && view.name === "%view.OneHDL.waveformView.name%"
    && view.icon === "resources/waveform/pulse.svg"),
  "missing default Waveform WebviewView",
);
assert.ok(
  contributes.viewsContainers?.panel?.some((container) =>
    container.id === "OneHDL-vivado"
    && container.title === "%viewContainer.OneHDL-vivado.title%"
    && container.icon === "resources/vivado/book.svg"),
  "missing Vivado help bottom panel container",
);
assert.ok(
  contributes.views?.["OneHDL-vivado"]?.some((view) =>
    view.type === "webview"
    && view.id === "OneHDL.vivadoHelpView"
    && view.name === "%view.OneHDL.vivadoHelpView.name%"
    && view.icon === "resources/vivado/book.svg"),
  "missing Vivado help WebviewView",
);
for (const languageId of ["tcl", "xdc", "sdc"]) {
  assert.ok(
    contributes.languages?.some((language) =>
      language.id === languageId
      && language.extensions?.includes(`.${languageId}`)),
    `missing Vivado host language contribution: ${languageId}`,
  );
}
assert.ok(
  contributes.languages?.some((language) =>
    language.id === "ucf"
    && language.aliases?.includes("UCF")
    && language.extensions?.includes(".ucf")),
  "missing UCF language contribution",
);

const configuration = contributes.configuration?.properties;
assert.equal(configuration["OneHDL.core.projectDiagnostics"].scope, "machine");
assert.deepEqual(configuration["OneHDL.core.projectDiagnostics"].default, []);
assert.equal(configuration?.["OneHDL.verible.path"]?.type, "string");
assert.equal(configuration?.["OneHDL.verible.formatArgs"]?.type, "array");
assert.equal(configuration?.["OneHDL.tools.timeoutMs"]?.default, 10000);
assert.equal(configuration?.["OneHDL.verible.serverArgs"]?.type, "array");
assert.equal(configuration?.["OneHDL.languageServices.enabled"]?.default, true);
const backend = configuration["OneHDL.languageServices.backend"];
assert.equal(backend.default, "auto");
assert.deepEqual(backend.enum, ["auto", "slang", "verible"]);
assert.equal(backend.scope, "resource");
assert.equal(configuration["OneHDL.languageServices.slangServerPath"].scope, "resource");
assert.equal(configuration?.["OneHDL.project.exclude"]?.type, "array");
assert.equal(configuration?.["OneHDL.waveform.livePreviewDelayMs"]?.default, 180);
assert.equal(configuration?.["OneHDL.waveform.theme"], undefined);
assert.equal(configuration?.["OneHDL.waveform.skin"]?.default, "auto");
assert.deepEqual(
  configuration?.["OneHDL.waveform.skin"]?.enum,
  ["auto", "narrow", "narrower", "narrowerer"],
);
assert.equal(configuration?.["OneHDL.validation.verible.enabled"]?.type, "boolean");
assert.equal(configuration?.["OneHDL.validation.verible.enabled"]?.default, true);
assert.equal(configuration?.["OneHDL.validation.verible.enabled"]?.scope, "resource");
assert.equal(configuration?.["OneHDL.vivado.enabled"]?.type, "boolean");
assert.equal(configuration?.["OneHDL.vivado.enabled"]?.scope, "resource");
assert.deepEqual(
  configuration?.["OneHDL.vivado.language"]?.enum,
  ["auto", "en", "zh-cn"],
);
assert.deepEqual(
  configuration?.["OneHDL.vivado.version"]?.enum,
  ["2024.2"],
);
assert.deepEqual(
  configuration?.["OneHDL.vivado.help.autoOpen"]?.enum,
  ["onCompletion", "always", "never"],
);
for (const key of [
  "OneHDL.sva.sampling.clock",
  "OneHDL.sva.sampling.edge",
  "OneHDL.sva.sampling.period",
  "OneHDL.sva.sampling.phase",
  "OneHDL.sva.reset.enabled",
  "OneHDL.sva.reset.signal",
  "OneHDL.sva.reset.active",
  "OneHDL.sva.moduleName",
  "OneHDL.sva.flexibleBounds.minCycles",
  "OneHDL.sva.flexibleBounds.maxCycles",
]) {
  assert.equal(configuration?.[key]?.scope, "resource", `${key} scope`);
}
for (const key of [
  "OneHDL.sva.sampling.period",
  "OneHDL.sva.sampling.phase",
  "OneHDL.sva.flexibleBounds.minCycles",
  "OneHDL.sva.flexibleBounds.maxCycles",
]) {
  assert.deepEqual(
    configuration?.[key]?.type,
    ["integer", "null"],
    `${key} nullable integer type`,
  );
  assert.equal(
    configuration?.[key]?.default,
    null,
    `${key} must default to null`,
  );
}
assert.equal(
  configuration?.["OneHDL.sva.sampling.period"]?.minimum,
  1,
  "SVA sampling period must remain positive",
);
for (const backend of [
  "verible-syntax",
  "verible-lint",
  "xvlog",
  "vlog",
  "iverilog",
  "verilator",
  "slang",
]) {
  assert.equal(
    configuration?.[`OneHDL.validation.${backend}.enabled`]?.type,
    "boolean",
    `${backend} enabled type`,
  );
  assert.equal(
    configuration?.[`OneHDL.validation.${backend}.enabled`]?.scope,
    "resource",
    `${backend} enabled scope`,
  );
  assert.equal(
    configuration?.[`OneHDL.validation.${backend}.path`]?.type,
    "string",
    `${backend} path type`,
  );
  const args = configuration?.[`OneHDL.validation.${backend}.args`];
  assert.equal(args?.type, "array", `${backend} args type`);
  assert.deepEqual(args?.items, { type: "string" }, `${backend} args items`);
  assert.deepEqual(args?.default, [], `${backend} args default`);
  assert.equal(args?.scope, "resource", `${backend} args scope`);
}

const expectedLanguages = new Map([
  ["verilog", [".v", ".vh", ".vl"]],
  ["systemverilog", [".sv", ".svh"]],
]);

for (const [languageId, extensions] of expectedLanguages) {
  const language = contributes.languages?.find((item) => item.id === languageId);
  assert.ok(language, `missing language contribution: ${languageId}`);
  assert.deepEqual(language.extensions, extensions, `${languageId} extensions`);
  assert.ok(language.configuration, `${languageId} language configuration`);

  const configuration = await readJson(language.configuration.replace(/^\.\//, ""));
  assert.ok(configuration.comments?.lineComment, `${languageId} line comment`);
  assert.ok(Array.isArray(configuration.brackets), `${languageId} brackets`);

  const grammarContribution = contributes.grammars?.find((item) => item.language === languageId);
  assert.ok(grammarContribution, `missing grammar contribution: ${languageId}`);
  const grammar = await readJson(grammarContribution.path.replace(/^\.\//, ""));
  assert.equal(grammar.scopeName, grammarContribution.scopeName, `${languageId} grammar scope`);
  assert.ok(grammar.patterns?.length > 0, `${languageId} grammar patterns`);
  validateInternalIncludes(grammar);

  const snippetContribution = contributes.snippets?.find((item) => item.language === languageId);
  assert.ok(snippetContribution, `missing snippet contribution: ${languageId}`);
  const snippets = await readJson(snippetContribution.path.replace(/^\.\//, ""));
  assert.ok(Object.keys(snippets).length > 0, `${languageId} snippets`);
  const rawSnippets = await readFile(join(root, snippetContribution.path.replace(/^\.\//, "")), "utf8");
  assert.equal(
    /(?<!\\)\$(?:display|error|fatal|warning|info|finish|stop|time|realtime|random|urandom|signed|unsigned|clog2|bits|onehot|countones|isunknown)\b/.test(rawSnippets),
    false,
    `${languageId} contains an unescaped HDL system task`,
  );
}

const vhdlLanguage = contributes.languages?.find((item) => item.id === "vhdl");
assert.ok(vhdlLanguage, "missing VHDL language contribution");
assert.deepEqual(vhdlLanguage.extensions, [".vhd", ".vhdl"], "VHDL extensions");
assert.equal(
  vhdlLanguage.configuration,
  "./language-configurations/vhdl.json",
  "VHDL language configuration",
);
const vhdlConfiguration = await readJson(
  vhdlLanguage.configuration.replace(/^\.\//, ""),
);
assert.equal(vhdlConfiguration.comments?.lineComment, "--", "VHDL line comment");
assert.ok(Array.isArray(vhdlConfiguration.brackets), "VHDL brackets");
const vhdlSnippetContribution = contributes.snippets?.find(
  (item) => item.language === "vhdl",
);
assert.ok(vhdlSnippetContribution, "missing VHDL snippet contribution");
assert.equal(vhdlSnippetContribution.path, "./snippets/vhdl.json", "VHDL snippets path");
const vhdlSnippets = await readJson(
  vhdlSnippetContribution.path.replace(/^\.\//, ""),
);
assert.ok(Object.keys(vhdlSnippets).length > 0, "VHDL snippets");
const vhdlGrammarContribution = contributes.grammars?.find((item) => item.language === "vhdl");
assert.ok(vhdlGrammarContribution, "missing VHDL grammar contribution");
const vhdlGrammar = await readJson(vhdlGrammarContribution.path.replace(/^\.\//, ""));
assert.equal(vhdlGrammar.scopeName, vhdlGrammarContribution.scopeName, "VHDL grammar scope");
assert.ok(vhdlGrammar.patterns?.length > 0, "VHDL grammar patterns");
validateInternalIncludes(vhdlGrammar);

const systemVerilog = await readJson("syntaxes/systemverilog.tmLanguage.json");
assert.equal(JSON.stringify(systemVerilog).includes("contextKind"), false);
assert.deepEqual(
  systemVerilog.repository["module-declaration"].patterns.slice(0, 3).map((item) => item.include),
  ["#comment", "#compiler-directive", "#git-conflict-marker"],
);
assert.equal(
  systemVerilog.repository["string-literal"].patterns.some((item) => item.include === "#comment"),
  false,
);

for (const path of [
  "LICENSE",
  "THIRD_PARTY_NOTICES.md",
  "third_party/PROVENANCE.json",
  "third_party/better-systemverilog/LICENSE",
  "third_party/mshr-h/LICENSE",
  "third_party/textmate-verilog/LICENSE",
  "third_party/textmate-vhdl/LICENSE",
]) {
  await readFile(join(root, path), "utf8");
}

const snapshots = await readJson("docs/upstream-snapshots.json");
const provenance = await readJson("third_party/PROVENANCE.json");
const snapshotByCommit = new Map(snapshots.map((item) => [item.commit, item]));
for (const resource of provenance.resources) {
  let snapshot = snapshotByCommit.get(resource.commit);
  if (resource.evidenceFile) {
    const evidence = await readJson(resource.evidenceFile);
    assert.equal(evidence.upstream?.commit, resource.commit, `${resource.component} commit`);
    assert.equal(
      evidence.upstream?.archiveSha256,
      resource.archiveSha256,
      `${resource.component} archive hash`,
    );
    snapshot = evidence.upstream;
  }
  assert.ok(snapshot, `missing snapshot for ${resource.component}`);
  assert.equal(
    resource.archiveSha256,
    snapshot.sha256 ?? snapshot.archiveSha256,
    `${resource.component} archive hash`,
  );
  await readFile(join(root, resource.licenseFile), "utf8");
  for (const file of resource.files) {
    await readFile(join(root, file.sourcePath), "utf8");
    await readFile(join(root, file.shippedPath), "utf8");
    if (resource.modifications === "None." || resource.evidenceFile) {
      assert.equal(
        await hashFile(file.sourcePath),
        file.sourceSha256,
        `${file.sourcePath} source hash`,
      );
    }
  }
}

console.log("Manifest, language configuration, grammar, snippets, and notices passed.");
