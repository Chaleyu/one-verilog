import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  createInstalledVsixHost,
  findVsCodeInstallation,
  isPathWithinDirectory,
  validateInstalledVsixExtension,
} from "../../scripts/vscode-host-vsix.mjs";
import { extractVsixExtension } from "../../scripts/wsl-host/artifacts.mjs";
import { resolveAcceptedFixture } from "./accepted-vsix-fixture.mjs";

const repositoryRoot = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const acceptedFixture = resolveAcceptedFixture();

function relativeFileHashes(root) {
  const result = new Map();
  const pending = [root];
  while (pending.length > 0) {
    const directory = pending.pop();
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const target = join(directory, entry.name);
      if (entry.isDirectory()) {
        pending.push(target);
      } else if (entry.isFile()) {
        const relativeName = target.slice(root.length + 1).replaceAll("\\", "/");
        result.set(
          relativeName,
          createHash("sha256").update(readFileSync(target)).digest("hex"),
        );
      }
    }
  }
  return result;
}

test("selects the official Windows launcher bundle during an update without guessing", (t) => {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), "one-hdl-update-layout-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "Code.exe"), "");
  for (const revision of ["111aaa", "222bbb"]) {
    const cli = join(root, revision, "resources", "app", "out", "cli.js");
    mkdirSync(dirname(cli), { recursive: true });
    writeFileSync(cli, "");
  }
  assert.throws(() => findVsCodeInstallation([join(root, "Code.exe")]), /Ambiguous/u);
  mkdirSync(join(root, "bin"));
  writeFileSync(join(root, "bin", "code.cmd"), '"%~dp0..\\Code.exe" "%~dp0..\\111aaa\\resources\\app\\out\\cli.js" %*\n');
  assert.equal(findVsCodeInstallation([join(root, "Code.exe")]).cliPath,
    join(root, "111aaa", "resources", "app", "out", "cli.js"));
  writeFileSync(join(root, "bin", "code.cmd"), '"%~dp0..\\Code.exe" "%~dp0..\\..\\outside\\cli.js" %*\n');
  assert.throws(() => findVsCodeInstallation([join(root, "Code.exe")]), /Ambiguous/u);
});

test("locates known Windows, macOS, and Linux bundle layouts", (t) => {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), "one-hdl-vscode-layout-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const windowsRoot = join(root, "windows");
  const windowsCli = join(windowsRoot, "resources", "app", "out", "cli.js");
  mkdirSync(dirname(windowsCli), { recursive: true });
  writeFileSync(join(windowsRoot, "Code.exe"), "");
  writeFileSync(windowsCli, "");
  assert.deepEqual(
    findVsCodeInstallation([join(windowsRoot, "Code.exe")]),
    {
      electronExecutable: join(windowsRoot, "Code.exe"),
      cliPath: windowsCli,
    },
  );

  const macContents = join(root, "Visual Studio Code.app", "Contents");
  const macElectron = join(macContents, "MacOS", "Electron");
  const macCli = join(macContents, "Resources", "app", "out", "cli.js");
  mkdirSync(dirname(macElectron), { recursive: true });
  mkdirSync(dirname(macCli), { recursive: true });
  writeFileSync(macElectron, "");
  writeFileSync(macCli, "");
  assert.deepEqual(findVsCodeInstallation([macElectron]), {
    electronExecutable: macElectron,
    cliPath: macCli,
  });

  const macAppBinary = join(macContents, "MacOS", "Code");
  writeFileSync(macAppBinary, "");
  assert.deepEqual(findVsCodeInstallation([macAppBinary]), {
    electronExecutable: macAppBinary,
    cliPath: macCli,
  });

  const linuxPrefix = join(root, "linux-root");
  const wrapper = join(linuxPrefix, "usr", "bin", "code");
  const electron = join(linuxPrefix, "usr", "share", "code", "code");
  const cli = join(linuxPrefix, "usr", "share", "code", "resources", "app", "out", "cli.js");
  mkdirSync(dirname(wrapper), { recursive: true });
  mkdirSync(dirname(electron), { recursive: true });
  mkdirSync(dirname(cli), { recursive: true });
  writeFileSync(wrapper, "#!/bin/sh\nexec /usr/share/code/code\n");
  writeFileSync(electron, "");
  writeFileSync(cli, "");
  assert.deepEqual(findVsCodeInstallation([wrapper]), {
    electronExecutable: electron,
    cliPath: cli,
  });
  const symlinkedWrapper = join(linuxPrefix, "usr", "bin", "code-symlink");
  try {
    symlinkSync(electron, symlinkedWrapper, "file");
    assert.deepEqual(findVsCodeInstallation([symlinkedWrapper]), {
      electronExecutable: electron,
      cliPath: cli,
    });
  } catch (error) {
    if (!["EACCES", "EPERM", "UNKNOWN"].includes(error?.code)) throw error;
    const linkedBundle = join(linuxPrefix, "usr", "share", "code-link");
    symlinkSync(
      dirname(electron),
      linkedBundle,
      process.platform === "win32" ? "junction" : "dir",
    );
    assert.deepEqual(
      findVsCodeInstallation([join(linkedBundle, "code")]),
      {
        electronExecutable: electron,
        cliPath: cli,
      },
    );
    t.diagnostic(
      `File symlink was unavailable (${error.message}); a real directory symlink/junction layout was exercised instead.`,
    );
  }

  const brokenRoot = join(root, "broken");
  const brokenElectron = join(brokenRoot, "Code.exe");
  mkdirSync(brokenRoot);
  writeFileSync(brokenElectron, "");
  assert.throws(
    () => findVsCodeInstallation([brokenElectron]),
    /CLI not found in a known Electron bundle layout/u,
  );
});

test("canonical extension containment accepts linked ancestors and rejects outside targets", (t) => {
  const fixtureRoot = mkdtempSync(join(tmpdir(), "one-hdl-canonical-layout-"));
  const physicalRoot = join(fixtureRoot, "physical");
  const linkedRoot = join(fixtureRoot, "linked");
  const extensionsDir = join(physicalRoot, "extensions");
  const extensionName = "chale.one-hdl-0.6.0";
  const extensionRoot = join(extensionsDir, extensionName);
  const outsideRoot = join(fixtureRoot, "outside");
  const outsideLink = join(extensionsDir, "outside-link");
  const links = [linkedRoot, outsideLink];
  t.after(() => {
    for (const link of links) {
      if (existsSync(link)) unlinkSync(link);
    }
    rmSync(fixtureRoot, { recursive: true, force: true });
  });

  mkdirSync(join(extensionRoot, "dist"), { recursive: true });
  writeFileSync(
    join(extensionRoot, "package.json"),
    JSON.stringify({
      publisher: "chale",
      name: "one-hdl",
      version: "0.6.0",
      main: "./dist/extension.js",
    }),
  );
  writeFileSync(join(extensionRoot, "dist", "extension.js"), "");
  mkdirSync(outsideRoot);
  symlinkSync(
    physicalRoot,
    linkedRoot,
    process.platform === "win32" ? "junction" : "dir",
  );
  symlinkSync(
    outsideRoot,
    outsideLink,
    process.platform === "win32" ? "junction" : "dir",
  );

  const linkedExtensionsDir = join(linkedRoot, "extensions");
  const linkedExtensionRoot = join(linkedExtensionsDir, extensionName);
  const installed = validateInstalledVsixExtension({
    extensionsDir: linkedExtensionsDir,
    expectedId: "chale.one-hdl",
    expectedVersion: "0.6.0",
    expectedRoot: linkedExtensionRoot,
  });
  assert.equal(installed.extensionRoot, realpathSync.native(extensionRoot));
  assert.equal(
    isPathWithinDirectory(linkedExtensionsDir, linkedExtensionRoot),
    true,
  );
  assert.equal(
    isPathWithinDirectory(linkedExtensionsDir, outsideLink),
    false,
  );
  assert.throws(
    () => validateInstalledVsixExtension({
      extensionsDir: linkedExtensionsDir,
      expectedId: "chale.one-hdl",
      expectedVersion: "0.6.0",
      expectedRoot: outsideRoot,
    }),
    /does not match expected root/u,
  );
});

test("installs the accepted VSIX into one owned isolated host", async (t) => {
  if (!existsSync(acceptedFixture.path)) {
    if (acceptedFixture.explicit) {
      throw new Error(
        `Explicit accepted VSIX fixture is unavailable: ${acceptedFixture.path}`,
      );
    }
    t.skip(`Accepted VSIX fixture is unavailable: ${acceptedFixture.path}`);
    return;
  }
  const repositoryManifest = JSON.parse(
    readFileSync(join(repositoryRoot, "package.json"), "utf8"),
  );
  assert.equal(repositoryManifest.name, "one-hdl");
  const manifest = {
    ...repositoryManifest,
    version: acceptedFixture.version,
  };
  const host = createInstalledVsixHost({
    vsixPath: acceptedFixture.path,
    manifest,
    expectedSha256: acceptedFixture.sha256,
  });
  let cleaned = false;
  t.after(() => {
    if (!cleaned) host.cleanup();
  });

  assert.equal(dirname(host.temporaryRoot), resolve(tmpdir()));
  assert.equal(dirname(host.extensionsDir), host.temporaryRoot);
  assert.equal(dirname(host.userDataDir), host.temporaryRoot);
  assert.equal(dirname(host.extensionRoot), realpathSync.native(host.extensionsDir));
  assert.equal(host.extensionId, "chale.one-hdl");
  assert.equal(host.version, acceptedFixture.version);
  assert.equal(host.sourceVsixPath, resolve(acceptedFixture.path));
  assert.equal(
    host.pinnedVsixPath,
    join(host.temporaryRoot, "candidate.vsix"),
  );
  assert.notEqual(host.sourceVsixPath, host.pinnedVsixPath);
  assert.equal(host.sha256, acceptedFixture.sha256);
  const pinnedBytes = readFileSync(host.pinnedVsixPath);
  assert.deepEqual(pinnedBytes, readFileSync(host.sourceVsixPath));
  assert.equal(
    createHash("sha256").update(pinnedBytes).digest("hex"),
    acceptedFixture.sha256,
  );
  const installArgumentIndex =
    host.installInvocation.arguments.indexOf("--install-extension");
  assert.equal(
    host.installInvocation.arguments[installArgumentIndex + 1],
    host.pinnedVsixPath,
  );
  assert.equal(
    host.extensionDevelopmentPathArgument,
    `--extensionDevelopmentPath=${host.extensionRoot}`,
  );
  assert.equal(existsSync(join(host.extensionRoot, "node_modules")), false);
  assert.equal(existsSync(join(host.extensionRoot, host.manifest.main)), true);

  const extractedRoot = join(host.temporaryRoot, "extracted-package");
  const extraction = await extractVsixExtension(
    pinnedBytes,
    extractedRoot,
    acceptedFixture.sha256,
  );
  assert.equal(extraction.extractedFiles, acceptedFixture.extractedFiles);
  const extractedFiles = relativeFileHashes(extractedRoot);
  const installedFiles = relativeFileHashes(host.extensionRoot);
  assert.equal(extractedFiles.size, acceptedFixture.extractedFiles);
  assert.deepEqual(
    [...installedFiles.keys()]
      .filter((name) => !extractedFiles.has(name))
      .sort(),
    [".vsixmanifest"],
  );
  assert.deepEqual(
    [...extractedFiles.keys()]
      .filter((name) => !installedFiles.has(name))
      .sort(),
    [],
  );
  assert.ok(readFileSync(join(host.extensionRoot, ".vsixmanifest")).length > 0);
  assert.deepEqual(
    [...extractedFiles]
      .filter(([name, hash]) => installedFiles.get(name) !== hash)
      .map(([name]) => name)
      .sort(),
    ["package.json"],
  );
  const extractedPackage = JSON.parse(
    readFileSync(join(extractedRoot, "package.json"), "utf8"),
  );
  const installedPackage = JSON.parse(
    readFileSync(join(host.extensionRoot, "package.json"), "utf8"),
  );
  const { __metadata: metadata, ...installedPackageWithoutMetadata } =
    installedPackage;
  assert.deepEqual(installedPackageWithoutMetadata, extractedPackage);
  assert.equal(typeof metadata, "object");
  assert.notEqual(metadata, null);
  assert.ok(Number.isSafeInteger(metadata.installedTimestamp));
  assert.ok(metadata.installedTimestamp > 0);
  assert.equal(typeof metadata.targetPlatform, "string");
  assert.ok(Number.isSafeInteger(metadata.size));
  assert.ok(metadata.size > 0);

  assert.doesNotThrow(
    () => validateInstalledVsixExtension({
      extensionsDir: host.extensionsDir,
      expectedId: host.extensionId,
      expectedVersion: host.version,
      expectedRoot: host.extensionRoot,
    }),
  );
  assert.throws(
    () => validateInstalledVsixExtension({
      extensionsDir: host.extensionsDir,
      expectedId: host.extensionId,
      expectedVersion: "0.0.0-mismatch",
    }),
    /was not found/u,
  );
  assert.throws(
    () => validateInstalledVsixExtension({
      extensionsDir: host.extensionsDir,
      expectedId: host.extensionId,
      expectedVersion: host.version,
      expectedRoot: join(host.extensionsDir, "not-the-installed-root"),
    }),
    /does not match expected root/u,
  );

  const unrelatedDirectory = join(tmpdir(), "not-owned-by-vsix-helper");
  assert.equal(existsSync(unrelatedDirectory), false);
  const ownedTemporaryRoot = host.temporaryRoot;
  host.temporaryRoot = unrelatedDirectory;
  host.cleanup();
  cleaned = true;
  assert.equal(existsSync(ownedTemporaryRoot), false);
  assert.equal(existsSync(host.pinnedVsixPath), false);
  assert.equal(existsSync(host.sourceVsixPath), true);
  assert.equal(existsSync(unrelatedDirectory), false);

  assert.throws(
    () => createInstalledVsixHost({
      vsixPath: acceptedFixture.path,
      manifest,
      expectedSha256: "0".repeat(64),
    }),
    /VSIX SHA-256 mismatch/u,
  );
  assert.throws(
    () => createInstalledVsixHost({
      vsixPath: acceptedFixture.path,
      manifest,
      temporaryPrefix: "../escape-",
    }),
    /Temporary directory prefix/u,
  );
});
