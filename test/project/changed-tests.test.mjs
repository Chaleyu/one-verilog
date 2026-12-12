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
