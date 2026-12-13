import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { inflateRawSync } from "node:zlib";
import Module, {
  builtinModules,
  createRequire,
} from "node:module";
import { tmpdir } from "node:os";
import { checkArchive, embeddedRoot, platformTools, manifestPath } from "./embedded-tools.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const vsixPath = process.argv[2]
  ? resolve(process.argv[2])
  : join(root, `${manifest.name}-${manifest.version}.vsix`);
assert.ok(existsSync(vsixPath), `VSIX not found: ${vsixPath}`);

const archive = readFileSync(vsixPath);
let endOfCentralDirectory = -1;
const earliestPossibleEnd = Math.max(0, archive.length - 65_557);
for (let offset = archive.length - 22; offset >= earliestPossibleEnd; offset -= 1) {
  if (archive.readUInt32LE(offset) === 0x06054b50) {
    endOfCentralDirectory = offset;
    break;
  }
}
assert.notEqual(endOfCentralDirectory, -1, "ZIP end-of-central-directory record missing");

const entryCount = archive.readUInt16LE(endOfCentralDirectory + 10);
let centralOffset = archive.readUInt32LE(endOfCentralDirectory + 16);
const entries = new Map();
for (let index = 0; index < entryCount; index += 1) {
  assert.equal(archive.readUInt32LE(centralOffset), 0x02014b50, "Invalid ZIP directory entry");
  const flags = archive.readUInt16LE(centralOffset + 8);
  const method = archive.readUInt16LE(centralOffset + 10);
  const compressedSize = archive.readUInt32LE(centralOffset + 20);
  const nameLength = archive.readUInt16LE(centralOffset + 28);
  const extraLength = archive.readUInt16LE(centralOffset + 30);
  const commentLength = archive.readUInt16LE(centralOffset + 32);
  const localOffset = archive.readUInt32LE(centralOffset + 42);
  const name = archive
    .subarray(centralOffset + 46, centralOffset + 46 + nameLength)
    .toString(flags & 0x0800 ? "utf8" : "latin1");
  entries.set(name, { compressedSize, localOffset, method });
  centralOffset += 46 + nameLength + extraLength + commentLength;
}

const requiredDocumentationEntries = [
  "extension/docs/user-guide.en.md",
  "extension/docs/user-guide.zh-CN.md",
  "extension/docs/pincheck.en.md",
  "extension/docs/pincheck.zh-CN.md",
];
const requiredEntries = [
  "extension/dist/extension.js",
  "extension/dist/features/NavigationController.js",
    "extension/dist/features/PinCheckPreviewFileSystem.js",
  "extension/dist/navigation/NavigationIndex.js",
  "extension/dist/navigation/ModuleCompletion.js",
  "extension/dist/navigation/SourceModel.js",
  "extension/dist/navigation/VerilogSource.js",
  "extension/dist/navigation/VhdlSource.js",
  "extension/dist/navigation/VhdlScopes.js",
  "extension/dist/navigation/VhdlTypes.js",
  "extension/dist/navigation/VhdlCompletion.js",
  "extension/dist/navigation/Outline.js",
  "extension/dist/navigation/SourceImports.js",
    "extension/dist/navigation/HoverResult.js",
  "extension/dist/lsp/LanguageClientManager.js",
  "extension/dist/features/SlangController.js",
  "extension/dist/project/SlangWorker.js",
  "extension/dist/project/SlangCompiler.js",
  "extension/dist/project/SlangPlan.js",
  "extension/dist/project/SlangDesign.js",
  "extension/dist/lsp/THIRD_PARTY_LICENSES.txt",
  "extension/dist/lsp/bundle-inputs.json",
  "extension/dist/lsp/bundle-externals.json",
  "extension/dist/lsp/bundle-provenance.json",
  "extension/package.json",
  "extension/package.nls.json",
  "extension/package.nls.zh-cn.json",
  "extension/LICENSE.txt",
  "extension/readme.md",
  "extension/THIRD_PARTY_NOTICES.md",
  "extension/third_party/PROVENANCE.json",
  "extension/language-configurations/verilog.json",
  "extension/language-configurations/systemverilog.json",
  "extension/language-configurations/vhdl.json",
  "extension/syntaxes/verilog.tmLanguage.json",
  "extension/syntaxes/systemverilog.tmLanguage.json",
  "extension/syntaxes/vhdl.tmLanguage.json",
  "extension/snippets/verilog.json",
  "extension/snippets/systemverilog.json",
  "extension/snippets/vhdl.json",
  "extension/dist/features/ProjectTreeProvider.js",
  "extension/dist/features/ProjectWorkspaceController.js",
  "extension/dist/features/GenerationController.js",
  "extension/dist/features/SvaController.js",
  "extension/dist/features/ToolInstallationController.js",
  "extension/dist/features/ValidationController.js",
  "extension/dist/features/VivadoCompletionController.js",
  "extension/dist/features/LiveHierarchyController.js",
  "extension/dist/project/LiveHierarchy.js",
  "extension/dist/project/CoreProject.js",
  "extension/dist/project/SlangEvidence.js",
  "extension/dist/features/VerifiedEdit.js",
  "extension/dist/features/ConstraintConversionController.js",
  "extension/dist/features/UcfConversionFeature.js",
  "extension/dist/features/PinCheckController.js",
  "extension/dist/core/WindowsBatchInvocation.js",
  "extension/dist/generation/GenerationTypes.js",
  "extension/dist/generation/availability.js",
  "extension/dist/generation/Identifiers.js",
  "extension/dist/generation/Instantiation.js",
  "extension/dist/generation/Testbench.js",
  "extension/dist/generation/SimulationTask.js",
  "extension/dist/generation/MigrationPreview.js",
  "extension/dist/generation/index.js",
  "extension/dist/waveform/host/protocol.js",
  "extension/dist/waveform/host/WaveformController.js",
  "extension/dist/waveform/host/WaveformDiagnostics.js",
  "extension/dist/waveform/host/WaveformPanel.js",
  "extension/dist/waveform/host/WebviewHtml.js",
  "extension/dist/waveform/webview.js",
  "extension/dist/waveform/webview.css",
  "extension/dist/waveform/THIRD_PARTY_LICENSES.txt",
  "extension/dist/waveform/bundle-provenance.json",
  "extension/resources/schemas/jwave.schema.json",
  "extension/resources/waveform/THIRD_PARTY_NOTICES.md",
  "extension/resources/waveform/pulse.svg",
  "extension/resources/vivado/book.svg",
  "extension/resources/vivado/catalog-2024.2.json",
  "extension/resources/vivado/help-en-2024.2.json",
  "extension/resources/vivado/help-zh-cn-2024.2.json",
  "extension/resources/vivado/LICENSE.Gladtbam-MIT",
  "extension/resources/vivado/NOTICE.md",
  "extension/resources/vivado/provenance.json",
  "extension/dist/vivado/catalog.js",
  "extension/dist/vivado/completion.js",
  "extension/dist/vivado/help.js",
  "extension/dist/vivado/hover.js",
  "extension/dist/vivado/index.js",
  "extension/dist/vivado/markdown.js",
  "extension/dist/vivado/tclLexer.js",
  "extension/dist/vivado/types.js",
  "extension/dist/constraints/converter.js",
  "extension/dist/constraints/index.js",
  "extension/dist/constraints/parser.js",
  "extension/dist/constraints/types.js",
  "extension/dist/project/FileDiscovery.js",
  "extension/dist/project/NativeProjectConfiguration.js",
  "extension/dist/project/ProjectInitialization.js",
  "extension/dist/project/ProjectManager.js",
  "extension/dist/project/ProjectTypes.js",
  "extension/dist/project/PathUtils.js",
  "extension/dist/project/StaticProjectIndex.js",
  "extension/dist/project/VeribleCst.js",
  "extension/dist/project/VeribleStaticIndexer.js",
  "extension/dist/project/VhdlProjectModel.js",
  "extension/dist/project/VhdlSource.js",
  "extension/dist/tools/archive.js",
  "extension/dist/tools/executable.js",
  "extension/dist/tools/index.js",
  "extension/dist/tools/installer.js",
  "extension/dist/tools/manifest.js",
  "extension/dist/tools/types.js",
  "extension/resources/tools/manifest.json",
  "extension/resources/embedded-tools/LICENSE.verible.txt",
  "extension/resources/embedded-tools/LICENSE.slang.txt",
  "extension/resources/embedded-tools/LICENSE.slang-server.txt",
  "extension/dist/validation/backends.js",
  "extension/dist/validation/index.js",
  "extension/dist/validation/launcher.js",
  "extension/dist/validation/manager.js",
  "extension/dist/validation/parsers.js",
  "extension/dist/validation/plan.js",
  "extension/dist/validation/semaphore.js",
  "extension/dist/validation/types.js",
  "extension/dist/validation/workspace.js",
  "extension/dist/pincheck/config.js",
  "extension/dist/pincheck/device.js",
  "extension/dist/pincheck/evidence.js",
  "extension/dist/pincheck/index.js",
  "extension/dist/pincheck/operations.js",
  "extension/dist/pincheck/ownership.js",
  "extension/dist/pincheck/parser.js",
  "extension/dist/pincheck/prepare.js",
  "extension/dist/pincheck/provenance.js",
  "extension/dist/pincheck/report.js",
  "extension/dist/pincheck/rules.js",
  "extension/dist/pincheck/runner.js",
  "extension/dist/pincheck/tcl.js",
  "extension/dist/pincheck/types.js",
  "extension/dist/pincheck/host/PinCheckService.js",
  "extension/dist/pincheck/host/PreparedBundleExport.js",
  "extension/dist/pincheck/host/VivadoLauncher.js",
  "extension/dist/pincheck/host/index.js",
  "extension/dist/pincheck/host/types.js",
  "extension/dist/pincheck/xlsx/exceljs-worker.js",
  "extension/dist/pincheck/xlsx/index.js",
  "extension/dist/pincheck/xlsx/types.js",
  "extension/dist/pincheck/xlsx/bundle-inputs.json",
  "extension/dist/pincheck/xlsx/bundle-externals.json",
  "extension/dist/pincheck/xlsx/bundle-provenance.json",
  "extension/dist/pincheck/xlsx/THIRD_PARTY_LICENSES.txt",
  "extension/resources/pincheck/tcl/common.tcl",
  "extension/resources/pincheck/tcl/implement.tcl",
  "extension/resources/pincheck/tcl/query.tcl",
  "extension/resources/pincheck/tcl/version.tcl",
  ...requiredDocumentationEntries,
];
for (const entry of requiredEntries) {
  assert.ok(entries.has(entry), `Required VSIX entry missing: ${entry}`);
}
assert.ok(
  [...entries.keys()].some((entry) =>
    /^extension\/dist\/waveform\/assets\/codicon-[A-Za-z0-9_-]+\.ttf$/.test(entry)),
  "Bundled Waveform Codicon font missing",
);

const forbiddenPatterns = [
  /(^|\/)\.research(\/|$)/i,
  /(^|\/)node_modules(\/|$)/i,
  /(^|\/)\.git(\/|$)/i,
  /(^|\/)\.github(\/|$)/i,
  /(^|\/)\.vscode(\/|$)/i,
  /(^|\/)\.gitattributes$/i,
  /(^|\/)(?:AGENTS\.md|\.vscodeignore|\.gitignore)$/i,
  /(^|\/)src(\/|$)/i,
  /(^|\/)test(\/|$)/i,
  /(^|\/)scripts(\/|$)/i,
  /(^|\/)pnpm-lock\.yaml$/i,
  /(^|\/)pnpm-workspace\.yaml$/i,
  /(^|\/)tsconfig\.json$/i,
  /\.tsbuildinfo$/i,
  /(^|\/)dist\/waveform\/webview(\/|$)/i,
  /(^|\/)xvlog\.pb$/i,
  /(^|\/)syntaxes\/systemverilog\.tmLanguage\.yaml$/i,
  /(^|\/)\.env[^/]*$/i,
  /\.(?:key|pem|log|tmp|pid)$/i,
  /(^|\/)(?:\.tmp|tmp|coverage)(\/|$)/i,
  /(^|\/)(?:Thumbs\.db|\.DS_Store)$/i,
  /\.vsix$/i,
];
for (const name of entries.keys()) {
  assert.equal(
    /(?:^|\/)ImageClipboard\.(?:js|ts)$/i.test(name),
    false,
    `Host OS clipboard helper must not be packaged: ${name}`,
  );
  for (const pattern of forbiddenPatterns) {
    assert.equal(pattern.test(name), false, `Forbidden VSIX entry: ${name}`);
  }
}

const packagedDocumentationEntries = [...entries.keys()]
  .filter((name) => name.startsWith("extension/docs/"))
  .sort();
assert.deepEqual(
  packagedDocumentationEntries,
  [...requiredDocumentationEntries].sort(),
  "VSIX documentation set must contain only the four user guides",
);

const readEntry = (entry) => {
  assert.equal(archive.readUInt32LE(entry.localOffset), 0x04034b50, "Invalid local ZIP header");
  const nameLength = archive.readUInt16LE(entry.localOffset + 26);
  const extraLength = archive.readUInt16LE(entry.localOffset + 28);
  const start = entry.localOffset + 30 + nameLength + extraLength;
  const compressed = archive.subarray(start, start + entry.compressedSize);
  if (entry.method === 0) {
    return compressed;
  }
  if (entry.method === 8) {
    return inflateRawSync(compressed);
  }
  throw new Error(`Unsupported ZIP compression method: ${entry.method}`);
};

const packageEntry = name => {
  assert.ok(entries.has(name), `Missing VSIX entry: ${name}`);
  return readEntry(entries.get(name));
};
const identity = packageEntry("extension.vsixmanifest").toString("utf8").match(/<Identity\b[^>]*>/u)?.[0] ?? "";
const target = identity.match(/\bTargetPlatform="([^"]+)"/u)?.[1];
if (process.argv[3]) assert.equal(target, process.argv[3], "Incorrect VSIX platform");
assert.equal(JSON.parse(packageEntry("extension/package.json")).version, manifest.version);
assert.ok(packageEntry("extension/resources/tools/manifest.json").equals(readFileSync(manifestPath)),
  "Packaged tool manifest differs from the checked-in manifest");
const prefix = "extension/resources/embedded-tools/";
if (target) {
  const platform = {
    "darwin-arm64": "aarch64-apple-darwin",
    "win32-x64": "x86_64-pc-windows-msvc",
    "linux-x64": "x86_64-unknown-linux-gnu",
  }[target];
  assert.ok(platform, "Unexpected native target");
  const native = "extension/resources/one-hdl/";
  const meta = JSON.parse(packageEntry(native + "manifest.json"));
  assert.equal(meta.version, manifest.version);
  assert.equal(meta.host, platform);
  assert.equal(meta.capabilities.version,manifest.version);
  assert.equal(meta.capabilities.experimental.OneHDLStructure,1);
  assert.equal(meta.capabilities.experimental.OneHDLProject,1);
  assert.equal(createHash("sha256").update(packageEntry(native+"LICENSES.txt")).digest("hex"),meta.licenseSha256);
  assert.equal(meta.file, target === "win32-x64" ? "one-hdl-lsp.exe" : "one-hdl-lsp");
  assert.equal(createHash("sha256").update(packageEntry(native + meta.file)).digest("hex"), meta.sha256);
  assert.match(packageEntry(native + "LICENSES.txt").toString(), /tree-sitter-systemverilog 0\.3\.1/);
  assert.ok(![...entries.keys()].some(name => name.startsWith("extension/core/")));
}
const archives = [...entries.keys()].filter(k=>k.startsWith(prefix) && /\.(zip|tar\.gz)$/.test(k));
if (target || archives.length) {
  const tools = platformTools(target ?? process.platform+"-"+process.arch);
  assert.deepEqual(archives.sort(), tools.map(t => prefix+t.archive).sort(), "Unexpected native tool payloads");
  const provenance = JSON.parse(packageEntry(prefix+"provenance.json"));
  assert.deepEqual(provenance,{version:1,tools});
  for (const tool of tools) {
    checkArchive(tool,packageEntry(prefix+tool.archive));
    assert.ok(packageEntry(prefix+tool.licenseFile).equals(readFileSync(join(embeddedRoot,tool.licenseFile))),
      "Packaged license mismatch for " + tool.id);
  }
}

for (const entry of requiredDocumentationEntries) {
  const content = readEntry(entries.get(entry)).toString("utf8");
  assert.match(content, /^# /u, `Packaged guide must start with a title: ${entry}`);
}
const packagedReadme = readEntry(
  entries.get("extension/readme.md"),
).toString("utf8");
const repositoryBase = manifest.repository.url.replace(/\.git$/u, "");
for (const [label, path] of [
  ["user-guide-zh", "docs/user-guide.zh-CN.md"],
  ["user-guide-en", "docs/user-guide.en.md"],
  ["pincheck-zh", "docs/pincheck.zh-CN.md"],
  ["pincheck-en", "docs/pincheck.en.md"],
  ["changelog", "CHANGELOG.md"],
]) {
  const link = `[${label}]: ${repositoryBase}/blob/main/${path}`;
  assert.ok(packagedReadme.includes(link), `Packaged README link missing: ${link}`);
}

const xlsxProvenance = JSON.parse(
  readEntry(
    entries.get("extension/dist/pincheck/xlsx/bundle-provenance.json"),
  ).toString("utf8"),
);
assert.ok(
  Array.isArray(xlsxProvenance.bundledPackages)
    && xlsxProvenance.bundledPackages.some((item) => item.name === "exceljs"),
  "Pin Check XLSX worker bundle must include ExcelJS",
);
const xlsxExternals = JSON.parse(
  readEntry(
    entries.get("extension/dist/pincheck/xlsx/bundle-externals.json"),
  ).toString("utf8"),
);
assert.ok(
  Array.isArray(xlsxExternals)
    && xlsxExternals.every((value) =>
      typeof value === "string"
      && (
        value.startsWith("node:")
        || builtinModules.includes(value)
        || builtinModules.includes(value.replace(/^node:/u, ""))
      )),
  "Pin Check XLSX bundle may only use Node builtin externals",
);
const xlsxWorkerText = readEntry(
  entries.get("extension/dist/pincheck/xlsx/exceljs-worker.js"),
).toString("utf8");
assert.ok(xlsxWorkerText.length > 0, "Pin Check XLSX worker bundle is empty");
assert.doesNotMatch(
  xlsxWorkerText,
  /require\(["']exceljs["']\)/u,
  "ExcelJS must be bundled into the XLSX worker",
);

const runtimeProbeRoot = mkdtempSync(
  join(tmpdir(), "one-hdl-vsix-runtime-probe-"),
);
try {
  const runtimeEntries = [...entries.keys()].filter((entry) =>
    (
      entry.startsWith("extension/dist/pincheck/")
      || entry === "extension/dist/core/ToolRunner.js"
      || entry === "extension/dist/core/WindowsBatchInvocation.js"
    )
    && entry.endsWith(".js"));
  for (const entry of runtimeEntries) {
    const relative = entry.replace(/^extension\//u, "");
    const target = join(runtimeProbeRoot, ...relative.split("/"));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, readEntry(entries.get(entry)));
  }
  const previousNodePath = process.env.NODE_PATH;
  process.env.NODE_PATH = "";
  Module._initPaths();
  try {
    const runtimeRequire = createRequire(
      join(runtimeProbeRoot, "installed-runtime-probe.cjs"),
    );
    const xlsxRuntime = runtimeRequire(
      join(runtimeProbeRoot, "dist", "pincheck", "xlsx", "index.js"),
    );
    const hostRuntime = runtimeRequire(
      join(runtimeProbeRoot, "dist", "pincheck", "host", "PinCheckService.js"),
    );
    assert.equal(
      typeof xlsxRuntime.loadPinCheckXlsxAdapter,
      "function",
      "Installed XLSX runtime entry is incomplete",
    );
    assert.equal(
      typeof hostRuntime.PinCheckService,
      "function",
      "Installed Pin Check host runtime entry is incomplete",
    );
  } finally {
    if (previousNodePath === undefined) {
      delete process.env.NODE_PATH;
    } else {
      process.env.NODE_PATH = previousNodePath;
    }
    Module._initPaths();
  }
} finally {
  rmSync(runtimeProbeRoot, { recursive: true, force: true });
}

const textExtensions = /\.(?:js|json|md|txt|ya?ml)$/i;
const waveformLogicalPath = (value, label) => {
  assert.equal(typeof value, "string", `${label} must be a string`);
  assert.ok(value.length > 0, `${label} cannot be empty`);
  assert.equal(
    value.includes("\\"),
    false,
    `${label} must use POSIX separators and cannot be UNC or Windows-absolute`,
  );
  assert.equal(/^(?:[A-Za-z]:[\\/]|\/)/u.test(value), false);
  const normalized = value.startsWith("../../node_modules/")
    ? value.slice("../../".length)
    : value;
  assert.equal(normalized.includes(".."), false, `${label} escapes its root`);
  return normalized;
};
const bundleImports = JSON.parse(readEntry(entries.get("extension/dist/lsp/bundle-externals.json")).toString("utf8"));
for (const imported of bundleImports) {
  assert.ok(imported === "vscode" || builtinModules.includes(imported) || builtinModules.includes(imported.replace(/^node:/, "")), `Unbundled runtime import: ${imported}`);
}
const licenses = readEntry(entries.get("extension/dist/lsp/THIRD_PARTY_LICENSES.txt")).toString("utf8");
for (const dependency of ["vscode-languageclient 9.0.1", "vscode-jsonrpc", "vscode-languageserver-protocol", "vscode-languageserver-types", "semver", "minimatch", "brace-expansion", "balanced-match"]) {
  assert.ok(licenses.includes(dependency), `Bundled dependency notice missing: ${dependency}`);
}
const lspProvenance = JSON.parse(
  readEntry(entries.get("extension/dist/lsp/bundle-provenance.json")).toString("utf8"),
);
assert.equal(lspProvenance.generator, "scripts/bundle-lsp.mjs");
assert.equal(lspProvenance.schemaVersion, 1);
assert.equal(lspProvenance.pathKind, "portable");
assert.equal(lspProvenance.inputCount, lspProvenance.inputs.length);
assert.equal(lspProvenance.bundledPackages.length, 8);
const expectedLspPackages = new Map([
  ["balanced-match", "1.0.2"],
  ["brace-expansion", "2.1.7"],
  ["minimatch", "5.1.9"],
  ["semver", "7.8.5"],
  ["vscode-jsonrpc", "8.2.0"],
  ["vscode-languageclient", "9.0.1"],
  ["vscode-languageserver-protocol", "3.17.5"],
  ["vscode-languageserver-types", "3.17.5"],
]);
const actualLspPackages = new Map();
for (const item of lspProvenance.bundledPackages) {
  assert.equal(typeof item.name, "string");
  assert.ok(item.name.length > 0);
  assert.equal(item.version, expectedLspPackages.get(item.name));
  assert.ok(item.license.length > 0, `${item.name} license missing`);
  assert.match(item.repository, /^(?:git|git\+https|https?):/u);
  assert.match(item.integrity, /^sha(?:256|384|512)-/u);
  assert.match(item.packageDirectory, /^node_modules\/[^/]+$/u);
  assert.equal(item.pathKind, "logical");
  assert.ok(item.inputs.length > 0, `${item.name} inputs missing`);
  assert.equal(item.inputCount, item.inputs.length);
  assert.ok(item.licenseSources.length > 0, `${item.name} license sources missing`);
  for (const input of item.inputs) {
    assert.equal(typeof input, "string");
    assert.ok(input.length > 0);
    assert.equal(/^(?:[A-Za-z]:[\\/]|\/)/u.test(input), false);
    assert.equal(input.includes(".."), false);
  }
  for (const source of item.licenseSources) {
    assert.equal(typeof source, "string");
    assert.ok(source.length > 0);
    assert.equal(source.startsWith("/"), false);
    assert.equal(source.includes(".."), false);
  }
  assert.ok(
    licenses.includes(`${item.name} ${item.version}`),
    `Bundled provenance package missing from license text: ${item.name}`,
  );
  actualLspPackages.set(item.name, item.version);
}
assert.deepEqual(actualLspPackages, expectedLspPackages);
assert.ok(lspProvenance.inputs.length > 0);
for (const input of lspProvenance.inputs) {
  assert.equal(typeof input, "string");
  assert.ok(input.length > 0);
  assert.equal(/^(?:[A-Za-z]:[\\/]|\/)/u.test(input), false);
  assert.equal(input.includes(".."), false);
}
assert.ok(lspProvenance.externalImports.includes("vscode"));

const waveformLicenses = readEntry(
  entries.get("extension/dist/waveform/THIRD_PARTY_LICENSES.txt"),
).toString("utf8");
const waveformProvenance = JSON.parse(
  readEntry(
    entries.get("extension/dist/waveform/bundle-provenance.json"),
  ).toString("utf8"),
);
assert.equal(waveformProvenance.generator, "scripts/bundle-waveform.mjs");
assert.deepEqual(waveformProvenance.runtime, {
  wavedrom: "3.7.0",
  esbuild: "0.25.12",
});
assert.equal(waveformProvenance.bundledPackages.length, 6);
assert.ok(waveformProvenance.inputs.length > 0);
assert.equal(
  new Set(waveformProvenance.inputs).size,
  waveformProvenance.inputs.length,
);
assert.deepEqual(waveformProvenance.externalImports, []);
const expectedWaveformPackages = new Map([
  ["@vscode/codicons", {
    version: "0.0.46-24",
    license: "CC-BY-4.0",
    integrity: "sha512-KIDWUYxG6eh+DHRg+3G4bS487T+g1ZkLfB4HylOBbCcHsvLdfLMRM/m92DS1Ljhi8nglLr9ucwwWhHTEAC+DpA==",
    licenseSha256: "de267c10e114a9ed7cff3a2ed7c3b33fc63890ee30af7d738494d3bd34674e81",
    licenseSources: [
      "node_modules/.pnpm/@vscode+codicons@0.0.46-24/node_modules/@vscode/codicons/LICENSE",
      "node_modules/.pnpm/@vscode+codicons@0.0.46-24/node_modules/@vscode/codicons/LICENSE-CODE",
    ],
  }],
  ["bit-field", {
    version: "1.11.0",
    license: "MIT",
    integrity: "sha512-dnwl0OMIMGkEufdrMGId56BiCof5RAbeH2VTnL8XthbppxlXeG/IdVu4orSUpoI0uf8zpW40M0uMhInS8uYcHw==",
    licenseSha256: "31b9fc1eabd09449fcb1e2d94f4b61b2e2df68bebe9d751a8e7d6fe1bb565de3",
    licenseSources: [
      "node_modules/.pnpm/bit-field@1.11.0/node_modules/bit-field/LICENSE",
    ],
  }],
  ["logidrom", {
    version: "1.2.1",
    license: "MIT",
    integrity: "sha512-5TISynYbjbbuVcOR5j+NiVIRABhCgioT4+jCgyJaLGSufelE4y6X7Y9wpbLfWX5XDsLsU4MAC9eC6sgYg3AcNQ==",
    licenseSha256: "c8bbdb7821d286e9ee42d1a85d335abdfa9594dcf19649d4b449b315efa0ec02",
    licenseSources: [
      "node_modules/.pnpm/logidrom@1.2.1/node_modules/logidrom/LICENSE.md",
    ],
  }],
  ["onml", {
    version: "2.3.0",
    license: "MIT",
    integrity: "sha512-wqUg74QPjIpGBM970rWS03P4u6/IRK4TIKIMO45zJteP/wdOY+Xd+J20COVbJIyrfIAKVeo3ajqhBrKTysBOIw==",
    licenseSha256: "6b05531771fa1229d8766bab2e53078848c00a74ac6b03fab3f85edb77d9c1e7",
    licenseSources: [
      "node_modules/.pnpm/onml@2.3.0/node_modules/onml/LICENSE",
    ],
  }],
  ["tspan", {
    version: "0.4.0",
    license: "MIT",
    integrity: "sha512-0ELL9tpLpTqLliFyQySaxgCO43buCML+j3TI4E1LuSI8wkzITGEVhZCyMvv/A+3ek9KpgALhhgnZESRLTbN+iw==",
    licenseSha256: "8da4ada5d5143fb45121005301a1b79337cc8ae38e751d7de892a0afba781518",
    licenseSources: [
      "node_modules/.pnpm/tspan@0.4.0/node_modules/tspan/LICENSE",
    ],
  }],
  ["wavedrom", {
    version: "3.7.0",
    license: "MIT",
    integrity: "sha512-2dd4xLooh+bvkJ4iAudM3lkvHF11MLznAdLgR7QYX2Mfvtu7Jf2yVZsr29l6Z74n8ONso30UKPgRnr3gTFnf3Q==",
    licenseSha256: "b912866156ca3d5951707046edd4f62dfce1ff155b8add04502dc013e36f4279",
    licenseSources: [
      "node_modules/.pnpm/wavedrom@3.7.0/node_modules/wavedrom/LICENSE",
    ],
  }],
]);
const actualWaveformPackages = new Map();
for (const item of waveformProvenance.bundledPackages) {
  const expected = expectedWaveformPackages.get(item.name);
  assert.ok(expected, `Unexpected Waveform bundled package: ${item.name}`);
  assert.equal(item.version, expected.version);
  assert.equal(item.license, expected.license);
  assert.equal(item.integrity, expected.integrity);
  assert.deepEqual(
    item.licenseSources.map((source) =>
      waveformLogicalPath(source, `${item.name} license source`)),
    expected.licenseSources,
  );
  assert.match(item.repository, /^(?:git|git\+https|https?):/u);
  actualWaveformPackages.set(item.name, item.version);
}
assert.deepEqual([...actualWaveformPackages.keys()], [
  ...expectedWaveformPackages.keys(),
]);
const waveformInputs = waveformProvenance.inputs.map((input, index) =>
  waveformLogicalPath(input, `Waveform input ${index}`));
for (const requiredInput of [
  "src/waveform/host/protocol.ts",
  "src/waveform/webview/main.ts",
  "src/waveform/webview/styles.css",
  "node_modules/.pnpm/wavedrom@3.7.0/node_modules/wavedrom/package.json",
]) {
  assert.ok(
    waveformInputs.includes(requiredInput),
    `Waveform provenance input missing: ${requiredInput}`,
  );
}
for (const [name, expected] of expectedWaveformPackages) {
  const heading = `${name} ${expected.version}`;
  const start = waveformLicenses.indexOf(heading);
  assert.notEqual(start, -1, `Waveform license heading missing: ${heading}`);
  const nextOffsets = [...expectedWaveformPackages]
    .map(([otherName, other]) => waveformLicenses.indexOf(
      `${otherName} ${other.version}`,
    ))
    .filter((offset) => offset > start);
  const section = waveformLicenses.slice(
    start,
    nextOffsets.length > 0 ? Math.min(...nextOffsets) : undefined,
  );
  assert.equal(
    createHash("sha256").update(section).digest("hex"),
    expected.licenseSha256,
    `Waveform complete license text changed: ${heading}`,
  );
}

const packagedManifest = JSON.parse(
  readEntry(entries.get("extension/package.json")).toString("utf8"),
);
assert.equal(packagedManifest.name, "one-hdl");
assert.equal(packagedManifest.displayName, "One HDL");
for (const field of ["description", "keywords", "categories", "license", "homepage", "bugs"]) {
  assert.deepEqual(packagedManifest[field], manifest[field], "Packaged metadata mismatch: " + field);
}
assert.equal(packagedManifest.icon, manifest.icon);
const packagedIcon = entries.get("extension/" + manifest.icon);
assert.ok(packagedIcon, "Missing extension icon");
assert.ok(readEntry(packagedIcon).equals(readFileSync(join(root, manifest.icon))), "Extension icon mismatch");
assert.equal(`${packagedManifest.publisher}.${packagedManifest.name}`, "chale.one-hdl");
for (const [name, entry] of entries) {
  if (!textExtensions.test(name)) {
    continue;
  }
  const text = readEntry(entry).toString("utf8");
  assert.equal(
    /(?:[A-Z]:\\Users\\|[A-Z]:\\Code\\|\.research[\\/])/i.test(text),
    false,
    `Local or research path found in VSIX entry: ${name}`,
  );
}

const provenance = JSON.parse(
  readEntry(entries.get("extension/third_party/PROVENANCE.json")).toString("utf8"),
);
for (const resource of provenance.resources) {
  assert.ok(
    entries.has(`extension/${resource.licenseFile}`),
    `Provenance license file missing from VSIX: ${resource.licenseFile}`,
  );
  for (const file of resource.files) {
    assert.ok(
      entries.has(`extension/${file.shippedPath}`),
      `Provenance shipped path missing from VSIX: ${file.shippedPath}`,
    );
  }
}

console.log(`VSIX content verified: ${entryCount} entries; no development paths included.`);
