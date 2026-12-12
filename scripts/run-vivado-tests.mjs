import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  createInstalledVsixHost,
  findVsCodeExecutable,
  parseVsixOption,
} from "./vscode-host-vsix.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const hostMode = process.argv.includes("--host");

function runCoreTests() {
  const result = spawnSync(process.execPath, [
    "--test",
    join(root, "test", "vivado", "core.test.mjs"),
  ], {
    cwd: root,
    encoding: "utf8",
    timeout: 60_000,
  });
  if (result.error) throw result.error;
  assert.equal(
    result.status,
    0,
    `${result.stdout}\n${result.stderr}`,
  );
  process.stdout.write(result.stdout);
}

function runHostTests() {
  const codeExecutable = findVsCodeExecutable();
  const vsixPath = parseVsixOption(process.argv.slice(2), "HDL_VIVADO_VSIX");
  const packageManifest = JSON.parse(
    readFileSync(join(root, "package.json"), "utf8"),
  );

  const tempRoot = mkdtempSync(join(tmpdir(), "one-verilog-vivado-"));
  const workspace = join(tempRoot, "workspace");
  const output = join(tempRoot, "result.json");
  const userData = join(tempRoot, "user-data");
  const extensions = join(tempRoot, "extensions");
  let extensionRoot = root;
  let vsixHost;
  mkdirSync(workspace, { recursive: true });
  writeFileSync(join(workspace, "complete.xdc"), "cre\ncreate_clock -\n");
  writeFileSync(join(workspace, "timing.sdc"), "cre\n");
  writeFileSync(join(workspace, "script.tcl"), "lau\n");
  writeFileSync(join(workspace, "ordinary.json"), "{\"command\":\"cre\"}\n");
  const workspaceFile = join(tempRoot, "vivado.code-workspace");
  writeFileSync(workspaceFile, JSON.stringify({
    folders: [{ path: "workspace", name: "vivado" }],
    settings: {
      "OneVerilog.vivado.enabled": true,
      "OneVerilog.vivado.version": "2024.2",
      "OneVerilog.vivado.help.autoOpen": "onCompletion",
    },
  }, null, 2));

  try {
    if (vsixPath) {
      vsixHost = createInstalledVsixHost({
        vsixPath,
        manifest: packageManifest,
        codeExecutable,
        temporaryPrefix: "one-verilog-vivado-vsix-",
      });
      extensionRoot = vsixHost.extensionRoot;
    }
    const profile = vsixHost?.userDataDir ?? userData;
    mkdirSync(join(profile, "User"), { recursive: true });
    writeFileSync(join(profile, "User", "settings.json"), JSON.stringify({
      "security.workspace.trust.enabled": true,
      "security.workspace.trust.startupPrompt": "never",
    }));
    const launchArguments = vsixHost
      ? vsixHost.launchArguments({
        extensionTestsPath: join(
          root,
          "test",
          "vivado",
          "host",
          "index.cjs",
        ),
        workspace: workspaceFile,
      })
      : [
        `--extensionDevelopmentPath=${root}`,
        `--extensionTestsPath=${join(root, "test", "vivado", "host", "index.cjs")}`,
        `--user-data-dir=${userData}`,
        `--extensions-dir=${extensions}`,
        "--disable-extensions",
        "--disable-gpu",
        "--skip-welcome",
        "--skip-release-notes",
        "--new-window",
        "--wait",
        workspaceFile,
      ];
    const result = spawnSync(codeExecutable, launchArguments, {
      cwd: workspace,
      encoding: "utf8",
      env: {
        ...process.env,
        HDL_VIVADO_EXTENSION_ROOT: extensionRoot,
        ...(vsixHost
          ? { HDL_VIVADO_EXPECTED_EXTENSION_ROOT: extensionRoot }
          : {}),
        HDL_VIVADO_WORKSPACE: workspace,
        HDL_VIVADO_OUTPUT: output,
      },
      timeout: 120_000,
    });
    if (result.error) throw result.error;
    const report = existsSync(output)
      ? JSON.parse(readFileSync(output, "utf8"))
      : { passed: false, error: "Vivado host produced no result." };
    assert.equal(
      result.status,
      0,
      `${JSON.stringify(report)}\n${result.stdout}\n${result.stderr}`,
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
      }
      : {
        kind: "repository-development",
        extensionRoot,
      };
    console.log(JSON.stringify({ ...report, extensionSource }, null, 2));
  } finally {
    vsixHost?.cleanup();
    if (process.env.HDL_VIVADO_KEEP_OUTPUT) {
      console.log(`Vivado host workspace: ${tempRoot}`);
    } else {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  }
}

runCoreTests();
if (hostMode) runHostTests();
