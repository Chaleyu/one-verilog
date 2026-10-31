import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const hostMode = process.argv.includes("--host");
const bundledGhdl = process.platform === "win32"
  ? join(root, ".research", "tools", "ghdl-6.0.0-mingw64", "bin", "ghdl.exe")
  : undefined;
const ghdlExecutable = process.env.GHDL_EXECUTABLE
  ?? (bundledGhdl && existsSync(bundledGhdl) ? bundledGhdl : undefined);

if (!hostMode) runGenerationCoreTests();
else runGenerationHostTests();

function runGenerationCoreTests() {
  const files = readdirSync(join(root, "test", "generation"))
    .filter((name) => name.endsWith(".test.mjs"))
    .sort()
    .map((name) => join("test", "generation", name));
  assert.ok(files.length > 0, "No generation tests were found.");
  const result = spawnSync(process.execPath, ["--test", ...files], {
    cwd: root,
    encoding: "utf8",
    env: {
      ...process.env,
      ...(ghdlExecutable ? { GHDL_EXECUTABLE: ghdlExecutable } : {}),
    },
    stdio: "inherit",
    timeout: 180_000,
  });
  if (result.error) throw result.error;
  assert.equal(
    result.status,
    0,
    `Generation tests failed with exit code ${String(result.status)}.`,
  );
  console.log(`Generation core tests passed: ${String(files.length)} files.`);
}

function runGenerationHostTests() {
  const codeExecutable = findVsCode();
  const veribleDirectory = process.env.HDL_GENERATION_VERIBLE_DIR
    ?? join(
      root,
      ".research",
      "tools",
      "verible",
      "verible-v0.0-4298-g085eef05-win64",
    );
  const veribleSyntax = process.platform === "win32"
    ? join(veribleDirectory, "verible-verilog-syntax.exe")
    : join(veribleDirectory, "verible-verilog-syntax");
  assert.ok(
    existsSync(veribleSyntax),
    `Real Verible syntax executable not found: ${veribleSyntax}`,
  );

  const temporary = mkdtempSync(join(tmpdir(), "hdl-generation-host-"));
  const rootA = join(temporary, "root-a");
  const rootB = join(temporary, "root-b");
  const userData = join(temporary, "user-data");
  const extensions = join(temporary, "extensions");
  const output = join(temporary, "result.json");
  const workspaceFile = join(temporary, "generation.code-workspace");
  mkdirSync(rootA, { recursive: true });
  mkdirSync(rootB, { recursive: true });
  mkdirSync(join(rootB, "include"), { recursive: true });
  mkdirSync(join(rootB, "rtl"), { recursive: true });
  mkdirSync(userData, { recursive: true });
  mkdirSync(extensions, { recursive: true });

  writeFileSync(
    join(rootA, "alpha.sv"),
    [
      "module same_name #(",
      "  parameter int WIDTH = 4",
      ") (",
      "  input logic clk,",
      "  output logic [WIDTH-1:0] data",
      ");",
      "endmodule",
      "",
      "module root_a_only;",
      "endmodule",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(rootB, "beta.sv"),
    [
      "module same_name #(",
      "  parameter int DEPTH = 8",
      ") (",
      "  input logic clk,",
      "  output logic [DEPTH-1:0] value",
      ");",
      "endmodule",
      "",
      "module root_b_only;",
      "endmodule",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(rootB, "include", "filelist_defs.svh"),
    "`define FILELIST_VALUE 6\n",
  );
  writeFileSync(
    join(rootB, "rtl", "filelist_dependency.sv"),
    [
      "`include \"filelist_defs.svh\"",
      "module filelist_dependency;",
      "  localparam int VALUE = `FILELIST_VALUE;",
      "  localparam int FLAG = `FILELIST_FROM_FILELIST;",
      "endmodule",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(rootB, "rtl", "mixed.vhd"),
    [
      "library ieee;",
      "use ieee.std_logic_1164.all;",
      "",
      "entity mixed_signal is",
      "  generic (",
      "    WIDTH : natural := 4",
      "  );",
      "  port (",
      "    clk : in std_logic;",
      "    data_o : out std_logic_vector(WIDTH - 1 downto 0)",
      "  );",
      "end entity;",
      "architecture rtl of mixed_signal is",
      "begin",
      "end architecture;",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(rootB, "rtl", "legacy_helper.v"),
    [
      "module legacy_helper (",
      "  input wire clk,",
      "  output wire [3:0] data",
      ");",
      "endmodule",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(rootB, "reg_output.v"),
    [
      "module reg_output #(",
      "  parameter WIDTH = 4",
      ") (",
      "  input wire clk,",
      "  output reg [WIDTH-1:0] count",
      ");",
      "  always @(posedge clk) count <= count + 1;",
      "endmodule",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(rootB, "sources.f"),
    [
      "+incdir+include",
      "+define+FILELIST_FROM_FILELIST=1",
      "rtl/filelist_dependency.sv",
      "rtl/mixed.vhd",
      "rtl/legacy_helper.v",
      "reg_output.v",
      "beta.sv",
      "",
    ].join("\n"),
  );
  writeFileSync(
    workspaceFile,
    JSON.stringify({
      folders: [
        { name: "root-a", path: rootA },
        { name: "root-b", path: rootB },
      ],
      settings: {
        "hdlToolkit.verible.path": veribleDirectory,
        "hdlToolkit.tools.timeoutMs": 10_000,
        "verible.path": join(
          veribleDirectory,
          `verible-verilog-ls${process.platform === "win32" ? ".exe" : ""}`,
        ),
        "verible.arguments": ["--old-verible-option"],
        "verilog.languageServer.rustHdl.path": join(
          rootB,
          "tools",
          "vhdl_ls.exe",
        ),
      },
    }, null, 2),
  );

  try {
    const result = spawnSync(codeExecutable, [
      `--extensionDevelopmentPath=${root}`,
      `--extensionTestsPath=${join(
        root,
        "test",
        "generation-host",
        "index.cjs",
      )}`,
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
      cwd: temporary,
      encoding: "utf8",
      env: {
        ...process.env,
        HDL_GENERATION_ROOT: root,
        HDL_GENERATION_WORKSPACE: temporary,
        HDL_GENERATION_ROOT_A: rootA,
        HDL_GENERATION_ROOT_B: rootB,
        HDL_GENERATION_VERIBLE_DIR: veribleDirectory,
        HDL_GENERATION_OUTPUT: output,
        ...(ghdlExecutable
          ? { HDL_GENERATION_GHDL_EXECUTABLE: ghdlExecutable }
          : {}),
      },
      timeout: 180_000,
    });
    if (result.error) throw result.error;
    const report = existsSync(output)
      ? JSON.parse(readFileSync(output, "utf8"))
      : { passed: false, error: "Generation host did not write a result." };
    assert.equal(
      result.status,
      0,
      `${JSON.stringify(report, null, 2)}\n${result.stdout ?? ""}\n${result.stderr ?? ""}`,
    );
    assert.equal(report.passed, true, report.error ?? "Generation host failed.");
    mkdirSync(join(root, ".research"), { recursive: true });
    writeFileSync(
      join(root, ".research", "m5-generation-host-result.json"),
      `${JSON.stringify(report, null, 2)}\n`,
    );
    console.log(
      `Generation host passed in VS Code ${report.vscodeVersion}: ${report.checks.join(", ")}.`,
    );
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

function findVsCode() {
  const candidates = [
    process.env.VSCODE_EXECUTABLE,
    "D:\\Programs\\VS Code\\Code.exe",
    "C:\\Program Files\\Microsoft VS Code\\Code.exe",
    "/usr/bin/code",
    "/Applications/Visual Studio Code.app/Contents/MacOS/Electron",
  ].filter(Boolean);
  const executable = candidates.find((candidate) => existsSync(candidate));
  assert.ok(
    executable,
    "VS Code executable not found. Set VSCODE_EXECUTABLE.",
  );
  return executable;
}
