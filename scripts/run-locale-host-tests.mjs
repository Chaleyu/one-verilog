import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  createInstalledVsixHost,
  findVsCodeExecutable,
  parseVsixOption,
} from "./vscode-host-vsix.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const codeExecutable = findVsCodeExecutable();
const vsixPath = parseVsixOption(process.argv.slice(2), "HDL_LOCALE_VSIX");
const requestedLocale = process.env.HDL_LOCALE_ONLY;
assert.ok(
  requestedLocale === undefined
    || requestedLocale === "en"
    || requestedLocale === "zh-cn",
  "HDL_LOCALE_ONLY must be en or zh-cn",
);
const locales = requestedLocale ? [requestedLocale] : ["en", "zh-cn"];
const languagePackSource = findLanguagePack();
const languagePackManifestSha256 = sha256(
  join(languagePackSource, "package.json"),
);

const researchRoot = join(root, ".research");
const attempts = [];
const results = [];
let runnerError;
mkdirSync(researchRoot, { recursive: true });
try {
  for (const locale of locales) {
    results.push(runLocale(locale, attempts));
  }
} catch (error) {
  runnerError = error;
}

const languagePackSourceUnchanged =
  sha256(join(languagePackSource, "package.json"))
  === languagePackManifestSha256;
if (!languagePackSourceUnchanged && !runnerError) {
  runnerError = new Error(
    "The installed Simplified Chinese Language Pack was modified",
  );
}
const recorded = {
  kind: "one-verilog-manifest-locale-host",
  passed: !runnerError && results.length === locales.length,
  verificationScope:
    "vscode.env.language, localized extension.packageJSON, and command registration",
  visibleUiVerified: false,
  vscodeExecutable: codeExecutable,
  languagePack: {
    source: languagePackSource,
    sourceUnchanged: languagePackSourceUnchanged,
    packageJsonSha256: languagePackManifestSha256,
  },
  mode: vsixPath ? "installed-vsix" : "repository-development",
  requestedLocales: locales,
  attempts,
  results,
  ...(runnerError
    ? { error: String(runnerError), stack: runnerError.stack }
    : {}),
};
writeFileSync(
  join(researchRoot, "m5-locale-host-result.json"),
  `${JSON.stringify(recorded, null, 2)}\n`,
);
writeFileSync(
  join(researchRoot, "m5-locale-host.log"),
  `${attempts.map((attempt) =>
    `[${attempt.locale}] exit=${String(attempt.exitCode)} signal=${String(attempt.signal)} passed=${String(attempt.passed)}\n`
      + `stdout: ${attempt.stdoutPath}\n`
      + `stderr: ${attempt.stderrPath}\n`
      + `report: ${attempt.reportPath}\n`,
  ).join("\n")}${runnerError ? `\nrunnerError: ${String(runnerError)}\n` : ""}`,
);
console.log(JSON.stringify(recorded, null, 2));
if (!recorded.passed) {
  process.exitCode = 1;
}

function runLocale(locale, attempts) {
  const temporaryRoot = vsixPath
    ? undefined
    : mkdtempSync(join(tmpdir(), `one-verilog-locale-${locale}-`));
  let vsixHost;
  let userDataDir;
  let extensionsDir;
  const attempt = {
    locale,
    passed: false,
    exitCode: null,
    signal: null,
    extensionRoot: null,
    extensionSource: null,
    stdoutPath: join(researchRoot, `m5-locale-host-${locale}.stdout.log`),
    stderrPath: join(researchRoot, `m5-locale-host-${locale}.stderr.log`),
    reportPath: join(researchRoot, `m5-locale-host-${locale}-report.json`),
    extensionsRegistryPath: join(
      researchRoot,
      `m5-locale-host-${locale}-extensions.json`,
    ),
    languagePacksPath: join(
      researchRoot,
      `m5-locale-host-${locale}-languagepacks.json`,
    ),
  };
  attempts.push(attempt);
  try {
    if (vsixPath) {
      vsixHost = createInstalledVsixHost({
        vsixPath,
        manifest,
        expectedSha256: process.env.HDL_LOCALE_VSIX_SHA256,
        codeExecutable,
        temporaryPrefix: `one-verilog-locale-${locale}-vsix-`,
      });
    }

    const extensionRoot = vsixHost?.extensionRoot ?? root;
    userDataDir = vsixHost?.userDataDir ?? join(temporaryRoot, "user-data");
    extensionsDir = vsixHost?.extensionsDir
      ?? join(temporaryRoot, "extensions");
    const workspace = join(vsixHost?.temporaryRoot ?? temporaryRoot, "workspace");
    const output = join(vsixHost?.temporaryRoot ?? temporaryRoot, "result.json");
    mkdirSync(userDataDir, { recursive: true });
    mkdirSync(extensionsDir, { recursive: true });
    mkdirSync(workspace, { recursive: true });

    if (locale === "zh-cn") {
      attempt.languagePackSeed = seedLanguagePack(extensionsDir, userDataDir);
    }
    mkdirSync(join(userDataDir, "User"), { recursive: true });
    writeFileSync(join(userDataDir, "User", "settings.json"), JSON.stringify({
      "security.workspace.trust.enabled": true,
      "security.workspace.trust.startupPrompt": "never",
    }));

    const result = spawnSync(codeExecutable, [
      `--extensionDevelopmentPath=${extensionRoot}`,
      `--extensionTestsPath=${join(root, "test", "locale-host", "index.cjs")}`,
      `--user-data-dir=${userDataDir}`,
      `--extensions-dir=${extensionsDir}`,
      `--locale=${locale}`,
      "--disable-gpu",
      ...(process.env.HDL_HOST_DISABLE_SANDBOX === "1"
        ? ["--no-sandbox"]
        : []),
      "--skip-welcome",
      "--skip-release-notes",
      "--new-window",
      "--wait",
      workspace,
    ], {
      cwd: workspace,
      encoding: "utf8",
      env: {
        ...process.env,
        HDL_LOCALE_EXTENSION_ROOT: extensionRoot,
        HDL_LOCALE_EXPECTED_EXTENSION_ROOT: extensionRoot,
        HDL_LOCALE_EXPECTED_LANGUAGE: locale,
        HDL_LOCALE_HOST_MODE: vsixHost ? "installed-vsix" : "repository-development",
        HDL_LOCALE_OUTPUT: output,
      },
      maxBuffer: 10 * 1024 * 1024,
      timeout: 60_000,
      windowsHide: true,
    });
    attempt.exitCode = result.status;
    attempt.signal = result.signal;
    attempt.extensionRoot = extensionRoot;
    attempt.extensionSource = vsixHost
      ? {
        kind: "installed-vsix",
        sourceVsixPath: vsixHost.sourceVsixPath,
        pinnedVsixPath: vsixHost.pinnedVsixPath,
        sha256: vsixHost.sha256,
        extensionPathVerified: true,
        extensionUriVerified: true,
        nodeModulesAbsent: true,
      }
      : {
        kind: "repository-development",
        extensionRoot,
      };
    writeFileSync(attempt.stdoutPath, result.stdout ?? "");
    writeFileSync(attempt.stderrPath, result.stderr ?? "");
    if (result.error) {
      attempt.error = String(result.error);
      attempt.stack = result.error.stack;
      persistAttempt(attempt, {
        passed: false,
        error: String(result.error),
        stack: result.error.stack,
      });
      throw new Error(`${locale} locale host failed: ${result.error.message}`);
    }
    const report = existsSync(output)
      ? JSON.parse(readFileSync(output, "utf8"))
      : { passed: false, error: "Locale host produced no result." };
    attempt.report = report;
    attempt.language = report.language;
    attempt.localizedManifest = report.localizedManifest;
    attempt.registeredCommandCount = report.registeredCommands?.length ?? 0;
    attempt.visibleUiVerified = false;
    persistAttempt(attempt, report);
    assert.equal(
      result.status,
      0,
      `${locale} locale host failed:\n${JSON.stringify(report, null, 2)}\n${result.stdout ?? ""}\n${result.stderr ?? ""}`,
    );
    assert.equal(report.passed, true, report.error);
    attempt.passed = true;
    persistAttempt(attempt, report);
    return {
      passed: true,
      locale,
      extensionRoot,
      extensionSource: attempt.extensionSource,
      language: report.language,
      localizedManifest: report.localizedManifest,
      registeredCommandCount: report.registeredCommands.length,
      verificationScope: report.verificationScope,
      visibleUiVerified: false,
    };
  } catch (error) {
    attempt.error = String(error);
    attempt.stack = error.stack;
    if (!existsSync(attempt.stdoutPath)) writeFileSync(attempt.stdoutPath, "");
    if (!existsSync(attempt.stderrPath)) writeFileSync(attempt.stderrPath, "");
    persistAttempt(attempt, {
      passed: false,
      error: String(error),
      stack: error.stack,
      hostReport: attempt.report,
    });
    throw error;
  } finally {
    try {
      const finalExtensionsDir = extensionsDir
        ?? join(temporaryRoot, "extensions");
      const registryPath = join(finalExtensionsDir, "extensions.json");
      writeFileSync(
        attempt.extensionsRegistryPath,
        existsSync(registryPath) ? readFileSync(registryPath) : "[]\n",
      );
      const finalUserDataDir = userDataDir
        ?? join(temporaryRoot, "user-data");
      const languagePacksPath = join(finalUserDataDir, "languagepacks.json");
      writeFileSync(
        attempt.languagePacksPath,
        existsSync(languagePacksPath)
          ? readFileSync(languagePacksPath)
          : "null\n",
      );
      const cacheRoot = join(finalUserDataDir, "clp");
      attempt.localeCacheFiles = listFiles(cacheRoot);
    } catch (error) {
      writeFileSync(
        attempt.extensionsRegistryPath,
        `${JSON.stringify({ error: String(error) }, null, 2)}\n`,
      );
    }
    vsixHost?.cleanup();
    if (temporaryRoot) {
      rmSync(temporaryRoot, { recursive: true, force: true });
    }
  }
}

function persistAttempt(attempt, report) {
  writeFileSync(
    attempt.reportPath,
    `${JSON.stringify(report, null, 2)}\n`,
  );
}

function findLanguagePack() {
  const explicit = process.env.HDL_LOCALE_ZH_HANS_PACK_ROOT;
  if (explicit) return validateLanguagePack(resolve(explicit));
  const extensionsRoot = join(homedir(), ".vscode", "extensions");
  const registryPath = join(extensionsRoot, "extensions.json");
  assert.ok(
    existsSync(registryPath),
    "VS Code extension registry is missing; set HDL_LOCALE_ZH_HANS_PACK_ROOT",
  );
  const records = JSON.parse(readFileSync(registryPath, "utf8"));
  const record = records.find((item) =>
    item?.identifier?.id === "ms-ceintl.vscode-language-pack-zh-hans");
  assert.ok(
    record?.relativeLocation,
    "The installed zh-hans VS Code Language Pack was not found",
  );
  return validateLanguagePack(
    join(extensionsRoot, record.relativeLocation),
  );
}

function validateLanguagePack(packRoot) {
  const packagePath = join(packRoot, "package.json");
  assert.ok(existsSync(packagePath), `Language Pack manifest is missing: ${packagePath}`);
  const languageManifest = JSON.parse(readFileSync(packagePath, "utf8"));
  assert.equal(languageManifest.publisher, "MS-CEINTL");
  assert.equal(languageManifest.name, "vscode-language-pack-zh-hans");
  assert.ok(
    languageManifest.contributes?.localizations?.some(
      (localization) => localization.languageId === "zh-cn",
    ),
    "Language Pack does not contribute the zh-cn locale",
  );
  return resolve(packRoot);
}

function seedLanguagePack(extensionsDir, userDataDir) {
  const destination = join(extensionsDir, basename(languagePackSource));
  cpSync(languagePackSource, destination, { recursive: true });
  const languageManifest = JSON.parse(
    readFileSync(join(languagePackSource, "package.json"), "utf8"),
  );
  const localization = languageManifest.contributes.localizations.find(
    (item) => item.languageId === "zh-cn",
  );
  assert.ok(localization, "Language Pack has no zh-cn localization");
  const translations = Object.fromEntries(
    localization.translations.map((translation) => {
      const target = resolve(destination, translation.path);
      assert.ok(
        existsSync(target),
        `Language Pack translation is missing: ${translation.path}`,
      );
      return [translation.id, target];
    }),
  );
  assert.equal(typeof translations.vscode, "string");
  const sourceRegistryPath = join(
    homedir(),
    ".vscode",
    "extensions",
    "extensions.json",
  );
  const sourceRegistry = existsSync(sourceRegistryPath)
    ? JSON.parse(readFileSync(sourceRegistryPath, "utf8"))
    : [];
  const sourceRecord = sourceRegistry.find((item) =>
    item?.identifier?.id === "ms-ceintl.vscode-language-pack-zh-hans");

  const registryPath = join(extensionsDir, "extensions.json");
  const current = existsSync(registryPath)
    ? JSON.parse(readFileSync(registryPath, "utf8"))
    : [];
  const withoutLanguagePack = current.filter((item) =>
    item?.identifier?.id !== "ms-ceintl.vscode-language-pack-zh-hans");
  const relativeLocation = basename(destination);
  const isolatedRecord = {
    ...(sourceRecord ?? {}),
    identifier: sourceRecord?.identifier ?? {
      id: "ms-ceintl.vscode-language-pack-zh-hans",
    },
    version: sourceRecord?.version ?? languageManifest.version,
    location: {
      $mid: 1,
      path: pathToFileURL(destination).pathname,
      scheme: "file",
    },
    relativeLocation,
    metadata: {
      ...(sourceRecord?.metadata ?? {
        isApplicationScoped: true,
        source: "local",
      }),
      installedTimestamp: Date.now(),
    },
  };
  writeFileSync(
    registryPath,
    `${JSON.stringify([isolatedRecord, ...withoutLanguagePack], null, "\t")}\n`,
  );

  const extensionId =
    `${languageManifest.publisher}.${languageManifest.name}`.toLowerCase();
  const hash = createHash("md5")
    .update(JSON.stringify({
      extensionId,
      version: languageManifest.version,
      translations,
    }))
    .digest("hex");
  const languagePacksPath = join(userDataDir, "languagepacks.json");
  writeFileSync(
    languagePacksPath,
    `${JSON.stringify({
      "zh-cn": {
        hash,
        extensions: [{
          extensionIdentifier: { id: extensionId },
          version: languageManifest.version,
        }],
        translations,
        label: localization.localizedLanguageName
          ?? localization.languageName
          ?? "Chinese Simplified",
      },
    }, null, 2)}\n`,
  );
  return {
    source: languagePackSource,
    isolatedExtensionPath: destination,
    isolatedExtensionsRegistryPath: registryPath,
    isolatedLanguagePacksPath: languagePacksPath,
    hash,
    translationCount: Object.keys(translations).length,
  };
}

function sha256(filePath) {
  assert.ok(statSync(filePath).isFile());
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function listFiles(directory, base = directory) {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const fullPath = join(directory, entry.name);
    return entry.isDirectory()
      ? listFiles(fullPath, base)
      : [fullPath.slice(base.length + 1).replaceAll("\\", "/")];
  });
}
