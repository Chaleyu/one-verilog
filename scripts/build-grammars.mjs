import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { load as loadYaml } from "js-yaml";
import {
  expandGrammar,
  prependContextIncludes,
  sha256,
  validateInternalIncludes,
} from "./grammar-tools.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const sourcePath = join(root, "syntaxes", "systemverilog.tmLanguage.yaml");
const outputPath = join(root, "syntaxes", "systemverilog.tmLanguage.json");
const expectedSourceSha256 = "1efd440e9a68876f1f85fed0bc36e04352418ebed0a107990f30ceced2b467c2";

const source = await readFile(sourcePath, "utf8");
const actualSourceSha256 = sha256(source);
if (actualSourceSha256 !== expectedSourceSha256) {
  throw new Error(
    `SystemVerilog grammar source hash mismatch. Expected ${expectedSourceSha256}, got ${actualSourceSha256}.`,
  );
}

const grammar = loadYaml(source);
if (!grammar || typeof grammar !== "object") {
  throw new Error("SystemVerilog grammar source did not parse as a YAML object.");
}

const expanded = prependContextIncludes(expandGrammar(grammar));
if (expanded.scopeName !== "source-text.sv") {
  throw new Error(`Unexpected SystemVerilog scope: ${String(expanded.scopeName)}`);
}
if (!Array.isArray(expanded.patterns) || expanded.patterns.length === 0) {
  throw new Error("SystemVerilog grammar has no top-level patterns.");
}
validateInternalIncludes(expanded);

await writeFile(outputPath, `${JSON.stringify(expanded)}\n`, "utf8");
console.log(`Built ${outputPath}`);
