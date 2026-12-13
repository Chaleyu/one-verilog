import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createInstalledVsixHost } from "./vscode-host-vsix.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const host = createInstalledVsixHost({ vsixPath: process.argv[2], manifest });
try {
  const workspace = join(host.temporaryRoot, "diagnostics.code-workspace");
  const folders = ["alpha", "beta"].map(name => {
    const path = join(host.temporaryRoot, name);
    mkdirSync(path);
    writeFileSync(join(path, "files.f"), "chip.sv\n");
    writeFileSync(join(path, "chip.sv"), "module chip(output wire q); /* 🚀 */ assign q = bad; endmodule\n");
    return { name, path };
  });
  writeFileSync(workspace, JSON.stringify({folders}));
  mkdirSync(join(host.userDataDir, "User"), {recursive:true});
  writeFileSync(join(host.userDataDir,"User/settings.json"), JSON.stringify({
    "telemetry.telemetryLevel":"off", "extensions.autoUpdate":false,
    "OneHDL.core.projectDiagnostics":["slang","iverilog"],
    "OneHDL.languageServices.enabled":false,
    "OneHDL.validation.verible.enabled":false,
  }));
  const result = spawnSync(host.codeExecutable,host.launchArguments({
    workspace,extensionTestsPath:join(root,"test/core-diagnostics-host/index.cjs"),
    extraArguments:["--disable-workspace-trust"]
  }),{cwd:host.temporaryRoot, timeout:90000,encoding:"utf8",maxBuffer:4194304});
  if (result.error) throw result.error;
  if (result.status!==0) console.error(result.stdout,result.stderr);
  assert.equal(result.status,0);
  assert.match(result.stdout,/One HDL diagnostics host passed/);
  console.log("One HDL diagnostics host passed",host.sha256);
} finally {
  host.cleanup();
}
