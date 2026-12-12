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
const codeExecutable = findVsCodeExecutable();
const vsixPath = parseVsixOption(process.argv.slice(2), "HDL_TOOLS_VSIX");
const packageManifest = JSON.parse(
  readFileSync(join(root, "package.json"), "utf8"),
);
const currentArchive = process.env.HDL_TOOLS_CURRENT_ARCHIVE
  ?? join(root, ".research", "tools", "vhdl-ls-win64.zip");
const previousArchive = process.env.HDL_TOOLS_PREVIOUS_ARCHIVE
  ?? join(
    root,
    "test",
    "tools",
    "fixtures",
    "vhdl_ls-v0.87.0-x86_64-pc-windows-msvc.zip",
  );
const veribleArchive = process.env.HDL_TOOLS_VERIBLE_ARCHIVE
  ?? join(root, ".research", "tools", "verible-win64.zip");
assert.ok(existsSync(currentArchive), `Current archive not found: ${currentArchive}`);
assert.ok(existsSync(previousArchive), `Previous archive not found: ${previousArchive}`);
assert.ok(existsSync(veribleArchive), `Verible archive not found: ${veribleArchive}`);

const tscScript = join(root, "node_modules", "typescript", "bin", "tsc");
if (!vsixPath) {
  assert.ok(existsSync(tscScript), "Local TypeScript compiler not found.");
  const compile = spawnSync(process.execPath, [
    tscScript,
    "--target", "ES2022",
    "--module", "CommonJS",
    "--moduleResolution", "Node",
    "--strict",
    "--noImplicitReturns",
    "--noFallthroughCasesInSwitch",
    "--noUnusedLocals",
    "--noUnusedParameters",
    "--skipLibCheck",
    "--types", "node,vscode",
    "--rootDir", "src",
    "--outDir", "dist",
    "src/features/ToolInstallationController.ts",
  ], {
    cwd: root,
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.equal(
    compile.status,
    0,
    `Tool controller compilation failed:\n${compile.stdout}\n${compile.stderr}`,
  );
}

const tempRoot = mkdtempSync(join(tmpdir(), "one-verilog-tools-host-"));
const workspace = join(tempRoot, "workspace");
const storage = join(tempRoot, "server-global-storage");
const output = join(tempRoot, "result.json");
const userData = join(tempRoot, "user-data");
const extensions = join(tempRoot, "extensions");
let extensionRoot = root;
let vsixHost;
mkdirSync(workspace, { recursive: true });
mkdirSync(storage, { recursive: true });
if (!vsixPath) {
  mkdirSync(userData, { recursive: true });
  mkdirSync(extensions, { recursive: true });
}
const workspaceFile = join(workspace, "tools.code-workspace");
writeFileSync(workspaceFile, JSON.stringify({
  folders: [{ path: "." }],
  settings: {
    "security.workspace.trust.enabled": false,
    "hdlToolkit.languageServices.backend": "verible",
  },
}, null, 2));

try {
  if (vsixPath) {
    vsixHost = createInstalledVsixHost({
      vsixPath,
      manifest: packageManifest,
      expectedSha256: process.env.HDL_TOOLS_VSIX_SHA256,
      codeExecutable,
      temporaryPrefix: "one-verilog-tools-vsix-",
    });
    extensionRoot = vsixHost.extensionRoot;
  }
  const launchArguments = vsixHost
    ? vsixHost.launchArguments({
      extensionTestsPath: join(root, "test", "tools-host", "index.cjs"),
      workspace: workspaceFile,
      extraArguments: ["--disable-workspace-trust"],
    })
    : [
      `--extensionDevelopmentPath=${root}`,
      `--extensionTestsPath=${join(root, "test", "tools-host", "index.cjs")}`,
      `--user-data-dir=${userData}`,
      `--extensions-dir=${extensions}`,
      "--disable-extensions",
      "--disable-gpu",
      "--disable-workspace-trust",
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
      HDL_TOOLS_EXTENSION_ROOT: extensionRoot,
      HDL_TOOLS_REPO_ROOT: root,
      ...(vsixHost
        ? { HDL_TOOLS_EXPECTED_EXTENSION_ROOT: extensionRoot }
        : {}),
      HDL_TOOLS_STORAGE: storage,
      HDL_TOOLS_CURRENT_ARCHIVE: currentArchive,
      HDL_TOOLS_PREVIOUS_ARCHIVE: previousArchive,
      HDL_TOOLS_VERIBLE_ARCHIVE: veribleArchive,
      HDL_TOOLS_OUTPUT: output,
    },
    timeout: 180_000,
  });
  if (result.error) {
    const partialReport = existsSync(output)
      ? `\nPartial host report:\n${readFileSync(output, "utf8")}`
      : "\nPartial host report: unavailable";
    throw new Error(`${result.error.message}${partialReport}`);
  }
  const report = existsSync(output)
    ? JSON.parse(readFileSync(output, "utf8"))
    : { passed: false, error: "Tools host produced no result." };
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
    join(root, ".research", "m5-tools-host-result.json"),
    `${JSON.stringify(recorded, null, 2)}\n`,
  );
  console.log(JSON.stringify(recorded, null, 2));
} finally {
  vsixHost?.cleanup();
  if (process.env.HDL_TOOLS_KEEP_OUTPUT) {
    console.log(`Tools host workspace: ${tempRoot}`);
  } else {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}
