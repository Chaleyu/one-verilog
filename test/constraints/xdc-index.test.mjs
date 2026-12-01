import assert from "node:assert/strict";
import {test} from "node:test";
import {indexXdcFiles, xdcConstraintsForPort} from "../../dist/constraints/XdcIndex.js";

const file=(text,path="/p/constrs/pins.xdc")=>({path,text});

test("indexes package pin and iostandard with bracketed get_ports",()=>{
 const index=indexXdcFiles([file([
  'set_property PACKAGE_PIN AB12 [get_ports {clk}]',
  'set_property IOSTANDARD LVCMOS33 [get_ports {clk}]',
 ].join("\n"))]);
 const entry=xdcConstraintsForPort(index,"clk")[0];
 assert.equal(index.diagnostics.length,0);
 assert.equal(entry.packagePin.value,"AB12");
 assert.equal(entry.iostandard.value,"LVCMOS33");
 assert.equal(entry.locations.length,2);
});

test("indexes dict properties, bus bits and create_clock",()=>{
 const index=indexXdcFiles([file([
  'set_property -dict { PACKAGE_PIN Y4 IOSTANDARD LVCMOS18 } [get_ports {data[0]}]',
  'create_clock -name sys_clk -period 10.000 [get_ports clk]',
 ].join("\n"))]);
 assert.equal(index.diagnostics.length,0);
 const data=xdcConstraintsForPort(index,"data")[0];
 assert.equal(data.port,"data[0]");
 assert.equal(data.packagePin.value,"Y4");
 assert.equal(data.iostandard.value,"LVCMOS18");
 const clk=xdcConstraintsForPort(index,"clk")[0];
 assert.equal(clk.clock.name,"sys_clk");
 assert.equal(clk.clock.periodNs,"10.000");
 assert.equal(clk.clock.location.line,2);
});

test("ignores comments and quoted hashes; reports multiple targets",()=>{
 const index=indexXdcFiles([file([
  '# set_property PACKAGE_PIN A1 [get_ports fake]',
  'set_property PACKAGE_PIN A2 [get_ports {a}] ; set_property IOSTANDARD LVCMOS33 [get_ports {a b}]',
  'set_property IOSTANDARD LVCMOS18 [get_ports "quoted#port"] # trailing',
 ].join("\n"))]);
 assert.ok(index.diagnostics.some((item)=>item.line===2));
 assert.equal(xdcConstraintsForPort(index,"fake").length,0);
 assert.equal(xdcConstraintsForPort(index,"a")[0].packagePin.value,"A2");
 assert.equal(xdcConstraintsForPort(index,"quoted#port")[0].iostandard.value,"LVCMOS18");
});

test("returns multiple locations deterministically for duplicate constraints",()=>{
 const index=indexXdcFiles([
  file('set_property PACKAGE_PIN B1 [get_ports clk]','/p/z.xdc'),
  file('set_property PACKAGE_PIN B2 [get_ports clk]','/p/a.xdc'),
 ]);
 const entries=xdcConstraintsForPort(index,"clk");
 assert.equal(entries.length,1);
 assert.deepEqual(entries[0].locations.map((item)=>item.path),["/p/a.xdc","/p/z.xdc"]);
});
