import assert from "node:assert/strict";
import {test} from "node:test";
import {findInactiveInstances, preprocessConditionals} from "../../dist/project/Preprocessor.js";
import {buildHierarchy} from "../../dist/project/StaticProjectIndex.js";

const source=(text)=>({path:"/p/top.sv",text});
const span=(line=0,column=0,offset=0)=>({start:{line,column,offset,byteOffset:offset},end:{line,column:column+1,offset:offset+1,byteOffset:offset+1}});
const declaration=(instances,inactiveInstances)=>({
  id:"module|top|/p/top.sv",name:"top",kind:"module",language:"systemverilog",filePath:"/p/top.sv",
  nameSpan:span(),declarationSpan:span(),parameters:[],ports:[],instances,unresolved:[],
  ...(inactiveInstances === undefined ? {} : {inactiveInstances}),
});

test("evaluates ifdef, ifndef, elsif, else and nested branches",()=>{
 const text=[
  "module top;",
  "`ifdef USE_A",
  "  a u_a();",
  "`elsif USE_B",
  "  b u_b();",
  "`else",
  "  c u_c();",
  "`endif",
  "endmodule",
 ].join("\n");
 assert.deepEqual([...preprocessConditionals(text,[]).inactiveLines].sort((a,b)=>a-b),[3,5]);
 assert.deepEqual([...preprocessConditionals(text,["USE_B"]).inactiveLines].sort((a,b)=>a-b),[3,7]);
 assert.deepEqual([...preprocessConditionals(text,["USE_A"]).inactiveLines].sort((a,b)=>a-b),[5,7]);
});

test("finds instance ghosts in inactive module branches only",()=>{
 const text=[
  "module top;",
  "`ifdef USE_CHILD",
  "  child u_child(.clk(clk));",
  "`else",
  "  other u_other();",
  "`endif",
  "  assign x = fn();",
  "endmodule",
 ].join("\n");
 const none=findInactiveInstances(source(text),[]);
 assert.deepEqual(none.map((ghost)=>ghost.instance.name),["u_child"]);
 assert.equal(none[0].instance.inactive,true);
 const enabled=findInactiveInstances(source(text),["USE_CHILD"]);
 assert.deepEqual(enabled.map((ghost)=>ghost.instance.name),["u_other"]);
});

test("hierarchy keeps inactive ghosts gray and separate from resolved nodes",()=>{
 const instance={
  name:"u_inactive",typeName:"child",filePath:"/p/top.sv",declarationSpan:span(),nameSpan:span(),typeSpan:span(),
  parameterBindings:[],connections:[],elaboration:"conditional",origin:"explicit",unresolved:[],inactive:true,
 };
 const result=buildHierarchy([declaration([], [instance])],declaration([]).id);
 assert.equal(result.nodes.length,1);
 const ghost=result.nodes[0].children[0];
 assert.equal(ghost.inactive,true);
 assert.equal(ghost.state,"unresolved");
 assert.match(ghost.label,/inactive ifdef/);
});
