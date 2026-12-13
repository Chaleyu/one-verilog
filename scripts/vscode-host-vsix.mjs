import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

const defaultCodeCandidates = [
  process.env.VSCODE_EXECUTABLE,
  "D:\\Programs\\VS Code\\Code.exe",
  "C:\\Program Files\\Microsoft VS Code\\Code.exe",
  "/usr/bin/code",
  "/Applications/Visual Studio Code.app/Contents/MacOS/Code",
  "/Applications/Visual Studio Code.app/Contents/MacOS/Electron",
].filter((candidate) => typeof candidate === "string" && candidate !== "");

function normalizedPath(value) {
  return value.replaceAll("\\", "/");
}

function comparablePath(value) {
  const normalized = normalizedPath(resolve(value));
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

export function isPathWithinDirectory(parent, child) {
  const canonicalParent = realpathSync.native(parent);
  const canonicalChild = realpathSync.native(child);
  const relativePath = relative(canonicalParent, canonicalChild);
  return relativePath !== ""
    && relativePath !== ".."
    && !relativePath.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`)
    && !isAbsolute(relativePath);
}

function comparablePhysicalPath(value) {
  let canonical;
  try {
    canonical = realpathSync.native(resolve(value));
  } catch {
    canonical = resolve(value);
  }
  const normalized = normalizedPath(canonical);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function assertTemporaryPrefix(temporaryPrefix) {
  assert.ok(
    typeof temporaryPrefix === "string" && temporaryPrefix.length > 0,
    "Temporary directory prefix cannot be empty.",
  );
  assert.equal(
    basename(temporaryPrefix),
    temporaryPrefix,
    "Temporary directory prefix must be a basename without separators.",
  );
  assert.match(
    temporaryPrefix,
    /^[A-Za-z0-9._-]+$/u,
    "Temporary directory prefix contains unsupported characters.",
  );
  assert.equal(
    temporaryPrefix.includes(".."),
    false,
    "Temporary directory prefix cannot contain '..'.",
  );
}

function removeOwnedTemporaryRoot(temporaryRoot, prefix) {
  assertTemporaryPrefix(prefix);
  const resolvedRoot = resolve(temporaryRoot);
  const resolvedTemp = resolve(tmpdir());
  const metadata = lstatSync(resolvedRoot);
  assert.ok(metadata.isDirectory(), `Temporary host root is not a directory: ${resolvedRoot}`);
  assert.equal(
    metadata.isSymbolicLink(),
    false,
    `Refusing to recursively remove a symlinked temporary host root: ${resolvedRoot}`,
  );
  assert.equal(dirname(resolvedRoot), resolvedTemp);
  assert.ok(basename(resolvedRoot).startsWith(prefix));
  const physicalRoot = realpathSync.native(resolvedRoot);
  const physicalTemp = realpathSync.native(resolvedTemp);
  assert.equal(dirname(physicalRoot), physicalTemp);
  assert.ok(basename(physicalRoot).startsWith(prefix));
  // Build servers may finish writing logs shortly after the extension host exits.
  rmSync(resolvedRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

function cliCandidatesForElectron(electronExecutable) {
  const executableDirectory = dirname(electronExecutable);
  const candidates = [
    join(executableDirectory, "resources", "app", "out", "cli.js"),
    join(executableDirectory, "..", "Resources", "app", "out", "cli.js"),
  ];
  if (existsSync(executableDirectory)) {
    candidates.push(
      ...readdirSync(executableDirectory, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) =>
          join(
            executableDirectory,
            entry.name,
            "resources",
            "app",
            "out",
            "cli.js",
          ))
        .sort(),
    );
  }
  return [...new Set(candidates)];
}

function installationForExecutable(executableCandidate) {
  assert.ok(
    isAbsolute(executableCandidate) && existsSync(executableCandidate),
    `VS Code executable not found: ${executableCandidate}`,
  );
  const electronExecutable = realpathSync.native(executableCandidate);
  let cliCandidates = cliCandidatesForElectron(electronExecutable);
  if (cliCandidates.every((candidate) => !existsSync(candidate))) {
    const binRoot = dirname(dirname(electronExecutable));
    const knownLinuxCode = join(binRoot, "share", "code", "code");
    if (
      basename(electronExecutable) === "code"
      && basename(dirname(electronExecutable)) === "bin"
      && existsSync(knownLinuxCode)
    ) {
      const actualElectron = realpathSync.native(knownLinuxCode);
      return {
        electronExecutable: actualElectron,
        cliPath: requireSingleCli(
          cliCandidatesForElectron(actualElectron).filter(existsSync),
        ),
      };
    }
  }
  cliCandidates = cliCandidates.filter(existsSync);
  // Windows updates may leave both resource bundles beside Code.exe. The
  // shipped launcher identifies the active bundle; never guess by timestamp.
  if (cliCandidates.length > 1 && basename(electronExecutable).toLowerCase() === "code.exe") {
    const launcher = join(dirname(electronExecutable), "bin", "code.cmd");
    if (existsSync(launcher)) {
      const matches = [...readFileSync(launcher, "utf8").matchAll(
        /"%~dp0\.\.\\Code\.exe"\s+"%~dp0\.\.\\([a-f0-9]+)\\resources\\app\\out\\cli\.js"/giu,
      )];
      if (matches.length === 1) {
        const selected = join(dirname(electronExecutable), matches[0][1], "resources", "app", "out", "cli.js");
        cliCandidates = cliCandidates.filter((candidate) => candidate === selected);
      }
    }
  }
  return {
    electronExecutable,
    cliPath: requireSingleCli(cliCandidates),
  };
}

function requireSingleCli(candidates) {
  assert.equal(
    candidates.length,
    1,
    candidates.length === 0
      ? "VS Code CLI not found in a known Electron bundle layout."
      : `Ambiguous VS Code CLI candidates: ${candidates.join(", ")}`,
  );
  return realpathSync.native(candidates[0]);
}

export function findVsCodeInstallation(candidates = defaultCodeCandidates) {
  const executable = candidates.find((candidate) =>
    typeof candidate === "string"
    && isAbsolute(candidate)
    && existsSync(candidate));
  assert.ok(
    executable,
    "VS Code Code executable not found in a known installation location. Set VSCODE_EXECUTABLE.",
  );
  return installationForExecutable(resolve(executable));
}

export function findVsCodeExecutable(candidates = defaultCodeCandidates) {
  return findVsCodeInstallation(candidates).electronExecutable;
}

export function findVsCodeCli(codeExecutable) {
  return findVsCodeInstallation([codeExecutable]).cliPath;
}

export function parseVsixOption(
  argv = process.argv.slice(2),
  environmentVariable = "HDL_HOST_VSIX",
) {
  const inline = argv.find((argument) => argument.startsWith("--vsix="));
  const separateIndex = argv.indexOf("--vsix");
  const separate = separateIndex >= 0 ? argv[separateIndex + 1] : undefined;
  const value = inline?.slice("--vsix=".length)
    ?? separate
    ?? process.env[environmentVariable];
  if (separateIndex >= 0 && !separate) {
    throw new Error("--vsix requires a following path.");
  }
  return value === undefined || value === ""
    ? undefined
    : resolve(value);
}

export function validateInstalledVsixExtension({
  extensionsDir,
  expectedId,
  expectedVersion,
  expectedRoot,
}) {
  assert.ok(expectedId, "Expected extension ID is required.");
  assert.ok(expectedVersion, "Expected extension version is required.");
  assert.ok(existsSync(extensionsDir), `Extensions directory not found: ${extensionsDir}`);
  const prefix = `${expectedId}-${expectedVersion}`;
  const matches = readdirSync(extensionsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith(prefix))
    .map((entry) => join(extensionsDir, entry.name));
  assert.equal(
    matches.length,
    1,
    matches.length === 0
      ? `Installed extension ${prefix} was not found.`
      : `Ambiguous installed extension directories: ${matches.join(", ")}`,
  );
  const extensionRoot = realpathSync.native(matches[0]);
  assert.ok(
    isPathWithinDirectory(extensionsDir, extensionRoot),
    `Installed extension escaped the isolated extensions directory: ${extensionRoot}`,
  );
  if (expectedRoot !== undefined) {
    assert.ok(
      comparablePhysicalPath(expectedRoot)
        === comparablePhysicalPath(extensionRoot),
      `Installed extension root ${extensionRoot} does not match expected root ${expectedRoot}.`,
    );
  }
  assert.equal(
    existsSync(join(extensionRoot, "node_modules")),
    false,
    `Installed VSIX must not contain or rely on node_modules: ${extensionRoot}`,
  );
  const manifestPath = join(extensionRoot, "package.json");
  assert.ok(existsSync(manifestPath), `Installed extension has no package.json: ${extensionRoot}`);
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  assert.equal(`${manifest.publisher}.${manifest.name}`, expectedId);
  assert.equal(manifest.version, expectedVersion);
  assert.equal(typeof manifest.main, "string");
  assert.ok(
    existsSync(join(extensionRoot, manifest.main)),
    `Installed extension main entry is missing: ${manifest.main}`,
  );
  return {
    extensionRoot,
    extensionId: expectedId,
    version: expectedVersion,
    manifest,
  };
}

export function createInstalledVsixHost({
  vsixPath,
  manifest,
  expectedSha256,
  codeExecutable,
  temporaryPrefix = "one-hdl-vsix-host-",
  installTimeoutMs = 60_000,
}) {
  assert.ok(vsixPath, "VSIX path is required.");
  assert.ok(manifest?.publisher && manifest?.name && manifest?.version);
  assertTemporaryPrefix(temporaryPrefix);
  const resolvedVsix = resolve(vsixPath);
  assert.ok(existsSync(resolvedVsix), `VSIX not found: ${resolvedVsix}`);
  const sourceMetadata = statSync(resolvedVsix);
  assert.ok(sourceMetadata.isFile(), `VSIX is not a file: ${resolvedVsix}`);
  const sourceBytes = readFileSync(resolvedVsix);
  const sha256 = createHash("sha256").update(sourceBytes).digest("hex");
  if (expectedSha256 !== undefined) {
    assert.match(
      expectedSha256,
      /^[a-f0-9]{64}$/iu,
      "Expected VSIX SHA-256 must be a 64-character hexadecimal digest.",
    );
    assert.equal(
      sha256,
      expectedSha256.toLowerCase(),
      `VSIX SHA-256 mismatch for ${resolvedVsix}`,
    );
  }
  const installation = codeExecutable
    ? findVsCodeInstallation([codeExecutable])
    : findVsCodeInstallation();
  const resolvedCode = installation.electronExecutable;
  const cliPath = installation.cliPath;

  const ownedTemporaryRoot = mkdtempSync(join(tmpdir(), temporaryPrefix));
  const extensionsDir = join(ownedTemporaryRoot, "extensions");
  const userDataDir = join(ownedTemporaryRoot, "user-data");
  const pinnedVsixPath = join(ownedTemporaryRoot, "candidate.vsix");
  const expectedId = `${manifest.publisher}.${manifest.name}`;
  try {
    mkdirSync(extensionsDir);
    mkdirSync(userDataDir);
    writeFileSync(pinnedVsixPath, sourceBytes, { flag: "wx" });
    const installArguments = [
      cliPath,
      "--extensions-dir",
      extensionsDir,
      "--user-data-dir",
      userDataDir,
      "--install-extension",
      pinnedVsixPath,
      "--force",
    ];
    const install = spawnSync(resolvedCode, installArguments, {
      cwd: ownedTemporaryRoot,
      encoding: "utf8",
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: "1",
      },
      timeout: installTimeoutMs,
      windowsHide: true,
    });
    if (install.error) throw install.error;
    assert.equal(
      install.status,
      0,
      `Isolated VSIX install failed:\n${install.stdout ?? ""}\n${install.stderr ?? ""}`,
    );
    const installed = validateInstalledVsixExtension({
      extensionsDir,
      expectedId,
      expectedVersion: manifest.version,
    });
    const extensionDevelopmentPathArgument =
      `--extensionDevelopmentPath=${installed.extensionRoot}`;
    return {
      ...installed,
      temporaryRoot: ownedTemporaryRoot,
      extensionsDir,
      userDataDir,
      codeExecutable: resolvedCode,
      cliPath,
      sourceVsixPath: resolvedVsix,
      pinnedVsixPath,
      sha256,
      installInvocation: {
        executable: resolvedCode,
        arguments: installArguments,
      },
      extensionDevelopmentPathArgument,
      launchArguments({
        extensionTestsPath,
        workspace,
        extraArguments = [],
      }) {
        assert.ok(extensionTestsPath, "Extension tests path is required.");
        assert.ok(workspace, "Host workspace is required.");
        return [
          extensionDevelopmentPathArgument,
          `--extensionTestsPath=${resolve(extensionTestsPath)}`,
          `--user-data-dir=${userDataDir}`,
          `--extensions-dir=${extensionsDir}`,
          "--disable-extensions",
          "--disable-gpu",
          ...(process.env.HDL_HOST_DISABLE_SANDBOX === "1"
            ? ["--no-sandbox"]
            : []),
          ...extraArguments,
          "--skip-welcome",
          "--skip-release-notes",
          "--new-window",
          "--wait",
          resolve(workspace),
        ];
      },
      cleanup() {
        removeOwnedTemporaryRoot(ownedTemporaryRoot, temporaryPrefix);
      },
    };
  } catch (error) {
    removeOwnedTemporaryRoot(ownedTemporaryRoot, temporaryPrefix);
    throw error;
  }
}
