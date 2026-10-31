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
const vhdlSource = join(workspace, "vhdl_top.ucf");
const vectorSource = join(workspace, "vector.ucf");
const vhdlVectorSource = join(workspace, "vhdl_vector.ucf");
const directionSource = join(workspace, "direction.ucf");
const neutralSource = join(workspace, "neutral.ucf");
const veribleDirectory = process.env.HDL_CONSTRAINTS_VERIBLE_DIR
  ?? join(
    root,
    ".research",
    "tools",
    "verible",
    "verible-v0.0-4298-g085eef05-win64",
  );
const existingTarget = join(workspace, "existing.xdc");
const output = join(tempRoot, "result.json");
const userData = join(tempRoot, "user-data");
const extensions = join(tempRoot, "extensions");
mkdirSync(workspace, { recursive: true });
mkdirSync(join(workspace, ".vscode"), { recursive: true });
writeFileSync(source, [
  "NET \"clk\" LOC = \"L14\" | IOSTANDARD = \"LVCMOS33\\\"]; puts HACKED; #\" | TNM_NET = \"clk_group\";",
  "TIMESPEC \"TS_clk\" = PERIOD \"clk_group\" 13.33 ns HIGH 50 %;",
  "NET \"data_i\" LOC = \"K16\" | IOSTANDARD = LVCMOS33;",
  "NET \"data_i\" IOSTANDARD = LVCMOS12;",
  "NET \"data_i\" OFFSET = IN 2 ns BEFORE \"clk_group\";",
  "NET \"data_o\" OFFSET = OUT 3 ns AFTER \"clk_group\";",
  "NET \"internal_net\" IOSTANDARD = LVCMOS33;",
  "/* emoji 😀 */ TIMEGRP \"legacy_group\" = FFS;",
  "",
].join("\n"));
writeFileSync(vhdlSource, [
  "NET \"clk\" LOC = \"M1\" | TNM_NET = \"vclk_group\";",
  "TIMESPEC \"TS_vclk\" = PERIOD \"vclk_group\" 10 ns HIGH 50 %;",
  "NET \"data_i\" OFFSET = IN 2 ns BEFORE \"vclk_group\";",
  "NET \"data_o\" OFFSET = OUT 3 ns AFTER \"vclk_group\";",
  "NET \"bidir\" LOC = \"N2\";",
  "NET \"buffered\" LOC = \"P3\";",
  "",
].join("\n"));
writeFileSync(vectorSource, [
  "NET \"led[0]\" LOC = \"K16\";",
  "NET \"led<1>\" LOC = \"L17\";",
  "NET \"led[2]\" LOC = \"M17\";",
  "NET \"led<2>\" LOC = \"N17\";",
  "NET \"led[4]\" LOC = \"P17\";",
  "NET \"led\" LOC = \"R17\";",
  "NET \"led\" IOSTANDARD = LVCMOS18 | DRIVE = 8 | SLEW = FAST | PULLUP;",
  "NET \"led[3]\" IOSTANDARD = LVCMOS12;",
  "NET \"unknown[0]\" LOC = \"T17\";",
  "NET \"parameter_bus[0]\" LOC = \"U17\";",
  "",
].join("\n"));
writeFileSync(vhdlVectorSource, [
  "NET \"bus<0>\" LOC = \"K12\";",
  "NET \"bus[1]\" LOC = \"L13\";",
  "NET \"bus\" LOC = \"M14\";",
  "NET \"bus\" IOSTANDARD = LVCMOS18;",
  "NET \"bus<3>\" IOSTANDARD = LVCMOS12;",
  "",
].join("\n"));
writeFileSync(directionSource, [
  "NET \"clk\" LOC = \"M1\" | TNM_NET = \"dclk_group\";",
  "TIMESPEC \"TS_dclk\" = PERIOD \"dclk_group\" 10 ns HIGH 50 %;",
  "NET \"data_i\" OFFSET = IN 2 ns BEFORE \"dclk_group\";",
  "",
].join("\n"));
writeFileSync(neutralSource, [
  "NET \"unlisted\" LOC = \"AA1\" | IOSTANDARD = LVCMOS33;",
  "",
].join("\n"));
writeFileSync(existingTarget, "DO NOT OVERWRITE\n");
writeFileSync(join(workspace, "top.sv"), [
  "module top #(parameter WIDTH = 4) (",
  "  input logic clk,",
  "  input logic data_i,",
  "  output logic data_o,",
  "  output logic [3:0] led,",
  "  input logic [WIDTH-1:0] parameter_bus",
  ");",
  "endmodule",
  "",
].join("\n"));
writeFileSync(join(workspace, "vhdl_top.vhd"), [
  "library ieee;",
  "use ieee.std_logic_1164.all;",
  "entity vhdl_top is",
  "  port (",
  "    clk : in bit;",
  "    data_i : in bit;",
  "    data_o : out bit;",
  "    bidir : inout bit;",
  "    buffered : buffer bit;",
  "    bus : out std_logic_vector(3 downto 0)",
  "  );",
  "end entity;",
  "architecture rtl of vhdl_top is",
  "begin",
  "end architecture;",
  "",
].join("\n"));
writeFileSync(join(workspace, "alt_top.sv"), [
  "module alt_top (",
  "  input logic clk,",
  "  output logic data_i",
  ");",
  "endmodule",
  "",
].join("\n"));
writeFileSync(join(workspace, ".vscode", "settings.json"), JSON.stringify({
  "hdlToolkit.verible.path": veribleDirectory,
}, null, 2));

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
      HDL_CONSTRAINTS_VHDL_SOURCE: vhdlSource,
      HDL_CONSTRAINTS_VECTOR_SOURCE: vectorSource,
      HDL_CONSTRAINTS_VHDL_VECTOR_SOURCE: vhdlVectorSource,
      HDL_CONSTRAINTS_DIRECTION_SOURCE: directionSource,
      HDL_CONSTRAINTS_NEUTRAL_SOURCE: neutralSource,
      HDL_CONSTRAINTS_EXISTING: existingTarget,
      HDL_CONSTRAINTS_OUTPUT: output,
      HDL_CONSTRAINTS_VERIBLE_DIR: veribleDirectory,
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
  mkdirSync(join(root, ".research"), { recursive: true });
  writeFileSync(
    join(root, ".research", "ucf-constraints-host-result.json"),
    `${JSON.stringify(report, null, 2)}\n`,
  );
  console.log(JSON.stringify(report, null, 2));
} finally {
  if (process.env.HDL_CONSTRAINTS_KEEP_OUTPUT) {
    console.log(`Constraints host workspace: ${tempRoot}`);
  } else {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}
