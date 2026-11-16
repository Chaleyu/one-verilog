import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  access,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { parseVeribleCst } from "../../dist/project/VeribleCst.js";

const execFileAsync = promisify(execFile);
const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const fixturePath = path.join(
  repositoryRoot,
  "test",
  "fixtures",
  "project",
  "verible-cst-features.sv",
);
const defaultVeribleSyntax = process.platform === "win32"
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
  );
const veribleSyntax = process.env.VERIBLE_SYNTAX || defaultVeribleSyntax;

let source;
let rawCliOutput;
let parseResult;

function moduleNamed(name) {
  const module = parseResult.modules.find((candidate) => candidate.name === name);
  assert.ok(module, `expected module ${name}`);
  return module;
}

before(async () => {
  await access(veribleSyntax);
  const [cliResult, fixtureSource] = await Promise.all([
    execFileAsync(
      veribleSyntax,
      ["--export_json", "--printtree", fixturePath],
      {
        cwd: repositoryRoot,
        maxBuffer: 32 * 1024 * 1024,
        windowsHide: true,
      },
    ),
    readFile(fixturePath, "utf8"),
  ]);

  source = fixtureSource;
  rawCliOutput = cliResult.stdout;
  assert.equal(cliResult.stderr, "");
  assert.ok(rawCliOutput.trim().length > 0, "Verible returned empty CST JSON");
  parseResult = parseVeribleCst(rawCliOutput, source, fixturePath);
});

test("uses a non-empty CST export produced by the real Verible CLI", () => {
  assert.ok(rawCliOutput.length > 10_000);
  const exported = JSON.parse(rawCliOutput);
  assert.deepEqual(Object.keys(exported), [fixturePath]);
  assert.equal(exported[fixturePath].tree.tag, "kDescriptionList");
  assert.ok(exported[fixturePath].tree.children.length > 0);
  assert.deepEqual(
    parseResult.modules.map((module) => module.name),
    ["leaf", "mid", "top"],
  );
  assert.deepEqual(
    parseVeribleCst(exported, source, fixturePath).modules.map(
      (module) => module.name,
    ),
    ["leaf", "mid", "top"],
  );
});

test("parses SystemVerilog interfaces separately from module declarations", async () => {
  const interfaceFixture = path.join(
    repositoryRoot,
    "test",
    "fixtures",
    "project",
    "verible-interface-features.sv",
  );
  const [cliResult, interfaceSource] = await Promise.all([
    execFileAsync(
      veribleSyntax,
      ["--export_json", "--printtree", interfaceFixture],
      { cwd: repositoryRoot, maxBuffer: 32 * 1024 * 1024, windowsHide: true },
    ),
    readFile(interfaceFixture, "utf8"),
  ]);
  const parsed = parseVeribleCst(cliResult.stdout, interfaceSource, interfaceFixture);
  assert.deepEqual(parsed.interfaces.map((item) => item.name), ["bus_if"]);
  assert.equal(parsed.interfaces[0].kind, "interface");
  assert.deepEqual(parsed.modules.map((item) => item.name), ["interface_user"]);
  assert.equal(parsed.modules[0].kind, "module");
  assert.ok(parsed.interfaces[0].ports.some((port) => port.name === "clk"));
});

test("extracts header parameters and ordered named and inherited ports", () => {
  const leaf = moduleNamed("leaf");
  assert.deepEqual(
    leaf.parameters.map((parameter) => ({
      name: parameter.name,
      kind: parameter.kind,
      typeText: parameter.typeText,
      defaultValue: parameter.defaultValue?.text,
    })),
    [
      {
        name: "WIDTH",
        kind: "parameter",
        typeText: "int",
        defaultValue: "8",
      },
      {
        name: "WIDTH_COPY",
        kind: "parameter",
        typeText: "int",
        defaultValue: "WIDTH",
      },
      {
        name: "RESET_VALUE",
        kind: "parameter",
        typeText: "integer",
        defaultValue: "0",
      },
    ],
  );
  assert.deepEqual(
    leaf.ports.map((port) => [port.name, port.direction]),
    [
      ["clk", "input"],
      ["data_i", "input"],
      ["data_o", "output"],
      ["pad", "inout"],
    ],
  );

  const dataInput = leaf.ports.find((port) => port.name === "data_i");
  assert.ok(dataInput);
  assert.equal(dataInput.typeText, "logic [WIDTH-1:0]");
  assert.deepEqual(
    dataInput.packedDimensions.map((dimension) => dimension.text),
    ["[WIDTH-1:0]"],
  );
  assert.deepEqual(
    dataInput.packedDimensions[0].expressions.map(
      (expression) => expression.text,
    ),
    ["WIDTH-1", "0"],
  );

  const top = moduleNamed("top");
  assert.deepEqual(
    top.ports.map((port) => port.name),
    ["clk", "a", "b", "y"],
  );
  const inherited = top.ports.find((port) => port.name === "b");
  assert.ok(inherited);
  assert.equal(inherited.inherited, true);
  assert.equal(inherited.direction, "input");
  assert.equal(inherited.typeText, "logic [3:0]");
});

test("extracts explicit instance types, names, parameter overrides, and ports", () => {
  const mid = moduleNamed("mid");
  assert.deepEqual(
    mid.instances.map((instance) => ({
      typeName: instance.typeName,
      typeText: instance.typeText,
      name: instance.name,
      origin: instance.origin,
    })),
    [
      {
        typeName: "leaf",
        typeText: "leaf",
        name: "u_named_params",
        origin: "explicit",
      },
      {
        typeName: "leaf",
        typeText: "leaf",
        name: "u_positional_params",
        origin: "explicit",
      },
      {
        typeName: "leaf",
        typeText: "leaf",
        name: "u_generated",
        origin: "generate",
      },
    ],
  );

  const named = mid.instances[0];
  assert.deepEqual(
    named.parameterBindings.map((binding) => ({
      kind: binding.kind,
      name: binding.name,
      expression: binding.expression.text,
    })),
    [
      { kind: "named", name: "WIDTH", expression: "WIDTH + 1" },
      { kind: "named", name: "RESET_VALUE", expression: "2" },
    ],
  );
  assert.deepEqual(
    named.connections.map((connection) => ({
      kind: connection.kind,
      name: connection.portName,
      expression: connection.expression.text,
    })),
    [
      { kind: "named", name: "clk", expression: "clk" },
      { kind: "named", name: "data_i", expression: "data_i" },
      { kind: "named", name: "data_o", expression: "data_o" },
      { kind: "named", name: "pad", expression: "" },
    ],
  );

  const positional = mid.instances[1];
  assert.deepEqual(
    positional.parameterBindings.map((binding) => [
      binding.kind,
      binding.expression.text,
    ]),
    [["positional", "9"]],
  );
  assert.deepEqual(
    positional.connections.map((connection) => [
      connection.kind,
      connection.expression.text,
    ]),
    [
      ["positional", "clk"],
      ["positional", "data_i"],
      ["positional", "data_o"],
    ],
  );

  const top = moduleNamed("top");
  assert.equal(top.instances[0].typeName, "mid");
  assert.equal(top.instances[0].name, "u_mid");
});

test("marks generate and macro-derived structure as unresolved", () => {
  const mid = moduleNamed("mid");
  const generated = mid.instances.find(
    (instance) => instance.name === "u_generated",
  );
  assert.ok(generated);
  assert.equal(generated.elaboration, "conditional");
  assert.equal(generated.origin, "generate");
  assert.ok(
    generated.unresolved.some(
      (item) => item.code === "conditional-generate",
    ),
  );

  const unresolvedCodes = new Set(
    parseResult.unresolved.map((item) => item.code),
  );
  assert.ok(unresolvedCodes.has("generate"));
  assert.ok(unresolvedCodes.has("macro-definition"));
  assert.ok(unresolvedCodes.has("macro-call"));
  assert.equal(
    mid.instances.some((instance) => instance.name === "u_macro"),
    false,
  );
});

test("maps Verible UTF-8 byte offsets to JavaScript UTF-16 locations", () => {
  const leaf = moduleNamed("leaf");
  assert.equal(
    source.slice(leaf.nameSpan.start.offset, leaf.nameSpan.end.offset),
    "leaf",
  );
  assert.ok(leaf.nameSpan.start.byteOffset > leaf.nameSpan.start.offset);
  assert.equal(leaf.nameSpan.start.line, 3);
  assert.equal(leaf.nameSpan.start.column, 7);

  const instance = moduleNamed("mid").instances[0];
  assert.equal(
    source.slice(
      instance.nameSpan.start.offset,
      instance.nameSpan.end.offset,
    ),
    "u_named_params",
  );
  assert.equal(
    source.slice(
      instance.parameterBindings[0].expression.start.offset,
      instance.parameterBindings[0].expression.end.offset,
    ),
    "WIDTH + 1",
  );
});

test("rejects a CST export that does not belong to the requested file", () => {
  assert.throws(
    () => parseVeribleCst(
      rawCliOutput,
      source,
      path.join(repositoryRoot, "test", "fixtures", "project", "other.sv"),
    ),
    (error) => {
      assert.equal(error.code, "file-not-found");
      return true;
    },
  );
});

test("extracts escaped identifiers from real Verible CSTs", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "verible-escaped-cst-"));
  const sourcePath = path.join(directory, "escaped.sv");
  const escapedSource = [
    "module \\child.mod #(",
    "  parameter int \\WIDTH-LIMIT = 1",
    ") (",
    "  input logic \\in.port ",
    ");",
    "endmodule",
    "module \\top.mod (",
    "  input logic \\clk ",
    ");",
    "  \\child.mod #(.\\WIDTH-LIMIT (3)) \\u.child (",
    "    .\\in.port (\\clk )",
    "  );",
    "endmodule",
    "",
  ].join("\n");
  try {
    await writeFile(sourcePath, escapedSource);
    const escapedCli = await execFileAsync(
      veribleSyntax,
      ["--export_json", "--printtree", sourcePath],
      {
        cwd: repositoryRoot,
        maxBuffer: 32 * 1024 * 1024,
        windowsHide: true,
      },
    );
    const escapedExport = JSON.parse(escapedCli.stdout);
    assert.deepEqual(escapedExport[sourcePath].errors ?? [], []);
    assert.ok(
      JSON.stringify(escapedExport[sourcePath].tree).includes(
        '"tag":"EscapedIdentifier"',
      ),
      "The real Verible tree must contain escaped identifier tokens",
    );
    const parsed = parseVeribleCst(
      escapedCli.stdout,
      escapedSource,
      sourcePath,
    );
    assert.deepEqual(
      parsed.modules.map((module) => module.name),
      ["\\child.mod ", "\\top.mod "],
    );
    const child = parsed.modules.find((module) =>
      module.name === "\\child.mod ");
    const top = parsed.modules.find((module) =>
      module.name === "\\top.mod ");
    assert.ok(child);
    assert.ok(top);
    assert.deepEqual(
      child.parameters.map((parameter) => parameter.name),
      ["\\WIDTH-LIMIT "],
    );
    assert.deepEqual(
      child.ports.map((port) => port.name),
      ["\\in.port "],
    );
    assert.deepEqual(
      top.ports.map((port) => port.name),
      ["\\clk "],
    );
    assert.deepEqual(
      top.instances.map((instance) => ({
        typeName: instance.typeName,
        name: instance.name,
      })),
      [{
        typeName: "\\child.mod ",
        name: "\\u.child ",
      }],
    );
    const instance = top.instances[0];
    assert.equal(instance.parameterBindings[0].name, "\\WIDTH-LIMIT ");
    assert.equal(instance.connections[0].portName, "\\in.port ");
    assert.equal(
      escapedSource.slice(
        instance.nameSpan.start.offset,
        instance.nameSpan.end.offset,
      ),
      "\\u.child",
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("marks real non-ANSI port-list and header macro uncertainty", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "verible-nonansi-cst-"));
  const expressionPath = path.join(directory, "expression.sv");
  const macroPath = path.join(directory, "macro.sv");
  const expressionSource = [
    "module top(.a(bus[0]), b);",
    "  output a;",
    "  input [7:0] bus;",
    "  assign a = bus[0];",
    "endmodule",
    "",
  ].join("\n");
  const macroSource = [
    "`define PORTS",
    "module top(`PORTS);",
    "endmodule",
    "",
  ].join("\n");
  try {
    await Promise.all([
      writeFile(expressionPath, expressionSource),
      writeFile(macroPath, macroSource),
    ]);
    const [expressionCli, macroCli] = await Promise.all([
      execFileAsync(
        veribleSyntax,
        ["--export_json", "--printtree", expressionPath],
        {
          cwd: repositoryRoot,
          maxBuffer: 32 * 1024 * 1024,
          windowsHide: true,
        },
      ),
      execFileAsync(
        veribleSyntax,
        ["--export_json", "--printtree", macroPath],
        {
          cwd: repositoryRoot,
          maxBuffer: 32 * 1024 * 1024,
          windowsHide: true,
        },
      ),
    ]);
    const expressionExport = JSON.parse(expressionCli.stdout);
    const macroExport = JSON.parse(macroCli.stdout);
    assert.deepEqual(expressionExport[expressionPath].errors ?? [], []);
    assert.deepEqual(macroExport[macroPath].errors ?? [], []);

    const expression = parseVeribleCst(
      expressionCli.stdout,
      expressionSource,
      expressionPath,
    ).modules[0];
    assert.deepEqual(expression.ports.map((port) => port.name), ["b"]);
    const simpleFormal = expression.unresolved.find((item) =>
      item.code === "non-ansi-header-port");
    assert.ok(simpleFormal);
    assert.equal(
      expressionSource.slice(
        simpleFormal.span.start.offset,
        simpleFormal.span.end.offset,
      ),
      "b",
    );
    const expressionPort = expression.unresolved.find((item) =>
      item.code === "non-ansi-port-list-unresolved");
    assert.ok(expressionPort);
    assert.equal(
      expressionSource.slice(
        expressionPort.span.start.offset,
        expressionPort.span.end.offset,
      ),
      ".a(bus[0])",
    );

    const macro = parseVeribleCst(
      macroCli.stdout,
      macroSource,
      macroPath,
    ).modules[0];
    assert.deepEqual(macro.ports, []);
    const macroCall = macro.unresolved.find((item) =>
      item.code === "macro-call");
    assert.ok(macroCall);
    assert.equal(
      macroSource.slice(
        macroCall.span.start.offset,
        macroCall.span.end.offset,
      ),
      "`PORTS",
    );
    assert.equal(
      macro.unresolved.some((item) =>
        item.code === "non-ansi-port-list-unresolved"),
      false,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
