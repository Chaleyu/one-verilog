import assert from "node:assert/strict";
import {test} from "node:test";
import {parseNavigationSource} from "../../dist/navigation/NavigationIndex.js";
import {completeHdl} from "../../dist/navigation/HdlCompletion.js";

const parse=(text,uri="file:///project/top.sv",language="systemverilog")=>parseNavigationSource(uri,text,language);

/** Split `text` at the `|` caret so completion sees the real editor offset. */
const atCaret=(marked)=>{
  const offset=marked.indexOf("|");
  assert.notEqual(offset,-1,"test text needs a completion caret");
  return {text:marked.slice(0,offset)+marked.slice(offset+1),offset};
};

const completeAt=(marked,project=[],uri="file:///project/top.sv",language="systemverilog")=>{
  const {text,offset}=atCaret(marked);
  const source=parse(text,uri,language);
  return completeHdl(source,offset,[source,...project]);
};

const names=(results)=>results.map(item=>item.target.symbol.name);
const kinds=(results)=>results.map(item=>`${item.target.symbol.name}:${item.kind}`);

test("local ports signals parameters instances types functions and tasks complete in the enclosing scope",()=>{
  const child=parse("module child(input logic a); endmodule","file:///project/child.sv");
  // The instance declaration is indexed only after a `;`, so it precedes the typedef block.
  const body=`module top #(parameter WIDTH=8)(input logic clk, output logic [7:0] data);
  wire ready;
  child u_child();
  typedef logic [3:0] nibble_t;
  function automatic int plus(input int a); return a; endfunction
  task reset(); endtask
  assign out = PREFIX|;
endmodule`;
  const complete=(prefix)=>kinds(completeAt(body.replace("PREFIX",prefix),[child]));
  assert.deepEqual(complete("cl"),["clk:port"]);
  assert.deepEqual(complete("da"),["data:port"]);
  assert.deepEqual(complete("re"),["ready:signal","reset:task"]);
  assert.deepEqual(complete("WI"),["WIDTH:parameter"]);
  assert.deepEqual(complete("u_"),["u_child:instance"]);
  assert.deepEqual(complete("ni"),["nibble_t:type"]);
  assert.deepEqual(complete("pl"),["plus:function"]);
});

test("local completion walks outward through the enclosing scope chain",()=>{
  const body="module top; logic value; function automatic int pick(); int local_only; return local_only + va|lue; endfunction endmodule";
  assert.deepEqual(kinds(completeAt(body)),["value:signal"]);
});

test("interface port and nested modport member completion works after a dot",()=>{
  const bus=parse("interface bus_if; logic clk; logic [7:0] data; modport master (input clk, output data); endinterface","file:///project/bus_if.sv");
  assert.deepEqual(kinds(completeAt("module top(bus_if bus);\n  assign a = bus.|;\nendmodule",[bus])),
    ["clk:signal","data:signal","master:modport"]);
  assert.deepEqual(kinds(completeAt("module top(bus_if bus);\n  assign a = bus.master.|;\nendmodule",[bus])),
    ["clk:modportMember","data:modportMember"]);
  assert.deepEqual(kinds(completeAt("module top(bus_if bus);\n  assign a = bus.master.cl|;\nendmodule",[bus])),
    ["clk:modportMember"]);
});

test("instance member completion resolves the instantiated module body",()=>{
  const child=parse("module child(input logic clk, output logic [7:0] data); endmodule","file:///project/child.sv");
  assert.deepEqual(kinds(completeAt("module top; child u_child(); assign out = u_child.|; endmodule",[child])),
    ["clk:port","data:port"]);
  assert.deepEqual(names(completeAt("module top; child u_child(); assign out = u_child.da|; endmodule",[child])),
    ["data"]);
});

test("package members complete after double colon with empty and non-empty prefixes",()=>{
  const pkg=parse("package cfg; parameter WIDTH=8; typedef logic [7:0] byte_t; function int clamp(input int a); return a; endfunction endpackage","file:///project/cfg.sv");
  assert.deepEqual(kinds(completeAt("module top; localparam X = cfg::|;\nendmodule",[pkg])),
    ["WIDTH:parameter","byte_t:type","clamp:function"]);
  assert.deepEqual(names(completeAt("module top; localparam X = cfg::WI|;\nendmodule",[pkg])),["WIDTH"]);
  const derived=parse("package derived; import cfg::*; export cfg::*; endpackage","file:///project/derived.sv");
  assert.deepEqual(names(completeAt("module top; localparam X = derived::|;\nendmodule",[pkg,derived])),
    ["WIDTH","byte_t","clamp"]);
  assert.deepEqual(names(completeAt("module top; localparam X = derived::WI|;\nendmodule",[pkg,derived])),["WIDTH"]);
});

test("module interface and program names still complete at the start of a statement",()=>{
  const child=parse("module child; endmodule","file:///project/child.sv");
  const bus=parse("interface child_bus; endinterface","file:///project/child_bus.sv");
  const testbench=parse("program child_tb; endprogram","file:///project/child_tb.sv");
  assert.deepEqual(kinds(completeAt("module top;\n  chi|\nendmodule",[child,bus,testbench])),
    ["child:module","child_bus:interface","child_tb:program"]);
});

test("comments strings directives numeric and escaped tokens never offer completions",()=>{
  const cases=[
    ["line comment","module top; // chi|\nendmodule"],
    ["block comment","module top; /* chi| */ endmodule"],
    ["string literal","module top; initial $display(\"chi|\"); endmodule"],
    ["macro directive","`define NAME chi|\nmodule top; endmodule"],
    ["macro invocation","module top; localparam X = `WID|; endmodule"],
    ["number literal dot","module top; localparam T = 1.|5; endmodule"],
    ["time literal","module top; localparam T = 10ns|; endmodule"],
    ["escaped identifier","module top; wire \\a.b| ; endmodule"],
    ["single colon","module top; initial begin case (x) 1: |\nendcase end endmodule"],
  ];
  for(const [label,marked] of cases) assert.deepEqual(completeAt(marked),[],label);
});

test("unresolved qualifiers are never guessed",()=>{
  assert.deepEqual(completeAt("module top; logic clk; assign out = unknown_thing.|; endmodule"),[]);
  assert.deepEqual(completeAt("module top; assign out = missing_instance.|; endmodule"),[]);
  assert.deepEqual(completeAt("module top; assign out = fetch_bus().|; endmodule"),[]);
});

test("duplicate project entries and re-exported members are deduplicated by uri and start",()=>{
  const pkg=parse("package cfg; parameter WIDTH=8; endpackage","file:///project/cfg.sv");
  const derived=parse("package derived; import cfg::*; export cfg::*; endpackage","file:///project/derived.sv");
  assert.deepEqual(kinds(completeAt("module top; localparam X = cfg::|;\nendmodule",[pkg,derived,pkg,derived])),
    ["WIDTH:parameter"]);
  assert.deepEqual(names(completeAt("module top; localparam X = derived::|;\nendmodule",[pkg,derived,pkg,derived])),
    ["WIDTH"]);
  const child=parse("module child; endmodule","file:///project/child.sv");
  assert.deepEqual(names(completeAt("module top;\n  chi|\nendmodule",[child,child])),["child"]);
});

test("completion results are capped at 200 deterministic symbols",()=>{
  const declarations=Array.from({length:205},(_,index)=>`parameter P${index}=0;`).join(" ");
  const pkg=parse(`package big_pkg; ${declarations} endpackage`,"file:///project/big.sv");
  const results=completeAt("module top; localparam X = big_pkg::|;\nendmodule",[pkg]);
  assert.equal(results.length,200);
  assert.equal(results[0].target.symbol.name,"P0");
  assert.equal(results[199].target.symbol.name,"P199");
  assert.equal(new Set(results.map(item=>`${item.target.source.uri}:${item.target.symbol.start}`)).size,200);
});

test("VHDL documents and VHDL project sources never receive local completions",()=>{
  const text="entity top is end entity; architecture rtl of top is signal CHI: bit; begin end architecture;";
  const document=parse(text,"file:///project/top.vhd","vhdl");
  assert.deepEqual(completeHdl(document,document.text.indexOf("CHI")+3,[document]),[]);
  const foreign=parse("entity child is end entity;","file:///project/child.vhd","vhdl");
  assert.deepEqual(completeAt("module top;\n  chi|\nendmodule",[foreign]),[]);
});
