import assert from "node:assert/strict";
import { build } from "esbuild";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { builtinModules } from "node:module";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { load as loadYaml } from "js-yaml";

const scriptPath = fileURLToPath(import.meta.url);
const root = join(dirname(scriptPath), "..");

function normalizedPath(value) {
  return value.replaceAll("\\", "/");
}

function packageDirectoryFor(fileName) {
  let current = dirname(fileName);
  while (true) {
    const manifestPath = join(current, "package.json");
    if (existsSync(manifestPath)) return current;
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

function pathHasNodeModules(fileName) {
  return fileName.split(/[\\/]/u).includes("node_modules");
}

function portableRelativePath(base, target, description) {
  const value = relative(base, target);
  const normalized = normalizedPath(value);
  if (
    value === ""
    || isAbsolute(value)
    || normalized.split("/").includes("..")
  ) {
    throw new Error(`${description} is not relative to its logical package: ${target}`);
  }
  return normalized;
}

function logicalPackageDirectory(name) {
  return normalizedPath(join("node_modules", name));
}

function canonicalPath(fileName) {
  try {
    return realpathSync.native(fileName);
  } catch {
    return fileName;
  }
}

function legalFilesFor(packageDirectory) {
  const licenseFileName = /^(?:LICENSE|LICENCE|COPYING)(?:[-_.].*)?$/iu;
  const noticeFileName = /^NOTICE(?:[-_.].*)?$/iu;
  const legalFiles = [];
  function visit(directory, depth, fileKind) {
    for (const entry of readdirSync(directory, { withFileTypes: true })
      .sort((left, right) => left.name.localeCompare(right.name))) {
      const entryPath = join(directory, entry.name);
      if (entry.isFile()) {
        const kind = fileKind
          ?? (licenseFileName.test(entry.name)
            ? "license"
            : noticeFileName.test(entry.name)
              ? "notice"
              : undefined);
        if (kind !== undefined) {
          legalFiles.push({ path: entryPath, kind });
        }
      } else if (
        entry.isDirectory()
        && depth < 2
      ) {
        if (/^LICENSES?$/iu.test(entry.name)) {
          visit(entryPath, depth + 1, "license");
        } else if (/^NOTICES?$/iu.test(entry.name)) {
          visit(entryPath, depth + 1, "notice");
        }
      }
    }
  }
  visit(packageDirectory, 0, undefined);
  return legalFiles.sort((left, right) =>
    normalizedPath(left.path).localeCompare(normalizedPath(right.path)));
}

function lockEntryFor(lock, name, version) {
  const packages = lock?.packages ?? {};
  const exact = packages[`${name}@${version}`];
  if (exact !== undefined) return exact;
  const prefix = `${name}@${version}(`;
  const key = Object.keys(packages).find((candidate) =>
    candidate.startsWith(prefix));
  return key === undefined ? undefined : packages[key];
}

/**
 * Resolve one esbuild metafile input regardless of whether it came through a
 * normal node_modules path, an absolute path, or a pnpm/junction target such as
 * ../../node_modules/.pnpm/pkg@version/node_modules/pkg/....
 */
export function dependencyPackageForInput(projectRoot, input) {
  const absoluteInput = resolve(projectRoot, input);
  if (!pathHasNodeModules(absoluteInput)) return undefined;
  const packageDirectory = packageDirectoryFor(absoluteInput);
  if (packageDirectory === undefined) {
    throw new Error(`Cannot locate package.json for bundled node_modules input: ${input}`);
  }
  const manifest = JSON.parse(
    readFileSync(join(packageDirectory, "package.json"), "utf8"),
  );
  if (
    typeof manifest.name !== "string"
    || manifest.name === ""
    || typeof manifest.version !== "string"
    || manifest.version === ""
  ) {
    throw new Error(`Bundled dependency has no valid name/version: ${input}`);
  }
  const physicalDirectory = canonicalPath(packageDirectory);
  const physicalInput = canonicalPath(absoluteInput);
  return {
    key: `${manifest.name}@${manifest.version}`,
    physicalDirectory,
    manifest,
    packageInput: portableRelativePath(
      physicalDirectory,
      physicalInput,
      `Bundled input for ${manifest.name}@${manifest.version}`,
    ),
    rawInput: normalizedPath(input),
  };
}

export function collectBundledPackages(projectRoot, inputs, pnpmLock) {
  const packages = new Map();
  for (const input of inputs) {
    const dependency = dependencyPackageForInput(projectRoot, input);
    if (dependency === undefined) continue;
    const existing = packages.get(dependency.key);
    if (existing) {
      existing.inputs.add(dependency.packageInput);
      existing.rawInputs.add(dependency.rawInput);
      continue;
    }
    packages.set(dependency.key, {
      name: dependency.manifest.name,
      version: dependency.manifest.version,
      physicalDirectory: dependency.physicalDirectory,
      manifest: dependency.manifest,
      inputs: new Set([dependency.packageInput]),
      rawInputs: new Set([dependency.rawInput]),
      lockEntry: lockEntryFor(
        pnpmLock,
        dependency.manifest.name,
        dependency.manifest.version,
      ),
    });
  }
  return [...packages.values()].sort((left, right) =>
    left.name.localeCompare(right.name)
    || left.version.localeCompare(right.version));
}

export function createBundleProvenance(projectRoot, inputs, pnpmLock) {
  const packages = collectBundledPackages(projectRoot, inputs, pnpmLock);
  assert.ok(
    packages.length > 0,
    "LSP bundle contained no third-party packages; refusing empty license provenance.",
  );
  const notices = [];
  const bundledPackages = [];
  for (const item of packages) {
    const legalFiles = legalFilesFor(item.physicalDirectory);
    assert.ok(
      legalFiles.some((file) => file.kind === "license"),
      `Missing bundled runtime license: ${item.name} ${item.version}`,
    );
    const licenseText = legalFiles
      .map((file) => readFileSync(file.path, "utf8"))
      .join("\n\n");
    notices.push(`${item.name} ${item.version}\n${licenseText}`);
    bundledPackages.push({
      name: item.name,
      version: item.version,
      license: item.manifest.license ?? "see license text",
      repository: typeof item.manifest.repository === "string"
        ? item.manifest.repository
        : item.manifest.repository?.url,
      homepage: item.manifest.homepage,
      integrity: item.lockEntry?.resolution?.integrity,
      packageDirectory: logicalPackageDirectory(item.name),
      pathKind: "logical",
      licenseSources: legalFiles.map((file) =>
        portableRelativePath(
          item.physicalDirectory,
          file.path,
          `License source for ${item.name}@${item.version}`,
        )),
      inputs: [...item.inputs].sort(),
      inputCount: item.inputs.size,
    });
  }
  return {
    packages: bundledPackages,
    licenseText: `${notices.join("\n\n----------------\n\n")}\n`,
  };
}

export function portableBundleInputs(projectRoot, inputs) {
  return inputs.map((input) => {
    const dependency = dependencyPackageForInput(projectRoot, input);
    if (dependency !== undefined) {
      return `${logicalPackageDirectory(dependency.manifest.name)}/${dependency.packageInput}`;
    }
    const absoluteInput = resolve(projectRoot, input);
    return portableRelativePath(
      projectRoot,
      absoluteInput,
      "Bundled project input",
    );
  });
}

export function createBundleDebugEvidence(projectRoot, inputs, pnpmLock) {
  return {
    generator: "scripts/bundle-lsp.mjs",
    pathKind: "physical-debug",
    rawMetafileInputs: inputs,
    packages: collectBundledPackages(projectRoot, inputs, pnpmLock).map(
      (item) => ({
        name: item.name,
        version: item.version,
        physicalPackageDirectory: normalizedPath(item.physicalDirectory),
        rawMetafileInputs: [...item.rawInputs].sort(),
      }),
    ),
  };
}

export function validateExternalImports(externalImports) {
  for (const imported of externalImports) {
    assert.ok(
      imported === "vscode"
      || builtinModules.includes(imported)
      || builtinModules.includes(imported.replace(/^node:/u, "")),
      `Unbundled LSP runtime dependency: ${imported}`,
    );
  }
}

async function main() {
  const result = await build({
    absWorkingDir: root,
    entryPoints: ["src/lsp/LanguageClientManager.ts"],
    outfile: "dist/lsp/LanguageClientManager.js",
    bundle: true,
    platform: "node",
    target: "node20",
    format: "cjs",
    external: ["vscode"],
    legalComments: "eof",
    metafile: true,
  });
  const rawInputs = Object.keys(result.metafile.inputs)
    .map(normalizedPath)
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
  const provenance = createBundleProvenance(root, rawInputs, lock);
  const outputDirectory = join(root, "dist", "lsp");
  const debugDirectory = join(root, ".research", "bundle-debug");
  mkdirSync(outputDirectory, { recursive: true });
  mkdirSync(debugDirectory, { recursive: true });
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
      generator: "scripts/bundle-lsp.mjs",
      schemaVersion: 1,
      pathKind: "portable",
      bundledPackages: provenance.packages,
      inputs,
      inputCount: inputs.length,
      externalImports,
    }, null, 2)}\n`,
  );
  writeFileSync(
    join(debugDirectory, "lsp-bundle-debug.json"),
    `${JSON.stringify(
      createBundleDebugEvidence(root, rawInputs, lock),
      null,
      2,
    )}\n`,
  );
  console.log(
    `LSP bundle: ${String(provenance.packages.length)} third-party packages, licenses and provenance written.`,
  );
}

if (
  process.argv[1] !== undefined
  && pathToFileURL(resolve(process.argv[1])).href === import.meta.url
) {
  await main();
}
