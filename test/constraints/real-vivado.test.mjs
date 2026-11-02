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

function scalarPort(name, direction) {
  return {
    name,
    direction,
    shape: { kind: "scalar" },
    dimensions: [],
  };
}

function vectorPort(name, direction, left, right, typeText) {
  return {
    name,
    direction,
    shape: {
      kind: "vector",
      range: { left, right },
    },
    typeText,
    dimensions: [`[${String(left)}:${String(right)}]`],
  };
}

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
        scalarPort("clk", "input"),
        scalarPort("data_i", "input"),
        scalarPort("data_o", "output"),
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
    /set_input_delay -clock \[get_clocks "TS_clk"\] -max "8.33" \[get_ports "data_i"\]/,
  );
  assert.match(
    await readFile(xdcPath, "utf8"),
    /set_output_delay -clock \[get_clocks "TS_clk"\] -max "7.33" \[get_ports "data_o"\]/,
  );
});

test("real Vivado verifies official period-relative IO timing and STA objects", {
  skip: process.platform !== "win32",
}, async (t) => {
  if (!await exists(vivado)) {
    t.skip(`Vivado is unavailable at ${vivado}`);
    return;
  }
  const root = await mkdtemp(path.join(tmpdir(), "constraints-vivado-timing-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sourcePath = path.join(root, "timing_top.sv");
  const xdcPath = path.join(root, "timing.xdc");
  const scriptPath = path.join(root, "verify-timing.tcl");
  const inputTimingReport = path.join(root, "input-max.rpt");
  const outputTimingReport = path.join(root, "output-max.rpt");
  const inputMinTimingReport = path.join(root, "input-min.rpt");
  const outputMinTimingReport = path.join(root, "output-min.rpt");
  const lowInputTimingReport = path.join(root, "input-low-max.rpt");
  const lowInputMinTimingReport = path.join(root, "input-low-min.rpt");
  const lowOutputTimingReport = path.join(root, "output-low-max.rpt");
  const lowOutputMinTimingReport = path.join(root, "output-low-min.rpt");
  await writeFile(sourcePath, [
    "module timing_top (",
    "  input logic clk_in,",
    "  input logic clk_out,",
    "  input logic data_i,",
    "  input logic clk_low,",
    "  input logic data_low,",
    "  output logic data_o,",
    "  output logic data_low_o",
    ");",
    "  logic captured_i;",
    "  logic captured_o;",
    "  logic captured_low;",
    "  always_ff @(posedge clk_in) captured_i <= data_i;",
    "  always_ff @(posedge clk_low) captured_low <= data_low;",
    "  always_ff @(posedge clk_out) captured_o <= captured_i;",
    "  assign data_o = captured_o;",
    "  assign data_low_o = captured_low;",
    "endmodule",
    "",
  ].join("\n"));
  const conversion = convertUcfToXdc(parseUcf([
    "NET \"clk_in\" TNM_NET = \"input_group\";",
    "TIMESPEC \"TS_in\" = PERIOD \"input_group\" 10 ns HIGH 50 %;",
    "NET \"data_i\" OFFSET = IN 8 ns BEFORE \"input_group\";",
    "NET \"clk_out\" TNM_NET = \"output_group\";",
    "TIMESPEC \"TS_out\" = PERIOD \"output_group\" 20 ns HIGH 50 %;",
    "NET \"data_o\" OFFSET = OUT 12 ns AFTER \"output_group\";",
    "NET \"clk_low\" TNM_NET = \"low_group\";",
    "TIMESPEC \"TS_low\" = PERIOD \"low_group\" 20 ns LOW 25 %;",
    "NET \"data_low\" OFFSET = IN 12 ns BEFORE \"low_group\";",
    "NET \"data_low_o\" OFFSET = OUT 12 ns AFTER \"low_group\";",
  ].join("\n"), "file:///constraints/timing.ucf"), {
    knownTopPorts: [
      scalarPort("clk_in", "input"),
      scalarPort("clk_out", "input"),
      scalarPort("data_i", "input"),
      scalarPort("clk_low", "input"),
      scalarPort("data_low", "input"),
      scalarPort("data_o", "output"),
      scalarPort("data_low_o", "output"),
    ],
    convertSimpleIoDelay: true,
  });
  assert.equal(conversion.report.status, "complete");
  assert.match(
    conversion.xdc,
    /create_clock -name "TS_in" -period "10" -waveform \[list 0 "5"\] \[get_ports "clk_in"\]/u,
  );
  assert.match(
    conversion.xdc,
    /set_input_delay -clock \[get_clocks "TS_in"\] -max "2" \[get_ports "data_i"\]/u,
  );
  assert.match(
    conversion.xdc,
    /set_output_delay -clock \[get_clocks "TS_out"\] -max "8" \[get_ports "data_o"\]/u,
  );
  assert.match(
    conversion.xdc,
    /create_clock -name "TS_low" -period "20" -waveform \[list "5" "20"\] \[get_ports "clk_low"\]/u,
  );
  assert.match(
    conversion.xdc,
    /set_input_delay -clock \[get_clocks "TS_low"\] -max -clock_fall "8" \[get_ports "data_low"\]/u,
  );
  assert.match(
    conversion.xdc,
    /set_output_delay -clock \[get_clocks "TS_low"\] -max -clock_fall "8" \[get_ports "data_low_o"\]/u,
  );
  assert.doesNotMatch(conversion.xdc, /\s-min\s/u);
  await writeFile(xdcPath, conversion.xdc);
  await writeFile(scriptPath, [
    `create_project -in_memory -part ${part}`,
    `read_verilog -sv {${sourcePath.replaceAll("\\", "/")}}`,
    `synth_design -top timing_top -part ${part}`,
    `read_xdc {${xdcPath.replaceAll("\\", "/")}}`,
    `puts "TIMING_IN_PERIOD=[get_property PERIOD [get_clocks TS_in]]"`,
    `puts "TIMING_OUT_PERIOD=[get_property PERIOD [get_clocks TS_out]]"`,
    `puts "TIMING_IN_WAVEFORM=[get_property WAVEFORM [get_clocks TS_in]]"`,
    `puts "TIMING_IN_SOURCE_PINS=[get_property SOURCE_PINS [get_clocks TS_in]]"`,
    `puts "TIMING_OUT_SOURCE_PINS=[get_property SOURCE_PINS [get_clocks TS_out]]"`,
    `puts "TIMING_LOW_WAVEFORM=[get_property WAVEFORM [get_clocks TS_low]]"`,
    `puts "TIMING_LOW_SOURCE_PINS=[get_property SOURCE_PINS [get_clocks TS_low]]"`,
    `set input_max [get_timing_paths -delay_type max -from [get_ports data_i] -max_paths 1]`,
    `set input_min [get_timing_paths -delay_type min -from [get_ports data_i] -max_paths 1]`,
    `set output_max [get_timing_paths -delay_type max -to [get_ports data_o] -max_paths 1]`,
    `set output_min [get_timing_paths -delay_type min -to [get_ports data_o] -max_paths 1]`,
    `set low_input_max [get_timing_paths -delay_type max -from [get_ports data_low] -max_paths 1]`,
    `set low_input_min [get_timing_paths -delay_type min -from [get_ports data_low] -max_paths 1]`,
    `set low_output_max [get_timing_paths -delay_type max -to [get_ports data_low_o] -max_paths 1]`,
    `set low_output_min [get_timing_paths -delay_type min -to [get_ports data_low_o] -max_paths 1]`,
    `report_timing -delay_type max -from [get_ports data_i] -max_paths 1 -file {${inputTimingReport.replaceAll("\\", "/")}}`,
    `report_timing -delay_type max -to [get_ports data_o] -max_paths 1 -file {${outputTimingReport.replaceAll("\\", "/")}}`,
    `report_timing -delay_type min -from [get_ports data_i] -max_paths 1 -file {${inputMinTimingReport.replaceAll("\\", "/")}}`,
    `report_timing -delay_type min -to [get_ports data_o] -max_paths 1 -file {${outputMinTimingReport.replaceAll("\\", "/")}}`,
    `report_timing -delay_type max -from [get_ports data_low] -max_paths 1 -file {${lowInputTimingReport.replaceAll("\\", "/")}}`,
    `report_timing -delay_type min -from [get_ports data_low] -max_paths 1 -file {${lowInputMinTimingReport.replaceAll("\\", "/")}}`,
    `report_timing -delay_type max -to [get_ports data_low_o] -max_paths 1 -file {${lowOutputTimingReport.replaceAll("\\", "/")}}`,
    `report_timing -delay_type min -to [get_ports data_low_o] -max_paths 1 -file {${lowOutputMinTimingReport.replaceAll("\\", "/")}}`,
    `puts "TIMING_IN_MAX_COUNT=[llength $input_max]"`,
    `puts "TIMING_IN_MAX_CLOCK=[get_property STARTPOINT_CLOCK $input_max]"`,
    `puts "TIMING_IN_MAX_END_CLOCK=[get_property ENDPOINT_CLOCK $input_max]"`,
    `puts "TIMING_IN_MAX_END_EDGE=[get_property ENDPOINT_CLOCK_EDGE $input_max]"`,
    `puts "TIMING_IN_MAX_INPUT_DELAY=[get_property INPUT_DELAY $input_max]"`,
    `puts "TIMING_IN_MAX_ARRIVAL=[get_property ARRIVAL_TIME $input_max]"`,
    `puts "TIMING_IN_MAX_REQUIRED=[get_property REQUIRED_TIME $input_max]"`,
    `puts "TIMING_IN_MAX_REQUIREMENT=[get_property REQUIREMENT $input_max]"`,
    `puts "TIMING_IN_MAX_START=[get_property STARTPOINT_PIN $input_max]"`,
    `puts "TIMING_IN_MAX_EDGE=[get_property STARTPOINT_CLOCK_EDGE $input_max]"`,
    `puts "TIMING_IN_MIN_COUNT=[llength $input_min]"`,
    `puts "TIMING_OUT_MAX_COUNT=[llength $output_max]"`,
    `puts "TIMING_OUT_MAX_CLOCK=[get_property STARTPOINT_CLOCK $output_max]"`,
    `puts "TIMING_OUT_MAX_END_CLOCK=[get_property ENDPOINT_CLOCK $output_max]"`,
    `puts "TIMING_OUT_MAX_END_EDGE=[get_property ENDPOINT_CLOCK_EDGE $output_max]"`,
    `puts "TIMING_OUT_MAX_OUTPUT_DELAY=[get_property OUTPUT_DELAY $output_max]"`,
    `puts "TIMING_OUT_MAX_ARRIVAL=[get_property ARRIVAL_TIME $output_max]"`,
    `puts "TIMING_OUT_MAX_REQUIRED=[get_property REQUIRED_TIME $output_max]"`,
    `puts "TIMING_OUT_MAX_REQUIREMENT=[get_property REQUIREMENT $output_max]"`,
    `puts "TIMING_OUT_MAX_END=[get_property ENDPOINT_PIN $output_max]"`,
    `puts "TIMING_OUT_MAX_EDGE=[get_property STARTPOINT_CLOCK_EDGE $output_max]"`,
    `puts "TIMING_OUT_MIN_COUNT=[llength $output_min]"`,
    `puts "TIMING_LOW_MAX_COUNT=[llength $low_input_max]"`,
    `puts "TIMING_LOW_MAX_CLOCK=[get_property STARTPOINT_CLOCK $low_input_max]"`,
    `puts "TIMING_LOW_MAX_END_CLOCK=[get_property ENDPOINT_CLOCK $low_input_max]"`,
    `puts "TIMING_LOW_IN_MAX_END_EDGE=[get_property ENDPOINT_CLOCK_EDGE $low_input_max]"`,
    `puts "TIMING_LOW_IN_MAX_INPUT_DELAY=[get_property INPUT_DELAY $low_input_max]"`,
    `puts "TIMING_LOW_IN_MAX_ARRIVAL=[get_property ARRIVAL_TIME $low_input_max]"`,
    `puts "TIMING_LOW_IN_MAX_REQUIRED=[get_property REQUIRED_TIME $low_input_max]"`,
    `puts "TIMING_LOW_MAX_START=[get_property STARTPOINT_PIN $low_input_max]"`,
    `puts "TIMING_LOW_IN_MAX_EDGE=[get_property STARTPOINT_CLOCK_EDGE $low_input_max]"`,
    `puts "TIMING_LOW_IN_MIN_COUNT=[llength $low_input_min]"`,
    `puts "TIMING_LOW_OUT_MAX_COUNT=[llength $low_output_max]"`,
    `puts "TIMING_LOW_OUT_MAX_CLOCK=[get_property STARTPOINT_CLOCK $low_output_max]"`,
    `puts "TIMING_LOW_OUT_MAX_END_CLOCK=[get_property ENDPOINT_CLOCK $low_output_max]"`,
    `puts "TIMING_LOW_OUT_MAX_END_EDGE=[get_property ENDPOINT_CLOCK_EDGE $low_output_max]"`,
    `puts "TIMING_LOW_OUT_MAX_OUTPUT_DELAY=[get_property OUTPUT_DELAY $low_output_max]"`,
    `puts "TIMING_LOW_OUT_MAX_ARRIVAL=[get_property ARRIVAL_TIME $low_output_max]"`,
    `puts "TIMING_LOW_OUT_MAX_REQUIRED=[get_property REQUIRED_TIME $low_output_max]"`,
    `puts "TIMING_LOW_OUT_MAX_START=[get_property STARTPOINT_PIN $low_output_max]"`,
    `puts "TIMING_LOW_OUT_MAX_END=[get_property ENDPOINT_PIN $low_output_max]"`,
    `puts "TIMING_LOW_OUT_MAX_EDGE=[get_property STARTPOINT_CLOCK_EDGE $low_output_max]"`,
    `puts "TIMING_LOW_OUT_MIN_COUNT=[llength $low_output_min]"`,
    `puts "TIMING_IN_MAX_PROPERTIES=[list_property $input_max]"`,
    "exit",
  ].join("\n"));

  const commandProcessor = process.env.ComSpec
    ?? "C:\\Windows\\System32\\cmd.exe";
  const vivadoVariable = "HDL_CONSTRAINTS_TIMING_VIVADO";
  const scriptVariable = "HDL_CONSTRAINTS_TIMING_SCRIPT";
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
  for (const expected of [
    "TIMING_IN_PERIOD=10.000",
    "TIMING_OUT_PERIOD=20.000",
    "TIMING_IN_WAVEFORM=0.000 5.000",
    "TIMING_IN_SOURCE_PINS=clk_in",
    "TIMING_OUT_SOURCE_PINS=clk_out",
    "TIMING_LOW_WAVEFORM=5.000 20.000",
    "TIMING_LOW_SOURCE_PINS=clk_low",
    "TIMING_IN_MAX_COUNT=1",
    "TIMING_IN_MAX_CLOCK=TS_in",
    "TIMING_IN_MAX_END_CLOCK=TS_in",
    "TIMING_IN_MAX_EDGE=0.000",
    "TIMING_IN_MAX_END_EDGE=10.000",
    "TIMING_IN_MAX_INPUT_DELAY=2.000",
    "TIMING_IN_MAX_ARRIVAL=2.697",
    "TIMING_IN_MAX_REQUIRED=10.593",
    "TIMING_IN_MAX_REQUIREMENT=10.000",
    "TIMING_IN_MAX_START=data_i",
    "TIMING_IN_MIN_COUNT=0",
    "TIMING_OUT_MAX_COUNT=1",
    "TIMING_OUT_MAX_CLOCK=TS_out",
    "TIMING_OUT_MAX_END_CLOCK=TS_out",
    "TIMING_OUT_MAX_EDGE=0.000",
    "TIMING_OUT_MAX_END_EDGE=20.000",
    "TIMING_OUT_MAX_OUTPUT_DELAY=8.000",
    "TIMING_OUT_MAX_ARRIVAL=6.445",
    "TIMING_OUT_MAX_REQUIRED=11.965",
    "TIMING_OUT_MAX_REQUIREMENT=20.000",
    "TIMING_OUT_MAX_END=data_o",
    "TIMING_LOW_MAX_COUNT=1",
    "TIMING_LOW_MAX_CLOCK=TS_low",
    "TIMING_LOW_MAX_END_CLOCK=TS_low",
    "TIMING_LOW_IN_MAX_EDGE=0.000",
    "TIMING_LOW_IN_MAX_END_EDGE=5.000",
    "TIMING_LOW_IN_MAX_INPUT_DELAY=8.000",
    "TIMING_LOW_IN_MAX_ARRIVAL=8.697",
    "TIMING_LOW_IN_MAX_REQUIRED=5.593",
    "TIMING_LOW_MAX_START=data_low",
    "TIMING_LOW_IN_MIN_COUNT=0",
    "TIMING_LOW_OUT_MAX_COUNT=1",
    "TIMING_LOW_OUT_MAX_CLOCK=TS_low",
    "TIMING_LOW_OUT_MAX_END_CLOCK=TS_low",
    "TIMING_LOW_OUT_MAX_EDGE=5.000",
    "TIMING_LOW_OUT_MAX_END_EDGE=20.000",
    "TIMING_LOW_OUT_MAX_OUTPUT_DELAY=8.000",
    "TIMING_LOW_OUT_MAX_ARRIVAL=11.445",
    "TIMING_LOW_OUT_MAX_REQUIRED=11.965",
    "TIMING_LOW_OUT_MAX_START=captured_low_reg/C",
    "TIMING_LOW_OUT_MAX_END=data_low_o",
    "TIMING_LOW_OUT_MIN_COUNT=1",
  ]) {
    assert.ok(output.includes(expected), `Missing ${expected}\n${output}`);
  }
  const propertyLine = output.split(/\r?\n/u).find((line) =>
    line.startsWith("TIMING_IN_MAX_PROPERTIES="));
  assert.ok(propertyLine, output);
  for (const property of [
    "ARRIVAL_TIME",
    "ENDPOINT_CLOCK_EDGE",
    "INPUT_DELAY",
    "OUTPUT_DELAY",
    "REQUIRED_TIME",
    "STARTPOINT_CLOCK_EDGE",
  ]) {
    assert.ok(
      propertyLine.includes(property),
      `Missing timing-path property ${property}: ${propertyLine}`,
    );
  }
  const inputReport = await readFile(inputTimingReport, "utf8");
  const outputReport = await readFile(outputTimingReport, "utf8");
  const inputMinReport = await readFile(inputMinTimingReport, "utf8");
  const outputMinReport = await readFile(outputMinTimingReport, "utf8");
  const lowInputReport = await readFile(lowInputTimingReport, "utf8");
  const lowInputMinReport = await readFile(lowInputMinTimingReport, "utf8");
  const lowOutputReport = await readFile(lowOutputTimingReport, "utf8");
  const lowOutputMinReport = await readFile(lowOutputMinTimingReport, "utf8");
  assert.match(
    inputReport,
    /Source:\s+data_i[\s\S]*clocked by TS_in\s+\{rise@0\.000ns fall@5\.000ns period=10\.000ns\}/u,
    inputReport,
  );
  assert.match(
    inputReport,
    /\(clock TS_in rise edge\)\s+0\.000\s+0\.000 r[\s\S]*input delay\s+2\.000\s+2\.000/u,
    inputReport,
  );
  assert.match(
    inputReport,
    /Requirement:\s+10\.000ns\s+\(TS_in rise@10\.000ns - TS_in rise@0\.000ns\)[\s\S]*required time\s+10\.593[\s\S]*arrival time\s+-2\.697/u,
    inputReport,
  );
  assert.match(inputReport, /Input Delay\s*:\s*2\.000ns/u, inputReport);
  assert.match(
    outputReport,
    /\(clock TS_out rise edge\)\s+0\.000[\s\S]*\(clock TS_out rise edge\)\s+20\.000[\s\S]*output delay\s+-8\.000\s+11\.965[\s\S]*required time\s+11\.965[\s\S]*arrival time\s+-6\.445/u,
    outputReport,
  );
  assert.match(outputReport, /Output Delay\s*:\s*8\.000ns/u, outputReport);
  assert.doesNotMatch(inputMinReport, /Input Delay\s*:\s*2\.000ns/u, inputMinReport);
  assert.match(inputMinReport, /No (?:timing )?paths found/u, inputMinReport);
  assert.doesNotMatch(outputMinReport, /Output Delay\s*:\s*8\.000ns/u, outputMinReport);
  assert.match(
    lowInputReport,
    /\(clock TS_low fall edge\)\s+0\.000\s+0\.000 f/u,
    lowInputReport,
  );
  assert.match(
    lowInputReport,
    /\(clock TS_low rise edge\)\s+5\.000/u,
    lowInputReport,
  );
  assert.match(lowInputReport, /Input Delay\s*:\s*8\.000ns/u, lowInputReport);
  assert.match(
    lowInputReport,
    /Requirement:\s+5\.000ns\s+\(TS_low rise@5\.000ns - TS_low fall@0\.000ns\)[\s\S]*required time\s+5\.593[\s\S]*arrival time\s+-8\.697/u,
    lowInputReport,
  );
  assert.doesNotMatch(lowInputMinReport, /Input Delay\s*:\s*8\.000ns/u, lowInputMinReport);
  assert.match(lowInputMinReport, /No (?:timing )?paths found/u, lowInputMinReport);
  assert.match(
    lowOutputReport,
    /\(clock TS_low rise edge\)\s+5\.000[\s\S]*\(clock TS_low fall edge\)\s+20\.000[\s\S]*output delay\s+-8\.000\s+11\.965[\s\S]*required time\s+11\.965[\s\S]*arrival time\s+-11\.445/u,
    lowOutputReport,
  );
  assert.match(lowOutputReport, /Output Delay\s*:\s*8\.000ns/u, lowOutputReport);
  assert.doesNotMatch(lowOutputMinReport, /Output Delay\s*:\s*8\.000ns/u, lowOutputMinReport);
});

test("real Vivado resolves literal SV and VHDL bus bits through canonical XDC names", {
  skip: process.platform !== "win32",
}, async (t) => {
  if (!await exists(vivado)) {
    t.skip(`Vivado is unavailable at ${vivado}`);
    return;
  }
  const root = await mkdtemp(path.join(tmpdir(), "constraints-vivado-bus-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = [
    "NET \"led<0>\" LOC = \"L14\";",
    "NET \"led[1]\" LOC = \"L15\";",
    "NET \"led\" LOC = \"L16\";",
    "NET \"led\" IOSTANDARD = LVCMOS18 | DRIVE = 8 | SLEW = FAST | PULLUP;",
    "NET \"led[0]\" IOSTANDARD = LVCMOS33;",
  ].join("\n");

  for (const language of ["sv", "vhdl"]) {
    const top = language === "sv" ? "top" : "vhdl_top";
    const sourcePath = path.join(root, language === "sv" ? "top.sv" : "top.vhd");
    const xdcPath = path.join(root, `${language}.xdc`);
    const scriptPath = path.join(root, `${language}.tcl`);
    await writeFile(
      sourcePath,
      language === "sv"
        ? [
          "module top (output logic [3:0] led);",
          "  assign led = 4'b0000;",
          "endmodule",
          "",
        ].join("\n")
        : [
          "library ieee;",
          "use ieee.std_logic_1164.all;",
          "entity vhdl_top is",
          "  port (led : out std_logic_vector(3 downto 0));",
          "end entity;",
          "architecture rtl of vhdl_top is begin",
          "  led <= (others => '0');",
          "end architecture;",
          "",
        ].join("\n"),
    );
    const conversion = convertUcfToXdc(
      parseUcf(source, `file:///constraints/${language}-bus.ucf`),
      {
        knownTopPorts: [
          vectorPort(
            "led",
            "output",
            3,
            0,
            language === "sv"
              ? "logic [3:0]"
              : "std_logic_vector(3 downto 0)",
          ),
        ],
        convertSimpleIoDelay: true,
      },
    );
    assert.equal(conversion.report.status, "partial");
    assert.match(
      conversion.xdc,
      /PACKAGE_PIN "L14" \[get_ports "led\\\[0\\\]"\]/u,
    );
    assert.match(
      conversion.xdc,
      /PACKAGE_PIN "L15" \[get_ports "led\\\[1\\\]"\]/u,
    );
    assert.match(
      conversion.xdc,
      /set_property -dict \{IOSTANDARD LVCMOS18 DRIVE 8 SLEW FAST PULLUP true\} \[get_ports \{led\}\]/u,
    );
    assert.doesNotMatch(conversion.xdc, /PACKAGE_PIN "L16"/u);
    assert.doesNotMatch(conversion.xdc, /IOSTANDARD "LVCMOS33"/u);
    assert.equal(
      conversion.report.items[4].conflicts[0].kind,
      "property-reuse",
    );
    await writeFile(xdcPath, conversion.xdc);
    await writeFile(scriptPath, [
      `create_project -in_memory -part ${part}`,
      language === "sv"
        ? `read_verilog -sv {${sourcePath.replaceAll("\\", "/")}}`
        : `read_vhdl {${sourcePath.replaceAll("\\", "/")}}`,
      `synth_design -top ${top} -part ${part} -mode out_of_context`,
      `read_xdc {${xdcPath.replaceAll("\\", "/")}}`,
      `puts "BUS_PORT_COUNT=[llength [get_ports {led}]]"`,
      `puts "BUS_BIT0_NAME=[get_ports {led[0]}]"`,
      `puts "BUS_ANGLE_COUNT=[llength [get_ports {led<0>}]]"`,
      `puts "BUS_BIT0_PIN=[get_property PACKAGE_PIN [get_ports {led[0]}]]"`,
      `puts "BUS_BIT1_PIN=[get_property PACKAGE_PIN [get_ports {led[1]}]]"`,
      `puts "BUS_BIT0_IO=[get_property IOSTANDARD [get_ports {led[0]}]]"`,
      `puts "BUS_BIT0_DRIVE=[get_property DRIVE [get_ports {led[0]}]]"`,
      `puts "BUS_BIT0_SLEW=[get_property SLEW [get_ports {led[0]}]]"`,
      `puts "BUS_BIT0_PULLUP=[get_property PULLUP [get_ports {led[0]}]]"`,
      "exit",
    ].join("\n"));

    const commandProcessor = process.env.ComSpec
      ?? "C:\\Windows\\System32\\cmd.exe";
    const vivadoVariable = `HDL_CONSTRAINTS_${language.toUpperCase()}_VIVADO`;
    const scriptVariable = `HDL_CONSTRAINTS_${language.toUpperCase()}_SCRIPT`;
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
    for (const expected of [
      "BUS_PORT_COUNT=4",
      "BUS_BIT0_NAME=led[0]",
      "BUS_ANGLE_COUNT=0",
      "BUS_BIT0_PIN=L14",
      "BUS_BIT1_PIN=L15",
      "BUS_BIT0_IO=LVCMOS18",
      "BUS_BIT0_DRIVE=8",
      "BUS_BIT0_SLEW=FAST",
      "BUS_BIT0_PULLUP=1",
    ]) {
      assert.ok(output.includes(expected), `Missing ${expected}\n${output}`);
    }
  }
});
