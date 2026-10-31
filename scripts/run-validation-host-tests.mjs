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

function probeGhdlVersion(executable) {
  const probeRoot = mkdtempSync(join(tmpdir(), "one-verilog-ghdl-probe-"));
  try {
    const result = spawnSync(executable, ["--version"], {
      cwd: probeRoot,
      encoding: "utf8",
      windowsHide: true,
      timeout: 10_000,
    });
    if (result.error) throw result.error;
    const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
    assert.equal(
      result.status,
      0,
      `GHDL version probe failed:\n${output}`,
    );
    const match = /\bGHDL\s+(\d+\.\d+\.\d+)\b[\s\S]*\bmcode\b/iu.exec(output);
    assert.ok(match, `Unexpected GHDL version output:\n${output}`);
    return {
      version: match[1],
      versionOutput: output.trim().split(/\r?\n/u, 1)[0],
    };
  } finally {
    rmSync(probeRoot, { recursive: true, force: true });
  }
}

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
const ghdl = process.env.GHDL_EXECUTABLE
  ?? join(
    root,
    ".research",
    "tools",
    "ghdl-6.0.0-mingw64",
    "bin",
    "ghdl.exe",
  );
for (const file of [veribleSyntax, xvlog, xvhdl, ghdl]) {
  assert.ok(existsSync(file), `Real validation tool not found: ${file}`);
}

const codeExecutable = findVsCodeExecutable();
const vsixPath = parseVsixOption(process.argv.slice(2), "HDL_VALIDATION_VSIX");
const packageManifest = JSON.parse(
  readFileSync(join(root, "package.json"), "utf8"),
);

const ghdlProbe = probeGhdlVersion(ghdl);
const ghdlVersion = ghdlProbe.version;
const ghdlVersionOutput = ghdlProbe.versionOutput;
const tempRoot = mkdtempSync(join(tmpdir(), "one-verilog-validation-host-"));
const workspace = join(tempRoot, "workspace");
const svRoot = join(workspace, "sv-a");
const vhdlRoot = join(workspace, "vhdl-a");
const vhdlBrokenRoot = join(workspace, "vhdl-broken");
const vhdlUnicodeRoot = join(workspace, "vhdl-unicode");
const svFile = join(svRoot, "rtl", "valid 中文.sv");
const svBroken = join(svRoot, "rtl", "broken.sv");
const svLargeDirectory = join(svRoot, "rtl", "large-set");
const svLargeFiles = Array.from(
  { length: 500 },
  (_, index) => join(svLargeDirectory, `piece_${String(index).padStart(4, "0")}.sv`),
);
const svLarge = svLargeFiles[0];
const vhdlPackageFile = join(vhdlRoot, "pkg", "math_pkg.vhd");
const vhdlFile = join(vhdlRoot, "rtl", "rtl_top.vhd");
const vhdlBrokenFile = join(vhdlBrokenRoot, "rtl", "broken.vhd");
const vhdlUnicodePackageFile = join(
  vhdlUnicodeRoot,
  "源码",
  "pkg",
  "数学包.vhd",
);
const vhdlUnicodeFile = join(
  vhdlUnicodeRoot,
  "源码",
  "rtl",
  "顶层.vhd",
);
const output = join(tempRoot, "result.json");
const userData = join(tempRoot, "user-data");
const extensions = join(tempRoot, "extensions");
const workspaceFile = join(workspace, "validation.code-workspace");
let extensionRoot = root;
let vsixHost;

mkdirSync(join(svRoot, "rtl"), { recursive: true });
mkdirSync(join(svRoot, "include"), { recursive: true });
mkdirSync(svLargeDirectory, { recursive: true });
mkdirSync(join(vhdlRoot, "pkg"), { recursive: true });
mkdirSync(join(vhdlRoot, "rtl"), { recursive: true });
mkdirSync(join(vhdlBrokenRoot, "rtl"), { recursive: true });
mkdirSync(join(vhdlUnicodeRoot, "源码", "pkg"), { recursive: true });
mkdirSync(join(vhdlUnicodeRoot, "源码", "rtl"), { recursive: true });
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
writeFileSync(vhdlPackageFile, [
  "library ieee;",
  "use ieee.std_logic_1164.all;",
  "",
  "package math_pkg is",
  "  function invert(value : std_logic) return std_logic;",
  "end package math_pkg;",
  "",
  "package body math_pkg is",
  "  function invert(value : std_logic) return std_logic is",
  "  begin",
  "    return not value;",
  "  end function;",
  "end package body math_pkg;",
  "",
].join("\n"));
writeFileSync(vhdlFile, [
  "library ieee;",
  "use ieee.std_logic_1164.all;",
  "library pkg;",
  "use pkg.math_pkg.all;",
  "",
  "entity vhdl_top is",
  "  port (",
  "    data_i : in std_logic;",
  "    data_o : out std_logic",
  "  );",
  "end entity vhdl_top;",
  "architecture rtl of vhdl_top is",
  "begin",
  "  data_o <= invert(data_i);",
  "end architecture rtl;",
  "",
].join("\n"));
writeFileSync(vhdlBrokenFile, [
  "entity vhdl_broken is",
  "end entity vhdl_broken;",
  "",
  "architecture rtl of vhdl_broken is",
  "begin",
  "  broken_output <= '0';",
  "end architecture rtl;",
  "",
].join("\n"));
writeFileSync(join(vhdlRoot, "vhdl_ls.toml"), [
  "[libraries]",
  'pkg.files = ["pkg/math_pkg.vhd"]',
  'rtl.files = ["rtl/rtl_top.vhd"]',
  'rtl.depend = ["pkg"]',
  "",
].join("\n"));
writeFileSync(join(vhdlBrokenRoot, "vhdl_ls.toml"), [
  "[libraries]",
  'rtl.files = ["rtl/broken.vhd"]',
  "",
].join("\n"));
writeFileSync(vhdlUnicodePackageFile, [
  "package math_pkg is",
  "  function invert(value : boolean) return boolean;",
  "end package math_pkg;",
  "",
  "package body math_pkg is",
  "  function invert(value : boolean) return boolean is",
  "  begin",
  "    return not value;",
  "  end function;",
  "end package body math_pkg;",
  "",
].join("\n"));
writeFileSync(vhdlUnicodeFile, [
  "library pkg;",
  "use pkg.math_pkg.all;",
  "entity unicode_top is",
  "  port (i : in boolean; o : out boolean);",
  "end entity unicode_top;",
  "architecture rtl of unicode_top is",
  "begin",
  "  o <= invert(i);",
  "end architecture rtl;",
  "",
].join("\n"));
writeFileSync(join(vhdlUnicodeRoot, "vhdl_ls.toml"), [
  "[libraries]",
  'pkg.files = ["源码/pkg/数学包.vhd"]',
  'rtl.files = ["源码/rtl/顶层.vhd"]',
  'rtl.depend = ["pkg"]',
  "",
].join("\n"));
writeFileSync(workspaceFile, JSON.stringify({
  folders: [
    { path: "sv-a" },
    { path: "vhdl-a" },
    { path: "vhdl-broken" },
    { path: "vhdl-unicode" },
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
    "hdlToolkit.validation.ghdl.enabled": true,
    "hdlToolkit.validation.ghdl.path": ghdl,
    "hdlToolkit.validation.ghdl.args": [],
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
      HDL_VALIDATION_VHDL_ROOT: vhdlRoot,
      HDL_VALIDATION_VHDL_PACKAGE: vhdlPackageFile,
      HDL_VALIDATION_VHDL_FILE: vhdlFile,
      HDL_VALIDATION_VHDL_BROKEN_ROOT: vhdlBrokenRoot,
      HDL_VALIDATION_VHDL_BROKEN: vhdlBrokenFile,
      HDL_VALIDATION_VHDL_UNICODE_ROOT: vhdlUnicodeRoot,
      HDL_VALIDATION_VHDL_UNICODE_PACKAGE_FILE: vhdlUnicodePackageFile,
      HDL_VALIDATION_VHDL_UNICODE_FILE: vhdlUnicodeFile,
      HDL_VALIDATION_GHDL: ghdl,
      HDL_VALIDATION_GHDL_VERSION: ghdlVersion,
      HDL_VALIDATION_GHDL_VERSION_OUTPUT: ghdlVersionOutput,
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
