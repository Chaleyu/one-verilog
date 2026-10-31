import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../..",
);
const schemaPath = path.join(
  repositoryRoot,
  "resources",
  "schemas",
  "jwave.schema.json",
);

test("schema is strict JSON and supports all WaveDrom render roots", async () => {
  const source = await readFile(schemaPath, "utf8");
  const schema = JSON.parse(source);
  assert.equal(schema.$schema, "https://json-schema.org/draft/2020-12/schema");
  assert.equal(schema.type, "object");
  assert.equal(schema.additionalProperties, true);
  assert.deepEqual(
    schema.anyOf.map((branch) => branch.required[0]),
    ["signal", "assign", "reg"],
  );
  assert.ok(schema.$defs.signal);
  assert.ok(schema.$defs.assign);
  assert.ok(schema.$defs.reg);
  assert.ok(schema.$defs.lane);
  assert.ok(schema.$defs.group);
});

test("schema explicitly names SVA extension data and keeps objects open", async () => {
  const schema = JSON.parse(await readFile(schemaPath, "utf8"));
  for (const property of [
    "clock",
    "reset",
    "condition",
    "conditions",
    "properties",
    "custom_properties",
    "extended_config",
  ]) {
    assert.ok(Object.hasOwn(schema.properties, property), property);
  }
  assert.equal(schema.properties.clock.$ref, "#/$defs/jsonValue");
  assert.equal(schema.properties.extended_config.additionalProperties, true);

  const forbidden = [];
  const visit = (value, pointer) => {
    if (Array.isArray(value)) {
      value.forEach((item, index) => visit(item, `${pointer}/${index}`));
      return;
    }
    if (!value || typeof value !== "object") return;
    if (value.additionalProperties === false) forbidden.push(pointer);
    for (const [key, child] of Object.entries(value)) {
      visit(child, `${pointer}/${key}`);
    }
  };
  visit(schema, "");
  assert.deepEqual(forbidden, []);
});

test("all local schema references resolve", async () => {
  const schema = JSON.parse(await readFile(schemaPath, "utf8"));
  const references = [];
  const visit = (value) => {
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    if (!value || typeof value !== "object") return;
    if (typeof value.$ref === "string") references.push(value.$ref);
    Object.values(value).forEach(visit);
  };
  visit(schema);
  for (const reference of references) {
    assert.match(reference, /^#\/\$defs\//);
    const name = reference.slice("#/$defs/".length);
    assert.ok(schema.$defs[name], reference);
  }
});
