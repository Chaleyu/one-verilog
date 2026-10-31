import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { before, test } from "node:test";
import { fileURLToPath } from "node:url";

import { parseVhdlSource } from "../../dist/project/VhdlSource.js";

const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const featureFixture = path.join(
  repositoryRoot,
  "test",
  "fixtures",
  "project",
  "vhdl",
  "features.vhd",
);
const lspTopFixture = path.join(
  repositoryRoot,
  "test",
  "fixtures",
  "lsp",
  "vhdl",
  "top.vhd",
);
const lspChildFixture = path.join(
  repositoryRoot,
  "test",
  "fixtures",
  "lsp",
  "vhdl",
  "child.vhd",
);

let featureSource;
let featureModel;

function entityNamed(model, name) {
  const entity = model.entities.find((candidate) => candidate.name === name);
  assert.ok(entity, `expected entity ${name}`);
  return entity;
}

function textAt(source, span) {
  return source.slice(span.start.offset, span.end.offset);
}

function zeroBasedPosition(source, offset) {
  const prefix = source.slice(0, offset);
  const line = (prefix.match(/\r\n|\r|\n/g) ?? []).length;
  const lastBreak = Math.max(
    prefix.lastIndexOf("\r"),
    prefix.lastIndexOf("\n"),
  );
  return {
    line,
    column: offset - lastBreak - 1,
  };
}

before(async () => {
  featureSource = await readFile(featureFixture, "utf8");
  featureModel = parseVhdlSource(featureSource, featureFixture);
});

test("extracts entities, case-insensitive keywords, generics, and ports", () => {
  assert.equal(featureModel.filePath, featureFixture);
  assert.deepEqual(
    featureModel.entities.map((entity) => entity.name),
    ["Child", "\\CPU Core\\"],
  );

  const child = entityNamed(featureModel, "Child");
  assert.deepEqual(
    child.generics.map((generic) => generic.name),
    ["WIDTH", "DEPTH", "PAIR", "STRING_VALUE", "INIT"],
  );
  assert.equal(
    child.generics.find((generic) => generic.name === "PAIR")?.defaultValue,
    "(2 + 3) * 4",
  );
  assert.equal(
    child.generics.find((generic) => generic.name === "STRING_VALUE")
      ?.defaultValue,
    "\"entity fake -- architecture phantom\"",
  );
  assert.equal(
    child.generics.find((generic) => generic.name === "INIT")?.defaultValue,
    "'x'",
  );

  assert.deepEqual(
    child.ports.map((port) => [port.name, port.direction]),
    [
      ["clk", "in"],
      ["rst_n", "in"],
      ["data_i", "in"],
      ["data_o", "out"],
    ],
  );
  const dataInput = child.ports.find((port) => port.name === "data_i");
  assert.ok(dataInput);
  assert.equal(dataInput.typeText, "std_logic_vector(WIDTH - 1 downto 0)");
  assert.equal(dataInput.defaultValue, "(others => '0')");
  assert.equal(
    textAt(featureSource, dataInput.span),
    "data_i : in std_logic_vector(WIDTH - 1 downto 0) := (others => '0')",
  );

  const cpu = entityNamed(featureModel, "\\CPU Core\\");
  assert.equal(cpu.generics[0].name, "LANES");
  assert.equal(cpu.generics[0].typeText, "natural");
  assert.equal(cpu.generics[0].defaultValue, "PAIR / 4");
  assert.equal(cpu.ports[1].typeText, "std_logic_vector(LANES - 1 downto 0)");
});

test("uses zero-based UTF-16 spans for declarations and CRLF source", () => {
  const cpu = entityNamed(featureModel, "\\CPU Core\\");
  const cpuOffset = featureSource.indexOf("entity \\CPU Core\\");
  const cpuPosition = zeroBasedPosition(featureSource, cpuOffset);
  assert.equal(cpu.span.start.offset, cpuOffset);
  assert.equal(cpu.span.start.line, cpuPosition.line);
  assert.equal(cpu.span.start.column, cpuPosition.column);
  assert.ok(textAt(featureSource, cpu.span).startsWith("entity \\CPU Core\\"));
  assert.ok(textAt(featureSource, cpu.span).endsWith(";"));

  const source = [
    "-- 😀 entity ignored_from_comment is",
    "ENTITY Sample IS",
    "  PORT (flag : IN bit := '1');",
    "END ENTITY Sample;",
  ].join("\r\n");
  const model = parseVhdlSource(source, "D:/tmp/crlf.vhd");
  const sample = entityNamed(model, "Sample");
  const flag = sample.ports[0];
  const expectedFlagOffset = source.indexOf("flag");
  const flagPosition = zeroBasedPosition(source, expectedFlagOffset);
  assert.equal(flag.span.start.offset, expectedFlagOffset);
  assert.equal(flag.span.start.line, flagPosition.line);
  assert.equal(flag.span.start.column, flagPosition.column);
  assert.equal(textAt(source, flag.span), "flag : IN bit := '1'");
  assert.equal(sample.span.start.line, 1);
  assert.equal(sample.span.start.column, 0);

  const utf16Source =
    "ENTITY \\😀\\ IS PORT (flag : IN bit); END ENTITY \\😀\\;";
  const utf16Model = parseVhdlSource(utf16Source, "D:/tmp/utf16.vhd");
  const utf16Flag = utf16Model.entities[0].ports[0];
  assert.equal(utf16Flag.span.start.offset, utf16Source.indexOf("flag"));
  assert.equal(utf16Flag.span.start.column, utf16Source.indexOf("flag"));
  assert.equal(utf16Model.entities[0].name, "\\😀\\");
});

test("recognizes declarations using the optional bare end form", () => {
  const source = [
    "entity short_form is",
    "  port (a : in bit; b : out bit);",
    "end;",
    "architecture rtl of short_form is",
    "begin",
    "  u_bare : entity short_form;",
    "end;",
  ].join("\n");
  const model = parseVhdlSource(source, "D:/tmp/short-form.vhd");
  assert.deepEqual(model.entities.map((entity) => entity.name), ["short_form"]);
  assert.deepEqual(
    model.architectures[0].instances.map((instance) => instance.name),
    ["u_bare"],
  );
});

test("returns every architecture without selecting a binding", () => {
  assert.deepEqual(
    featureModel.architectures.map((architecture) => [
      architecture.name,
      architecture.entityName,
    ]),
    [
      ["rtl", "Child"],
      ["alternate", "child"],
    ],
  );
  assert.ok(
    featureModel.unresolved.some(
      (item) =>
        item.message.includes("multiple architectures")
        && item.span !== undefined,
    ),
  );
});

test("extracts explicit entity instances and marks generate candidates", () => {
  const rtl = featureModel.architectures.find(
    (architecture) => architecture.name === "rtl",
  );
  assert.ok(rtl);
  assert.deepEqual(
    rtl.instances.map((instance) => ({
      name: instance.name,
      typeName: instance.typeName,
      library: instance.library,
      architecture: instance.architecture,
      conditional: instance.conditional,
    })),
    [
      {
        name: "u_direct",
        typeName: "Child",
        library: "work",
        architecture: "rtl",
        conditional: false,
      },
      {
        name: "u_generated",
        typeName: "Child",
        library: "work",
        architecture: "rtl",
        conditional: true,
      },
    ],
  );
  assert.equal(
    rtl.instances.some((instance) => instance.name === "u_component"),
    false,
  );

  const direct = rtl.instances[0];
  assert.ok(textAt(featureSource, direct.span).startsWith("u_direct : entity"));
  assert.ok(textAt(featureSource, direct.span).endsWith(");"));
});

test("keeps component, configuration, and generate uncertainty unresolved", () => {
  const messages = featureModel.unresolved.map((item) => item.message);
  assert.ok(messages.some((message) => message.includes("Component LegacyChild")));
  assert.ok(
    messages.some(
      (message) =>
        message.includes("Component instantiation u_component")
        && message.includes("not inferred"),
    ),
  );
  assert.ok(messages.some((message) => message.includes("Configuration legacy_cfg")));
  assert.ok(
    messages.some((message) =>
      message.includes("configuration specification")
    ),
  );
  assert.ok(
    messages.some((message) =>
      message.includes("Generate construct is represented at source level")
    ),
  );
});

test("does not mistake comments or string literals for VHDL declarations", () => {
  assert.equal(
    featureModel.entities.some(
      (entity) => entity.name.includes("ghost_from"),
    ),
    false,
  );
  assert.equal(
    featureModel.entities.some(
      (entity) => entity.name.includes("fake"),
    ),
    false,
  );
  assert.equal(
    featureModel.architectures.some(
      (architecture) => architecture.name === "ghost_from_block_comment",
    ),
    false,
  );
});

test("parses the existing VHDL-LS top fixture independently of the server", async () => {
  const [source, childSource] = await Promise.all([
    readFile(lspTopFixture, "utf8"),
    readFile(lspChildFixture, "utf8"),
  ]);
  const top = parseVhdlSource(source, lspTopFixture);
  const child = parseVhdlSource(childSource, lspChildFixture);

  assert.deepEqual(top.entities.map((entity) => entity.name), ["top"]);
  assert.deepEqual(
    top.entities[0].ports.map((port) => port.name),
    ["source_i", "sink_o"],
  );
  assert.deepEqual(child.entities.map((entity) => entity.name), ["child"]);
  assert.deepEqual(
    top.architectures[0].instances.map((instance) => ({
      name: instance.name,
      typeName: instance.typeName,
      library: instance.library,
    })),
    [{
      name: "u_child",
      typeName: "child",
      library: "defaultlib",
    }],
  );
});
