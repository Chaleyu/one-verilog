import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { load as loadYaml } from "js-yaml";

import {
  collectBundledPackages,
  createBundleProvenance,
  dependencyPackageForInput,
  portableBundleInputs,
  validateExternalImports,
} from "./bundle-lsp.mjs";

const scriptPath = fileURLToPath(import.meta.url);
const root = join(dirname(scriptPath), "..");
const readOnlyExcelJsEntry = join(
  root,
  "src",
  "pincheck",
  "xlsx",
  "exceljs-read-only.cjs",
);
const licenseFallbackPath = join(
  root,
  "src",
  "pincheck",
  "xlsx",
  "exceljs-license-fallbacks.json",
);

async function main() {
  const result = await build({
    absWorkingDir: root,
    entryPoints: ["src/pincheck/xlsx/exceljs-worker.ts"],
    outfile: "dist/pincheck/xlsx/exceljs-worker.js",
    bundle: true,
    platform: "node",
    target: "node20",
    format: "cjs",
    external: [],
    legalComments: "eof",
    metafile: true,
    plugins: [{
      name: "pincheck-exceljs-read-only",
      setup(pluginBuild) {
        pluginBuild.onResolve({ filter: /^exceljs$/ }, () => ({
          path: readOnlyExcelJsEntry,
        }));
      },
    }],
  });
  const rawInputs = Object.keys(result.metafile.inputs)
    .map((value) => value.replaceAll("\\", "/"))
    .sort();
  const inputs = portableBundleInputs(root, rawInputs);
  const externalImports = [...new Set(
    Object.values(result.metafile.outputs).flatMap((output) =>
      output.imports
        .filter((item) => item.external)
        .map((item) => item.path)),
  )].sort();
  validateExternalImports(externalImports);

  const lock = loadYaml(readFileSync(join(root, "pnpm-lock.yaml"), "utf8"));
  const packages = collectBundledPackages(root, rawInputs, lock);
  assert.ok(
    packages.some((item) => item.name === "exceljs"),
    "Pin Check XLSX bundle did not include ExcelJS.",
  );
  const licenseFallbackValue = JSON.parse(
    readFileSync(licenseFallbackPath, "utf8"),
  );
  assert.equal(
    licenseFallbackValue?.schemaVersion,
    2,
    "Invalid Pin Check XLSX license fallback schema.",
  );
  const licenseFallbacks = licenseFallbackValue.packages;
  assert.equal(
    typeof licenseFallbacks,
    "object",
    "Pin Check XLSX license fallbacks must be an object.",
  );
  const fallbackKeys = new Set(Object.keys(licenseFallbacks));
  for (const key of fallbackKeys) {
    assert.ok(
      packages.some((item) => `${item.name}@${item.version}` === key),
      `Configured license fallback was not bundled: ${key}`,
    );
  }
  const primaryInputs = rawInputs.filter((input) => {
    const dependency = dependencyPackageForInput(root, input);
    return dependency === undefined || !fallbackKeys.has(dependency.key);
  });
  const primaryProvenance = createBundleProvenance(
    root,
    primaryInputs,
    lock,
  );
  const fallbackProvenance = packages
    .filter((item) => fallbackKeys.has(`${item.name}@${item.version}`))
    .map((item) => {
      const key = `${item.name}@${item.version}`;
      const fallback = licenseFallbacks[key];
      const licenseText = readFallbackLicenseText(key, fallback);
      return {
        package: {
          name: item.name,
          version: item.version,
          license: fallback.license,
          repository: typeof item.manifest.repository === "string"
            ? item.manifest.repository
            : item.manifest.repository?.url,
          homepage: item.manifest.homepage,
          integrity: item.lockEntry?.resolution?.integrity,
          packageDirectory: `node_modules/${item.name}`,
          pathKind: "logical",
          licenseSources: [fallback.source],
          inputs: [...item.inputs].sort(),
          inputCount: item.inputs.size,
        },
        fallback: {
          source: fallback.source,
          sourceFile: fallback.sourceFile,
          sourceSha256: fallback.sourceSha256,
          sourceTextKind: fallback.sourceTextKind,
          licenseTextSha256: fallback.licenseTextSha256,
        },
        notice: `${item.name} ${item.version}\n${licenseText}`,
      };
    });
  const provenance = {
    packages: [
      ...primaryProvenance.packages,
      ...fallbackProvenance.map((item) => item.package),
    ].sort((left, right) =>
      left.name.localeCompare(right.name)
      || left.version.localeCompare(right.version)),
    licenseText: [
      primaryProvenance.licenseText.trimEnd(),
      ...fallbackProvenance.map((item) => item.notice),
    ].join("\n\n----------------\n\n") + "\n",
  };
  const licenseFallbackSha256 = createHash("sha256")
    .update(readFileSync(licenseFallbackPath))
    .digest("hex");
  const outputDirectory = join(root, "dist", "pincheck", "xlsx");
  mkdirSync(outputDirectory, { recursive: true });
  writeFileSync(
    join(outputDirectory, "bundle-inputs.json"),
    `${JSON.stringify(inputs, null, 2)}\n`,
  );
  writeFileSync(
    join(outputDirectory, "bundle-externals.json"),
    `${JSON.stringify(externalImports, null, 2)}\n`,
  );
  writeFileSync(
    join(outputDirectory, "THIRD_PARTY_LICENSES.txt"),
    provenance.licenseText,
  );
  writeFileSync(
    join(outputDirectory, "bundle-provenance.json"),
    `${JSON.stringify({
      generator: "scripts/bundle-pincheck-xlsx.mjs",
      schemaVersion: 1,
      pathKind: "portable",
      bundledPackages: provenance.packages,
      inputs,
      inputCount: inputs.length,
      externalImports,
      licenseFallbacks: fallbackProvenance.map((item) => ({
        package: item.package.name,
        version: item.package.version,
        source: item.package.licenseSources[0],
        sourceFile: item.fallback.sourceFile,
        sourceSha256: item.fallback.sourceSha256,
        sourceTextKind: item.fallback.sourceTextKind,
        licenseTextSha256: item.fallback.licenseTextSha256,
        manifestSha256: licenseFallbackSha256,
      })),
    }, null, 2)}\n`,
  );
  console.log(
    `Pin Check XLSX worker bundle: ${String(provenance.packages.length)} `
      + "third-party packages, notices and provenance written.",
  );
}

function readFallbackLicenseText(key, fallback) {
  assert.equal(typeof fallback?.license, "string", key);
  assert.equal(typeof fallback?.source, "string", key);
  assert.equal(typeof fallback?.sourceFile, "string", key);
  assert.match(fallback?.sourceSha256 ?? "", /^[0-9a-f]{64}$/u, key);
  assert.match(fallback?.licenseTextSha256 ?? "", /^[0-9a-f]{64}$/u, key);
  assert.ok(
    fallback?.sourceTextKind === "exact-file"
      || fallback?.sourceTextKind === "excerpt",
    `${key}: invalid sourceTextKind`,
  );
  const sourceBytes = readFileSync(resolve(root, fallback.sourceFile));
  assert.equal(
    createHash("sha256").update(sourceBytes).digest("hex"),
    fallback.sourceSha256,
    `${key}: source file hash mismatch`,
  );
  const licenseText = fallback.licenseFile === undefined
    ? fallback.licenseText
    : readFileSync(join(dirname(licenseFallbackPath), fallback.licenseFile), "utf8");
  assert.equal(typeof licenseText, "string", key);
  assert.equal(
    createHash("sha256").update(licenseText).digest("hex"),
    fallback.licenseTextSha256,
    `${key}: license text hash mismatch`,
  );
  if (fallback.sourceTextKind === "exact-file") {
    assert.equal(
      resolve(root, fallback.sourceFile),
      resolve(dirname(licenseFallbackPath), fallback.licenseFile),
      key,
    );
    assert.equal(fallback.sourceSha256, fallback.licenseTextSha256, key);
  }
  return licenseText;
}

if (
  process.argv[1] !== undefined
  && pathToFileURL(resolve(process.argv[1])).href === import.meta.url
) {
  await main();
}
