import assert from "node:assert/strict";
import { build } from "esbuild";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { builtinModules } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { load as loadYaml } from "js-yaml";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outputDirectory = join(root, "dist", "waveform");
mkdirSync(outputDirectory, { recursive: true });

const scriptBuild = await build({
  absWorkingDir: root,
  entryPoints: ["src/waveform/webview/main.ts"],
  outfile: "dist/waveform/webview.js",
  bundle: true,
  platform: "browser",
  format: "iife",
  target: ["chrome120"],
  legalComments: "eof",
  sourcemap: false,
  metafile: true,
});
const styleBuild = await build({
  absWorkingDir: root,
  entryPoints: ["src/waveform/webview/styles.css"],
  outfile: "dist/waveform/webview.css",
  bundle: true,
  minify: false,
  sourcemap: false,
  metafile: true,
  loader: {
    ".ttf": "file",
  },
  assetNames: "assets/[name]-[hash]",
});

const inputs = [
  ...Object.keys(scriptBuild.metafile.inputs),
  ...Object.keys(styleBuild.metafile.inputs),
].map((input) => input.replaceAll("\\", "/"));
const externalImports = [
  ...Object.values(scriptBuild.metafile.outputs).flatMap((output) =>
    output.imports.filter((item) => item.external).map((item) => item.path)),
  ...Object.values(styleBuild.metafile.outputs).flatMap((output) =>
    output.imports.filter((item) => item.external).map((item) => item.path)),
];
for (const imported of new Set(externalImports)) {
  assert.ok(
    imported === "vscode"
      || builtinModules.includes(imported)
      || builtinModules.includes(imported.replace(/^node:/, "")),
    `Unbundled waveform runtime import: ${imported}`,
  );
}

const packages = new Map();
for (const input of inputs.filter((item) => item.includes("node_modules/"))) {
  const directory = packageDirectory(resolve(root, input));
  if (!directory) continue;
  const manifest = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
  packages.set(manifest.name, { directory, manifest });
}
const lock = loadYaml(readFileSync(join(root, "pnpm-lock.yaml"), "utf8"));
const notices = [];
const provenancePackages = [];
for (const [name, { directory, manifest }] of [...packages].sort(([left], [right]) =>
  left.localeCompare(right))) {
  const licenseFiles = readdirSync(directory)
    .filter((file) => /^(LICENSE|LICENCE|COPYING)(?:[-_.].*)?$/i.test(file))
    .map((file) => join(directory, file));
  assert.ok(
    licenseFiles.length > 0,
    `Missing bundled waveform dependency license: ${name}`,
  );
  const lockEntry = lock.packages?.[`${name}@${manifest.version}`];
  const licenseText = licenseFiles
    .map((file) => readFileSync(file, "utf8"))
    .join("\n\n");
  notices.push(`${name} ${manifest.version}\n${licenseText}`);
  provenancePackages.push({
    name,
    version: manifest.version,
    license: manifest.license ?? "see license text",
    repository: typeof manifest.repository === "string"
      ? manifest.repository
      : manifest.repository?.url,
    integrity: lockEntry?.resolution?.integrity,
    licenseSources: licenseFiles.map((file) =>
      relative(root, file).replaceAll("\\", "/")),
  });
}

const licenseText = `${notices.join("\n\n----------------\n\n")}\n`;
writeFileSync(join(outputDirectory, "THIRD_PARTY_LICENSES.txt"), licenseText);
writeFileSync(
  join(outputDirectory, "bundle-provenance.json"),
  `${JSON.stringify({
    generator: "scripts/bundle-waveform.mjs",
    runtime: {
      wavedrom: packages.get("wavedrom")?.manifest.version,
      esbuild: JSON.parse(
        readFileSync(join(root, "node_modules", "esbuild", "package.json"), "utf8"),
      ).version,
    },
    bundledPackages: provenancePackages,
    inputs: [...new Set(inputs)].sort(),
    externalImports: [...new Set(externalImports)].sort(),
  }, null, 2)}\n`,
);

console.log(
  `Waveform Webview bundled: ${String(provenancePackages.length)} third-party packages, licenses and provenance written.`,
);

function packageDirectory(fileName) {
  let current = dirname(fileName);
  while (current !== dirname(current)) {
    const manifest = join(current, "package.json");
    if (existsSync(manifest)) return current;
    current = dirname(current);
  }
  return undefined;
}
