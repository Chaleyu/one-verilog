import { ToolInstaller } from "../../../dist/tools/index.js";

const [manifestPath, storageRoot, archivePath, version] = process.argv.slice(2);
if (!manifestPath || !storageRoot || !archivePath || !version) {
  throw new Error("Expected manifest, storage, archive, and version arguments.");
}

const installer = new ToolInstaller({
  manifestPath,
  storageRoot,
  platform: "win32",
  arch: "x64",
  maxRollbackEntries: 2,
});
const result = await installer.install("vhdl-ls", {
  version,
  archivePath,
});
process.stdout.write(`${JSON.stringify({
  changed: result.changed,
  version: result.installed.version,
})}\n`);
