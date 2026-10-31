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

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const xvlog = process.env.VIVADO_XVLOG
  ?? "D:\\Xilinx\\2026.1\\Vivado\\bin\\xvlog.bat";
assert.ok(existsSync(xvlog), `Vivado xvlog not found: ${xvlog}`);
const codeCandidates = [
  process.env.VSCODE_EXECUTABLE,
  "D:\\Programs\\VS Code\\Code.exe",
  "C:\\Program Files\\Microsoft VS Code\\Code.exe",
].filter(Boolean);
const codeExecutable = codeCandidates.find((candidate) => existsSync(candidate));
assert.ok(codeExecutable, "VS Code executable not found.");

const tempRoot = mkdtempSync(join(tmpdir(), "one-verilog-sva-host-"));
const workspace = join(tempRoot, "workspace");
const waveRoot = join(workspace, "wave-a");
const otherRoot = join(workspace, "other");
const destinationDirectory = join(tempRoot, "generated");
const output = join(tempRoot, "result.json");
const userData = join(tempRoot, "user-data");
const extensions = join(tempRoot, "extensions");
mkdirSync(waveRoot, { recursive: true });
mkdirSync(otherRoot, { recursive: true });
mkdirSync(destinationDirectory, { recursive: true });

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
    "hdlToolkit.sva.sampling.period": 1,
    "hdlToolkit.sva.sampling.phase": 0,
  },
}, null, 2));

try {
  const result = spawnSync(codeExecutable, [
    `--extensionDevelopmentPath=${root}`,
    `--extensionTestsPath=${join(root, "test", "sva-host", "index.cjs")}`,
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
      HDL_SVA_EXTENSION_ROOT: root,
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
  console.log(JSON.stringify(report, null, 2));
} finally {
  if (process.env.HDL_SVA_KEEP_OUTPUT) {
    console.log(`SVA host workspace: ${tempRoot}`);
  } else {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}
