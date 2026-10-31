import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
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

const repositoryRoot = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const vsixPath = join(
  repositoryRoot,
  ".research",
  "acceptance-c3c9921",
  "one-verilog-0.6.0.vsix",
);
const expectedSha256 =
  "7fba4b9461235c6fc5848a79b4d45e8f5dc6de5e20ab98b66eea885a7d344d93";

test("locates known Windows, macOS, and Linux bundle layouts", (t) => {
  const root = mkdtempSync(join(tmpdir(), "one-verilog-vscode-layout-"));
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
  const fixtureRoot = mkdtempSync(join(tmpdir(), "one-verilog-canonical-layout-"));
  const physicalRoot = join(fixtureRoot, "physical");
  const linkedRoot = join(fixtureRoot, "linked");
  const extensionsDir = join(physicalRoot, "extensions");
  const extensionName = "local.one-verilog-0.6.0";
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
      publisher: "local",
      name: "one-verilog",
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
    expectedId: "local.one-verilog",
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
      expectedId: "local.one-verilog",
      expectedVersion: "0.6.0",
      expectedRoot: outsideRoot,
    }),
    /does not match expected root/u,
  );
});

test("installs the accepted VSIX into one owned isolated host", (t) => {
  if (!existsSync(vsixPath)) {
    t.skip(`Accepted VSIX fixture is unavailable: ${vsixPath}`);
    return;
  }
  const manifest = JSON.parse(
    readFileSync(join(repositoryRoot, "package.json"), "utf8"),
  );
  assert.equal(manifest.name, "one-verilog");
  assert.equal(manifest.version, "0.6.0");
  const host = createInstalledVsixHost({
    vsixPath,
    manifest,
    expectedSha256,
  });
  let cleaned = false;
  t.after(() => {
    if (!cleaned) host.cleanup();
  });

  assert.equal(dirname(host.temporaryRoot), resolve(tmpdir()));
  assert.equal(dirname(host.extensionsDir), host.temporaryRoot);
  assert.equal(dirname(host.userDataDir), host.temporaryRoot);
  assert.equal(dirname(host.extensionRoot), resolve(host.extensionsDir));
  assert.equal(host.extensionId, "local.one-verilog");
  assert.equal(host.version, "0.6.0");
  assert.equal(host.sourceVsixPath, resolve(vsixPath));
  assert.equal(
    host.pinnedVsixPath,
    join(host.temporaryRoot, "candidate.vsix"),
  );
  assert.notEqual(host.sourceVsixPath, host.pinnedVsixPath);
  assert.equal(host.sha256, expectedSha256);
  const pinnedBytes = readFileSync(host.pinnedVsixPath);
  assert.deepEqual(pinnedBytes, readFileSync(host.sourceVsixPath));
  assert.equal(
    createHash("sha256").update(pinnedBytes).digest("hex"),
    expectedSha256,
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
      expectedVersion: "0.5.0",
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
      vsixPath,
      manifest,
      expectedSha256: "0".repeat(64),
    }),
    /VSIX SHA-256 mismatch/u,
  );
  assert.throws(
    () => createInstalledVsixHost({
      vsixPath,
      manifest,
      temporaryPrefix: "../escape-",
    }),
    /Temporary directory prefix/u,
  );
});
