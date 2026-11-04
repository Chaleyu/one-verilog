import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdirSync,readFileSync,writeFileSync,existsSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createInstalledVsixHost} from './vscode-host-vsix.mjs';

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const manifest=JSON.parse(readFileSync(path.join(root,'package.json'),'utf8'));
const host=createInstalledVsixHost({vsixPath:process.argv[2]??path.join(root,'one-verilog-1.0.0.vsix'),manifest,temporaryPrefix:'one-verilog-ordinary-'});
const workspace=path.join(host.temporaryRoot,'ordinary-project');
mkdirSync(workspace);
const foreign=path.join(host.temporaryRoot,'unrelated-project');
mkdirSync(foreign);
writeFileSync(path.join(foreign,'child.sv'),'module child(input bit unrelated); endmodule\n');
const workspaceFile=path.join(host.temporaryRoot,'ordinary.code-workspace');
writeFileSync(workspaceFile,JSON.stringify({folders:[{path:workspace},{path:foreign}]}));
writeFileSync(path.join(workspace,'child.sv'),'// Clock input\nmodule child(input logic clk); endmodule\n');
writeFileSync(path.join(workspace,'top.sv'),'module top; logic clock; child dut(.clk(clock)); assign out=(clock); endmodule\n');
writeFileSync(path.join(workspace,'child.vhd'),'entity child_vhdl is port(clk: in bit); end entity;\n');
writeFileSync(path.join(workspace,'top.vhd'),'entity top is end entity; architecture rtl of top is begin dut: entity work.child_vhdl port map(clk=>clock); end architecture;\n');
writeFileSync(path.join(workspace,'pin_top.v'),"module pin_top(output led); assign led=1'b1; endmodule\n");
writeFileSync(path.join(workspace,'pins.csv'),'port,package_pin,direction,kind,iostandard,bank\nled,U16,output,io,LVCMOS33,35\n');
writeFileSync(path.join(workspace,'pincheck.json'),JSON.stringify({schema_version:1,part:'xc7a35tcpg236-1',
  pins:'pins.csv',banks:{'35':3.3},vivado_version:'2026.1',implementation:{top:'pin_top',sources:['pin_top.v']}}));
const output=path.join(host.temporaryRoot,'result.json');
const runId=new Date().toISOString().replace(/[:.]/gu,'-');
const evidence=path.join(root,'.research',`ordinary-install-${runId}.json`);
const invocation=host.launchArguments({extensionTestsPath:path.join(root,'test/ordinary-install/index.cjs'),workspace:workspaceFile});
// No trust bypass, tool paths, filelists or user/workspace settings are injected.
const run=spawnSync(host.codeExecutable,invocation,{cwd:host.temporaryRoot,encoding:'utf8',timeout:120_000,windowsHide:true,
  env:{...process.env,PATH:path.join(process.env.SystemRoot??'C:/Windows','System32'),
    HDL_ORDINARY_EXTENSION:host.extensionRoot,HDL_ORDINARY_WORKSPACE:workspace,HDL_ORDINARY_OUTPUT:output}});
const report=existsSync(output)?JSON.parse(readFileSync(output,'utf8')):{passed:false,error:run.error?.message??'No host report'};
const audit={...report,vsixSha256:host.sha256,installedRoot:host.extensionRoot,exitCode:run.status,stderr:run.stderr?.slice(-3000),temporaryRoot:host.temporaryRoot};
if(run.status!==null){host.cleanup();audit.cleaned=true;}else audit.cleaned=false;
mkdirSync(path.dirname(evidence),{recursive:true});writeFileSync(evidence,JSON.stringify(audit,null,2)+'\n');
console.log(JSON.stringify({evidence,...audit}));
assert.equal(run.status,0,report.error);assert.equal(report.passed,true,report.error);
