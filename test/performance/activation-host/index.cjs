const { execFileSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { performance } = require("node:perf_hooks");
const vscode = require("vscode");

const nativeToolNames = new Set([
  "verible-verilog-format",
  "verible-verilog-ls",
  "verible-verilog-syntax",
  "vhdl_ls",
]);

function hashFile(filePath) {
  return crypto.createHash("sha256")
    .update(fs.readFileSync(filePath))
    .digest("hex");
}

function listNativeToolProcessIds() {
  let processes;
  if (process.platform === "win32") {
    const output = execFileSync("powershell.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name | ConvertTo-Json -Compress",
    ], {
      encoding: "utf8",
      windowsHide: true,
    });
    const parsed = JSON.parse(output.replace(/^\uFEFF/, "").trim());
    processes = (Array.isArray(parsed) ? parsed : [parsed]).map((entry) => ({
      pid: Number(entry.ProcessId),
      parentPid: Number(entry.ParentProcessId),
      name: path.basename(String(entry.Name)).toLowerCase().replace(/\.exe$/i, ""),
    }));
  } else {
    const output = execFileSync("ps", ["-eo", "pid=,ppid=,comm="], {
      encoding: "utf8",
    });
    processes = output
      .split(/\r?\n/)
      .map((line) => {
        const [rawPid, rawParentPid, rawName] = line.trim().split(/\s+/, 3);
        if (!rawPid || !rawParentPid || !rawName) return null;
        return {
          pid: Number(rawPid),
          parentPid: Number(rawParentPid),
          name: path.basename(rawName).toLowerCase(),
        };
      })
      .filter(Boolean);
  }

  const byPid = new Map(processes.map((entry) => [entry.pid, entry]));
  const isDescendant = (entry) => {
    const seen = new Set();
    let current = entry;
    while (current && current.pid > 0 && !seen.has(current.pid)) {
      if (current.parentPid === process.pid) return true;
      seen.add(current.pid);
      current = byPid.get(current.parentPid);
    }
    return false;
  };
  return processes
    .filter((entry) => (
      nativeToolNames.has(entry.name)
      && isDescendant(entry)
    ))
    .map((entry) => entry.pid)
    .filter(Number.isSafeInteger);
}

function errorDetails(error) {
  return {
    name: error instanceof Error ? error.name : typeof error,
    message: error instanceof Error ? error.message : String(error),
    code: typeof error?.code === "string" ? error.code : null,
    stack: error instanceof Error ? error.stack ?? null : null,
  };
}

function writeReport(outputPath, report) {
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, `${JSON.stringify(report, null, 2)}\n`, {
    encoding: "utf8",
    flag: "wx",
  });
}

exports.run = async function run() {
  const extensionRoot = process.env.HDL_ACTIVATION_EXTENSION_ROOT;
  const workspaceRoot = process.env.HDL_ACTIVATION_WORKSPACE;
  const outputPath = process.env.HDL_ACTIVATION_OUTPUT;
  const marker = process.env.HDL_ACTIVATION_MARKER;
  if (!extensionRoot || !workspaceRoot || !outputPath || !marker) {
    throw new Error("Activation performance host environment is incomplete.");
  }

  const startedAt = new Date().toISOString();
  let report;
  let partialEvidence;
  try {
    const supportedFiles = fs.readdirSync(workspaceRoot, {
      recursive: true,
      withFileTypes: true,
    }).filter((entry) => (
      entry.isFile()
      && /\.(?:v|vh|vl|sv|svh|vhd|vhdl)$/i.test(entry.name)
    ));
    if (supportedFiles.length !== 0) {
      throw new Error("Activation workspace must not contain HDL files.");
    }

    const configuration = vscode.workspace.getConfiguration("hdlToolkit");
    const manifest = JSON.parse(
      fs.readFileSync(path.join(extensionRoot, "package.json"), "utf8"),
    );
    const configurationProperties =
      manifest.contributes?.configuration?.properties ?? {};
    const manifestDefaults = {
      languageServicesEnabled:
        configurationProperties["hdlToolkit.languageServices.enabled"]?.default,
      veriblePath: configurationProperties["hdlToolkit.verible.path"]?.default,
      vhdlLsPath: configurationProperties["hdlToolkit.vhdlLs.path"]?.default,
    };
    if (
      manifestDefaults.languageServicesEnabled !== true
      || manifestDefaults.veriblePath !== ""
      || manifestDefaults.vhdlLsPath !== ""
    ) {
      throw new Error(
        "Manifest activation defaults do not match the required clean-profile scenario.",
      );
    }
    const extensionId = `${manifest.publisher}.${manifest.name}`;
    const extension = vscode.extensions.getExtension(extensionId);
    if (!extension) {
      throw new Error(`Development extension not found: ${extensionId}`);
    }
    if (fs.realpathSync.native(extension.extensionPath) !== fs.realpathSync.native(extensionRoot)) {
      throw new Error('Measured extension does not match the requested payload root.');
    }
    const wasActiveBefore = extension.isActive;
    if (wasActiveBefore) {
      throw new Error("Extension was already active before the measured activation.");
    }

    const nativeToolProcessesBefore = listNativeToolProcessIds();
    const activationStartedAt = performance.now();
    const api = await extension.activate();
    const activationDurationMs =
      Math.round((performance.now() - activationStartedAt) * 1_000) / 1_000;
    const nativeToolProcessesAfter = listNativeToolProcessIds();
    const newNativeToolProcesses = nativeToolProcessesAfter.filter(
      (pid) => !nativeToolProcessesBefore.includes(pid),
    );

    if (!extension.isActive) {
      throw new Error("Extension did not become active after activate().");
    }
    if (!api || typeof api !== "object") {
      throw new Error("Extension activate() did not return the public API.");
    }
    const languageServicesEnabled = configuration.get(
      "languageServices.enabled",
      true,
    );
    const veriblePath = configuration.get("verible.path", "");
    const vhdlLsPath = configuration.get("vhdlLs.path", "");
    const settingsMatchManifestDefaults =
      languageServicesEnabled === manifestDefaults.languageServicesEnabled
      && veriblePath === manifestDefaults.veriblePath
      && vhdlLsPath === manifestDefaults.vhdlLsPath;
    partialEvidence = {
      extension: {
        id: extension.id,
        version: manifest.version,
        extensionPath: extension.extensionPath,
        main: manifest.main,
        mainSha256: hashFile(path.join(extensionRoot, manifest.main)),
        wasActiveBefore,
        activeAfter: extension.isActive,
        apiKeys: typeof api === "object" && api !== null
          ? Object.keys(api).sort()
          : [],
      },
      manifestDefaults,
      nativeTools: {
        languageServicesEnabled,
        veriblePath,
        vhdlLsPath,
        settingsMatchManifestDefaults,
        hdlFilesInWorkspace: supportedFiles.length,
        observationScope: "descendants of the current extension-host process",
        processesBefore: nativeToolProcessesBefore,
        processesAfter: nativeToolProcessesAfter,
        newProcesses: newNativeToolProcesses,
      },
      activation: {
        durationMs: activationDurationMs,
        wasActiveBefore,
        activeAfter: extension.isActive,
      },
    };
    if (
      !settingsMatchManifestDefaults
      || languageServicesEnabled !== true
      || veriblePath !== ""
      || vhdlLsPath !== ""
    ) {
      throw new Error(
        "Clean activation profile did not resolve to the manifest defaults.",
      );
    }
    if (newNativeToolProcesses.length !== 0) {
      throw new Error(
        `Activation started native tools: ${newNativeToolProcesses.join(", ")}.`,
      );
    }

    report = {
      schemaVersion: 1,
      kind: "one-verilog-vscode-activation-host",
      status: "passed",
      marker,
      startedAt,
      completedAt: new Date().toISOString(),
      process: {
        pid: process.pid,
        platform: process.platform,
        architecture: process.arch,
        node: process.version,
      },
      vscode: {
        version: vscode.version,
        name: vscode.env.appName,
        remoteName: vscode.env.remoteName ?? null,
      },
      extension: {
        ...partialEvidence.extension,
      },
      manifestDefaults,
      nativeTools: partialEvidence.nativeTools,
      activation: partialEvidence.activation,
      workspace: {
        trusted: vscode.workspace.isTrusted,
        root: workspaceRoot,
        folders: vscode.workspace.workspaceFolders?.map(
          (folder) => folder.uri.toString(),
        ) ?? [],
        hdlFiles: supportedFiles.length,
      },
    };
    writeReport(outputPath, report);
  } catch (error) {
    report = {
      schemaVersion: 1,
      kind: "one-verilog-vscode-activation-host",
      status: "failed",
      marker,
      startedAt,
      completedAt: new Date().toISOString(),
      process: {
        pid: process.pid,
        platform: process.platform,
        architecture: process.arch,
        node: process.version,
      },
      vscode: {
        version: vscode.version,
        name: vscode.env.appName,
        remoteName: vscode.env.remoteName ?? null,
      },
      partialEvidence,
      error: errorDetails(error),
    };
    writeReport(outputPath, report);
    throw error;
  }
};
