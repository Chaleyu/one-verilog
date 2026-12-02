import assert from "node:assert/strict";
import {test} from "node:test";
import {buildSignalHints} from "../../dist/project/SignalTraceHints.js";

const span=(line=0,column=0)=>({start:{line,column,offset:0,byteOffset:0},end:{line,column:column+1,offset:1,byteOffset:1}});
const port=(name,direction)=>({name,direction,nameSpan:span(),declarationText:`${direction} ${name}`,declarationSpan:span(),packedDimensions:[],unpackedDimensions:[],inherited:false});
const connection=(name,expression,line=1)=>({kind:"named",position:0,portName:name,portNameSpan:span(line,4),expression:{text:expression,...span(line,8)},span:span(line,2)});
const binding=(name,value,line=1)=>({kind:"named",position:0,name,nameSpan:span(line,3),expression:{text:value,...span(line,5)},span:span(line,1)});
const instance=(name,typeName,connections=[],parameterBindings=[])=>({name,typeName,filePath:"/p/top.sv",declarationSpan:span(),nameSpan:span(),typeSpan:span(),parameterBindings,connections,elaboration:"explicit",origin:"explicit",unresolved:[]});
const declaration=(name,filePath,ports=[],instances=[])=>({id:`module|${name}|${filePath}`,name,kind:"module",language:"systemverilog",filePath,nameSpan:span(),declarationSpan:span(),parameters:[],ports,instances,unresolved:[]});

test("emits arrows for input output and inout, plus a parameter dot",()=>{
 const child=declaration("child","/p/child.sv",[port("clk","input"),port("data","output"),port("bus","inout")]);
 const top=declaration("top","/p/top.sv",[port("clk","input")],[
  instance("u_child","child",[
   connection("clk","clk"),connection("data","data"),connection("bus","bus"),
  ],[binding("WIDTH","8")]),
 ]);
 const hints=buildSignalHints([top,child],"/p/top.sv");
 assert.deepEqual(hints.map((hint)=>[hint.kind,hint.label,hint.portName ?? hint.parameterName]),[
  ["parameter","●","WIDTH"],
  ["direction","←","clk"],
  ["direction","→","data"],
  ["direction","↔","bus"],
 ]);
 assert.equal(hints.find((hint)=>hint.kind==="direction" && hint.portName==="clk").signal,"clk");
});

test("range filters and unknown declarations still emit a question arrow",()=>{
 const top=declaration("top","/p/top.sv",[],[instance("u_missing","missing",[connection("clk","clk",5)])]);
 assert.deepEqual(buildSignalHints([top],"/p/top.sv",{startLine:0,endLine:2}),[]);
 const hints=buildSignalHints([top],"/p/top.sv");
 assert.equal(hints[0].label,"?");
});
