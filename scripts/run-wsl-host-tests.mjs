import { randomUUID } from "node:crypto";
import {
  access,
  cp,
  mkdir,
  readFile,
  rename,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  extractVsixExtension,
  inspectExtensionPackageBytes,
  inspectVsix,
  pinVsixBytes,
  pinVsixFile,
  sha256,
} from "./wsl-host/artifacts.mjs";
import {
  parseArguments,
  WslHostError,
} from "./wsl-host/cli.mjs";
import {
  extensionEntriesForId,
  findLocalRemoteWslExtension,
  isolateRemoteWslServerExtensionRoot,
  launchRemoteHost,
  packageHarness,
  remoteUri,
  runWsl,
  snapshotRemoteExtensionDirectory,
  toWslPath,
  withWslEnvVariable,
  writeRunLog,
} from "./wsl-host/host-context.mjs";
import {
  createOwnedRunDirectory,
  finalizeRunCleanup,
  readWindowsProcesses,
  recordProcessClaims,
  snapshotRemoteRunProcesses,
} from "./wsl-host/ownership.mjs";
import { recoverAbandonedRun } from "./wsl-host/recovery.mjs";

const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const resultPath = path.join(
  repositoryRoot,
  ".research",
  "m6-wsl-host-result.json",
);
const harnessRoot = path.join(repositoryRoot, "test", "wsl-host");
const harnessId = "local.one-verilog-wsl-host";
const productId = "local.one-verilog";

async function writeResult(value) {
  await mkdir(path.dirname(resultPath), { recursive: true });
  const temporary = `${resultPath}.${String(process.pid)}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  await rename(temporary, resultPath);
}

/** @param {import("./wsl-host/cli.mjs").CliOptions} options */
async function main(options) {
  const startedAt = new Date().toISOString();
  const started = Date.now();
  const result = {
    protocolVersion: 1,
    startedAt,
    passed: false,
    blockers: [],
    cleanup: {
      attempted: false,
      passed: false,
      status: "not-started",
      failures: [],
    },
  };
  /** @type {string | undefined} */
  let distribution;
  /** @type {string | undefined} */
  let remoteHome;
  /** @type {string | undefined} */
  let remoteExtensionsDir;
  /** @type {string | undefined} */
  let extensionRootWindows;
  /** @type {string | undefined} */
  let extensionRootWsl;
  /** @type {string | undefined} */
  let serverDataRootWindows;
  /** @type {string | undefined} */
  let serverDataRootWsl;
  /** @type {string | undefined} */
  let runDirectory;
  /** @type {string | undefined} */
  let runDirectoryWsl;
  /** @type {import("./wsl-host/ownership.mjs").RunOwnership | undefined} */
  let runOwnership;
  /** @type {string | undefined} */
  let runToken;
  /** @type {number | undefined} */
  let runCreatedAtMs;
  let runnerLogReady = false;
  /** @type {{exists: boolean, directory: string, entries: unknown[]} | undefined} */
  let globalExtensionsBefore;
  /** @type {string[]} */
  let productDirectoriesBefore = [];
  /** @type {string[]} */
  let harnessDirectoriesBefore = [];
  /** @type {{relevant: import("./wsl-host/ownership.mjs").RemoteProcess[], owned: import("./wsl-host/ownership.mjs").RemoteProcess[]} | undefined} */
  let remoteProcessesBefore;
  /** @type {import("./wsl-host/ownership.mjs").WindowsProcess[] | undefined} */
  let windowsProcessesBefore;
  let launchAttempted = false;
  /** @type {(() => Promise<unknown>) | undefined} */
  let claimRemoteProcesses;
  /** @type {Map<string, import("./wsl-host/ownership.mjs").RemoteProcess>} */
  const claimedRemoteProcesses = new Map();

  try {
    if (process.platform !== "win32") {
      throw new WslHostError("This runner must be launched from Windows.");
    }
    if (options.cleanupTest !== undefined) {
      result.cleanupTest = {
        name: options.cleanupTest,
        expectedFailure: true,
      };
    }
    const rootPackage = JSON.parse(
      await readFile(path.join(repositoryRoot, "package.json"), "utf8"),
    );
    const harnessPackage = JSON.parse(
      await readFile(path.join(harnessRoot, "package.json"), "utf8"),
    );
    const defaultVsix = path.join(
      repositoryRoot,
      `one-verilog-${String(rootPackage.version)}.vsix`,
    );
    const productVsixCandidate = options.vsix === undefined
      ? defaultVsix
      : path.resolve(options.vsix);
    result.artifacts = {
      productVsix: path.resolve(productVsixCandidate),
      expectedProductVersion: rootPackage.version,
    };
    try {
      await access(productVsixCandidate);
    } catch (error) {
      result.blockers.push(
        `Final product VSIX is unavailable: ${productVsixCandidate}. Build the final one-verilog ${String(rootPackage.version)} VSIX and rerun with --vsix=<path>. Access error: ${error instanceof Error ? error.message : String(error)}`,
      );
      throw new WslHostError(result.blockers.at(-1));
    }

    distribution = process.env.WSL_DISTRO ?? "FedoraLinux-44";
    const codeServer = process.env.WSL_CODE_SERVER;
    if (!codeServer) {
      throw new Error("Set WSL_CODE_SERVER to the installed VS Code Server executable in WSL.");
    }
    const codeExecutable = process.env.VSCODE_EXECUTABLE
      ?? "D:\\Programs\\VS Code\\Code.exe";
    const veribleWindowsDirectory = process.env.WSL_VERIBLE_DIR
      ? path.resolve(process.env.WSL_VERIBLE_DIR)
      : path.join(
          repositoryRoot,
          ".research",
          "tools",
          "verible-linux",
          "verible-v0.0-4298-g085eef05",
          "bin",
        );
    const archiveWindowsPath = process.env.WSL_VERIBLE_ARCHIVE
      ? path.resolve(process.env.WSL_VERIBLE_ARCHIVE)
      : path.join(
          repositoryRoot,
          ".research",
          "tools",
          "verible-linux-x64.tar.gz",
        );
    await Promise.all([
      access(codeExecutable),
      access(veribleWindowsDirectory),
      access(archiveWindowsPath),
    ]);
    const inspected = await inspectVsix(
      productVsixCandidate,
      rootPackage.version,
    );
    result.artifacts.productVsixSha256 = inspected.sha256;
    result.artifacts.productPackage = {
      id: productId,
      version: inspected.packageJson.version,
    };

    const archiveBytes = await readFile(archiveWindowsPath);
    const archiveSha256 = sha256(archiveBytes);
    if (archiveSha256 !== inspected.linuxAsset.sha256) {
      throw new Error(
        `Linux Verible archive hash ${archiveSha256} does not match packaged manifest ${String(inspected.linuxAsset.sha256)}.`,
      );
    }

    await runWsl(distribution, ["test", "-x", codeServer]);
    const serverVersionResult = await runWsl(
      distribution,
      [codeServer, "--version"],
    );
    const [serverVersion, serverCommit, serverArch] = serverVersionResult.stdout
      .split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    if (!serverVersion || !serverCommit || !serverArch) {
      throw new Error(
        `Unable to parse code-server version output: ${serverVersionResult.stdout}`,
      );
    }
    const codeServerMatch =
      /\.vscode-server\/bin\/([0-9a-f]{40})\/bin\/code-server$/.exec(codeServer);
    if (!codeServerMatch || codeServerMatch[1] !== serverCommit) {
      throw new Error(
        `WSL_CODE_SERVER commit does not match the running server (${serverCommit}): ${codeServer}`,
      );
    }
    const remoteHomeResult = await runWsl(distribution, ["printenv", "HOME"]);
    remoteHome = remoteHomeResult.stdout.trim();
    if (!remoteHome.startsWith("/")) {
      throw new Error(`Invalid WSL HOME: ${remoteHome}`);
    }
    remoteExtensionsDir = `${remoteHome}/.vscode-server/extensions`;
    const serverCommitRoot = path.posix.dirname(
      path.posix.dirname(codeServer),
    );
    if (path.posix.basename(serverCommitRoot) !== serverCommit) {
      throw new Error(
        `Unable to derive the code-server commit root from ${codeServer}.`,
      );
    }
    const serverNode = path.posix.join(serverCommitRoot, "node");
    await runWsl(distribution, ["test", "-x", serverNode]);
    const distroRelease = await runWsl(distribution, ["cat", "/etc/os-release"]);
    const distroName =
      /^PRETTY_NAME="?([^"\r\n]+)"?/m.exec(distroRelease.stdout)?.[1]
      ?? distribution;
    const veribleVersionResult = await runWsl(distribution, [
      path.posix.join(
        await toWslPath(distribution, veribleWindowsDirectory),
        "verible-verilog-format",
      ),
      "--version",
    ]);
    if (!veribleVersionResult.stdout.includes(inspected.verible.version)) {
      throw new Error(
        `Linux Verible version mismatch: ${veribleVersionResult.stdout.trim()}`,
      );
    }
    const vhdlLsProbe = await runWsl(
      distribution,
      ["which", "vhdl_ls"],
      { allowFailure: true, timeoutMs: 10_000 },
    );
    const globalVhdlLsCommand = vhdlLsProbe.code === 0
      ? vhdlLsProbe.stdout.trim() || undefined
      : undefined;
    const iverilogCandidate = process.env.WSL_IVERILOG_EXECUTABLE;
    if (
      iverilogCandidate !== undefined
      && !iverilogCandidate.startsWith("/")
      && !path.isAbsolute(iverilogCandidate)
    ) {
      throw new Error(
        "WSL_IVERILOG_EXECUTABLE must be an absolute Linux or Windows path.",
      );
    }
    const iverilogProbe = iverilogCandidate === undefined
      ? await runWsl(
          distribution,
          ["which", "iverilog"],
          { allowFailure: true, timeoutMs: 10_000 },
        )
      : undefined;
    const iverilogWsl = iverilogCandidate === undefined
      ? iverilogProbe.stdout.trim()
      : iverilogCandidate.startsWith("/")
        ? iverilogCandidate
        : await toWslPath(
            distribution,
            path.resolve(iverilogCandidate),
          );
    if (
      (iverilogProbe !== undefined && iverilogProbe.code !== 0)
      || !iverilogWsl.startsWith("/")
    ) {
      throw new Error(
        "Icarus Verilog is unavailable in the Remote-WSL host. Set WSL_IVERILOG_EXECUTABLE to an absolute Linux executable path.",
      );
    }
    const iverilogVersionResult = await runWsl(
      distribution,
      [iverilogWsl, "-V"],
    );
    const iverilogVersionOutput =
      `${iverilogVersionResult.stdout}${iverilogVersionResult.stderr}`;
    if (!/Icarus Verilog version 13\.0 \(stable\) \(v13_0\)/u.test(
      iverilogVersionOutput,
    )) {
      throw new Error(
        `Unexpected Icarus Verilog version: ${iverilogVersionOutput.trim()}`,
      );
    }

    const slangCandidate = process.env.WSL_SLANG_EXECUTABLE
      ?? path.join(
        repositoryRoot,
        ".research",
        "tools",
        "slang",
        "v12.0",
        "linux-x86_64",
        "slang",
      );
    if (
      !slangCandidate.startsWith("/")
      && !path.isAbsolute(slangCandidate)
    ) {
      throw new Error(
        "WSL_SLANG_EXECUTABLE must be an absolute Linux or Windows path.",
      );
    }
    const slangWsl = slangCandidate.startsWith("/")
      ? slangCandidate
      : await toWslPath(distribution, path.resolve(slangCandidate));
    await runWsl(distribution, ["test", "-x", slangWsl]);
    const slangHashResult = await runWsl(
      distribution,
      ["sha256sum", slangWsl],
    );
    const slangSha256 = slangHashResult.stdout.trim().split(/\s+/u)[0];
    const expectedSlangSha256 =
      "c6e06db368042fa369a7a84d1082bada97c6ff466f9a14de43b624c25c9944a1";
    if (slangSha256 !== expectedSlangSha256) {
      throw new Error(
        `Slang executable SHA-256 mismatch: ${String(slangSha256)}`,
      );
    }
    const slangVersionResult = await runWsl(
      distribution,
      [slangWsl, "--version"],
    );
    const slangVersionOutput =
      `${slangVersionResult.stdout}${slangVersionResult.stderr}`.trim();
    if (!slangVersionOutput.includes("slang version 12.0.0+545f88b2e")) {
      throw new Error(
        `Unexpected Slang version: ${slangVersionOutput}`,
      );
    }

    const verilatorOptIn = process.env.WSL_VERILATOR_TEST === "1";
    let verilatorRuntime;
    if (verilatorOptIn) {
      const executable = process.env.WSL_VERILATOR_EXECUTABLE;
      const root = process.env.WSL_VERILATOR_ROOT;
      const perl5lib = process.env.WSL_PERL5LIB;
      if (!executable || !executable.startsWith("/")) {
        throw new Error(
          "WSL_VERILATOR_EXECUTABLE must be an absolute Linux path.",
        );
      }
      if (!root || !root.startsWith("/")) {
        throw new Error(
          "WSL_VERILATOR_ROOT must be an absolute Linux path.",
        );
      }
      if (!perl5lib || !perl5lib.split(":").every((item) =>
        item.startsWith("/"))) {
        throw new Error(
          "WSL_PERL5LIB must contain only absolute Linux paths.",
        );
      }
      await runWsl(distribution, ["test", "-x", executable]);
      await runWsl(distribution, ["test", "-d", root]);
      for (const directory of perl5lib.split(":")) {
        await runWsl(distribution, ["test", "-d", directory]);
      }
      const binary = path.posix.join(root, "bin", "verilator_bin");
      await runWsl(distribution, ["test", "-x", binary]);
      const wrapperHashResult = await runWsl(
        distribution,
        ["sha256sum", executable],
      );
      const wrapperSha256 =
        wrapperHashResult.stdout.trim().split(/\s+/u)[0];
      if (
        wrapperSha256
        !== "308c54eb0194bb5c95d7cc093e0491922d2455177d401b03a8224ad7efe5cf35"
      ) {
        throw new Error(
          `Verilator wrapper SHA-256 mismatch: ${String(wrapperSha256)}`,
        );
      }
      const binaryHashResult = await runWsl(
        distribution,
        ["sha256sum", binary],
      );
      const binarySha256 = binaryHashResult.stdout.trim().split(/\s+/u)[0];
      if (
        binarySha256
        !== "179b3bb5bfaa0bdc72ce4b2ed3501d290c56b23ba19bff600bbca3b6bb510f46"
      ) {
        throw new Error(
          `Verilator binary SHA-256 mismatch: ${String(binarySha256)}`,
        );
      }
      const versionResult = await runWsl(
        distribution,
        [
          "env",
          `VERILATOR_ROOT=${root}`,
          `PERL5LIB=${perl5lib}`,
          executable,
          "--version",
        ],
      );
      const versionOutput =
        `${versionResult.stdout}${versionResult.stderr}`.trim();
      if (!/\bVerilator 5\.052\b/u.test(versionOutput)) {
        throw new Error(
          `Unexpected Verilator version: ${versionOutput}`,
        );
      }
      verilatorRuntime = {
        executable,
        root,
        perl5lib,
        wrapperSha256,
        binarySha256,
        topModule: "remote_validation_probe",
        version: "5.052",
        versionOutput,
      };
    }
    globalExtensionsBefore = await snapshotRemoteExtensionDirectory(
      distribution,
      remoteExtensionsDir,
    );
    productDirectoriesBefore = extensionEntriesForId(
      globalExtensionsBefore,
      productId,
    );
    harnessDirectoriesBefore = extensionEntriesForId(
      globalExtensionsBefore,
      harnessId,
    );
    if (productDirectoriesBefore.length > 0) {
      throw new WslHostError(
        `Remote product extension ${productId} already exists in the user extension directory. Refusing to run or alter it; the user installation is unchanged.`,
        { directories: productDirectoriesBefore },
      );
    }
    if (harnessDirectoriesBefore.length > 0) {
      throw new WslHostError(
        `Remote harness extension ${harnessId} already exists in the user extension directory. Refusing to run or alter it; the user installation is unchanged.`,
        { directories: harnessDirectoriesBefore },
      );
    }
    result.globalExtensionRegistry = {
      before: globalExtensionsBefore,
      productDirectoriesBefore,
      harnessDirectoriesBefore,
      after: undefined,
      productDirectoriesAfter: undefined,
      harnessDirectoriesAfter: undefined,
    };
    const runId =
      `${new Date().toISOString().replaceAll(":", "-").replaceAll(".", "-")}-${String(process.pid)}-${randomUUID().slice(0, 8)}`;
    const runRoot = path.join(
      repositoryRoot,
      ".research",
      "wsl-host-runs",
    );
    ({
      runDirectory,
      ownership: runOwnership,
    } = await createOwnedRunDirectory(runRoot, runId, repositoryRoot));
    runToken = runOwnership.token;
    runCreatedAtMs = Date.parse(runOwnership.createdAt);
    await writeFile(path.join(runDirectory, "runner.log"), "", "utf8");
    runnerLogReady = true;
    result.artifacts.runDirectory = runDirectory;
    const pinnedProduct = await pinVsixBytes(
      path.join(runDirectory, "product-candidate.vsix"),
      inspected.bytes,
      inspected.sha256,
    );
    result.artifacts.productPinnedVsix = pinnedProduct.path;
    result.artifacts.productPinnedVsixSha256 = pinnedProduct.sha256;
    const archiveWsl = await toWslPath(
      distribution,
      archiveWindowsPath,
    );
    const veribleDirectoryWsl = await toWslPath(
      distribution,
      veribleWindowsDirectory,
    );
    const repositoryWsl = await toWslPath(distribution, repositoryRoot);
    runDirectoryWsl = await toWslPath(distribution, runDirectory);
    remoteProcessesBefore = await snapshotRemoteRunProcesses(
      distribution,
      runToken,
      runDirectoryWsl,
      undefined,
      undefined,
    );
    windowsProcessesBefore = await readWindowsProcesses();
    result.processes = {
      before: {
        remoteRelevant: remoteProcessesBefore.relevant,
        remoteOwned: remoteProcessesBefore.owned,
        windows: windowsProcessesBefore,
      },
      after: undefined,
      cleanup: undefined,
    };
    const baselineServers = remoteProcessesBefore.relevant.filter((entry) =>
      /server-main\.js|(?:^|\/)code-server(?:\s|$)/.test(entry.commandLine));
    if (baselineServers.length > 0) {
      throw new WslHostError(
        "A WSL code-server is already running. Refusing to share it because a run-local server data directory cannot be guaranteed for that process.",
        { baselineServers },
      );
    }
    result.environment = {
      distro: distribution,
      distroName,
      codeServer,
      serverVersion,
      serverCommit,
      serverArch,
      serverNode,
      remoteExtensionsDir,
      extensionRootWsl: undefined,
      codeExecutable,
      veribleDirectory: veribleDirectoryWsl,
      veribleVersion: inspected.verible.version,
      globalVhdlLsCommand,
      iverilogExecutable: iverilogWsl,
      iverilogVersion: "13.0",
      slangExecutable: slangWsl,
      slangSha256,
      slangVersion: "12.0.0+545f88b2e",
      ...(verilatorRuntime === undefined
        ? {}
        : { verilatorRuntime }),
      repository: repositoryWsl,
    };

    serverDataRootWindows = path.join(runDirectory, "server-data");
    await mkdir(serverDataRootWindows, { mode: 0o700 });
    serverDataRootWsl = await toWslPath(
      distribution,
      serverDataRootWindows,
    );
    result.environment.serverDataRootWsl = serverDataRootWsl;
    extensionRootWindows = path.join(runDirectory, "extensions");
    await mkdir(extensionRootWindows, { mode: 0o700 });
    const remoteWslExtension = await findLocalRemoteWslExtension(
      process.env,
      process.env.USERPROFILE,
    );
    const remoteWslExtensionDirectory = path.join(
      extensionRootWindows,
      remoteWslExtension.name,
    );
    await cp(
      remoteWslExtension.directory,
      remoteWslExtensionDirectory,
      { recursive: true, dereference: true, errorOnExist: true },
    );
    const remoteWslLauncher = await isolateRemoteWslServerExtensionRoot(
      remoteWslExtensionDirectory,
    );
    const productExtensionDirectory = path.join(
      extensionRootWindows,
      `${productId}-${String(inspected.packageJson.version)}`,
    );
    const productExtraction = await extractVsixExtension(
      pinnedProduct.bytes,
      productExtensionDirectory,
      inspected.sha256,
    );
    if (productExtraction.sha256 !== inspected.sha256) {
      throw new Error(
        `Product extraction hash ${productExtraction.sha256} does not match inspection hash ${inspected.sha256}.`,
      );
    }
    const harnessVsix = await packageHarness(runDirectory, {
      repositoryRoot,
      harnessRoot,
    });
    const pinnedHarness = await pinVsixFile(
      harnessVsix,
      path.join(runDirectory, "harness-candidate.vsix"),
    );
    const packagedHarness = await inspectExtensionPackageBytes(
      pinnedHarness.bytes,
      harnessId,
      harnessPackage.version,
    );
    if (
      !Array.isArray(packagedHarness.packageJson.extensionDependencies)
      || !packagedHarness.packageJson.extensionDependencies.includes(productId)
    ) {
      throw new Error("Packaged harness does not depend on the product extension.");
    }
    result.artifacts.harnessVsix = harnessVsix;
    result.artifacts.harnessPinnedVsix = pinnedHarness.path;
    result.artifacts.harnessVsixSha256 = packagedHarness.sha256;
    if (packagedHarness.sha256 !== pinnedHarness.sha256) {
      throw new Error(
        `Harness inspection hash ${packagedHarness.sha256} does not match pinned harness hash ${pinnedHarness.sha256}.`,
      );
    }
    const harnessExtensionDirectory = path.join(
      extensionRootWindows,
      `${harnessId}-${String(harnessPackage.version)}`,
    );
    const harnessExtraction = await extractVsixExtension(
      pinnedHarness.bytes,
      harnessExtensionDirectory,
      pinnedHarness.sha256,
    );
    if (harnessExtraction.sha256 !== pinnedHarness.sha256) {
      throw new Error(
        `Harness extraction hash ${harnessExtraction.sha256} does not match pinned harness hash ${pinnedHarness.sha256}.`,
      );
    }
    const productExtensionPathWsl = await toWslPath(
      distribution,
      productExtensionDirectory,
    );
    const harnessExtensionPathWsl = await toWslPath(
      distribution,
      harnessExtensionDirectory,
    );
    extensionRootWsl = await toWslPath(
      distribution,
      extensionRootWindows,
    );
    result.environment.extensionRootWsl = extensionRootWsl;
    claimRemoteProcesses = async () => {
      const snapshot = await snapshotRemoteRunProcesses(
        distribution,
        runToken,
        runDirectoryWsl,
        serverDataRootWsl,
        extensionRootWsl,
      );
      recordProcessClaims(claimedRemoteProcesses, snapshot.owned);
      return snapshot;
    };
    const isolatedVhdlLsWindows = path.join(
      runDirectory,
      "isolated-missing-vhdl-ls",
      "bin",
      "vhdl_ls",
    );
    const isolatedVhdlLsWsl = await toWslPath(
      distribution,
      isolatedVhdlLsWindows,
    );
    const rootOneName = "root one α &";
    const rootTwoName = "root two β &";
    const workspaceRoot = path.join(runDirectory, "workspace");
    const rootOneWindows = path.join(workspaceRoot, rootOneName);
    const rootTwoWindows = path.join(workspaceRoot, rootTwoName);
    await cp(
      path.join(harnessRoot, "fixtures", "root-one"),
      rootOneWindows,
      { recursive: true },
    );
    await cp(
      path.join(harnessRoot, "fixtures", "root-two"),
      rootTwoWindows,
      { recursive: true },
    );
    const rootOneWsl = await toWslPath(distribution, rootOneWindows);
    const rootTwoWsl = await toWslPath(distribution, rootTwoWindows);
    const authority = `wsl+${distribution}`;
    const rootOneUri = remoteUri(authority, rootOneWsl);
    const rootTwoUri = remoteUri(authority, rootTwoWsl);
    const workspacePath = path.join(
      workspaceRoot,
      "workspace.code-workspace",
    );
    await writeFile(workspacePath, `${JSON.stringify({
      folders: [
        { name: rootOneName, uri: rootOneUri },
        { name: rootTwoName, uri: rootTwoUri },
      ],
      settings: {
        "hdlToolkit.verible.path": veribleDirectoryWsl,
        "hdlToolkit.vhdlLs.path": isolatedVhdlLsWsl,
        "hdlToolkit.languageServices.enabled": true,
        "hdlToolkit.tools.timeoutMs": 30_000,
        "hdlToolkit.validation.verible.enabled": false,
        "hdlToolkit.validation.iverilog.enabled": false,
        "hdlToolkit.validation.iverilog.path": iverilogWsl,
        "hdlToolkit.validation.iverilog.args": [],
        "hdlToolkit.validation.slang.enabled": false,
        "hdlToolkit.validation.slang.path": slangWsl,
        "hdlToolkit.validation.slang.args": [],
        ...(verilatorRuntime === undefined
          ? {}
          : {
              "hdlToolkit.validation.verilator.enabled": false,
              "hdlToolkit.validation.verilator.path":
                verilatorRuntime.executable,
              "hdlToolkit.validation.verilator.args": [
                "--top-module",
                verilatorRuntime.topModule,
              ],
            }),
      },
    }, null, 2)}\n`, "utf8");
    const workspaceWsl = await toWslPath(distribution, workspacePath);
    const workspaceUri = remoteUri(authority, workspaceWsl);
    const hostResultPath = path.join(runDirectory, "host-result.json");
    const requestPath = path.join(rootOneWindows, "wsl-host-request.json");
    const cleanupTestHooks = options.cleanupTest === "deadline"
      ? { beforeResultDelayMs: 60_000 }
      : options.cleanupTest === "host-result-hang"
        ? { holdAfterResultMs: 60_000 }
        : options.cleanupTest === "failure"
          ? {
              forceFailureMessage:
                "Intentional cleanup failure-path verification.",
            }
          : undefined;
    const launchTimeoutMs = options.cleanupTest === "deadline"
      ? 3_000
      : options.timeoutMs;
    const postResultExitTimeoutMs = options.cleanupTest ===
        "host-result-hang"
      ? 2_000
      : 10_000;
    await writeFile(requestPath, `${JSON.stringify({
      protocolVersion: 1,
      resultPath: path.posix.join(runDirectoryWsl, "host-result.json"),
      cacheRoot: path.posix.join(runDirectoryWsl, "cache"),
      ...(cleanupTestHooks === undefined
        ? {}
        : { testHooks: cleanupTestHooks }),
      expected: {
        productId,
        productVersion: inspected.packageJson.version,
        productVsixSha256: inspected.sha256,
        extensionLoadMode: "isolatedExtensionsDir",
        extensionRoot: extensionRootWsl,
        productExtensionPath: productExtensionPathWsl,
        harnessId,
        harnessVersion: harnessPackage.version,
        harnessExtensionPath: harnessExtensionPathWsl,
        distro: distribution,
        distroName,
        serverVersion,
        serverCommit,
        serverNode,
        remoteExtensionsDir,
        globalVhdlLsCommand,
        vhdlLsIsolationPath: isolatedVhdlLsWsl,
        veribleVersion: inspected.verible.version,
        veribleDirectory: veribleDirectoryWsl,
        veribleArchivePath: archiveWsl,
        validationTools: {
          iverilog: {
            executable: iverilogWsl,
            version: "13.0",
          },
          slang: {
            executable: slangWsl,
            sha256: slangSha256,
            version: "12.0.0+545f88b2e",
          },
          ...(verilatorRuntime === undefined
            ? {}
            : {
                verilator: {
                  executable: verilatorRuntime.executable,
                  root: verilatorRuntime.root,
                  perl5lib: verilatorRuntime.perl5lib,
                  wrapperSha256: verilatorRuntime.wrapperSha256,
                  binarySha256: verilatorRuntime.binarySha256,
                  topModule: verilatorRuntime.topModule,
                  version: verilatorRuntime.version,
                },
              }),
        },
        roots: {
          one: {
            name: rootOneName,
            path: rootOneWsl,
            uri: rootOneUri,
            top: "rtl/root_one_top.sv",
            entity: "rtl/root_one_entity.vhd",
            sources: [
              "rtl/root_one_top.sv",
              "rtl/shared.sv",
              "rtl/validation_probe.sv",
              "rtl/root_one_entity.vhd",
            ],
          },
          two: {
            name: rootTwoName,
            path: rootTwoWsl,
            uri: rootTwoUri,
            top: "rtl/root_two_top.sv",
            entity: "rtl/root_two_entity.vhd",
            sources: [
              "rtl/root_two_top.sv",
              "rtl/shared.sv",
              "rtl/root_two_entity.vhd",
            ],
          },
        },
        decoys: [
          "rtl/unlisted_decoy.sv",
          "rtl/unlisted_decoy.vhd",
        ],
      },
    }, null, 2)}\n`, "utf8");

    result.extensionLoad = {
      mode: "isolatedExtensionsDir",
      extensionRootWindows,
      extensionRootWsl,
      serverDataRootWindows,
      serverDataRootWsl,
      serverConnection: {
        host: "127.0.0.1",
        port: "ephemeral-allocated-by-server",
        connectionToken: "unique-per-launch",
        sharedExistingServerRefused: true,
      },
      remoteWslExtension: {
        ...remoteWslExtension,
        runDirectory: remoteWslExtensionDirectory,
        launcher: remoteWslLauncher,
      },
      product: {
        id: productId,
        version: inspected.packageJson.version,
        extensionPath: productExtensionPathWsl,
        extraction: productExtraction,
      },
      harness: {
        id: harnessId,
        version: harnessPackage.version,
        extensionPath: harnessExtensionPathWsl,
        extraction: harnessExtraction,
      },
    };

    launchAttempted = true;
    const previousEnvironment = new Map();
    let launch;
    try {
      if (verilatorRuntime !== undefined) {
        const launchEnvironment = withWslEnvVariable(
          withWslEnvVariable(
            process.env,
            "VERILATOR_ROOT",
            verilatorRuntime.root,
          ),
          "PERL5LIB",
          verilatorRuntime.perl5lib,
        );
        for (const name of ["VERILATOR_ROOT", "PERL5LIB", "WSLENV"]) {
          previousEnvironment.set(name, process.env[name]);
          if (launchEnvironment[name] === undefined) {
            delete process.env[name];
          } else {
            process.env[name] = launchEnvironment[name];
          }
        }
      }
      launch = await launchRemoteHost({
        codeExecutable,
        claimRemoteProcesses,
        extensionRootWindows,
        serverDataRootWindows,
        distribution,
        workspaceUri,
        resultFile: hostResultPath,
        runDirectory,
        runToken,
        postResultExitTimeoutMs,
        testPhase: options.cleanupTest,
        timeoutMs: launchTimeoutMs,
        remoteHome,
      });
    } finally {
      for (const [name, value] of previousEnvironment) {
        if (value === undefined) {
          delete process.env[name];
        } else {
          process.env[name] = value;
        }
      }
    }
    result.hostResult = launch.hostResult;
    result.hostLaunchArgs = launch.launchArgs;
    result.launcher = {
      pid: launch.launcherPid,
      exit: launch.launcherExit,
    };
    if (launch.hostResult.passed !== true) {
      throw new Error(
        `Remote host harness failed: ${JSON.stringify(launch.hostResult.failure ?? launch.hostResult.checks)}`,
      );
    }
    result.passed = true;
    result.artifacts.harnessPackage = {
      id: harnessId,
      version: harnessPackage.version,
    };
  } catch (error) {
    result.passed = false;
    if (error instanceof WslHostError && error.details !== undefined) {
      result.blockerDetails = error.details;
      if (error.details.remoteLog !== undefined) {
        result.remoteExtensionHostLog = error.details.remoteLog;
      }
      if (error.details.hostResult !== undefined) {
        result.hostResult = error.details.hostResult;
      }
      if (error.details.launchArgs !== undefined) {
        result.hostLaunchArgs = error.details.launchArgs;
      }
      if (error.details.launcherPid !== undefined) {
        result.launcher = {
          pid: error.details.launcherPid,
          exit: null,
        };
      }
    }
    result.failure = {
      message: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : undefined,
    };
    if (result.blockers.length === 0) {
      result.blockers.push(result.failure.message);
    }
    if (error instanceof WslHostError) {
      if (!result.blockers.includes(error.message)) {
        result.blockers.push(error.message);
      }
    }
    if (runDirectory && runnerLogReady) {
      try {
        await writeRunLog(
          runDirectory,
          `Runner failure: ${error instanceof Error ? error.stack ?? error.message : String(error)}`,
        );
      } catch (logError) {
        process.stderr.write(
          `Unable to append runner failure log: ${logError instanceof Error ? logError.message : String(logError)}\n`,
        );
      }
    }
  } finally {
    await finalizeRunCleanup({
      repositoryRoot,
      distribution,
      remoteExtensionsDir,
      globalExtensionsBefore,
      productDirectoriesBefore,
      harnessDirectoriesBefore,
      productId,
      harnessId,
      runDirectory,
      runDirectoryWsl,
      runOwnership,
      runToken,
      runCreatedAtMs,
      extensionRootWsl,
      serverDataRootWsl,
      remoteProcessesBefore,
      windowsProcessesBefore,
      claimedRemoteProcesses,
      launchAttempted,
      keepRunDirectory: options.keep,
    }, result);
    if (result.cleanupTest !== undefined) {
      const expectedFailureObserved =
        result.cleanupTest.name === "deadline"
          ? result.blockerDetails?.phase === "deadline"
          : result.cleanupTest.name === "host-result-hang"
            ? result.blockerDetails?.phase === "host-result-but-hang"
            : result.hostResult?.passed === false
              && typeof result.hostResult?.failure?.message === "string"
              && result.hostResult.failure.message.includes(
                "Intentional cleanup failure-path verification.",
              );
      result.cleanupTest = {
        ...result.cleanupTest,
        expectedFailureObserved,
        cleanupVerified:
          expectedFailureObserved === true
          && result.cleanup.passed === true,
      };
    }
    result.completedAt = new Date().toISOString();
    result.durationMs = Date.now() - started;
    await writeResult(result);
  }
  if (!result.passed) process.exitCode = 1;
}

const options = parseArguments(process.argv.slice(2));
if (options.recoverRun !== undefined) {
  const recovery = await recoverAbandonedRun(options, {
    repositoryRoot,
    resultPath,
  });
  if (!recovery.passed) process.exitCode = 1;
} else {
  await main(options);
}
