import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { makeSlangPlan, createSlangConfig } from "../../dist/project/SlangPlan.js";
import { readSlangDesign, traceInstance } from "../../dist/project/SlangDesign.js";

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), "slang 工程 "));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = name => path.join(root, name);
  const put = (name, data) => writeFile(file(name),data);
  for (const name of ["inc A","inc B","lists"]) await mkdir(file(name));
  await put("inc A/config.svh", "module selected_a; endmodule\n");
  await put("inc B/config.svh", "module selected_b; endmodule\n");
  await put("leaf.sv", "module leaf; endmodule\n");
  await put("top.sv", '`include "config.svh"\nmodule top; leaf u();\n`ifdef ON\nselected_a a();\n`else\nselected_b b();\n`endif\nendmodule\n');
  await put("tb.sv", "module tb; top dut(); endmodule\n");
  await put("main.f", '-F lists/inner.f\n-f lists/last.f\n');
  await put("lists/inner.f", '-I "../inc A" -I "../inc B" -DON ../leaf.sv\n');
  await put("lists/last.f", 'leaf.sv top.sv\n');
  await put("test.xpr", `<Project>
    <FileSet Name="sources_1" Type="DesignSrcs">
      <Option Name="TopModule" Val="top"/><Option Name="IncludePath" Val="$PPRDIR/inc A;$PPRDIR/inc B"/>
      <Option Name="VerilogDefines" Val="ON"/><File Path="$PPRDIR/leaf.sv"/><File Path="$PPRDIR/top.sv"/>
      <File Path="$PPRDIR/lib.vhd"/><File Path="$PPRDIR/dsp.xci"/>
    </FileSet>
    <FileSet Name="sim_1" Type="SimulationSrcs"><Option Name="TopModule" Val="tb"/>
      <Option Name="VerilogDefines" Val="SIM"/><File Path="$PPRDIR/tb.sv"/></FileSet></Project>`);
  const plan = target => makeSlangPlan({root, generation: 1, source: target
    ? {kind:"xpr", file:file("test.xpr"),target}
    : {kind:"filelist",file:file("main.f")}, top:target ? undefined : "top"});
  return { root, file, put, plan };
}

test("XPR design and nested -F/-f agree, simulation has separate top and defines", async t => {
  const {file,plan} = await fixture(t);
  const design = await plan("design"), sim = await plan("simulation"), list = await plan();
  assert.deepEqual(design.issues, []);
  assert.deepEqual(design.args, ["-I",file("inc A"),"-I",file("inc B"),"-D","ON","--top","top",file("leaf.sv"),file("top.sv")]);
  assert.deepEqual(list.args,design.args);
  assert.deepEqual(sim.files,[...design.files,file("tb.sv")]);
  assert.deepEqual(sim.defines,["ON","SIM"]);
  assert.equal(sim.top,"tb");
  for (const skip of ["lib.vhd","dsp.xci","tb.sv"]) assert.ok(design.exclusions.some(x=>x.includes(skip)));
});

test("cycles, missing inputs, conflicts and unsupported flags block config creation", async t => {
  const {put, plan} = await fixture(t);
  await put("main.f","-f main.f -DDEBUG -DDEBUG=2 -unknown missing.sv");
  const value = await plan();
  for (const word of ["cycle","Missing","conflicting","unsupported"]) assert.match(value.issues.join(" "),new RegExp(word));
  await assert.rejects(createSlangConfig(value,plan));
});

test("preview detects changes, preserves existing files and refuses symlink destinations", async t => {
  const {file, put, plan} = await fixture(t);
  const value = await plan();
  await put("lists/last.f","top.sv\n");
  await assert.rejects(createSlangConfig(value,plan),/changed/);
  const next = await plan();
  await mkdir(file(".slang"));
  await put(".slang/server.json","user");
  await assert.rejects(createSlangConfig(next,plan),/EEXIST/);
  assert.equal(await readFile(file(".slang/server.json"),"utf8"),"user");
  await assert.rejects(readFile(file(next.build)),/ENOENT/);
  await rm(file(".slang"),{recursive:true});
  await symlink(file("inc A"),file(".slang"),"junction");
  await assert.rejects(createSlangConfig(next,plan),/symlink/);
});

const slang = process.env.HDL_SLANG_CLI;
function compile(args,cwd) {
  return readSlangDesign(execFileSync(slang,["-q","--disable-instance-caching","--ast-json-source-info","--ast-json","-",...args],
    {cwd,encoding:"utf8",stdio:["ignore","pipe","pipe"]}),cwd);
}
test("Slang reads generated response file and honors macro and include order", {skip: !slang}, async t => {
  const {file, plan, put, root} = await fixture(t);
  const value = await plan();
  await createSlangConfig(value,plan);
  const build = JSON.parse(await readFile(file(".slang/server.json"),"utf8")).build;
  assert.equal(compile(["-f",build],root).roots[0].children[1].type,"selected_a");
  await put("main.f",'-I "inc B" -I "inc A" leaf.sv top.sv');
  assert.equal(compile((await plan()).args,root).roots[0].children[1].type,"selected_b");
  await put("main.f",'-I "inc A" -I "inc B" leaf.sv top.sv');
  const wrong=await plan();
  assert.throws(()=>compile(wrong.args,root),/selected_b/);
});

test("real Slang instances, active generate, arrays, aliases, black boxes and signal graph", {skip: !slang}, () => {
  const design = compile(["--ignore-unknown-modules","test/fixtures/slang/design.sv"],process.cwd());
  const top = design.roots.find(s=>s.path==="top");
  const child = name=>top.children.find(x=>x.path==="top."+name);
  assert.deepEqual(child("x").parameters,["WIDTH=8"]);
  assert.deepEqual(child("y").parameters,["WIDTH=16"]);
  assert.deepEqual(child("x").children.map(x=>x.path),["top.x.smallpath"]);
  assert.deepEqual(child("y").children.map(x=>x.path),["top.y.wide"]);
  assert.deepEqual(child("g").children.map(x=>x.children[0].path),["top.g[0].u","top.g[1].u"]);
  assert.deepEqual(child("v").children.map(x=>x.path),["top.v[0]","top.v[1]"]);
  assert.equal(child("x").site.line,9);
  assert.equal(child("x").definition.line,2);
  assert.equal(design.signals.get("top.y.o").width,16);
  assert.equal(design.signals.get("top.x.o").width,8);
  const trace = name=>traceInstance(design,name).links.map(x=>x.edge);
  const drivers = trace("top.q").filter(e=>e.to==="top.q");
  assert.deepEqual(drivers.map(e=>e.from),["top.x.o","top.y.o"]);
  assert.deepEqual(trace("top.x.i").filter(e=>e.to==="top.x.i").map(e=>e.fromSlice),["[7:4]","[3:0]"]);
  assert.ok(trace("top.x.i").every(e=>!e.from.startsWith("top.y.")));
  assert.ok(trace("top.x.smallpath.b").some(e=>e.from==="top.b.bitdata" && e.to==="top.x.a.bitdata"));
  assert.ok(trace("top.z").some(e=>e.bidirectional));
  assert.equal(trace("aliases.a")[0].bidirectional,true);
  assert.ok(design.unresolved.some(e=>e.includes("black_box")));
  assert.ok(traceInstance(design,"aliases.a").reasons.some(e=>e.includes("black_box")));
  assert.ok(traceInstance(design,"top.d",1,1).reasons.length);
});

test("ascending concatenations and descending slices keep unrelated drivers and loads separate", {skip: !slang}, () => {
  const design = compile(["--ignore-unknown-modules","--top","split","test/fixtures/slang/design.sv"],process.cwd());
  const trace = name => traceInstance(design,"split."+name);
  assert.deepEqual(trace("a").links.map(l=>l.edge.from),["split.forward","split.bits","split.hi"]);
  assert.deepEqual(trace("lo").links.map(l=>l.edge.to),["split.bits","split.forward","split.b"]);
  assert.ok(trace("lo").reasons.some(reason => reason.includes("opaque")));
});

test("indexed project rejects independent compiler lists and truncation", async t => {
  const {root,file} = await fixture(t);
  const context = {truncated:true, diagnostics:[], orderedSources:[{path:file("leaf.sv")}],
    includeDirectories:[], defines:[], compilerFilelists:["main.f","lists/inner.f"].map(name => ({path:file(name),nestedFilelists:[]}))};
  const plan = await makeSlangPlan({root,generation:2,source:{kind:"project",context}});
  assert.match(plan.issues.join(" "),/Truncated.*independent filelists/);
});
