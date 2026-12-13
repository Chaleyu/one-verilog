import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { testsForChanges, runSimulationSteps } from "../../dist/project/ChangedTests.js";
import { analyzeImpact } from "../../dist/project/ImpactAnalysis.js";
import { generateSimulationTask } from "../../dist/generation/SimulationTask.js";

const file = name => path.resolve("example",name);
const decl = (name,child) => ({ id:name, filePath:file(name+".sv"), kind:"module", name, language:"systemverilog",
  instances:child ? [{name:"dut",typeName:child}] : [] });
const analysis = analyzeImpact([decl("dut"),decl("tb_main","dut"),decl("tb_other")]);
const inputs = new Map([
  [file("dut.sv"),"import settings::*; module dut; endmodule"],
  [file("settings.sv"),'package settings; `include "defs.svh"\nendpackage'],
  [file("inc/defs.svh"),'`include "defs.svh"'],
  [file("tb_other.sv"),'// settings::x\nmodule tb_other; initial $display("settings::x"); endmodule'],
]);

test("tracks saved headers through packages and instances, keeping each test once", () => {
  const changed = [file("inc/defs.svh"),file("dut.sv")];
  const result = testsForChanges(analysis,inputs,[file("inc")],changed);
  assert.deepEqual(result.map(t=>t.name),["tb_main"]);
  assert.deepEqual(result[0].causes,changed);
  assert.equal(result[0].chainText,"tb_main -> dut");
  assert.deepEqual(testsForChanges(analysis,inputs,[],[file("tb_main.sv")]).map(t=>t.name),["tb_main"]);
  assert.deepEqual(testsForChanges(analysis,inputs,[],[file("outside.sv")]),[]);
});

test("a cancelled or failed compilation never runs a stale simulation",async () => {
  for (const exit of [1,undefined,127]) {
    const seen = [];
    await assert.rejects(runSimulationSteps([{label:"compile"},{label:"run"}],async step => {
      seen.push(step.label); return exit;
    }),/compile/);
    assert.deepEqual(seen,["compile"]);
  }
});

test("an affected testbench actually compiles and simulates with Icarus", {
  skip:spawnSync("iverilog",["-V"]).status!==0 || spawnSync("vvp",["-V"]).status!==0,
},async t => {
  const root = await mkdtemp(path.join(tmpdir(),"affected test "));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const [affected] = testsForChanges(analysis,inputs,[],[file("dut.sv")]);
  await writeFile(path.join(root,"design.sv"),'module dut; initial $display("executed"); endmodule\nmodule tb_main; dut u(); endmodule\n');
  const task = generateSimulationTask({language:"systemverilog",top:affected.name,files:["design.sv"]});
  const output = [];
  await runSimulationSteps(JSON.parse(task.content).tasks,async step=>{
    const args = step.args.map(x=>x.replace("${workspaceFolder}",root));
    const result = spawnSync(step.command,args,{cwd:root,encoding:"utf8"});
    output.push(result.stdout);
    return result.status;
  });
  assert.match(output.join(""),/executed/);
});

import { DependencyCache, coveredChanges } from "../../dist/project/ChangedTests.js";
import { simulationDiagnostics, executeSimulationStep, changedWaves } from "../../dist/project/SimulationResults.js";

test("partial selection retains shared changes until all dependent tests pass", () => {
  const tests = [{declarationId:"left",causes:["input","shared"]},{declarationId:"right",causes:["shared"]}];
  assert.deepEqual(coveredChanges(tests,[]),[]);
  assert.deepEqual(coveredChanges(tests,["left"]),["input"]);
  assert.deepEqual(coveredChanges(tests,["left","right"]),["input","shared"]);
});

test("dependency cache reuses unchanged files and replaces stale include and package edges",async t=>{
  const root = await mkdtemp(path.join(tmpdir(),"impact-"));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const f = path.join(root,"sample.sv");
  const cache = new DependencyCache();
  const collect = async () => (await cache.collect([f],()=>{})).get(f);
  await writeFile(f,'`include "first.svh"\nimport one::*;');
  const first = await collect();
  assert.deepEqual(first.imports,["one"]);
  assert.equal(first,await collect());
  await writeFile(f,'import second::*;\n');
  const second = await collect();
  assert.deepEqual(second.includes,[]);
  assert.deepEqual(second.imports,["second"]);
  cache.invalidate(f);
  assert.notEqual(second,await collect());
  await assert.rejects(cache.collect([f],()=>{throw new Error("stale")}),/stale/);
});

test("wave links exclude unchanged and removed files",()=>{
  const before = new Map([["unchanged.vcd","1"],["rewrite.fst","2"],["gone.vcd","3"]]);
  assert.deepEqual([...changedWaves(before,new Map([["unchanged.vcd","1"],["rewrite.fst","4"],["new.vcd","9"]]))],
    [["rewrite.fst","4"],["new.vcd","9"]]);
});

test("simulation diagnostics include runtime and Vivado locations and reject external files",()=>{
  const parsed = simulationDiagnostics([
    "ERROR: tb.sv:19: bad handshake",
    "FATAL: ../external.sv:1: unrelated",
    "rtl/a.v:12: syntax error",
    "WARNING: [VRFC 10-11] unknown label [dir/b.sv:2]",
  ].join("\n"),path.resolve("example"));
  assert.deepEqual(parsed.map(d=>[path.basename(d.path),d.line,d.severity]).sort(),
    [["a.v",12,"error"],["b.sv",2,"warning"],["tb.sv",19,"error"]]);
});

test("a failed assertion at exit 0 and cancellation are recorded separately",async ()=>{
  const step = {label:"simulate",command:process.execPath,args:["-e",'console.log("ERROR: test.sv:5: mismatched")']};
  const signal = new AbortController();
  const failed = await executeSimulationStep(process.cwd(),step,signal.signal);
  assert.equal(failed.exitCode,0);
  assert.equal(failed.status,"failed");
  assert.equal(failed.diagnostics[0].line,5);
  signal.abort();
  assert.equal((await executeSimulationStep(process.cwd(),step,signal.signal)).status,"cancelled");
});

test("actual Icarus and vvp produce a fresh trace and a runtime source error", {
  skip:spawnSync("iverilog",["-V"]).status!==0 || spawnSync("vvp",["-V"]).status!==0,
},async t=>{
  const root = await mkdtemp(path.join(tmpdir(),"test system "));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await writeFile(path.join(root,"tb.sv"),'module tb; reg a = 0; initial begin\n$dumpfile("trace.vcd"); $dumpvars(0,tb); #1 a=1;\n$error("bad edge"); #1 $finish; end endmodule');
  const {tasks} = JSON.parse(generateSimulationTask({language:"systemverilog",top:"tb",files:["${workspaceFolder}/tb.sv"]}).content);
  const signal = new AbortController().signal;
  const build = await executeSimulationStep(root,tasks[0],signal);
  assert.equal(build.status,"passed",build.output);
  const run = await executeSimulationStep(root,tasks[1],signal);
  assert.equal(run.status,"failed");
  assert.equal(run.diagnostics[0].line,3);
  assert.equal(path.resolve(run.diagnostics[0].path),path.resolve(root,"tb.sv"));
  const {stat} = await import("node:fs/promises");
  assert.ok((await stat(path.join(root,"trace.vcd"))).size>0);
});

test("Core test paths augment static results, and dynamic UVM expands the regression", async () => {
  const { reconcileTests } = await import("../../dist/project/ChangedTests.js");
  const { pathToFileURL } = await import("node:url");
  const uri = name => pathToFileURL(file(name)).href;
  const hit = {test:"tb_main",uri:uri("tb_main.sv"),path:["settings.sv","dut.sv","tb_main.sv"].map(uri)};
  const impact = {matches:[hit],broaden:false,reasons:[]};
  const run = value => reconcileTests(analysis,[],[file("settings.sv")],value,file("."));
  assert.deepEqual(run(impact).tests[0].corePaths,[[file("settings.sv"),file("dut.sv"),file("tb_main.sv")]]);
  assert.equal(run(impact).tests.length,1);
  assert.equal(run({...impact,broaden:true,reasons:["dynamic-uvm"]}).tests.length,2);
  assert.equal(run(undefined).tests.length,2);
  assert.equal(reconcileTests(analysis,[],[],undefined,file(".")).tests.length,0);
});

test("cancelling a running simulator releases its process group", {skip:process.platform==="win32"},async t=>{
  const {readFile}=await import("node:fs/promises");
  const root=await mkdtemp(path.join(tmpdir(),"simulation cancel "));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const controller=new AbortController();
  const launch=[
    "const cp=require('node:child_process');",
    "const child=cp.spawn(process.execPath,['-e','setTimeout(()=>{},8000)']);",
    "require('node:fs').writeFileSync('pids',JSON.stringify([process.pid,child.pid]));",
    "setTimeout(()=>{},8000);"
  ].join("\n");
  const task=executeSimulationStep(root,{label:"simulate",command:process.execPath,args:["-e",launch]},controller.signal);
  const pause=()=>new Promise(resolve=>setTimeout(resolve,30));
  let pids;
  try{
    for(let i=0;i<100 && !pids;i++){
      await pause();
      try{pids=JSON.parse(await readFile(path.join(root,"pids"),"utf8"));}
      catch(e){if(e.code!=="ENOENT")throw e;}
    }
    assert.equal(pids?.length,2);
  }finally{controller.abort();}
  assert.equal((await task).status,"cancelled");
  const gone=pid=>{try{process.kill(pid,0);return false;}catch(e){if(e.code!=="ESRCH")throw e;return true;}};
  for(let i=0;i<90&&!pids.every(gone);i++)await pause();
  assert.ok(pids.every(gone));
});
