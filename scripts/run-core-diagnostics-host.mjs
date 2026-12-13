import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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
    if (process.env.ONE_HDL_TEST_COMPILERS === "1") {
      writeFileSync(join(path,"vhdl.f"),"-work util\npkg.vhd\n-work work\nchip.vhdl\n");
      writeFileSync(join(path,"pkg.vhd"),"package pkg is constant N: integer := 8; end;\n");
      writeFileSync(join(path,"chip.vhdl"),"library util; use util.pkg.all;\nentity chip is end;\narchitecture rtl of chip is constant k: integer := N + missing; begin end;\n");
      writeFileSync(join(path,"bsv.f"),"Chip.bsv\n");
      writeFileSync(join(path,"Chip.bsv"),"package Chip;\nfunction Bool f(); return missing; endfunction\nendpackage\n");
    }
    return { name, path };
  });
  if (process.env.ONE_HDL_TEST_DESIGN === "1") {
    const path = join(host.temporaryRoot,"mixed");
    cpSync(join(root,"core/fixtures/mixed"),path,{recursive:true});
    folders.push({name:"mixed",path});
  }
  writeFileSync(workspace, JSON.stringify({folders}));
  mkdirSync(join(host.userDataDir, "User"), {recursive:true});
  writeFileSync(join(host.userDataDir,"User/settings.json"), JSON.stringify({
    "telemetry.telemetryLevel":"off", "extensions.autoUpdate":false,
    "OneHDL.core.projectDiagnostics":["slang","iverilog",...(process.env.ONE_HDL_TEST_COMPILERS === "1" ? ["ghdl","bsc"] : [])],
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
  if (process.env.ONE_HDL_TEST_COMPILERS === "1") {
    assert.match(result.stdout,/GHDL and BSC diagnostics verified/);
    console.log("GHDL and BSC diagnostics verified");
  }
  if (process.env.ONE_HDL_TEST_DESIGN === "1") {
    assert.match(result.stdout,/Mixed interface checks verified/);
    console.log("Mixed interface checks verified");
    assert.match(result.stdout,/Mixed hierarchy verified/);
    console.log("Mixed hierarchy verified");
  }
  assert.match(result.stdout,/One HDL diagnostics host passed/);
  console.log("One HDL diagnostics host passed",host.sha256);
} finally {
  host.cleanup();
}
