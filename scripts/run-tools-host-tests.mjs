import assert from "node:assert/strict";
import {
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

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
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

const codeCandidates = [
  process.env.VSCODE_EXECUTABLE,
  "D:\\Programs\\VS Code\\Code.exe",
  "C:\\Program Files\\Microsoft VS Code\\Code.exe",
].filter(Boolean);
const codeExecutable = codeCandidates.find((candidate) => existsSync(candidate));
assert.ok(codeExecutable, "VS Code executable not found.");

const tscScript = join(root, "node_modules", "typescript", "bin", "tsc");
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

const tempRoot = mkdtempSync(join(tmpdir(), "one-verilog-tools-host-"));
const workspace = join(tempRoot, "workspace");
const storage = join(tempRoot, "server-global-storage");
const output = join(tempRoot, "result.json");
const userData = join(tempRoot, "user-data");
const extensions = join(tempRoot, "extensions");
mkdirSync(workspace, { recursive: true });
mkdirSync(storage, { recursive: true });
const workspaceFile = join(workspace, "tools.code-workspace");
writeFileSync(workspaceFile, JSON.stringify({
  folders: [{ path: "." }],
  settings: {
    "security.workspace.trust.enabled": false,
  },
}, null, 2));

const codeRoot = dirname(codeExecutable);
const cli = [
  codeRoot,
  ...readdirSync(codeRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(codeRoot, entry.name)),
]
  .map((candidate) => join(candidate, "resources", "app", "out", "cli.js"))
  .find(existsSync);
assert.ok(cli, "VS Code CLI entry point not found.");

try {
  const result = spawnSync(codeExecutable, [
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
  ], {
    cwd: workspace,
    encoding: "utf8",
    env: {
      ...process.env,
      HDL_TOOLS_EXTENSION_ROOT: root,
      HDL_TOOLS_STORAGE: storage,
      HDL_TOOLS_CURRENT_ARCHIVE: currentArchive,
      HDL_TOOLS_PREVIOUS_ARCHIVE: previousArchive,
      HDL_TOOLS_VERIBLE_ARCHIVE: veribleArchive,
      HDL_TOOLS_OUTPUT: output,
    },
    timeout: 180_000,
  });
  if (result.error) throw result.error;
  const report = existsSync(output)
    ? JSON.parse(readFileSync(output, "utf8"))
    : { passed: false, error: "Tools host produced no result." };
  assert.equal(
    result.status,
    0,
    `${JSON.stringify(report)}\n${result.stdout}\n${result.stderr}`,
  );
  assert.equal(report.passed, true, report.error);
  console.log(JSON.stringify(report, null, 2));
} finally {
  if (process.env.HDL_TOOLS_KEEP_OUTPUT) {
    console.log(`Tools host workspace: ${tempRoot}`);
  } else {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}
