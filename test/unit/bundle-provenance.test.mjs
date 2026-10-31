import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { load as loadYaml } from "js-yaml";
import {
  collectBundledPackages,
  createBundleDebugEvidence,
  createBundleProvenance,
  dependencyPackageForInput,
  portableBundleInputs,
  validateExternalImports,
} from "../../scripts/bundle-lsp.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const expectedPackages = [
  ["balanced-match", "1.0.2"],
  ["brace-expansion", "2.1.7"],
  ["minimatch", "5.1.9"],
  ["semver", "7.8.5"],
  ["vscode-jsonrpc", "8.2.0"],
  ["vscode-languageclient", "9.0.1"],
  ["vscode-languageserver-protocol", "3.17.5"],
  ["vscode-languageserver-types", "3.17.5"],
];
const expectedInputs = [
  ["balanced-match", "1.0.2", "index.js"],
  ["brace-expansion", "2.1.7", "index.js"],
  ["minimatch", "5.1.9", "minimatch.js"],
  ["semver", "7.8.5", "index.js"],
  ["vscode-jsonrpc", "8.2.0", "lib/common/api.js"],
  ["vscode-languageclient", "9.0.1", "lib/node/main.js"],
  ["vscode-languageserver-protocol", "3.17.5", "lib/common/api.js"],
  ["vscode-languageserver-types", "3.17.5", "lib/umd/main.js"],
];

function pnpmInput(prefix, name, version, entryPoint) {
  return `${prefix}/.pnpm/${name}@${version}/node_modules/${name}/${entryPoint}`;
}

function packageInput(prefix, name, version, entryPoint) {
  return pnpmInput(prefix, name, version, entryPoint);
}

function createTemporaryProject() {
  return mkdtempSync(join(tmpdir(), "one-verilog-bundle-provenance-"));
}

function writeFixturePackage(root, name, version, contents = {}) {
  const directory = join(
    root,
    "node_modules",
    ".pnpm",
    `${name}@${version}`,
    "node_modules",
    name,
  );
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    join(directory, "package.json"),
    JSON.stringify({
      name,
      version,
      license: "MIT",
      repository: `https://example.test/${name}`,
    }),
  );
  for (const [fileName, text] of Object.entries(contents)) {
    mkdirSync(dirname(join(directory, fileName)), { recursive: true });
    writeFileSync(join(directory, fileName), text);
  }
  return directory;
}

test("resolves the candidate pnpm layout through a Windows junction", (t) => {
  const fixtureRoot = createTemporaryProject();
  const projectRoot = join(fixtureRoot, ".research", "acceptance-a613794");
  const nodeModulesLink = join(fixtureRoot, "node_modules");
  mkdirSync(projectRoot, { recursive: true });
  symlinkSync(
    join(repoRoot, "node_modules"),
    nodeModulesLink,
    process.platform === "win32" ? "junction" : "dir",
  );
  t.after(() => {
    unlinkSync(nodeModulesLink);
    rmSync(fixtureRoot, { recursive: true, force: true });
  });

  const candidateInputs = expectedInputs.map(
    ([name, version, entryPoint]) =>
      packageInput("../../node_modules", name, version, entryPoint),
  );
  assert.equal(
    candidateInputs.filter((input) => input.startsWith("node_modules/")).length,
    0,
    "candidate-style inputs must reproduce the old zero-package filter",
  );
  for (const input of candidateInputs) {
    assert.ok(
      existsSync(resolve(projectRoot, input)),
      `junction-backed candidate input does not exist: ${input}`,
    );
  }

  const packages = collectBundledPackages(projectRoot, candidateInputs);
  assert.deepEqual(
    packages.map(({ name, version }) => [name, version]),
    expectedPackages,
  );
  assert.ok(
    packages.every(({ physicalDirectory }) =>
      physicalDirectory.includes(`${join("node_modules", ".pnpm")}`)),
    "junction inputs must resolve to their canonical pnpm package directories",
  );
  assert.deepEqual(
    portableBundleInputs(projectRoot, candidateInputs),
    candidateInputs.map((_, index) =>
      `node_modules/${expectedPackages[index][0]}/${expectedInputs[index][2]}`),
  );
});

test("collects every runtime package, license, and lockfile integrity", () => {
  const lock = loadYaml(readFileSync(join(repoRoot, "pnpm-lock.yaml"), "utf8"));
  const inputs = expectedInputs.map(
    ([name, version, entryPoint]) =>
      packageInput("node_modules", name, version, entryPoint),
  );
  const provenance = createBundleProvenance(repoRoot, inputs, lock);

  assert.deepEqual(
    provenance.packages.map(({ name, version }) => [name, version]),
    expectedPackages,
  );
  assert.equal(provenance.packages.length, 8);
  assert.ok(provenance.licenseText.length > 0);
  for (const item of provenance.packages) {
    assert.match(
      provenance.licenseText,
      new RegExp(`^${item.name} ${item.version}$`, "mu"),
    );
    assert.ok(item.licenseSources.length > 0);
    assert.match(item.integrity, /^sha(?:256|384|512)-/u);
    assert.ok(item.inputs.length > 0);
    assert.equal(item.inputCount, item.inputs.length);
    assert.equal(item.pathKind, "logical");
    assert.equal(item.packageDirectory, `node_modules/${item.name}`);
    assert.equal("physicalDirectory" in item, false);
    for (const input of item.inputs) {
      assert.equal(input.includes(".."), false);
      assert.equal(input.startsWith("/"), false);
    }
  }
  assert.match(provenance.licenseText, /^vscode-languageclient 9\.0\.1$/mu);
});

test("deduplicates package inputs without losing their source paths", (t) => {
  const fixtureRoot = createTemporaryProject();
  t.after(() => rmSync(fixtureRoot, { recursive: true, force: true }));
  writeFixturePackage(fixtureRoot, "fixture-pkg", "1.0.0", {
    "index.js": "module.exports = 1;\n",
    "other.js": "module.exports = 2;\n",
    LICENSE: "fixture license\n",
    "NOTICE-LICENSE.md": "additional license\n",
    "licenses/SPDX-MIT.txt": "spdx license\n",
  });
  const first = packageInput("node_modules", "fixture-pkg", "1.0.0", "index.js");
  const second = packageInput("node_modules", "fixture-pkg", "1.0.0", "other.js");
  const provenance = createBundleProvenance(fixtureRoot, [second, first], {
    packages: {
      "fixture-pkg@1.0.0": {
        resolution: { integrity: "sha512-fixture" },
      },
    },
  });

  assert.equal(provenance.packages.length, 1);
  assert.deepEqual(provenance.packages[0].inputs, ["index.js", "other.js"]);
  assert.equal(provenance.packages[0].inputCount, 2);
  assert.deepEqual(
    provenance.packages[0].licenseSources,
    ["LICENSE", "licenses/SPDX-MIT.txt", "NOTICE-LICENSE.md"],
  );
  assert.match(provenance.packages[0].integrity, /^sha512-fixture$/u);
  assert.equal(
    provenance.packages[0].packageDirectory,
    "node_modules/fixture-pkg",
  );
  assert.equal(provenance.packages[0].pathKind, "logical");

  const debug = createBundleDebugEvidence(
    fixtureRoot,
    [second, first],
    {
      packages: {
        "fixture-pkg@1.0.0": {
          resolution: { integrity: "sha512-fixture" },
        },
      },
    },
  );
  assert.equal(debug.pathKind, "physical-debug");
  assert.deepEqual(debug.rawMetafileInputs, [second, first]);
  assert.equal(
    debug.packages[0].physicalPackageDirectory,
    join(
      fixtureRoot,
      "node_modules",
      ".pnpm",
      "fixture-pkg@1.0.0",
      "node_modules",
      "fixture-pkg",
    ).replaceAll("\\", "/"),
  );
  assert.deepEqual(debug.packages[0].rawMetafileInputs, [first, second]);
});

test("keeps the full actual input count while publishing portable paths", () => {
  const lock = loadYaml(readFileSync(join(repoRoot, "pnpm-lock.yaml"), "utf8"));
  const rawInputs = [
    "src/lsp/LanguageClientManager.ts",
    ...expectedInputs.map(([name, version, entryPoint]) =>
      packageInput("node_modules", name, version, entryPoint)),
  ];
  const portableInputs = portableBundleInputs(repoRoot, rawInputs);
  assert.equal(portableInputs.length, rawInputs.length);
  assert.equal(portableInputs[0], "src/lsp/LanguageClientManager.ts");
  assert.match(portableInputs[1], /^node_modules\/balanced-match\//u);
  for (const input of portableInputs) {
    assert.equal(input.startsWith("/"), false);
    assert.equal(input.includes(".."), false);
  }

  const debug = createBundleDebugEvidence(repoRoot, rawInputs, lock);
  assert.deepEqual(debug.rawMetafileInputs, rawInputs);
  assert.equal(debug.packages.length, 8);
});

test("bundle integration publishes all eight packages with portable paths", () => {
  execFileSync(process.execPath, [join(repoRoot, "scripts", "bundle-lsp.mjs")], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  const provenance = JSON.parse(
    readFileSync(join(repoRoot, "dist", "lsp", "bundle-provenance.json"), "utf8"),
  );
  const publishedInputs = JSON.parse(
    readFileSync(join(repoRoot, "dist", "lsp", "bundle-inputs.json"), "utf8"),
  );

  assert.equal(provenance.schemaVersion, 1);
  assert.equal(provenance.pathKind, "portable");
  assert.equal(provenance.bundledPackages.length, 8);
  assert.equal(provenance.inputCount, provenance.inputs.length);
  assert.deepEqual(publishedInputs, provenance.inputs);
  assert.ok(provenance.inputCount > provenance.bundledPackages.length);
  for (const input of provenance.inputs) {
    assert.equal(input.startsWith("/"), false);
    assert.equal(input.includes(".."), false);
  }
  for (const item of provenance.bundledPackages) {
    assert.equal(item.pathKind, "logical");
    assert.equal(item.packageDirectory, `node_modules/${item.name}`);
    assert.equal(item.inputCount, item.inputs.length);
    for (const input of item.inputs) {
      assert.equal(input.startsWith("/"), false);
      assert.equal(input.includes(".."), false);
    }
  }
});

test("accepts absolute or normal node_modules input paths", () => {
  const normalInput = packageInput(
    "node_modules",
    "vscode-languageclient",
    "9.0.1",
    "lib/node/main.js",
  );
  const absoluteInput = resolve(repoRoot, normalInput);

  assert.equal(
    dependencyPackageForInput(repoRoot, normalInput).key,
    "vscode-languageclient@9.0.1",
  );
  assert.equal(
    dependencyPackageForInput(repoRoot, absoluteInput).key,
    "vscode-languageclient@9.0.1",
  );
});

test("fails instead of silently skipping a package without a license", (t) => {
  const fixtureRoot = createTemporaryProject();
  t.after(() => rmSync(fixtureRoot, { recursive: true, force: true }));
  writeFixturePackage(fixtureRoot, "no-license", "1.0.0", {
    "index.js": "module.exports = 1;\n",
    NOTICE: "notice without an accompanying license\n",
  });
  const input = packageInput(
    "node_modules",
    "no-license",
    "1.0.0",
    "index.js",
  );

  assert.throws(
    () => createBundleProvenance(fixtureRoot, [input]),
    /Missing bundled runtime license: no-license 1\.0\.0/u,
  );
});

test("fails when a node_modules input has no package manifest", (t) => {
  const fixtureRoot = createTemporaryProject();
  t.after(() => rmSync(fixtureRoot, { recursive: true, force: true }));
  const input = "node_modules/orphan/index.js";
  mkdirSync(join(fixtureRoot, "node_modules", "orphan"), { recursive: true });
  writeFileSync(join(fixtureRoot, input), "module.exports = 1;\n");

  assert.throws(
    () => collectBundledPackages(fixtureRoot, [input]),
    /Cannot locate package\.json for bundled node_modules input/u,
  );
});

test("fails when the bundle exposes no third-party package inputs", () => {
  assert.throws(
    () => createBundleProvenance(repoRoot, ["src/lsp/LanguageClientManager.ts"]),
    /contained no third-party packages/u,
  );
});

test("rejects unbundled runtime dependencies while allowing vscode and builtins", () => {
  assert.doesNotThrow(() =>
    validateExternalImports(["vscode", "node:fs", "path"]),
  );
  assert.throws(
    () => validateExternalImports(["left-pad"]),
    /Unbundled LSP runtime dependency: left-pad/u,
  );
});
