import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  convertUcfToXdc,
  parseUcf,
} from "../../dist/constraints/index.js";

const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const vivado = process.env.VIVADO_EXECUTABLE
  || "D:\\Xilinx\\2026.1\\Vivado\\bin\\vivado.bat";
const part = process.env.VIVADO_TEST_PART || "xc7a12ticsg325-1L";

async function exists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

test("real Vivado 2026.1 reads and resolves converted pin, clock, and IO properties", {
  skip: process.platform !== "win32",
}, async (t) => {
  if (!await exists(vivado)) {
    t.skip(`Vivado is unavailable at ${vivado}`);
    return;
  }
  const source = [
    "NET \"clk\" LOC = \"L14\" | IOSTANDARD = LVCMOS33 | PULLUP | TNM_NET = \"clk_group\";",
    "TIMESPEC \"TS_clk\" = PERIOD \"clk_group\" 13.33 ns HIGH 50 %;",
    "NET \"data_i\" OFFSET = IN 5 ns BEFORE \"clk_group\" | LOC = \"K16\" | IOSTANDARD = LVCMOS33;",
    "NET \"data_o\" OFFSET = OUT 6 ns AFTER \"clk_group\" | LOC = \"L17\" | IOSTANDARD = LVCMOS33 | DRIVE = 8 | SLEW = FAST | PULLDOWN;",
  ].join("\n");
  const conversion = convertUcfToXdc(
    parseUcf(source, "file:///constraints/real-vivado.ucf"),
    {
      knownTopPorts: [
        { name: "clk", direction: "input" },
        { name: "data_i", direction: "input" },
        { name: "data_o", direction: "output" },
      ],
      convertSimpleIoDelay: true,
    },
  );
  assert.equal(conversion.report.status, "complete");
  assert.match(conversion.xdc, /create_clock/);
  assert.match(conversion.xdc, /set_input_delay/);
  assert.match(conversion.xdc, /set_output_delay/);

  const root = await mkdtemp(path.join(tmpdir(), "constraints-vivado-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const xdcPath = path.join(root, "converted.xdc");
  const scriptPath = path.join(root, "verify.tcl");
  await writeFile(xdcPath, conversion.xdc);
  await writeFile(scriptPath, [
    `create_project -in_memory -part ${part}`,
    `read_verilog {${path.join(repositoryRoot, "test", "constraints", "fixtures", "vivado_top.v").replaceAll("\\", "/")}}`,
    `synth_design -top top -part ${part}`,
    `read_xdc {${xdcPath.replaceAll("\\", "/")}}`,
    "puts \"CONVERSION_CLOCK=[get_property PERIOD [get_clocks TS_clk]]\"",
    "puts \"CONVERSION_CLK_PIN=[get_property PACKAGE_PIN [get_ports clk]]\"",
    "puts \"CONVERSION_CLK_IO=[get_property IOSTANDARD [get_ports clk]]\"",
    "puts \"CONVERSION_CLK_PULLUP=[get_property PULLUP [get_ports clk]]\"",
    "puts \"CONVERSION_DI_PIN=[get_property PACKAGE_PIN [get_ports data_i]]\"",
    "puts \"CONVERSION_DI_IO=[get_property IOSTANDARD [get_ports data_i]]\"",
    "puts \"CONVERSION_DO_PIN=[get_property PACKAGE_PIN [get_ports data_o]]\"",
    "puts \"CONVERSION_DO_IO=[get_property IOSTANDARD [get_ports data_o]]\"",
    "puts \"CONVERSION_DO_DRIVE=[get_property DRIVE [get_ports data_o]]\"",
    "puts \"CONVERSION_DO_SLEW=[get_property SLEW [get_ports data_o]]\"",
    "puts \"CONVERSION_DO_PULLDOWN=[get_property PULLDOWN [get_ports data_o]]\"",
    "exit",
  ].join("\n"));

  const commandProcessor = process.env.ComSpec ?? "C:\\Windows\\System32\\cmd.exe";
  const vivadoVariable = "HDL_CONSTRAINTS_VIVADO";
  const scriptVariable = "HDL_CONSTRAINTS_VIVADO_SCRIPT";
  const result = spawnSync(commandProcessor, [
    "/d",
    "/v:off",
    "/s",
    "/c",
    `%${vivadoVariable}%`,
    "-mode",
    "batch",
    "-source",
    `%${scriptVariable}%`,
    "-nolog",
    "-nojournal",
  ], {
    cwd: root,
    encoding: "utf8",
    windowsHide: true,
    timeout: 240_000,
    maxBuffer: 32 * 1024 * 1024,
    env: {
      ...process.env,
      [vivadoVariable]: `"${vivado}"`,
      [scriptVariable]: `"${scriptPath}"`,
    },
  });
  if (result.error) throw result.error;
  const output = `${result.stdout}\n${result.stderr}`;
  assert.equal(result.status, 0, output);
  assert.doesNotMatch(output, /Parsing XDC File[\s\S]*WARNING: \[Vivado 12-1411\]/u);
  for (const expected of [
    "CONVERSION_CLOCK=13.330",
    "CONVERSION_CLK_PIN=L14",
    "CONVERSION_CLK_IO=LVCMOS33",
    "CONVERSION_CLK_PULLUP=1",
    "CONVERSION_DI_PIN=K16",
    "CONVERSION_DI_IO=LVCMOS33",
    "CONVERSION_DO_PIN=L17",
    "CONVERSION_DO_IO=LVCMOS33",
    "CONVERSION_DO_DRIVE=8",
    "CONVERSION_DO_SLEW=FAST",
    "CONVERSION_DO_PULLDOWN=1",
  ]) {
    assert.ok(output.includes(expected), `Missing ${expected}\n${output}`);
  }
  assert.match(
    await readFile(xdcPath, "utf8"),
    /set_input_delay -clock \[get_clocks "TS_clk"\] "5" \[get_ports "data_i"\]/,
  );
});
