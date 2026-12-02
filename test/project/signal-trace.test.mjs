import assert from "node:assert/strict";
import {test} from "node:test";
import {traceSignal} from "../../dist/project/SignalTrace.js";

const span=(line=0,column=0,offset=0)=>({start:{line,column,offset,byteOffset:offset},end:{line,column:column+1,offset:offset+1,byteOffset:offset+1}});
const port=(name,direction)=>({name,direction,nameSpan:span(),declarationText:`${direction} ${name}`,declarationSpan:span(),packedDimensions:[],unpackedDimensions:[],inherited:false});
const connection=(portName,expression,line=0)=>({kind:"named",position:0,portName,portNameSpan:span(line,4),expression:{text:expression,...span(line,8)},span:span(line,2)});
const binding=(name,expression)=>({kind:"named",position:0,name,nameSpan:span(0,2),expression:{text:expression,...span(0,3)},span:span(0,1)});
const instance=(name,typeName,connections=[],parameterBindings=[])=>({name,typeName,filePath:"/p/top.sv",declarationSpan:span(),nameSpan:span(),typeSpan:span(),parameterBindings,connections,elaboration:"explicit",origin:"explicit",unresolved:[]});
const declaration=(name,filePath,ports=[],instances=[])=>({id:`module|${name}|${filePath}`,name,kind:"module",language:"systemverilog",filePath,nameSpan:span(),declarationSpan:span(),parameters:[],ports,instances,unresolved:[]});

test("traces direct, renamed, inout and nested connections with directions",()=>{
 const child=declaration("child","/p/child.sv",[port("clk","input"),port("clock","input"),port("data","output"),port("bus","inout")]);
 const grand=declaration("grand","/p/grand.sv",[port("clk","input")]);
 child.instances.push(instance("u_grand","grand",[connection("clk","clk",4)]));
 const top=declaration("top","/p/top.sv",[port("clk","input"),port("data","output"),port("bus","inout")],[
  instance("u_child","child",[connection("clk","clk"),connection("clock","clk"),connection("data","data"),connection("bus","bus")],[])
 ]);
 const result=traceSignal([top,child,grand],top.id,"clk");
 assert.equal(result.direction,"input");
 assert.equal(result.links.length,2);
 assert.equal(result.links[0].direction,"input");
 assert.equal(result.links[0].renamed,false);
 assert.equal(result.links[0].children[0].portName,"clk");
 assert.equal(result.links[1].renamed,true);
});

test("marks inout as bidirectional and preserves parameter overrides",()=>{
 const child=declaration("child","/p/child.sv",[port("bus","inout")]);
 const top=declaration("top","/p/top.sv",[port("bus","inout")],[
  instance("u_child","child",[connection("bus","bus")],[binding("WIDTH","8")]),
 ]);
 const result=traceSignal([top,child],top.id,"bus");
 assert.equal(result.links[0].direction,"inout");
 assert.deepEqual(result.links[0].parameters.map((p)=>[p.name,p.value]),[["WIDTH","8"]]);
});

test("does not follow complex expressions and reports missing child declarations",()=>{
 const top=declaration("top","/p/top.sv",[port("clk","input")],[
  instance("u_missing","missing",[connection("clk","clk")]),
  instance("u_expr","expr",[connection("clk","{a,b}")]),
 ]);
 const middle=traceSignal([top],top.id,"clk");
 assert.equal(middle.links.length,0);
 assert.equal(middle.unresolved.length,1);
});

test("stops recursive traces at the depth limit",()=>{
 const leaf=declaration("leaf","/p/leaf.sv",[port("clk","input")]);
 const top=declaration("top","/p/top.sv",[port("clk","input")],[
  instance("u_mid","mid",[connection("clk","clk")]),
 ]);
 const mid=declaration("mid","/p/mid.sv",[port("clk","input")],[
  instance("u_leaf","leaf",[connection("clk","clk")]),
 ]);
 const result=traceSignal([top,mid,leaf],top.id,"clk",{maxDepth:1});
 assert.equal(result.truncated,true);
});
