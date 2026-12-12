import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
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
const requestedVsixPath = hostMode || holdMode
  ? parseVsixOption(process.argv.slice(2), "HDL_WAVEFORM_VSIX")
  : undefined;

assert.equal(hostMode && holdMode, false, "Use either --host or --hold.");
assert.equal(
  vsixArgumentPresent && !hostMode && !holdMode,
  false,
  "--vsix is supported by --host and --hold only.",
);

if (!requestedVsixPath) {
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
  await runHold();
} else if (!hostMode) {
  const result = spawnSync(
    process.execPath,
    [
      "--test",
      join("test", "waveform-host", "protocol.test.mjs"),
      join("test", "waveform-host", "live-scheduler.test.cjs"),
    ],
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

async function runHold() {
  const codeExecutable = findVsCodeExecutable();
  const packageManifest = JSON.parse(
    readFileSync(join(root, "package.json"), "utf8"),
  );
  const ready = join(root, ".research", "m5w-waveform-hold-ready.json");
  const stop = join(root, ".research", "m5w-waveform-hold-stop");
  const claim = join(root, ".research", "m5w-waveform-hold-owner.json");
  const clipboardOutput = join(
    root,
    ".research",
    "m5w-waveform-clipboard-click-result.json",
  );
  const holdToken = randomUUID();
  const runnerPid = process.pid;
  let extensionRoot = root;
  let temporary;
  let workspace;
  let userData;
  let extensions;
  let child;
  let childCompletion;
  let childTerminal;
  let readyPayload;
  let vsixHost;
  let ownsClaim = false;
  let failure;
  let cleanupFailure;
  const settings = {
    "workbench.colorTheme": "Default Dark Modern",
    "window.zoomLevel": 0,
    "OneVerilog.waveform.livePreviewDelayMs": 80,
    "OneVerilog.waveform.skin": "narrow",
    "security.workspace.trust.enabled": false,
  };
  try {
    acquireHoldClaim(claim, {
      token: holdToken,
      runnerPid,
      mode: requestedVsixPath ? "installed-vsix" : "repository-development",
      startedAt: new Date().toISOString(),
    });
    ownsClaim = true;
    rmSync(ready, { force: true });
    rmSync(stop, { force: true });
    rmSync(clipboardOutput, { force: true });
    temporary = mkdtempSync(join(tmpdir(), "one-verilog-waveform-hold-"));
    workspace = join(temporary, "waveform-hold");
    userData = join(temporary, "user-data");
    extensions = join(temporary, "extensions");
    mkdirSync(workspace, { recursive: true });
    if (!requestedVsixPath) {
      mkdirSync(join(userData, "User"), { recursive: true });
      mkdirSync(extensions, { recursive: true });
    }
    if (requestedVsixPath) {
      vsixHost = createInstalledVsixHost({
        vsixPath: requestedVsixPath,
        manifest: packageManifest,
        expectedSha256: process.env.HDL_WAVEFORM_VSIX_SHA256,
        codeExecutable,
        temporaryPrefix: "one-verilog-waveform-hold-vsix-",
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
          "hold.cjs",
        ),
        workspace,
        extraArguments: ["--disable-workspace-trust"],
      })
      : [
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
      ];
    child = spawn(codeExecutable, launchArguments, {
      cwd: workspace,
      env: {
        ...process.env,
        HDL_WAVEFORM_ROOT: extensionRoot,
        HDL_WAVEFORM_REPO_ROOT: root,
        ...(vsixHost
          ? { HDL_WAVEFORM_EXPECTED_EXTENSION_ROOT: extensionRoot }
          : {}),
        HDL_WAVEFORM_WORKSPACE: workspace,
        HDL_WAVEFORM_HOLD_READY: ready,
        HDL_WAVEFORM_HOLD_STOP: stop,
        HDL_WAVEFORM_HOLD_TOKEN: holdToken,
        HDL_WAVEFORM_HOLD_RUNNER_PID: String(runnerPid),
        HDL_WAVEFORM_CLIPBOARD_OUTPUT: clipboardOutput,
      },
      stdio: "inherit",
      windowsHide: false,
    });
    childCompletion = createChildCompletion(child);
    const deadline = Date.now() + 10 * 60_000;
    while (!readyPayload && Date.now() < deadline) {
      if (existsSync(ready)) {
        try {
          readyPayload = JSON.parse(readFileSync(ready, "utf8"));
          break;
        } catch {
          readyPayload = undefined;
        }
      }
      const terminal = await waitForChildCompletion(childCompletion, 100);
      if (terminal) {
        childTerminal = terminal;
        throw new Error(
          childFailureMessage("Waveform hold exited before ready", terminal),
        );
      }
    }
    assert.ok(readyPayload, "Waveform hold did not become ready.");
    assertHoldOwner(readyPayload.ownership, holdToken, runnerPid, "ready");
    assert.equal(readyPayload.extensionPath, extensionRoot);
    const autoStopMs = Number(
      process.env.HDL_WAVEFORM_HOLD_AUTOSTOP_MS ?? "0",
    );
    if (Number.isFinite(autoStopMs) && autoStopMs > 0) {
      childTerminal = await waitForChildCompletion(
        childCompletion,
        autoStopMs,
      );
      if (!childTerminal) {
        writeOwnerJsonAtomic(stop, {
          token: holdToken,
          runnerPid,
          reason: "automated hold lifecycle check",
        });
      }
    }
    childTerminal ??= await waitForChildCompletion(
      childCompletion,
      Math.max(0, deadline - Date.now()),
    );
    if (!childTerminal) {
      throw new Error("Waveform hold exceeded its lifecycle deadline.");
    }
    assert.equal(
      childTerminal.code,
      0,
      childFailureMessage(
        "Waveform hold host exited with an error",
        childTerminal,
      ),
    );
    assert.ok(existsSync(stop), "Waveform hold exited without a stop owner.");
    const stopPayload = JSON.parse(readFileSync(stop, "utf8"));
    assertHoldOwner(stopPayload, holdToken, runnerPid, "stop");
    const extensionSource = vsixHost
      ? {
        kind: "installed-vsix",
        extensionRoot,
        version: vsixHost.version,
        sourceVsixPath: vsixHost.sourceVsixPath,
        sha256: vsixHost.sha256,
        extensionPathVerified: true,
        extensionUriVerified: true,
        nodeModulesAbsent: true,
      }
      : {
        kind: "repository-development",
        extensionRoot,
      };
    writeFileSync(
      join(root, ".research", "m5w-waveform-hold-result.json"),
      `${JSON.stringify({
        passed: true,
        holdToken,
        ready: readyPayload,
        extensionSource,
        sessionCleanup: {
          ownedCliProcessTerminated: true,
          hostDescendantsVerified: false,
          sessionResourceClean: false,
          note:
            "The owned Code CLI process exited; descendant/whole-session cleanup was not independently verified.",
        },
      }, null, 2)}\n`,
    );
    console.log(`Waveform hold source: ${JSON.stringify(extensionSource)}`);
  } catch (error) {
    failure = error;
  } finally {
    try {
      if (child && childCompletion) {
        childTerminal ??= await waitForChildCompletion(childCompletion, 0);
        if (!childTerminal) {
          try {
            ensureOwnedStop(stop, holdToken, runnerPid);
          } catch (error) {
            cleanupFailure = error;
          }
          childTerminal = await waitForChildCompletion(childCompletion, 5_000);
        }
        if (!childTerminal) {
          childTerminal = await terminateOwnedChild(child, childCompletion);
        }
      }
      if (ownsClaim) {
        removeOwnedFile(ready, holdToken, runnerPid);
        removeOwnedFile(stop, holdToken, runnerPid);
        removeOwnedClaim(claim, holdToken, runnerPid);
        ownsClaim = false;
      }
      vsixHost?.cleanup();
      if (temporary) rmSync(temporary, { recursive: true, force: true });
    } catch (error) {
      cleanupFailure = error;
    }
  }
  if (failure) {
    writeFileSync(
      join(root, ".research", "m5w-waveform-hold-failure.json"),
      `${JSON.stringify({
        passed: false,
        readySeen: Boolean(readyPayload),
        holdToken,
        runnerPid,
        error: failure instanceof Error ? failure.message : String(failure),
        cleanupError: cleanupFailure instanceof Error
          ? cleanupFailure.message
          : cleanupFailure === undefined
            ? undefined
            : String(cleanupFailure),
        ownedCliProcessTerminated: Boolean(childTerminal),
        ownedCliExit: childTerminal,
        hostDescendantsVerified: false,
        sessionResourceClean: false,
      }, null, 2)}\n`,
    );
  }
  if (failure && cleanupFailure) {
    throw new AggregateError(
      [failure, cleanupFailure],
      `Waveform hold failed and cleanup also failed: ${cleanupFailure instanceof Error ? cleanupFailure.message : String(cleanupFailure)}`,
    );
  }
  if (failure) throw failure;
  if (cleanupFailure) throw cleanupFailure;
}

function acquireHoldClaim(claim, owner) {
  mkdirSync(dirname(claim), { recursive: true });
  const provisional = `${claim}.${owner.token}.tmp`;
  writeFileSync(
    provisional,
    JSON.stringify(owner, null, 2),
    { flag: "wx" },
  );
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      linkSync(provisional, claim);
      rmSync(provisional, { force: true });
      return;
    } catch (error) {
      if (!error || error.code !== "EEXIST") {
        rmSync(provisional, { force: true });
        throw error;
      }
      let existing;
      try {
        existing = JSON.parse(readFileSync(claim, "utf8"));
      } catch {
        rmSync(provisional, { force: true });
        throw new Error(
          "Waveform hold owner claim is unreadable; refusing to reclaim it.",
        );
      }
      if (Number.isInteger(existing?.runnerPid)
        && processIsAlive(existing.runnerPid)) {
        rmSync(provisional, { force: true });
        throw new Error(
          `Another waveform hold is owned by running process ${String(existing.runnerPid)}.`,
        );
      }
      if (!Number.isInteger(existing?.runnerPid)
        || typeof existing.token !== "string") {
        rmSync(provisional, { force: true });
        throw new Error(
          "Waveform hold owner claim has unknown ownership; refusing to reclaim it.",
        );
      }
      let confirmation;
      try {
        confirmation = JSON.parse(readFileSync(claim, "utf8"));
      } catch {
        confirmation = undefined;
      }
      if (confirmation?.token !== existing.token
        || confirmation?.runnerPid !== existing.runnerPid) {
        rmSync(provisional, { force: true });
        throw new Error(
          "Waveform hold owner claim changed during stale recovery; refusing to reclaim it.",
        );
      }
      rmSync(claim, { force: true });
    }
  }
  rmSync(provisional, { force: true });
  throw new Error("Could not acquire the waveform hold owner claim.");
}

function createChildCompletion(child) {
  let spawnError;
  return new Promise((resolve) => {
    let settled = false;
    child.once("error", (error) => {
      spawnError = error;
      if (!settled) {
        settled = true;
        resolve({ code: null, signal: null, error });
      }
    });
    child.once("exit", (code, signal) => {
      if (!settled) {
        settled = true;
        resolve({ code, signal, error: spawnError });
      }
    });
  });
}

async function waitForChildCompletion(completion, timeoutMs) {
  return await new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), timeoutMs);
    timer.unref();
    void completion.then((result) => {
      clearTimeout(timer);
      resolve(result);
    });
  });
}

async function terminateOwnedChild(child, completion) {
  const immediate = await waitForChildCompletion(completion, 0);
  if (immediate) return immediate;
  child.kill();
  let terminal = await waitForChildCompletion(completion, 5_000);
  if (terminal) return terminal;
  child.kill("SIGKILL");
  terminal = await waitForChildCompletion(completion, 5_000);
  if (!terminal) {
    throw new Error(
      `Owned waveform hold child ${String(child.pid)} did not terminate.`,
    );
  }
  return terminal;
}

function childFailureMessage(prefix, terminal) {
  return `${prefix}: code=${String(terminal.code)}, signal=${String(terminal.signal)}, error=${terminal.error instanceof Error ? terminal.error.message : String(terminal.error ?? "")}`;
}

function assertHoldOwner(owner, token, runnerPid, label) {
  assert.equal(owner?.token, token, `${label} token does not match this hold.`);
  assert.equal(
    owner?.runnerPid,
    runnerPid,
    `${label} runner PID does not match this hold.`,
  );
}

function ensureOwnedStop(stopPath, token, runnerPid) {
  if (existsSync(stopPath)) {
    const owner = JSON.parse(readFileSync(stopPath, "utf8"));
    assertHoldOwner(owner, token, runnerPid, "stop");
    return;
  }
  writeOwnerJsonAtomic(stopPath, {
    token,
    runnerPid,
    reason: "runner cleanup requested host shutdown",
  });
}

function writeOwnerJsonAtomic(filePath, payload) {
  const temporary = `${filePath}.${payload.token}.tmp`;
  writeFileSync(temporary, JSON.stringify(payload, null, 2), { flag: "wx" });
  try {
    // The claim prevents another runner from replacing this fixed stop path.
    rmSync(filePath, { force: true });
    renameSync(temporary, filePath);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function removeOwnedFile(filePath, token, runnerPid) {
  if (!existsSync(filePath)) return;
  try {
    const payload = JSON.parse(readFileSync(filePath, "utf8"));
    const owner = payload.ownership ?? payload;
    if (owner.token === token && owner.runnerPid === runnerPid) {
      rmSync(filePath, { force: true });
    }
  } catch {
    // Invalid evidence is not removed because ownership cannot be proven.
  }
}

function removeOwnedClaim(claim, token, runnerPid) {
  if (!existsSync(claim)) return;
  const owner = JSON.parse(readFileSync(claim, "utf8"));
  if (owner.token === token && owner.runnerPid === runnerPid) {
    rmSync(claim, { force: true });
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
    "OneVerilog.waveform.livePreviewDelayMs": 80,
    "OneVerilog.waveform.skin": "auto",
    "OneVerilog.sva.sampling.clock": "clk",
    "OneVerilog.sva.sampling.edge": "posedge",
    "OneVerilog.sva.sampling.period": 1,
    "OneVerilog.sva.sampling.phase": 0,
    "security.workspace.trust.enabled": true,
    "security.workspace.trust.startupPrompt": "never",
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
      })
      : [
        `--extensionDevelopmentPath=${root}`,
        `--extensionTestsPath=${join(root, "test", "waveform-host", "index.cjs")}`,
        `--user-data-dir=${userData}`,
        `--extensions-dir=${extensions}`,
        "--disable-extensions",
        "--disable-gpu",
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

function processIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
