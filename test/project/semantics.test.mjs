import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { factorySites, relatedLocations } from "../../dist/project/SlangSemantics.js";
import { makeSlangPlan } from "../../dist/project/SlangPlan.js";
import { compileInstances, preprocessSlang } from "../../dist/project/SlangCompiler.js";

test("UVM registrations, parameterized create calls, overrides and run_test use source locations", () => {
  const sites = factorySites("agent.svh",[
    '// `uvm_component_utils(fake)',
    '/* `uvm_component_utils(fake) */ string s="fake::type_id::create()";',
    '`uvm_component_param_utils_begin(pkg::agent#(int))',
    '`uvm_object_utils(packet)',
    'object = pkg::agent#(cfg#(int))::type_id::create("x");',
    'packet::type_id::set_type_override(new_packet::get_type());',
    'run_test("smoke_test");',
    'typedef uvm_object_registry#(pkg::packet,"packet") type_id;',
    'factory.set_type_override_by_name("packet","replacement");',
  ].join("\n"));
  assert.deepEqual(sites.map(s=>[s.label,s.site.line]),[
    ["pkg::agent",3],["packet",4],["pkg::agent#(cfg#(int))",5],["packet",6],["smoke_test",7],
    ["pkg::packet",8],["packet",9],["replacement",9],
  ]);
  assert.match(sites[3].relation,/override/);
});

const cli = process.env.HDL_SLANG_CLI;
async function project(t, sources) {
  const root = await mkdtemp(path.join(tmpdir(),"semantic project "));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const file = path.join(root,"files.f");
  await writeFile(file,Object.keys(sources).filter(n=>n.endsWith(".sv")).join("\n")+"\n");
  for (const [name,text] of Object.entries(sources)) await writeFile(path.join(root,name),text);
  return makeSlangPlan({ root, generation:1, source:{kind:"filelist",file} });
}
test("real compiler distinguishes homonyms across files, imports, transitive inheritance and modports", {skip:!cli},async t=>{
  const plan = await project(t,{
    "base.sv": "package a; class base #(type T=int); T data; virtual task send(); endtask endclass endpackage",
    "other.sv":"package b; class base; int unrelated; endclass endpackage",
    "child.sv":"package c; class driver extends a::base#(bit); endclass class agent extends driver; endclass endpackage",
    "top.sv":'interface bus; logic v; modport source(output v); endinterface\nmodule leaf(bus.source pins); import c::agent; agent d; initial begin d=new; d.send(); pins.v=d.data; end endmodule\nmodule top;bus io();leaf u(io);endmodule',
  });
  const {semantics:index} = await compileInstances(plan,cli,new AbortController().signal);
  const lookup = name => {
    const found = [...index.symbols.values()].find(s=>s.label===name);
    assert.ok(found,"missing "+name);
    return relatedLocations(index,found.id);
  };
  assert.equal(index.truncated,false);
  const agent = lookup("c::agent");
  assert.ok(agent.some(s=>s.label==="a::base#(bit)" && s.site.file.endsWith("base.sv")));
  assert.ok(agent.some(s=>s.label==="a::base#(bit)::data"));
  assert.ok(!agent.some(s=>s.label.startsWith("b::")));
  assert.ok(agent.some(s=>s.relation==="ExplicitImport · import"));
  assert.ok(lookup("a::base#(bit)").some(s=>s.label==="c::agent"));
  assert.ok(lookup("a::base#(bit)::send").some(s=>s.relation==="Call · subroutine" && s.site.file.endsWith("top.sv")));
  assert.ok(lookup("top::bus::source").some(s=>s.relation.includes("ModportPort Out")));
  assert.ok(lookup("top::leaf::pins")[0].relation.includes("bus.source"));
});

test("real preprocessor handles nested macros, default parameters, token concatenation and includes", {skip:!cli},async t=>{
  const contents = await readFile("test/fixtures/slang/classes.sv","utf8");
  const plan = await project(t,{"check.sv":'`include "lib.svh"\n',"lib.svh":contents});
  const controller = new AbortController();
  const expanded = await preprocessSlang(plan,cli,controller.signal);
  assert.match(expanded,/int payload_count/);
  assert.doesNotMatch(expanded,/`DECLARE/);
  controller.abort();
  await assert.rejects(preprocessSlang(plan,cli,controller.signal),{name:"AbortError"});
});

test("Slang filelists support explicit timescales without accepting injected options",async t=>{
  const plan=await project(t,{"top.sv":"module top; endmodule"});
  const options={root:plan.root,generation:2,source:{kind:"filelist",file:plan.source}};
  for (const input of ["--timescale 1ns/1ps","--timescale=1ns/1ps"]) {
    await writeFile(plan.source,input+"\ntop.sv\n");
    const parsed=await makeSlangPlan(options);
    assert.deepEqual(parsed.issues,[]);
    assert.deepEqual(parsed.args.slice(0,2),["--timescale","1ns/1ps"]);
  }
  await writeFile(plan.source,"--timescale=invalid\ntop.sv\n");
  assert.match((await makeSlangPlan(options)).issues.join("\n"),/timescale/);
});
