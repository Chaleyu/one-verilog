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
const veribleSyntax = join(veribleDirectory, "verible-verilog-syntax.exe");
for (const file of [veribleSyntax, xvlog]) {
  assert.ok(existsSync(file), `Real validation tool not found: ${file}`);
}

const codeExecutable = findVsCodeExecutable();
const vsixPath = parseVsixOption(process.argv.slice(2), "HDL_VALIDATION_VSIX");
const packageManifest = JSON.parse(
  readFileSync(join(root, "package.json"), "utf8"),
);

const tempRoot = mkdtempSync(join(tmpdir(), "one-verilog-validation-host-"));
const workspace = join(tempRoot, "workspace");
const svRoot = join(workspace, "sv-a");
const svFile = join(svRoot, "rtl", "valid 中文.sv");
const svBroken = join(svRoot, "rtl", "broken.sv");
const svLargeDirectory = join(svRoot, "rtl", "large-set");
const svLargeFiles = Array.from(
  { length: 500 },
  (_, index) => join(svLargeDirectory, `piece_${String(index).padStart(4, "0")}.sv`),
);
const svLarge = svLargeFiles[0];
const output = join(tempRoot, "result.json");
const userData = join(tempRoot, "user-data");
const extensions = join(tempRoot, "extensions");
const workspaceFile = join(workspace, "validation.code-workspace");
let extensionRoot = root;
let vsixHost;

mkdirSync(join(svRoot, "rtl"), { recursive: true });
mkdirSync(join(svRoot, "include"), { recursive: true });
mkdirSync(svLargeDirectory, { recursive: true });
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
writeFileSync(workspaceFile, JSON.stringify({
  folders: [
    { path: "sv-a" },
  ],
  settings: {
    "OneVerilog.languageServices.enabled": false,
    "OneVerilog.verible.path": veribleDirectory,
    "OneVerilog.validation.verible.enabled": false,
    "OneVerilog.validation.verible-syntax.enabled": true,
    "OneVerilog.validation.verible-syntax.path": veribleDirectory,
    "OneVerilog.validation.verible-syntax.args": [],
    "OneVerilog.validation.xvlog.enabled": true,
    "OneVerilog.validation.xvlog.path": xvlog,
    "OneVerilog.validation.xvlog.args": [],
  },
}, null, 2));

try {
  if (vsixPath) {
    vsixHost = createInstalledVsixHost({
      vsixPath,
      manifest: packageManifest,
      codeExecutable,
      temporaryPrefix: "one-verilog-validation-vsix-",
    });
    extensionRoot = vsixHost.extensionRoot;
  }
  const launchArguments = vsixHost
    ? vsixHost.launchArguments({
      extensionTestsPath: join(
        root,
        "test",
        "validation-host",
        "index.cjs",
      ),
      workspace: workspaceFile,
      extraArguments: ["--disable-workspace-trust"],
    })
    : [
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
    ];
  const result = spawnSync(codeExecutable, launchArguments, {
    cwd: workspace,
    encoding: "utf8",
    env: {
      ...process.env,
      HDL_VALIDATION_EXTENSION_ROOT: extensionRoot,
      ...(vsixHost
        ? { HDL_VALIDATION_EXPECTED_EXTENSION_ROOT: extensionRoot }
        : {}),
      HDL_VALIDATION_SV_ROOT: svRoot,
      HDL_VALIDATION_SV_FILE: svFile,
      HDL_VALIDATION_SV_BROKEN: svBroken,
      HDL_VALIDATION_SV_LARGE: svLarge,
      HDL_VALIDATION_SV_LARGE_FILES: JSON.stringify(svLargeFiles),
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
  if (process.env.HDL_VALIDATION_KEEP_OUTPUT) {
    console.log(`Validation host workspace: ${tempRoot}`);
  } else {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}
