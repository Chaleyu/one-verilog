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
  const codeCandidates = [
    process.env.VSCODE_EXECUTABLE,
    "D:\\Programs\\VS Code\\Code.exe",
    "C:\\Program Files\\Microsoft VS Code\\Code.exe",
  ].filter(Boolean);
  const codeExecutable = codeCandidates.find((candidate) =>
    existsSync(candidate));
  assert.ok(codeExecutable, "VS Code executable not found.");

  const tempRoot = mkdtempSync(join(tmpdir(), "one-verilog-vivado-"));
  const workspace = join(tempRoot, "workspace");
  const output = join(tempRoot, "result.json");
  const userData = join(tempRoot, "user-data");
  const extensions = join(tempRoot, "extensions");
  mkdirSync(workspace, { recursive: true });
  writeFileSync(join(workspace, "complete.xdc"), "cre\ncreate_clock -\n");
  writeFileSync(join(workspace, "timing.sdc"), "cre\n");
  writeFileSync(join(workspace, "script.tcl"), "lau\n");
  writeFileSync(join(workspace, "ordinary.json"), "{\"command\":\"cre\"}\n");
  const workspaceFile = join(tempRoot, "vivado.code-workspace");
  writeFileSync(workspaceFile, JSON.stringify({
    folders: [{ path: "workspace", name: "vivado" }],
    settings: {
      "hdlToolkit.vivado.enabled": true,
      "hdlToolkit.vivado.version": "2024.2",
      "hdlToolkit.vivado.help.autoOpen": "onCompletion",
    },
  }, null, 2));

  try {
    const result = spawnSync(codeExecutable, [
      `--extensionDevelopmentPath=${root}`,
      `--extensionTestsPath=${join(root, "test", "vivado", "host", "index.cjs")}`,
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
        HDL_VIVADO_EXTENSION_ROOT: root,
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
    console.log(JSON.stringify(report, null, 2));
  } finally {
    if (process.env.HDL_VIVADO_KEEP_OUTPUT) {
      console.log(`Vivado host workspace: ${tempRoot}`);
    } else {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  }
}

runCoreTests();
if (hostMode) runHostTests();
