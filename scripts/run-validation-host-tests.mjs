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
const veribleDirectory = process.env.HDL_INTEGRATION_VERIBLE_DIR
  ?? join(
    root,
    ".research",
    "tools",
    "verible",
    "verible-v0.0-4298-g085eef05-win64",
  );
const vivadoBin = process.env.VIVADO_BIN
  ?? "D:\\Xilinx\\2026.1\\Vivado\\bin";
const xvlog = join(vivadoBin, "xvlog.bat");
const xvhdl = join(vivadoBin, "xvhdl.bat");
const veribleSyntax = join(veribleDirectory, "verible-verilog-syntax.exe");
for (const file of [veribleSyntax, xvlog, xvhdl]) {
  assert.ok(existsSync(file), `Real validation tool not found: ${file}`);
}

const codeCandidates = [
  process.env.VSCODE_EXECUTABLE,
  "D:\\Programs\\VS Code\\Code.exe",
  "C:\\Program Files\\Microsoft VS Code\\Code.exe",
].filter(Boolean);
const codeExecutable = codeCandidates.find((candidate) => existsSync(candidate));
assert.ok(codeExecutable, "VS Code executable not found.");

const tempRoot = mkdtempSync(join(tmpdir(), "one-verilog-validation-host-"));
const workspace = join(tempRoot, "workspace");
const svRoot = join(workspace, "sv-a");
const vhdlRoot = join(workspace, "vhdl-a");
const svFile = join(svRoot, "rtl", "valid 中文.sv");
const svBroken = join(svRoot, "rtl", "broken.sv");
const svLargeDirectory = join(svRoot, "rtl", "large-set");
const svLargeFiles = Array.from(
  { length: 500 },
  (_, index) => join(svLargeDirectory, `piece_${String(index).padStart(4, "0")}.sv`),
);
const svLarge = svLargeFiles[0];
const vhdlFile = join(vhdlRoot, "rtl", "valid 中文.vhd");
const output = join(tempRoot, "result.json");
const userData = join(tempRoot, "user-data");
const extensions = join(tempRoot, "extensions");
const workspaceFile = join(workspace, "validation.code-workspace");

mkdirSync(join(svRoot, "rtl"), { recursive: true });
mkdirSync(join(svRoot, "include"), { recursive: true });
mkdirSync(svLargeDirectory, { recursive: true });
mkdirSync(join(vhdlRoot, "rtl"), { recursive: true });
writeFileSync(svFile, [
  "module top (",
  "  input  logic clk,",
  "  input  logic data_i,",
  "  output logic data_o",
  ");",
  "  assign data_o = data_i;",
  "endmodule",
  "",
].join("\n"));
writeFileSync(join(svRoot, "verible.filelist"), "rtl/valid 中文.sv\n");
writeFileSync(svBroken, [
  "module broken (",
  "  input logic a",
  "  output logic b",
  ");",
  "  assign b = a",
  "endmodule",
  "",
].join("\n"));
for (const [index, file] of svLargeFiles.entries()) {
  writeFileSync(file, `module generated_${index}; endmodule\n`);
}
writeFileSync(vhdlFile, [
  "library ieee;",
  "use ieee.std_logic_1164.all;",
  "entity top is",
  "  port (",
  "    data_i : in std_logic;",
  "    data_o : out std_logic",
  "  );",
  "end entity top;",
  "architecture rtl of top is",
  "begin",
  "  data_o <= data_i;",
  "end architecture rtl;",
  "",
].join("\n"));
writeFileSync(workspaceFile, JSON.stringify({
  folders: [
    { path: "sv-a" },
    { path: "vhdl-a" },
  ],
  settings: {
    "hdlToolkit.languageServices.enabled": false,
    "hdlToolkit.verible.path": veribleDirectory,
    "hdlToolkit.validation.verible.enabled": false,
    "hdlToolkit.validation.verible-syntax.enabled": true,
    "hdlToolkit.validation.verible-syntax.path": veribleDirectory,
    "hdlToolkit.validation.verible-syntax.args": [],
    "hdlToolkit.validation.xvlog.enabled": true,
    "hdlToolkit.validation.xvlog.path": xvlog,
    "hdlToolkit.validation.xvlog.args": [],
    "hdlToolkit.validation.xvhdl.enabled": true,
    "hdlToolkit.validation.xvhdl.path": xvhdl,
    "hdlToolkit.validation.xvhdl.args": [],
  },
}, null, 2));

const codeRoot = dirname(codeExecutable);
const cli = [
  codeRoot,
  ...readdirSync(codeRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(codeRoot, entry.name)),
]
  .map((candidate) => join(candidate, "resources/app/out/cli.js"))
  .find(existsSync);
assert.ok(cli, "VS Code CLI entry point not found.");

try {
  const result = spawnSync(codeExecutable, [
    `--extensionDevelopmentPath=${root}`,
    `--extensionTestsPath=${join(root, "test", "validation-host", "index.cjs")}`,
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
      HDL_VALIDATION_EXTENSION_ROOT: root,
      HDL_VALIDATION_SV_ROOT: svRoot,
      HDL_VALIDATION_SV_FILE: svFile,
      HDL_VALIDATION_SV_BROKEN: svBroken,
      HDL_VALIDATION_SV_LARGE: svLarge,
      HDL_VALIDATION_SV_LARGE_FILES: JSON.stringify(svLargeFiles),
      HDL_VALIDATION_VHDL_ROOT: vhdlRoot,
      HDL_VALIDATION_VHDL_FILE: vhdlFile,
      HDL_VALIDATION_OUTPUT: output,
    },
    timeout: 180_000,
  });
  if (result.error) throw result.error;
  const report = existsSync(output)
    ? JSON.parse(readFileSync(output, "utf8"))
    : { passed: false, error: "Validation host produced no result." };
  assert.equal(
    result.status,
    0,
    `${JSON.stringify(report)}\n${result.stdout}\n${result.stderr}`,
  );
  assert.equal(report.passed, true, report.error);
  console.log(JSON.stringify(report, null, 2));
} finally {
  if (process.env.HDL_VALIDATION_KEEP_OUTPUT) {
    console.log(`Validation host workspace: ${tempRoot}`);
  } else {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}
