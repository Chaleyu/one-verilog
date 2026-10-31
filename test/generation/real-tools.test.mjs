import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

import {
  generateHdlTestbench,
  generateVhdlEntityTestbench,
  generateVeribleModuleTestbench,
  instantiateVeribleModule,
  renderInstantiationSignals,
  targetFromVeribleModule,
} from "../../dist/generation/index.js";
import { declarationsFromModules } from "../../dist/project/StaticProjectIndex.js";
import { parseVeribleCst } from "../../dist/project/VeribleCst.js";
import { parseVhdlDesignFile } from "../../dist/project/VhdlProjectModel.js";
import { parseVhdlSource } from "../../dist/project/VhdlSource.js";

const execFileAsync = promisify(execFile);
const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const verible = process.env.VERIBLE_SYNTAX ?? (
  process.platform === "win32"
    ? path.join(
      repositoryRoot,
      ".research",
      "tools",
      "verible",
      "verible-v0.0-4298-g085eef05-win64",
      "verible-verilog-syntax.exe",
    )
    : path.join(
      repositoryRoot,
      ".research",
      "tools",
      "verible-linux",
      "verible-v0.0-4298-g085eef05",
      "bin",
      "verible-verilog-syntax",
    )
);
const vhdlLs = process.env.VHDL_LS_EXECUTABLE ?? (
  process.platform === "win32"
    ? path.join(
      repositoryRoot,
      ".research",
      "tools",
      "vhdl-ls",
      "vhdl_ls-x86_64-pc-windows-msvc",
      "bin",
      "vhdl_ls.exe",
    )
    : path.join(
      repositoryRoot,
      ".research",
      "tools",
      "vhdl-ls",
      "vhdl_ls-x86_64-unknown-linux-gnu",
      "bin",
      "vhdl_ls",
    )
);
const vhdlLibraries = path.join(path.dirname(vhdlLs), "..", "vhdl_libraries");
const xvlogBat = process.env.XVLOG_EXECUTABLE
  ?? "D:\\Xilinx\\2026.1\\Vivado\\bin\\xvlog.bat";

let tempRoot;

before(async () => {
  await Promise.all([
    access(verible),
    access(vhdlLs),
    access(path.join(vhdlLibraries, "vhdl_ls.toml")),
    access(xvlogBat),
  ]);
  tempRoot = await mkdtemp(path.join(tmpdir(), "hdl-generation-tools-"));
});

after(async () => {
  if (tempRoot) await rm(tempRoot, { recursive: true, force: true });
});

function isMissingExecutableError(error) {
  return typeof error === "object"
    && error !== null
    && "code" in error
    && error.code === "ENOENT";
}

function assertBatchSafe(value, label) {
  if (/["%\r\n\0]/.test(value)) {
    throw new Error(
      `${label} cannot be passed through the safe batch launcher because it contains a quote, percent sign, or line break.`,
    );
  }
  return `"${value}"`;
}

async function runVivadoXvlog(args, cwd) {
  if (!/\.bat$/i.test(xvlogBat)) {
    return await execFileAsync(xvlogBat, args, {
      cwd,
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
      timeout: 30_000,
      windowsHide: true,
    });
  }
  const scriptVariable = "HDL_GENERATION_XVLOG_SCRIPT";
  const argumentVariables = args.map((_, index) =>
    `HDL_GENERATION_XVLOG_ARG_${String(index).padStart(3, "0")}`);
  const environment = {
    ...process.env,
    [scriptVariable]: assertBatchSafe(xvlogBat, "xvlog path"),
  };
  args.forEach((argument, index) => {
    environment[argumentVariables[index]] = assertBatchSafe(
      argument,
      `xvlog argument ${String(index)}`,
    );
  });
  const commandProcessor = process.env.ComSpec ?? "C:\\Windows\\System32\\cmd.exe";
  return await execFileAsync(commandProcessor, [
    "/d",
    "/v:off",
    "/s",
    "/c",
    `%${scriptVariable}%`,
    ...argumentVariables.map((name) => `%${name}%`),
  ], {
    cwd,
    encoding: "utf8",
    env: environment,
    maxBuffer: 32 * 1024 * 1024,
    timeout: 30_000,
    windowsHide: true,
  });
}

let icarusCapabilityPromise;

async function icarusCapability() {
  if (icarusCapabilityPromise) return await icarusCapabilityPromise;
  icarusCapabilityPromise = (async () => {
    const explicit = process.env.IVERILOG_EXECUTABLE;
    if (explicit) {
      const version = await execFileAsync(explicit, ["-V"], {
        cwd: tempRoot,
        encoding: "utf8",
        maxBuffer: 4 * 1024 * 1024,
        timeout: 10_000,
        windowsHide: true,
      });
      return { kind: "native", executable: explicit, version: version.stdout };
    }
    try {
      const version = await execFileAsync("iverilog", ["-V"], {
        cwd: tempRoot,
        encoding: "utf8",
        maxBuffer: 4 * 1024 * 1024,
        timeout: 10_000,
        windowsHide: true,
      });
      return { kind: "native", executable: "iverilog", version: version.stdout };
    } catch (nativeError) {
      if (!isMissingExecutableError(nativeError)) throw nativeError;
      if (process.platform !== "win32") {
        throw new Error(
          `iverilog is unavailable and WSL fallback requires Windows: ${nativeError.message}`,
        );
      }
      try {
        const version = await execFileAsync(
          "wsl.exe",
          ["-e", "iverilog", "-V"],
          {
            cwd: tempRoot,
            encoding: "utf8",
            maxBuffer: 4 * 1024 * 1024,
            timeout: 30_000,
            windowsHide: true,
          },
        );
        return { kind: "wsl", executable: "wsl.exe", version: version.stdout };
      } catch (wslError) {
        throw new Error(
          `Icarus is unavailable natively (${nativeError.message}) and through WSL (${wslError.message}).`,
        );
      }
    }
  })();
  return await icarusCapabilityPromise;
}

async function runIcarus(sourceFiles, top, cwd) {
  const capability = await icarusCapability();
  const outputPath = path.join(cwd, "simulation.out");
  if (capability.kind === "native") {
    return await execFileAsync(capability.executable, [
      "-g2012",
      "-s",
      top,
      "-o",
      outputPath,
      ...sourceFiles,
    ], {
      cwd,
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
      timeout: 30_000,
      windowsHide: true,
    });
  }
  const wslCwd = (await execFileAsync("wsl.exe", [
    "-e",
    "wslpath",
    "-u",
    cwd,
  ], {
    encoding: "utf8",
    timeout: 30_000,
    windowsHide: true,
  })).stdout.trim();
  const wslSources = [];
  for (const sourceFile of sourceFiles) {
    const converted = await execFileAsync("wsl.exe", [
      "-e",
      "wslpath",
      "-u",
      sourceFile,
    ], {
      encoding: "utf8",
      timeout: 30_000,
      windowsHide: true,
    });
    wslSources.push(converted.stdout.trim());
  }
  const wslOutput = path.posix.join(wslCwd, "simulation.out");
  return await execFileAsync("wsl.exe", [
    "-e",
    "iverilog",
    "-g2012",
    "-s",
    top,
    "-o",
    wslOutput,
    ...wslSources,
  ], {
    cwd,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    timeout: 30_000,
    windowsHide: true,
  });
}

async function parseRealVeribleModule(source, filePath, moduleName) {
  await writeFile(filePath, source);
  const cli = await execFileAsync(
    verible,
    ["--export_json", "--printtree", filePath],
    {
      cwd: tempRoot,
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
      windowsHide: true,
    },
  );
  assert.equal(cli.stderr, "");
  const parsed = parseVeribleCst(cli.stdout, source, filePath);
  const module = parsed.modules.find((candidate) =>
    candidate.name === moduleName);
  assert.ok(module, `No Verible module parsed from ${filePath}.`);
  return module;
}

async function assertRealVeribleParses(filePath) {
  const cli = await execFileAsync(
    verible,
    ["--lang=sv", "--export_json", "--printtree", filePath],
    {
      cwd: tempRoot,
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
      windowsHide: true,
    },
  );
  assert.equal(cli.stderr, "");
  const exported = JSON.parse(cli.stdout);
  assert.equal(exported[filePath].tree.tag, "kDescriptionList");
}

test("real Verible CST generation produces syntactically valid SystemVerilog", async () => {
  const fixturePath = path.join(
    repositoryRoot,
    "test",
    "fixtures",
    "project",
    "verible-cst-features.sv",
  );
  const [source, cli] = await Promise.all([
    readFile(fixturePath, "utf8"),
    execFileAsync(
      verible,
      ["--export_json", "--printtree", fixturePath],
      {
        cwd: repositoryRoot,
        encoding: "utf8",
        maxBuffer: 32 * 1024 * 1024,
        windowsHide: true,
      },
    ),
  ]);
  assert.equal(cli.stderr, "");
  const parsed = parseVeribleCst(cli.stdout, source, fixturePath);
  const module = parsed.modules.find((candidate) => candidate.name === "leaf");
  assert.ok(module);
  const declaration = declarationsFromModules(
    [module],
    fixturePath,
    "systemverilog",
  )[0];
  const generated = generateHdlTestbench(declaration, {
    parameterOverrides: { WIDTH: "16" },
  });
  assert.equal(generated.ok, true, JSON.stringify(generated.diagnostics));

  const generatedPath = path.join(tempRoot, "leaf_tb.sv");
  await writeFile(generatedPath, generated.content);
  const check = await execFileAsync(
    verible,
    ["--lang=sv", "--export_json", "--printtree", generatedPath],
    {
      cwd: tempRoot,
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
      windowsHide: true,
    },
  );
  assert.equal(check.stderr, "");
  const exported = JSON.parse(check.stdout);
  assert.equal(exported[generatedPath].tree.tag, "kDescriptionList");
  assert.match(check.stdout, /leaf_tb/);

  const arraySource = [
    "module array_leaf (",
    "  input  logic [7:0] data_i [2],",
    "  output logic [7:0] data_o [2],",
    "  input  logic clk",
    ");",
    "endmodule",
    "",
  ].join("\n");
  const arraySourcePath = path.join(tempRoot, "array_leaf.sv");
  await writeFile(arraySourcePath, arraySource);
  const arrayCli = await execFileAsync(
    verible,
    ["--export_json", "--printtree", arraySourcePath],
    {
      cwd: tempRoot,
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
      windowsHide: true,
    },
  );
  const arrayParsed = parseVeribleCst(
    arrayCli.stdout,
    arraySource,
    arraySourcePath,
  );
  const arrayDeclaration = declarationsFromModules(
    arrayParsed.modules,
    arraySourcePath,
    "systemverilog",
  )[0];
  const arrayTestbench = generateHdlTestbench(arrayDeclaration);
  assert.equal(arrayTestbench.ok, true, JSON.stringify(arrayTestbench.diagnostics));
  assert.match(arrayTestbench.content, /data_i\[2\];/);
  const arrayTestbenchPath = path.join(tempRoot, "array_leaf_tb.sv");
  await writeFile(arrayTestbenchPath, arrayTestbench.content);
  const arrayCheck = await execFileAsync(
    verible,
    ["--lang=sv", "--export_json", "--printtree", arrayTestbenchPath],
    {
      cwd: tempRoot,
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
      windowsHide: true,
    },
  );
  assert.equal(arrayCheck.stderr, "");

  const escapedTestbench = generateVeribleModuleTestbench({
    name: "\\child-core",
    parameters: [{
      name: "\\WIDTH-LIMIT",
      kind: "parameter",
      typeText: "int",
      packedDimensions: [],
      unpackedDimensions: [],
      defaultValue: { text: "8" },
    }],
    ports: [
      {
        name: "\\clk-input",
        direction: "input",
        typeText: "logic",
        packedDimensions: [],
        unpackedDimensions: [],
      },
      {
        name: "\\data-bus",
        direction: "input",
        typeText: "logic [\\WIDTH-LIMIT - 1:0]",
        packedDimensions: [],
        unpackedDimensions: [],
      },
      {
        name: "\\out-bus",
        direction: "output",
        typeText: "logic [\\WIDTH-LIMIT - 1:0]",
        packedDimensions: [],
        unpackedDimensions: [],
      },
    ],
    unresolved: [],
  }, "systemverilog");
  assert.equal(
    escapedTestbench.ok,
    true,
    JSON.stringify(escapedTestbench.diagnostics),
  );
  assert.match(escapedTestbench.content, /\\child-core_tb /);
  assert.match(escapedTestbench.content, /\\data-bus /);
  assert.doesNotMatch(escapedTestbench.content, /#\(/);
  const escapedTestbenchPath = path.join(tempRoot, "escaped_tb.sv");
  await writeFile(escapedTestbenchPath, escapedTestbench.content);
  const escapedCheck = await execFileAsync(
    verible,
    ["--lang=sv", "--export_json", "--printtree", escapedTestbenchPath],
    {
      cwd: tempRoot,
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
      windowsHide: true,
    },
  );
  assert.equal(escapedCheck.stderr, "");
});

test("real ANSI SystemVerilog CST companion signals compile with Verible, xvlog, and Icarus", async () => {
  const root = path.join(tempRoot, "signal-wrapper");
  await mkdir(root, { recursive: true });
  const dutSource = [
    "module signal_dut #(",
    "  parameter int WIDTH = 8",
    ") (",
    "  input logic [WIDTH-1:0] data_i [2],",
    "  output logic [WIDTH-1:0] data_o [2]",
    ");",
    "endmodule",
    "",
  ].join("\n");
  const dutPath = path.join(root, "signal_dut.sv");
  const module = await parseRealVeribleModule(
    dutSource,
    dutPath,
    "signal_dut",
  );
  const target = targetFromVeribleModule(module, "systemverilog");
  const signals = renderInstantiationSignals(target);
  assert.equal(signals.ok, true, JSON.stringify(signals.diagnostics));
  assert.deepEqual(signals.content.lines, [
    "  logic [WIDTH-1:0] data_i[2];",
    "  logic [WIDTH-1:0] data_o[2];",
  ]);
  const instantiation = instantiateVeribleModule(module, "systemverilog", {
    parameterOverrides: { WIDTH: "WIDTH" },
  });
  assert.equal(instantiation.ok, true, JSON.stringify(instantiation.diagnostics));
  const wrapperSource = [
    "module signal_wrapper;",
    "  parameter int WIDTH = 8;",
    ...signals.content.lines,
    "",
    ...instantiation.content.trimEnd().split("\n").map((line) => `  ${line}`),
    "endmodule",
    "",
  ].join("\n");
  const wrapperPath = path.join(root, "signal wrapper & output.sv");
  await writeFile(wrapperPath, wrapperSource);

  await assertRealVeribleParses(wrapperPath);
  const compilerRoot = path.join(root, "compiler paths & args");
  await mkdir(compilerRoot);
  const vivado = await runVivadoXvlog(
    ["--sv", "--nolog", dutPath, wrapperPath],
    compilerRoot,
  );
  assert.match(vivado.stdout, /signal_dut|signal_wrapper/);
  const icarus = await runIcarus(
    [dutPath, wrapperPath],
    "signal_wrapper",
    compilerRoot,
  );
  assert.equal(icarus.stderr, "");
});

test("real legacy Verilog keeps explicit companion storage and parameter expressions", async () => {
  const root = path.join(tempRoot, "legacy-signal-wrapper");
  await mkdir(root, { recursive: true });
  const dutSource = [
    "module legacy_signal_dut #(",
    "  parameter WIDTH = 4",
    ") (",
    "  input [WIDTH - 1:0] data_i,",
    "  output [WIDTH - 1:0] data_o",
    ");",
    "endmodule",
    "",
  ].join("\n");
  const dutPath = path.join(root, "legacy_signal_dut.v");
  const module = await parseRealVeribleModule(
    dutSource,
    dutPath,
    "legacy_signal_dut",
  );
  const target = targetFromVeribleModule(module, "verilog");
  const signals = renderInstantiationSignals(target, {
    verilogStorage: { data_i: "wire", data_o: "wire" },
  });
  assert.equal(signals.ok, true, JSON.stringify(signals.diagnostics));
  assert.deepEqual(signals.content.lines, [
    "  wire [WIDTH - 1:0] data_i;",
    "  wire [WIDTH - 1:0] data_o;",
  ]);
  const instantiation = instantiateVeribleModule(module, "verilog", {
    parameterOverrides: { WIDTH: "WIDTH" },
  });
  assert.equal(instantiation.ok, true, JSON.stringify(instantiation.diagnostics));
  const wrapperSource = [
    "module legacy_signal_wrapper;",
    "  parameter WIDTH = 4;",
    ...signals.content.lines,
    "",
    ...instantiation.content.trimEnd().split("\n").map((line) => `  ${line}`),
    "endmodule",
    "",
  ].join("\n");
  const wrapperPath = path.join(root, "legacy wrapper & output.sv");
  await writeFile(wrapperPath, wrapperSource);

  await assertRealVeribleParses(wrapperPath);
  const compilerRoot = path.join(root, "legacy compiler paths & args");
  await mkdir(compilerRoot);
  const vivado = await runVivadoXvlog(
    ["--sv", "--nolog", dutPath, wrapperPath],
    compilerRoot,
  );
  assert.match(vivado.stdout, /legacy_signal_dut|legacy_signal_wrapper/);
  const icarus = await runIcarus(
    [dutPath, wrapperPath],
    "legacy_signal_wrapper",
    compilerRoot,
  );
  assert.equal(icarus.stderr, "");
});

test("real simple non-ANSI CST supports named instantiation but not companion signals", async () => {
  const root = path.join(tempRoot, "simple-non-ansi");
  await mkdir(root, { recursive: true });
  const dutSource = [
    "module foo(a, b);",
    "  input a;",
    "  output b;",
    "endmodule",
    "",
  ].join("\n");
  const dutPath = path.join(root, "foo.v");
  const module = await parseRealVeribleModule(dutSource, dutPath, "foo");

  assert.deepEqual(module.ports.map((port) => port.name), ["a", "b"]);
  assert.equal(
    module.unresolved.filter((item) =>
      item.code === "non-ansi-header-port").length,
    2,
  );
  assert.equal(
    module.unresolved.some((item) =>
      item.code === "non-ansi-port-list-unresolved"),
    false,
  );

  const instantiation = instantiateVeribleModule(module, "verilog");
  assert.equal(instantiation.ok, true, JSON.stringify(instantiation.diagnostics));
  assert.equal(
    instantiation.content,
    [
      "foo u_foo(",
      "  .a(a),",
      "  .b(b)",
      ");",
      "",
    ].join("\n"),
  );

  const signals = renderInstantiationSignals(
    targetFromVeribleModule(module, "verilog"),
  );
  assert.equal(signals.ok, false);
  assert.equal("content" in signals, false);
  assert.ok(signals.diagnostics.some((diagnostic) =>
    diagnostic.code === "incomplete-interface"
    && /direction/i.test(diagnostic.message)));
  assert.ok(signals.diagnostics.some((diagnostic) =>
    diagnostic.code === "incomplete-interface"
    && /type/i.test(diagnostic.message)));

  const wrapperSource = [
    "module non_ansi_wrapper;",
    "  wire a;",
    "  wire b;",
    "",
    ...instantiation.content.trimEnd().split("\n").map((line) => `  ${line}`),
    "endmodule",
    "",
  ].join("\n");
  const wrapperPath = path.join(root, "non ansi wrapper & output.sv");
  await writeFile(wrapperPath, wrapperSource);
  await assertRealVeribleParses(wrapperPath);

  const compilerRoot = path.join(root, "non ansi compiler paths & args");
  await mkdir(compilerRoot);
  const vivado = await runVivadoXvlog(
    ["--sv", "--nolog", dutPath, wrapperPath],
    compilerRoot,
  );
  assert.match(vivado.stdout, /foo|non_ansi_wrapper/);
  const icarus = await runIcarus(
    [dutPath, wrapperPath],
    "non_ansi_wrapper",
    compilerRoot,
  );
  assert.equal(icarus.stderr, "");
});

test("real unresolved non-ANSI expressions and macro headers fail without partial output", async () => {
  const root = path.join(tempRoot, "complex-non-ansi");
  await mkdir(root, { recursive: true });
  const expressionSource = [
    "module expr(.a(bus[0]), b);",
    "  output a;",
    "  input [7:0] bus;",
    "  assign a = bus[0];",
    "endmodule",
    "",
  ].join("\n");
  const expressionModule = await parseRealVeribleModule(
    expressionSource,
    path.join(root, "expression.sv"),
    "expr",
  );
  assert.deepEqual(expressionModule.ports.map((port) => port.name), ["b"]);
  assert.ok(expressionModule.unresolved.some((item) =>
    item.code === "non-ansi-port-list-unresolved"));
  const expressionInstantiation = instantiateVeribleModule(
    expressionModule,
    "systemverilog",
  );
  assert.equal(expressionInstantiation.ok, false);
  assert.equal("content" in expressionInstantiation, false);
  assert.ok(expressionInstantiation.diagnostics.some((item) =>
    item.code === "incomplete-interface"
    && /port-list/i.test(item.message)));

  const macroSource = [
    "`define PORTS",
    "module macro_if(`PORTS);",
    "endmodule",
    "",
  ].join("\n");
  const macroModule = await parseRealVeribleModule(
    macroSource,
    path.join(root, "macro-if.sv"),
    "macro_if",
  );
  assert.ok(macroModule.unresolved.some((item) =>
    item.code === "macro-call"));
  const macroInstantiation = instantiateVeribleModule(
    macroModule,
    "systemverilog",
  );
  assert.equal(macroInstantiation.ok, false);
  assert.equal("content" in macroInstantiation, false);
  assert.ok(macroInstantiation.diagnostics.some((item) =>
    item.code === "incomplete-interface"
    && /macro/i.test(item.message)));
});

test("real VHDL-LS analyzes the generated VHDL testbench without errors", async () => {
  const root = path.join(tempRoot, "vhdl");
  await import("node:fs/promises").then(({ mkdir }) => mkdir(root));
  const source = [
    "library ieee;",
    "use ieee.std_logic_1164.all;",
    "use ieee.numeric_std.all;",
    "",
    "entity \\CPU Core\\ is",
    "  generic (",
    "    \\WIDTH LIMIT\\ : positive := 8",
    "  );",
    "  port (",
    "    clk : in std_logic;",
    "    \\data bus\\ : in std_logic_vector(\\WIDTH LIMIT\\ - 1 downto 0);",
    "    data_o : out std_logic_vector(\\WIDTH LIMIT\\ - 1 downto 0);",
    "    debug : buffer std_logic",
    "  );",
    "end entity \\CPU Core\\;",
    "",
    "architecture rtl of \\CPU Core\\ is",
    "begin",
    "end architecture rtl;",
    "",
  ].join("\n");
  const sourcePath = path.join(root, "child.vhd");
  const testbenchPath = path.join(root, "child_tb.vhd");
  await writeFile(sourcePath, source);
  const model = parseVhdlSource(source, sourcePath);
  const entity = model.entities.find((candidate) =>
    candidate.name === "\\CPU Core\\");
  assert.ok(entity);
  const directGenerated = generateVhdlEntityTestbench(entity, {
    parameterOverrides: { "\\WIDTH LIMIT\\": "16" },
  });
  assert.equal(directGenerated.ok, true, JSON.stringify(directGenerated.diagnostics));
  const projectEntity = parseVhdlDesignFile(source, sourcePath).declarations.find(
    (candidate) => candidate.kind === "entity" && candidate.name === "\\CPU Core\\",
  );
  assert.ok(projectEntity);
  const generated = generateHdlTestbench(projectEntity, {
    parameterOverrides: { "\\WIDTH LIMIT\\": "16" },
  });
  assert.equal(generated.ok, true, JSON.stringify(generated.diagnostics));
  await writeFile(testbenchPath, generated.content);
  await writeFile(
    path.join(root, "vhdl_ls.toml"),
    '[libraries]\ndefaultlib.files = ["child.vhd", "child_tb.vhd"]\n',
  );

  const server = new LspClient(vhdlLs, ["--libraries", vhdlLibraries], root);
  try {
    const rootUri = pathToFileURL(root).href;
    const initialize = await server.request("initialize", {
      processId: process.pid,
      rootUri,
      capabilities: {
        workspace: { workspaceFolders: true },
        textDocument: { publishDiagnostics: { versionSupport: true } },
      },
      workspaceFolders: [{ uri: rootUri, name: "generation" }],
    });
    assert.ok(initialize.capabilities, "VHDL-LS returned no capabilities");
    server.notify("initialized", {});
    await server.waitForLog(/Loaded workspace root configuration file/);
    const testbenchUri = pathToFileURL(testbenchPath).href;
    server.notify("textDocument/didOpen", {
      textDocument: {
        uri: testbenchUri,
        languageId: "vhdl",
        version: 1,
        text: generated.content,
      },
    });
    const symbols = await server.request("textDocument/documentSymbol", {
      textDocument: { uri: testbenchUri },
    });
    assert.ok(Array.isArray(symbols) && symbols.length > 0,
      "VHDL-LS returned no symbols for the generated testbench");
    assert.match(JSON.stringify(symbols), /CPU Core_tb/);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const diagnostics = server.diagnosticsFor(testbenchUri);
    const errors = diagnostics.filter((diagnostic) => diagnostic.severity === 1);
    assert.deepEqual(errors, [], JSON.stringify(diagnostics));
    await server.request("shutdown", null);
    server.notify("exit", null);
    await server.exited();
  } finally {
    await server.dispose();
  }
});

class LspClient {
  #child;
  #buffer = Buffer.alloc(0);
  #nextId = 1;
  #pending = new Map();
  #messages = [];
  #messageWaiters = [];
  #stderr = "";
  #exitPromise;

  constructor(command, args, cwd) {
    this.#child = spawn(command, args, {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.#child.stdout.on("data", (chunk) => this.#onData(chunk));
    this.#child.stderr.on("data", (chunk) => {
      this.#stderr += chunk.toString("utf8");
    });
    this.#exitPromise = new Promise((resolve, reject) => {
      this.#child.once("error", reject);
      this.#child.once("exit", (code, signal) => {
        for (const pending of this.#pending.values()) {
          pending.reject(new Error(
            `VHDL-LS exited before response (code ${String(code)}, signal ${String(signal)}). ${this.#stderr}`,
          ));
        }
        this.#pending.clear();
        resolve();
      });
    });
  }

  request(method, params) {
    const id = this.#nextId++;
    const result = new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
    });
    this.#send({ jsonrpc: "2.0", id, method, params });
    return withTimeout(
      result,
      15_000,
      `Timed out waiting for VHDL-LS ${method}. ${this.#stderr}`,
    );
  }

  notify(method, params) {
    this.#send({ jsonrpc: "2.0", method, params });
  }

  async waitForLog(pattern) {
    const existing = this.#messages.find((message) =>
      message.method === "window/logMessage"
      && pattern.test(message.params?.message ?? ""));
    if (existing) return;
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(
          `Timed out waiting for a VHDL-LS log matching ${String(pattern)}. ${this.#stderr}`,
        ));
      }, 15_000);
      this.#messageWaiters.push({
        predicate: (message) =>
          message.method === "window/logMessage"
          && pattern.test(message.params?.message ?? ""),
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
      });
    });
  }

  diagnosticsFor(uri) {
    return this.#messages
      .filter((message) =>
        message.method === "textDocument/publishDiagnostics"
        && message.params?.uri === uri)
      .flatMap((message) => message.params.diagnostics);
  }

  async exited() {
    await withTimeout(
      this.#exitPromise,
      5_000,
      "VHDL-LS did not exit after shutdown.",
    );
  }

  async dispose() {
    if (this.#child.exitCode !== null) return;
    this.#child.kill();
    await withTimeout(
      this.#exitPromise,
      2_000,
      "VHDL-LS did not terminate.",
    ).catch(() => {});
  }

  #onData(chunk) {
    this.#buffer = Buffer.concat([this.#buffer, chunk]);
    while (true) {
      const separator = this.#buffer.indexOf("\r\n\r\n");
      if (separator < 0) return;
      const header = this.#buffer.subarray(0, separator).toString("ascii");
      const match = /^Content-Length:\s*(\d+)$/im.exec(header);
      if (!match) throw new Error(`Invalid VHDL-LS frame header: ${header}`);
      const length = Number(match[1]);
      const bodyStart = separator + 4;
      if (this.#buffer.length < bodyStart + length) return;
      const body = this.#buffer
        .subarray(bodyStart, bodyStart + length)
        .toString("utf8");
      this.#buffer = this.#buffer.subarray(bodyStart + length);
      this.#onMessage(JSON.parse(body));
    }
  }

  #onMessage(message) {
    if (message.id !== undefined && message.method) {
      if (message.method === "workspace/configuration") {
        this.#send({
          jsonrpc: "2.0",
          id: message.id,
          result: (message.params?.items ?? []).map(() => null),
        });
      } else {
        this.#send({ jsonrpc: "2.0", id: message.id, result: null });
      }
      return;
    }
    if (message.id !== undefined) {
      const pending = this.#pending.get(message.id);
      if (!pending) return;
      this.#pending.delete(message.id);
      if (message.error) pending.reject(new Error(JSON.stringify(message.error)));
      else pending.resolve(message.result);
      return;
    }
    this.#messages.push(message);
    const remaining = [];
    for (const waiter of this.#messageWaiters) {
      if (waiter.predicate(message)) waiter.resolve(message);
      else remaining.push(waiter);
    }
    this.#messageWaiters = remaining;
  }

  #send(message) {
    const body = Buffer.from(JSON.stringify(message), "utf8");
    this.#child.stdin.write(
      `Content-Length: ${String(body.length)}\r\n\r\n`,
      "ascii",
    );
    this.#child.stdin.write(body);
  }
}

function withTimeout(promise, milliseconds, message) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), milliseconds);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}
