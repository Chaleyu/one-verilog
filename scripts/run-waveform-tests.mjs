import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createInstalledVsixHost,
  findVsCodeExecutable,
  parseVsixOption,
} from "./vscode-host-vsix.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const hostMode = process.argv.includes("--host");
const holdMode = process.argv.includes("--hold");
const vsixArgumentPresent = process.argv.slice(2).some((argument) =>
  argument === "--vsix" || argument.startsWith("--vsix="));
const requestedVsixPath = hostMode
  ? parseVsixOption(process.argv.slice(2), "HDL_WAVEFORM_VSIX")
  : undefined;

assert.equal(hostMode && holdMode, false, "Use either --host or --hold.");
assert.equal(
  vsixArgumentPresent && !hostMode,
  false,
  "--vsix is supported by --host only. --hold remains development-only.",
);

if (!hostMode || !requestedVsixPath) {
  assert.ok(
    existsSync(join(root, "dist", "waveform", "webview.js")),
    "Waveform Webview bundle is missing. Run pnpm run compile.",
  );
  assert.ok(
    existsSync(join(root, "dist", "waveform", "webview.css")),
    "Waveform Webview stylesheet is missing. Run pnpm run compile.",
  );
}

if (holdMode) {
  runHold();
} else if (!hostMode) {
  const result = spawnSync(
    process.execPath,
    ["--test", join("test", "waveform-host", "protocol.test.mjs")],
    {
      cwd: root,
      encoding: "utf8",
      env: process.env,
      stdio: "inherit",
      timeout: 60_000,
    },
  );
  if (result.error) throw result.error;
  assert.equal(result.status, 0, "Waveform protocol tests failed.");
} else {
  runHost();
}

function runHold() {
  const codeExecutable = findVsCodeExecutable();
  const temporary = mkdtempSync(join(tmpdir(), "one-verilog-waveform-hold-"));
  const workspace = join(temporary, "waveform-hold");
  const userData = join(temporary, "user-data");
  const extensions = join(temporary, "extensions");
  const ready = join(root, ".research", "m5w-waveform-hold-ready.json");
  const stop = join(root, ".research", "m5w-waveform-hold-stop");
  const clipboardOutput = join(
    root,
    ".research",
    "m5w-waveform-clipboard-click-result.json",
  );
  mkdirSync(workspace, { recursive: true });
  mkdirSync(join(userData, "User"), { recursive: true });
  mkdirSync(extensions, { recursive: true });
  mkdirSync(join(root, ".research"), { recursive: true });
  rmSync(ready, { force: true });
  rmSync(stop, { force: true });
  rmSync(clipboardOutput, { force: true });
  writeFileSync(
    join(userData, "User", "settings.json"),
    JSON.stringify({
      "workbench.colorTheme": "Default Dark Modern",
      "window.zoomLevel": 0,
      "hdlToolkit.waveform.livePreviewDelayMs": 80,
      "hdlToolkit.waveform.skin": "narrow",
      "security.workspace.trust.enabled": false,
    }, null, 2),
  );
  try {
    const result = spawnSync(codeExecutable, [
      `--extensionDevelopmentPath=${root}`,
      `--extensionTestsPath=${join(root, "test", "waveform-host", "hold.cjs")}`,
      `--user-data-dir=${userData}`,
      `--extensions-dir=${extensions}`,
      "--disable-extensions",
      "--disable-gpu",
      "--disable-workspace-trust",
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
        HDL_WAVEFORM_ROOT: root,
        HDL_WAVEFORM_WORKSPACE: workspace,
        HDL_WAVEFORM_HOLD_READY: ready,
        HDL_WAVEFORM_HOLD_STOP: stop,
        HDL_WAVEFORM_CLIPBOARD_OUTPUT: clipboardOutput,
      },
      stdio: "inherit",
      timeout: 10 * 60_000,
    });
    if (result.error) throw result.error;
    assert.equal(result.status, 0, "Waveform hold host exited with an error.");
  } finally {
    rmSync(ready, { force: true });
    rmSync(stop, { force: true });
    rmSync(temporary, { recursive: true, force: true });
  }
}

function runHost() {
  const codeExecutable = findVsCodeExecutable();
  const packageManifest = JSON.parse(
    readFileSync(join(root, "package.json"), "utf8"),
  );
  const temporary = mkdtempSync(join(tmpdir(), "one-verilog-waveform-"));
  const workspace = join(temporary, "workspace");
  const userData = join(temporary, "user-data");
  const extensions = join(temporary, "extensions");
  const output = join(temporary, "result.json");
  let extensionRoot = root;
  let vsixHost;
  mkdirSync(workspace, { recursive: true });
  if (!requestedVsixPath) {
    mkdirSync(join(userData, "User"), { recursive: true });
    mkdirSync(extensions, { recursive: true });
  }
  const settings = {
    "window.zoomLevel": 0,
    "hdlToolkit.waveform.livePreviewDelayMs": 80,
    "hdlToolkit.waveform.skin": "auto",
    "hdlToolkit.sva.sampling.clock": "clk",
    "hdlToolkit.sva.sampling.edge": "posedge",
    "hdlToolkit.sva.sampling.period": 1,
    "hdlToolkit.sva.sampling.phase": 0,
    "security.workspace.trust.enabled": false,
  };

  let report = { passed: false, error: "No host report." };
  try {
    if (requestedVsixPath) {
      vsixHost = createInstalledVsixHost({
        vsixPath: requestedVsixPath,
        manifest: packageManifest,
        expectedSha256: process.env.HDL_WAVEFORM_VSIX_SHA256,
        codeExecutable,
        temporaryPrefix: "one-verilog-waveform-vsix-",
      });
      extensionRoot = vsixHost.extensionRoot;
    }
    const effectiveUserData = vsixHost?.userDataDir ?? userData;
    mkdirSync(join(effectiveUserData, "User"), { recursive: true });
    writeFileSync(
      join(effectiveUserData, "User", "settings.json"),
      JSON.stringify(settings, null, 2),
    );
    const launchArguments = vsixHost
      ? vsixHost.launchArguments({
        extensionTestsPath: join(
          root,
          "test",
          "waveform-host",
          "index.cjs",
        ),
        workspace,
        extraArguments: ["--disable-workspace-trust"],
      })
      : [
        `--extensionDevelopmentPath=${root}`,
        `--extensionTestsPath=${join(root, "test", "waveform-host", "index.cjs")}`,
        `--user-data-dir=${userData}`,
        `--extensions-dir=${extensions}`,
        "--disable-extensions",
        "--disable-gpu",
        "--disable-workspace-trust",
        "--skip-welcome",
        "--skip-release-notes",
        "--new-window",
        "--wait",
        workspace,
      ];
    const result = spawnSync(codeExecutable, launchArguments, {
      cwd: workspace,
      encoding: "utf8",
      env: {
        ...process.env,
        HDL_WAVEFORM_ROOT: extensionRoot,
        HDL_WAVEFORM_REPO_ROOT: root,
        HDL_WAVEFORM_WORKSPACE: workspace,
        HDL_WAVEFORM_OUTPUT: output,
        ...(vsixHost
          ? { HDL_WAVEFORM_EXPECTED_EXTENSION_ROOT: extensionRoot }
          : {}),
      },
      timeout: 180_000,
    });
    if (result.error) {
      const partialReport = existsSync(output)
        ? `\nPartial host report:\n${readFileSync(output, "utf8")}`
        : "\nPartial host report: unavailable";
      throw new Error(`${result.error.message}${partialReport}`);
    }
    report = existsSync(output)
      ? JSON.parse(readFileSync(output, "utf8"))
      : report;
    assert.equal(
      result.status,
      0,
      `${JSON.stringify(report, null, 2)}\n${result.stdout ?? ""}\n${result.stderr ?? ""}`,
    );
    assert.equal(report.passed, true, report.error);
    const extensionSource = vsixHost
      ? {
        kind: "installed-vsix",
        extensionRoot,
        version: vsixHost.version,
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
    mkdirSync(join(root, ".research"), { recursive: true });
    writeFileSync(
      join(root, ".research", "m5w-waveform-host-result.json"),
      `${JSON.stringify({ ...report, extensionSource }, null, 2)}\n`,
    );
    for (const extension of ["png", "svg"]) {
      const source = join(workspace, "exports", `timing.${extension}`);
      if (existsSync(source)) {
        copyFileSync(
          source,
          join(root, ".research", `m5w-waveform-sample.${extension}`),
        );
      }
    }
    console.log(
      `Waveform host passed in VS Code ${report.vscodeVersion}: ${report.checks.join(", ")}.`,
    );
    console.log(`Waveform extension source: ${JSON.stringify(extensionSource)}`);
  } finally {
    vsixHost?.cleanup();
    rmSync(temporary, { recursive: true, force: true });
  }
}
