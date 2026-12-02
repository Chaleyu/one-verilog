import { readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, extname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const packagePath = require.resolve("vscode-tmgrammar-test/package.json");
const packageJson = require(packagePath);
const binEntry = typeof packageJson.bin === "string"
  ? packageJson.bin
  : packageJson.bin?.["vscode-tmgrammar-test"];
if (!binEntry) {
  throw new Error("Unable to locate the vscode-tmgrammar-test executable.");
}

const grammarArgs = [
  "-g",
  "syntaxes/verilog.tmLanguage.json",
  "-g",
  "syntaxes/systemverilog.tmLanguage.json",
  "-g",
  "syntaxes/vhdl.tmLanguage.json",
  "-g",
  "syntaxes/tcl.tmLanguage.json",
  "-g",
  "syntaxes/xdc.tmLanguage.json",
];
const fixtureRoot = join(root, "test", "grammar", "fixtures");
const fixtures = [];
for (const directory of readdirSync(fixtureRoot, { withFileTypes: true })) {
  if (!directory.isFile() || ![".v", ".sv", ".vhd", ".tcl", ".xdc"].includes(extname(directory.name))) {
    continue;
  }
  fixtures.push(join("test", "grammar", "fixtures", directory.name));
}
if (fixtures.length === 0) {
  throw new Error("No grammar fixture files found.");
}

const result = spawnSync(
  process.execPath,
  [join(dirname(packagePath), binEntry), ...grammarArgs, ...fixtures],
  { cwd: root, encoding: "utf8", stdio: "inherit" },
);
if (result.error) {
  throw result.error;
}
process.exit(result.status ?? 1);
