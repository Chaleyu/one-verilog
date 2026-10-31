import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  ACTIVATION_BUDGET_MS,
  buildHostArguments,
  parseActivationArguments,
} from "../../../scripts/run-activation-performance.mjs";

const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../..",
);

test("requires thirty fresh-host samples for activation acceptance", () => {
  const defaults = parseActivationArguments([]);
  assert.equal(defaults.samples, 30);
  assert.equal(defaults.warmups, 3);
  assert.equal(defaults.validateHost, false);
  assert.throws(
    () => parseActivationArguments(["--samples", "29"]),
    /at least 30/,
  );
  assert.equal(
    parseActivationArguments(["--validate-host"]).validateHost,
    true,
  );
  assert.equal(ACTIVATION_BUDGET_MS, 300);
});

test("uses the manifest default language-service setting", async () => {
  const manifest = JSON.parse(await readFile(
    path.join(repositoryRoot, "package.json"),
    "utf8",
  ));
  const properties = manifest.contributes.configuration.properties;
  assert.equal(
    properties["hdlToolkit.languageServices.enabled"].default,
    true,
  );
  assert.equal(properties["hdlToolkit.verible.path"].default, "");
  assert.equal(properties["hdlToolkit.vhdlLs.path"].default, "");
});

test("builds an isolated host profile and explicit extension host test", () => {
  const first = buildHostArguments({
    workspace: "C:\\tmp\\activation\\first\\workspace",
    userData: "C:\\tmp\\activation\\first\\user-data",
    extensions: "C:\\tmp\\activation\\first\\extensions",
  });
  const second = buildHostArguments({
    workspace: "C:\\tmp\\activation\\second\\workspace",
    userData: "C:\\tmp\\activation\\second\\user-data",
    extensions: "C:\\tmp\\activation\\second\\extensions",
  });

  for (const args of [first, second]) {
    assert.ok(args.some((argument) =>
      argument.startsWith("--extensionDevelopmentPath=")));
    assert.ok(args.some((argument) =>
      argument.startsWith("--extensionTestsPath=")));
    assert.ok(args.includes("--disable-extensions"));
  }
  assert.notEqual(
    first.find((argument) => argument.startsWith("--user-data-dir=")),
    second.find((argument) => argument.startsWith("--user-data-dir=")),
  );
  assert.notEqual(
    path.resolve(first.at(-1)),
    path.resolve(second.at(-1)),
  );
});
