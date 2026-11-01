import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  access,
  appendFile,
  cp,
  mkdir,
  readFile,
  readdir,
  writeFile,
} from "node:fs/promises";
import path from "node:path";

import { WslHostError } from "./cli.mjs";

/**
 * @typedef {{
 *   cwd?: string,
 *   env?: NodeJS.ProcessEnv,
 *   stdin?: string,
 *   timeoutMs?: number,
 *   allowFailure?: boolean
 * }} CommandOptions
 */

/**
 * @param {string} commandPath
 * @param {readonly string[]} args
 * @param {CommandOptions} [options]
 */
export async function command(commandPath, args, options = {}) {
  const timeoutMs = options.timeoutMs ?? 30_000;
  return await new Promise(
    (/** @type {(value: {code: number | null, signal: NodeJS.Signals | null, stdout: string, stderr: string, timedOut: boolean}) => void} */ resolve, reject) => {
      const child = spawn(commandPath, args, {
        cwd: options.cwd,
        env: options.env ?? process.env,
        shell: false,
        windowsHide: true,
        stdio: [options.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      let settled = false;
      let timedOut = false;
      /** @type {Error | undefined} */
      let stdinError;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill();
      }, timeoutMs);
      const append = (current, chunk) => {
        const next = current + chunk.toString("utf8");
        if (next.length > 32 * 1024 * 1024) {
          child.kill();
          return next.slice(0, 32 * 1024 * 1024);
        }
        return next;
      };
      child.stdout.on("data", (chunk) => {
        stdout = append(stdout, chunk);
      });
      child.stderr.on("data", (chunk) => {
        stderr = append(stderr, chunk);
      });
      const stdinClosed = new Promise((resolve) => {
        if (options.stdin === undefined || child.stdin === null) {
          resolve(undefined);
          return;
        }
        child.stdin.once("error", (error) => {
          stdinError ??= error;
        });
        child.stdin.once("close", () => resolve(undefined));
      });
      if (options.stdin !== undefined) {
        try {
          child.stdin?.end(options.stdin);
        } catch (error) {
          stdinError ??= error instanceof Error ? error : new Error(String(error));
        }
      }
      child.once("error", (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      });
      child.once("close", async (code, signal) => {
        if (settled) return;
        await stdinClosed;
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const result = { code, signal, stdout, stderr, timedOut };
        if (timedOut) {
          reject(new Error(
            `Command timed out after ${String(timeoutMs)} ms: ${commandPath} ${args.join(" ")}`,
          ));
        } else if (stdinError !== undefined) {
          reject(new Error(
            `Unable to deliver command stdin (${commandPath} ${args.join(" ")}): ${stdinError.message}`,
          ));
        } else if (code !== 0 && options.allowFailure !== true) {
          reject(new Error(
            `Command failed (${String(code)}): ${commandPath} ${args.join(" ")}\n${stdout}\n${stderr}`,
          ));
        } else {
          resolve(result);
        }
      });
    },
  );
}

/**
 * @param {string} distribution
 * @param {readonly string[]} args
 * @param {CommandOptions} [options]
 */
export async function runWsl(distribution, args, options = {}) {
  return await command("wsl.exe", ["-d", distribution, "-e", ...args], options);
}

/**
 * @param {string} authority
 * @param {string} remotePath
 */
export function remoteUri(authority, remotePath) {
  const encodedPath = remotePath
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  return `vscode-remote://${encodeURIComponent(authority)}${encodedPath}`;
}

/**
 * @param {string} distribution
 * @param {string} windowsPath
 */
export async function toWslPath(distribution, windowsPath) {
  const result = await runWsl(
    distribution,
    ["wslpath", "-u", windowsPath],
    { timeoutMs: 30_000 },
  );
  const converted = result.stdout.trim();
  if (!converted.startsWith("/")) {
    throw new Error(`wslpath returned a non-Linux path: ${converted}`);
  }
  return converted;
}

/**
 * @param {NodeJS.ProcessEnv} environment
 * @param {string} variableName
 * @param {string} value
 * @param {{ translatePath?: boolean }} [options]
 */
export function withWslEnvVariable(
  environment,
  variableName,
  value,
  options = {},
) {
  const variablePrefix = `${variableName.toUpperCase()}/`;
  const existing = (environment.WSLENV ?? "")
    .split(":")
    .filter(Boolean)
    .filter((entry) => !entry.toUpperCase().startsWith(variablePrefix)
      && entry.toUpperCase() !== variableName.toUpperCase());
  return {
    ...environment,
    [variableName]: value,
    WSLENV: [
      ...existing,
      `${variableName}/${options.translatePath === true ? "p" : "u"}`,
    ].join(":"),
  };
}

/**
 * @param {NodeJS.ProcessEnv} environment
 * @param {string} variableName
 * @param {string} windowsPath
 */
export function withWslPathVariable(environment, variableName, windowsPath) {
  return withWslEnvVariable(environment, variableName, windowsPath, {
    translatePath: true,
  });
}

/**
 * @param {string} distribution
 * @param {string} remoteHome
 */
export async function readRemoteExtensionHostLog(
  distribution,
  remoteHome,
  remoteLogsRoot,
) {
  const logsRoot = remoteLogsRoot ?? `${remoteHome}/.vscode-server/data/logs`;
  const found = await runWsl(distribution, [
    "find",
    logsRoot,
    "-type",
    "f",
    "-name",
    "remoteexthost.log",
    "-printf",
    "%T@ %p\n",
  ], { allowFailure: true, timeoutMs: 30_000 });
  const candidates = found.stdout.split(/\r?\n/)
    .map((line) => {
      const separator = line.indexOf(" ");
      return separator > 0
        ? { timestamp: Number(line.slice(0, separator)), path: line.slice(separator + 1) }
        : undefined;
    })
    .filter((entry) => entry !== undefined && Number.isFinite(entry.timestamp))
    .sort((left, right) => right.timestamp - left.timestamp);
  const latest = candidates[0];
  if (!latest) return undefined;
  const tail = await runWsl(distribution, ["tail", "-n", "200", latest.path], {
    allowFailure: true,
    timeoutMs: 30_000,
  });
  return {
    path: latest.path,
    text: `${tail.stdout}${tail.stderr}`.trim(),
  };
}

/**
 * @param {string} distribution
 * @param {string} extensionsDir
 */
export async function snapshotRemoteExtensionDirectory(
  distribution,
  extensionsDir,
) {
  const existsResult = await runWsl(
    distribution,
    ["test", "-d", extensionsDir],
    { allowFailure: true, timeoutMs: 10_000 },
  );
  if (existsResult.code !== 0) {
    return { exists: false, directory: extensionsDir, entries: [] };
  }
  const result = await runWsl(distribution, [
    "find",
    extensionsDir,
    "-mindepth",
    "1",
    "-maxdepth",
    "1",
    "-printf",
    "%f\t%y\t%s\t%T@\n",
  ], { timeoutMs: 30_000 });
  const entries = result.stdout
    .split(/\r?\n/)
    .map((line) => {
      const [name, type, size, modifiedAt] = line.split("\t");
      if (!name || !type) return undefined;
      return {
        name,
        type,
        size: Number(size),
        modifiedAt: Number(modifiedAt),
      };
    })
    .filter((entry) => entry !== undefined)
    .sort((left, right) => left.name.localeCompare(right.name));
  return { exists: true, directory: extensionsDir, entries };
}

/** @param {string} extensionName @param {string} id */
export function archiveNameMatches(extensionName, id) {
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^${escaped}-\\d`).test(extensionName);
}

/** @param {ReturnType<typeof snapshotRemoteExtensionDirectory> extends Promise<infer T> ? T : never} snapshot @param {string} id */
export function extensionEntriesForId(snapshot, id) {
  return snapshot.entries
    .filter((entry) => archiveNameMatches(entry.name, id))
    .map((entry) => entry.name);
}

/** @param {{entries: {name: string}[]}} before @param {{entries: {name: string}[]}} after */
export function changedSnapshotEntries(before, after) {
  const beforeByName = new Map(before.entries.map((entry) => [entry.name, entry]));
  const afterByName = new Map(after.entries.map((entry) => [entry.name, entry]));
  return [...new Set([...beforeByName.keys(), ...afterByName.keys()])]
    .filter((name) =>
      JSON.stringify(beforeByName.get(name)) !== JSON.stringify(afterByName.get(name)))
    .sort();
}

/**
 * @param {NodeJS.ProcessEnv} environment
 * @param {string | undefined} userProfile
 */
export async function findLocalRemoteWslExtension(environment, userProfile) {
  const roots = [...new Set([
    environment.VSCODE_EXTENSIONS,
    userProfile
      ? path.join(userProfile, ".vscode", "extensions")
      : undefined,
  ].filter(Boolean))];
  const candidates = [];
  for (const root of roots) {
    let names;
    try {
      names = await readdir(root);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.startsWith("ms-vscode-remote.remote-wsl-")) continue;
      const directory = path.join(root, name);
      try {
        const packageJson = JSON.parse(
          await readFile(path.join(directory, "package.json"), "utf8"),
        );
        if (
          packageJson.publisher === "ms-vscode-remote"
          && packageJson.name === "remote-wsl"
          && Array.isArray(packageJson.extensionKind)
          && packageJson.extensionKind.includes("ui")
        ) {
          candidates.push({
            directory,
            name,
            version: String(packageJson.version),
          });
        }
      } catch {
        // Ignore incomplete extension directories, but fail if none is usable.
      }
    }
  }
  candidates.sort((left, right) => right.version.localeCompare(left.version));
  if (!candidates[0]) {
    throw new WslHostError(
      "Unable to find the installed Remote-WSL UI extension needed for isolated Remote-WSL launch.",
    );
  }
  return candidates[0];
}

/** @param {string} extensionDirectory */
export async function isolateRemoteWslServerExtensionRoot(extensionDirectory) {
  const serverScript = path.join(extensionDirectory, "scripts", "wslServer.sh");
  const original = await readFile(serverScript, "utf8");
  const insertion = [
    "if [ -z \"$ONE_VERILOG_WSL_EXTENSIONS\" ]; then",
    "\techo \"ONE_VERILOG_WSL_EXTENSIONS is required for the isolated host run.\" >&2",
    "\texit 64",
    "fi",
    "if [ -z \"$ONE_VERILOG_WSL_SERVER_DATA\" ]; then",
    "\techo \"ONE_VERILOG_WSL_SERVER_DATA is required for the isolated host run.\" >&2",
    "\texit 64",
    "fi",
    "export VSCODE_EXTENSIONS=\"$ONE_VERILOG_WSL_EXTENSIONS\"",
    "",
  ].join("\n");
  const marker = "\"$VSCODE_REMOTE_BIN/$COMMIT/bin/$SERVER_APPNAME\" \"$@\"\n";
  if (!original.startsWith("#!/usr/bin/env sh\n") || !original.includes(marker)) {
    throw new WslHostError(
      `Unexpected Remote-WSL launcher layout in ${serverScript}.`,
    );
  }
  const profileStart = original.indexOf('CODE_PROFILE="$HOME/$DATAFOLDER/server-env-setup"');
  const profileEnd = original.indexOf("\nVSCODE_REMOTE_BIN=", profileStart);
  if (profileStart < 0 || profileEnd < 0) {
    throw new WslHostError(
      `Unexpected Remote-WSL server environment setup in ${serverScript}.`,
    );
  }
  const withoutGlobalProfile =
    `${original.slice(0, profileStart)}`
    + "echo \"Skipping the global server-env-setup file for this isolated run.\"\n"
    + original.slice(profileEnd + 1);
  const downloadPattern =
    /"\$\(dirname "\$0"\)\/wslDownload\.sh" "\$COMMIT" "\$QUALITY" "\$VSCODE_REMOTE_BIN"\r?\nRC=\$\?;\r?\nif \[ \$RC -ne 0 \]; then\s*\r?\n\texit \$RC\r?\nfi/;
  if (!downloadPattern.test(withoutGlobalProfile)) {
    throw new WslHostError(
      `Unable to disable server downloads in ${serverScript}.`,
    );
  }
  const withoutDownload = withoutGlobalProfile.replace(
    downloadPattern,
    [
      "if [ ! -x \"$VSCODE_REMOTE_BIN/$COMMIT/bin/$SERVER_APPNAME\" ]; then",
      "\techo \"The required VS Code Server binary is not installed; downloads are disabled for this run.\" >&2",
      "\texit 69",
      "fi",
    ].join("\n"),
  );
  const patched = withoutDownload.replace(
    marker,
    `${insertion}\"$VSCODE_REMOTE_BIN/$COMMIT/bin/$SERVER_APPNAME\" \"$@\" --extensions-dir \"$ONE_VERILOG_WSL_EXTENSIONS\" --server-data-dir \"$ONE_VERILOG_WSL_SERVER_DATA\"\n`,
  );
  await writeFile(serverScript, patched, "utf8");
  return {
    path: serverScript,
    sha256: createHash("sha256").update(patched).digest("hex"),
  };
}

/** @param {string} runDirectory @param {string} message */
export async function writeRunLog(runDirectory, message) {
  const line = `[${new Date().toISOString()}] ${message}\n`;
  process.stdout.write(line);
  await appendFile(path.join(runDirectory, "runner.log"), line, "utf8");
}

/**
 * @param {string} runDirectory
 * @param {{ repositoryRoot: string, harnessRoot: string }} context
 */
export async function packageHarness(runDirectory, context) {
  const vsceRoot = path.join(
    context.repositoryRoot,
    "node_modules",
    "@vscode",
    "vsce",
  );
  const packageJson = JSON.parse(
    await readFile(path.join(vsceRoot, "package.json"), "utf8"),
  );
  const bin = typeof packageJson.bin === "string"
    ? packageJson.bin
    : Object.values(packageJson.bin ?? {})[0];
  if (typeof bin !== "string") {
    throw new Error("Unable to locate the installed vsce CLI.");
  }
  const harnessVsix = path.join(runDirectory, "one-verilog-wsl-host.vsix");
  const result = await command(process.execPath, [
    path.join(vsceRoot, bin),
    "package",
    "--no-dependencies",
    "--allow-missing-repository",
    "--out",
    harnessVsix,
  ], {
    cwd: context.harnessRoot,
    timeoutMs: 60_000,
  });
  await writeRunLog(runDirectory, `Harness package stdout:\n${result.stdout}`);
  if (result.stderr.trim()) {
    await writeRunLog(runDirectory, `Harness package stderr:\n${result.stderr}`);
  }
  await access(harnessVsix);
  return harnessVsix;
}

/**
 * @typedef {{
 *   codeExecutable: string,
 *   claimRemoteProcesses?: () => Promise<unknown>,
 *   postResultExitTimeoutMs?: number,
 *   runToken: string,
 *   extensionRootWindows: string,
 *   serverDataRootWindows: string,
 *   distribution: string,
 *   remoteMode?: "wsl" | "ssh-remote",
 *   sshHost?: string,
 *   localUserDataDirectory?: string,
 *   localExtensionsDirectory?: string,
 *   remoteLogsRoot?: string,
 *   workspaceUri: string,
 *   resultFile: string,
 *   runDirectory: string,
 *   timeoutMs: number,
 *   remoteHome: string,
 *   testPhase?: string
 * }} LaunchRemoteHostOptions
 */

/** @param {LaunchRemoteHostOptions} options */
export async function launchRemoteHost(options) {
  const {
    codeExecutable,
    claimRemoteProcesses,
    extensionRootWindows,
    serverDataRootWindows,
    workspaceUri,
    resultFile,
    runDirectory,
    runToken,
    postResultExitTimeoutMs = 10_000,
    timeoutMs,
    remoteHome,
    remoteMode = "wsl",
    remoteLogsRoot,
    sshHost,
    testPhase,
  } = options;
  const localUserData = options.localUserDataDirectory
    ?? path.join(runDirectory, "local-user-data");
  const localExtensions = options.localExtensionsDirectory
    ?? extensionRootWindows;
  await mkdir(localUserData, { recursive: true });
  if (remoteMode === "ssh-remote"
    && (typeof sshHost !== "string" || sshHost.length === 0)) {
    throw new WslHostError("Remote-SSH launch requires an explicit host alias.");
  }
  const remoteArgument = remoteMode === "ssh-remote"
    ? `--remote=ssh-remote+${sshHost}`
    : `--remote=wsl+${options.distribution}`;
  const args = [
    remoteArgument,
    `--file-uri=${workspaceUri}`,
    `--user-data-dir=${localUserData}`,
    `--extensions-dir=${localExtensions}`,
    ...(remoteMode === "wsl" ? ["--disable-workspace-trust"] : []),
    "--skip-welcome",
    "--skip-release-notes",
    "--disable-telemetry",
    "--new-window",
    "--wait",
  ];
  const childEnvironment = remoteMode === "ssh-remote"
    ? process.env
    : withWslEnvVariable(
      withWslEnvVariable(
        withWslPathVariable(
          process.env,
          "ONE_VERILOG_WSL_EXTENSIONS",
          extensionRootWindows,
        ),
        "ONE_VERILOG_WSL_SERVER_DATA",
        serverDataRootWindows,
        { translatePath: true },
      ),
      "ONE_VERILOG_WSL_RUN_TOKEN",
      runToken,
    );
  const child = spawn(codeExecutable, args, {
    cwd: runDirectory,
    env: childEnvironment,
    shell: false,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const appendOutput = async (prefix, chunk) => {
    const text = chunk.toString("utf8");
    if (text) await writeRunLog(runDirectory, `${prefix}${text.trimEnd()}`);
  };
  child.stdout.on("data", (chunk) => {
    void appendOutput("Code stdout: ", chunk);
  });
  child.stderr.on("data", (chunk) => {
    void appendOutput("Code stderr: ", chunk);
  });
  const spawnError = new Promise((_, reject) => {
    child.once("error", reject);
  });
  const exited = new Promise((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  const deadline = Date.now() + timeoutMs;
  let nextProcessClaimAt = Date.now();
  let hostResult;
  while (Date.now() < deadline) {
    if (claimRemoteProcesses && Date.now() >= nextProcessClaimAt) {
      await claimRemoteProcesses();
      nextProcessClaimAt = Date.now() + 750;
    }
    if (await fileExists(resultFile)) {
      try {
        hostResult = JSON.parse(await readFile(resultFile, "utf8"));
        await claimRemoteProcesses?.();
        break;
      } catch (error) {
        await writeRunLog(
          runDirectory,
          `Result file is not complete yet: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    const exit = await Promise.race([
      exited.then((value) => ({ exited: true, value })),
      new Promise((resolve) => setTimeout(() => resolve({ exited: false }), 200)),
      spawnError.then((error) => ({ failed: true, error })),
    ]);
    if (exit.exited) {
      await claimRemoteProcesses?.();
      const remoteLog = await readRemoteExtensionHostLog(
        options.distribution,
        remoteHome,
        remoteLogsRoot,
      );
      if (remoteLog) {
        await writeRunLog(
          runDirectory,
          `Remote extension-host log ${remoteLog.path}:\n${remoteLog.text}`,
        );
      }
      throw new WslHostError(
        `Code exited before the remote harness result was written (code ${String(exit.value.code)}, signal ${String(exit.value.signal)}).`,
        {
          phase: "launcher-exit",
          testPhase,
          launcherPid: child.pid,
          launchArgs: args,
          ...(remoteLog ? { remoteLog } : {}),
        },
      );
    }
    if (exit.failed) {
      const remoteLog = await readRemoteExtensionHostLog(
        options.distribution,
        remoteHome,
        remoteLogsRoot,
      );
      throw new WslHostError(
        `Unable to start Code for the remote acceptance run: ${exit.error instanceof Error ? exit.error.message : String(exit.error)}`,
        {
          phase: "launcher-spawn",
          testPhase,
          launcherPid: child.pid,
          launchArgs: args,
          ...(remoteLog ? { remoteLog } : {}),
        },
      );
    }
  }
  if (!hostResult) {
    await claimRemoteProcesses?.();
    const remoteLog = await readRemoteExtensionHostLog(
      options.distribution,
      remoteHome,
      remoteLogsRoot,
    );
    if (remoteLog) {
      await writeRunLog(
        runDirectory,
        `Remote extension-host log ${remoteLog.path}:\n${remoteLog.text}`,
      );
    }
    throw new WslHostError(
      `Timed out after ${String(timeoutMs)} ms waiting for ${resultFile}. The run directory was retained for diagnosis.`,
      {
        phase: "deadline",
        testPhase,
        launcherPid: child.pid,
        launchArgs: args,
        ...(remoteLog ? { remoteLog } : {}),
      },
    );
  }
  const exit = await Promise.race([
    exited,
    new Promise((resolve) =>
      setTimeout(() => resolve(undefined), postResultExitTimeoutMs)),
  ]);
  if (exit === undefined && child.exitCode === null) {
    const remoteLog = await readRemoteExtensionHostLog(
      options.distribution,
      remoteHome,
      remoteLogsRoot,
    );
    throw new WslHostError(
      `The remote harness wrote ${resultFile}, but the Windows Code launcher did not exit within ${String(postResultExitTimeoutMs)} ms. Final cleanup will verify and terminate only run-owned processes.`,
      {
        phase: "host-result-but-hang",
        testPhase,
        hostResult,
        launcherPid: child.pid,
        launchArgs: args,
        ...(remoteLog ? { remoteLog } : {}),
      },
    );
  }
  return {
    hostResult,
    launchArgs: args,
    launcherPid: child.pid,
    launcherExit: exit,
  };
}

/** @param {string} filePath */
async function fileExists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}
