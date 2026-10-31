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
const codeCandidates = [
  process.env.VSCODE_EXECUTABLE,
  "D:\\Programs\\VS Code\\Code.exe",
  "C:\\Program Files\\Microsoft VS Code\\Code.exe",
].filter(Boolean);
const codeExecutable = codeCandidates.find((candidate) => existsSync(candidate));
assert.ok(codeExecutable, "VS Code executable not found.");

const tempRoot = mkdtempSync(join(tmpdir(), "one-verilog-constraints-host-"));
const workspace = join(tempRoot, "workspace");
const source = join(workspace, "top.ucf");
const existingTarget = join(workspace, "existing.xdc");
const output = join(tempRoot, "result.json");
const userData = join(tempRoot, "user-data");
const extensions = join(tempRoot, "extensions");
mkdirSync(workspace, { recursive: true });
writeFileSync(source, [
  "NET \"clk\" LOC = \"L14\" | IOSTANDARD = \"LVCMOS33\\\"]; puts HACKED; #\" | TNM_NET = \"clk_group\";",
  "TIMESPEC \"TS_clk\" = PERIOD \"clk_group\" 13.33 ns HIGH 50 %;",
  "NET \"data_i\" LOC = \"K16\" | IOSTANDARD = LVCMOS33;",
  "NET \"data_i\" IOSTANDARD = LVCMOS12;",
  "NET \"internal_net\" IOSTANDARD = LVCMOS33;",
  "/* emoji 😀 */ TIMEGRP \"legacy_group\" = FFS;",
  "",
].join("\n"));
writeFileSync(existingTarget, "DO NOT OVERWRITE\n");

try {
  const result = spawnSync(codeExecutable, [
    `--extensionDevelopmentPath=${root}`,
    `--extensionTestsPath=${join(root, "test", "constraints-host", "index.cjs")}`,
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
      HDL_CONSTRAINTS_EXTENSION_ROOT: root,
      HDL_CONSTRAINTS_SOURCE: source,
      HDL_CONSTRAINTS_EXISTING: existingTarget,
      HDL_CONSTRAINTS_OUTPUT: output,
    },
    timeout: 180_000,
  });
  if (result.error) throw result.error;
  const report = existsSync(output)
    ? JSON.parse(readFileSync(output, "utf8"))
    : { passed: false, error: "Constraints host produced no result." };
  assert.equal(
    result.status,
    0,
    `${JSON.stringify(report)}\n${result.stdout}\n${result.stderr}`,
  );
  assert.equal(report.passed, true, report.error);
  console.log(JSON.stringify(report, null, 2));
} finally {
  if (process.env.HDL_CONSTRAINTS_KEEP_OUTPUT) {
    console.log(`Constraints host workspace: ${tempRoot}`);
  } else {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}
