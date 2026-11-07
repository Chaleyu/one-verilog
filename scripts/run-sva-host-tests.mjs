import assert from "node:assert/strict";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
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
const xvlog = process.env.VIVADO_XVLOG
  ?? "D:\\Xilinx\\2026.1\\Vivado\\bin\\xvlog.bat";
assert.ok(existsSync(xvlog), `Vivado xvlog not found: ${xvlog}`);
const codeExecutable = findVsCodeExecutable();
const vsixPath = parseVsixOption(process.argv.slice(2), "HDL_SVA_VSIX");
const packageManifest = JSON.parse(
  readFileSync(join(root, "package.json"), "utf8"),
);

const tempRoot = mkdtempSync(join(tmpdir(), "one-verilog-sva-host-"));
const workspace = join(tempRoot, "workspace");
const waveRoot = join(workspace, "wave-a");
const otherRoot = join(workspace, "other");
const destinationDirectory = join(tempRoot, "generated");
const output = join(tempRoot, "result.json");
const userData = join(tempRoot, "user-data");
const extensions = join(tempRoot, "extensions");
let extensionRoot = root;
let vsixHost;
mkdirSync(waveRoot, { recursive: true });
mkdirSync(otherRoot, { recursive: true });
mkdirSync(destinationDirectory, { recursive: true });
if (!vsixPath) {
  mkdirSync(userData, { recursive: true });
  mkdirSync(extensions, { recursive: true });
}

for (const name of [
  "normal.jwave",
  "flexible.jwave",
  "executable-metadata.jwave",
  "data-width.jwave",
]) {
  cpSync(
    join(root, "test", "sva-host", "fixtures", name),
    join(waveRoot, name),
  );
}
cpSync(
  join(root, "test", "sva-host", "fixtures", "normal.json"),
  join(otherRoot, "active.json"),
);
const workspaceFile = join(tempRoot, "sva.code-workspace");
writeFileSync(workspaceFile, JSON.stringify({
  folders: [
    { path: "workspace/wave-a", name: "wave-a" },
    { path: "workspace/other", name: "other" },
  ],
  settings: {
    "hdlToolkit.languageServices.enabled": false,
    "hdlToolkit.sva.sampling.clock": "clk",
    "hdlToolkit.sva.sampling.edge": "posedge",
    "hdlToolkit.sva.sampling.period": 1,
    "hdlToolkit.sva.sampling.phase": 0,
    "hdlToolkit.sva.reset.enabled": true,
    "hdlToolkit.sva.reset.signal": "rst_n",
    "hdlToolkit.sva.reset.active": "low",
    "hdlToolkit.sva.flexibleBounds.minCycles": 0,
    "hdlToolkit.sva.flexibleBounds.maxCycles": 1,
  },
}, null, 2));

try {
  if (vsixPath) {
    vsixHost = createInstalledVsixHost({
      vsixPath,
      manifest: packageManifest,
      expectedSha256: process.env.HDL_SVA_VSIX_SHA256,
      codeExecutable,
      temporaryPrefix: "one-verilog-sva-vsix-",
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
      extensionTestsPath: join(root, "test", "sva-host", "index.cjs"),
      workspace: workspaceFile,
    })
    : [
      `--extensionDevelopmentPath=${root}`,
      `--extensionTestsPath=${join(root, "test", "sva-host", "index.cjs")}`,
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
      HDL_SVA_EXTENSION_ROOT: extensionRoot,
      HDL_SVA_REPO_ROOT: root,
      HDL_SVA_USER_DATA_DIR: vsixHost?.userDataDir ?? userData,
      HDL_SVA_EXTENSIONS_DIR: vsixHost?.extensionsDir ?? extensions,
      ...(vsixHost
        ? { HDL_SVA_EXPECTED_EXTENSION_ROOT: extensionRoot }
        : {}),
      HDL_SVA_NORMAL: join(waveRoot, "normal.jwave"),
      HDL_SVA_FLEXIBLE: join(waveRoot, "flexible.jwave"),
      HDL_SVA_EXEC_METADATA: join(waveRoot, "executable-metadata.jwave"),
      HDL_SVA_DATA_WIDTH: join(waveRoot, "data-width.jwave"),
      HDL_SVA_JSON: join(otherRoot, "active.json"),
      HDL_SVA_DESTINATION: destinationDirectory,
      HDL_SVA_OUTPUT: output,
      HDL_SVA_XVLOG: xvlog,
    },
    timeout: 180_000,
  });
  if (result.error) throw result.error;
  const report = existsSync(output)
    ? JSON.parse(readFileSync(output, "utf8"))
    : { passed: false, error: "SVA host produced no result." };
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
      extensionPathVerified: true,
      extensionUriVerified: true,
      nodeModulesAbsent: true,
    }
    : {
      kind: "repository-development",
      extensionRoot,
    };
  const recorded = { ...report, extensionSource };
  mkdirSync(join(root, ".research"), { recursive: true });
  writeFileSync(
    join(root, ".research", "m5-sva-host-result.json"),
    `${JSON.stringify(recorded, null, 2)}\n`,
  );
  console.log(JSON.stringify(recorded, null, 2));
} finally {
  vsixHost?.cleanup();
  if (process.env.HDL_SVA_KEEP_OUTPUT) {
    console.log(`SVA host workspace: ${tempRoot}`);
  } else {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}
