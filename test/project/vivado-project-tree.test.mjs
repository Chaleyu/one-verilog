import assert from "node:assert/strict";
import {test} from "node:test";
import {buildProjectTree} from "../../dist/project/VivadoProjectTree.js";

const span=(line=0,column=0,offset=0)=>({
  start:{line,column,offset,byteOffset:offset},
  end:{line,column:column+1,offset:offset+1,byteOffset:offset+1},
});
const declaration=(name,filePath,instances=[])=>({
  id:`module|${name}|${filePath}`,name,kind:"module",language:"systemverilog",filePath,
  nameSpan:span(),declarationSpan:span(),parameters:[],ports:[],instances,unresolved:[],
});
const instance=(name,typeName,filePath)=>({
  name,typeName,filePath,declarationSpan:span(),nameSpan:span(),typeSpan:span(),
  parameterBindings:[],connections:[],elaboration:"explicit",origin:"explicit",unresolved:[],
});
const project=(overrides={})=>({
  xprPath:"/project/demo.xpr",projectDirectory:"/project",projectName:"demo",top:"top",
  sources:[
    {path:"/project/rtl/top.sv",language:"systemverilog",fileSet:"sources_1",fileSetType:"DesignSrcs"},
    {path:"/project/rtl/child.sv",language:"systemverilog",fileSet:"sources_1",fileSetType:"DesignSrcs"},
    {path:"/project/rtl/defs.vh",language:"verilog",fileSet:"sources_1",fileSetType:"DesignSrcs"},
    {path:"/project/sim/tb_top.sv",language:"systemverilog",fileSet:"sim_1",fileSetType:"SimulationSrcs"},
  ],
  constraintFiles:["/project/constrs/pins.xdc","/project/constrs/timing.xdc"],
  ipFiles:[{path:"/project/ip/dds_nco_2phase.xci",fileSet:"sources_1",kind:"ip"}],
  blockDesignFiles:[],includeDirectories:[],defines:[],diagnostics:[],
  ...overrides,
});
const snapshot=(declarations,topDeclarationId="module|top|/project/rtl/top.sv")=>({
  root:"/project",generation:1,status:"ready",sources:[],declarations,
  diagnostics:[],topDeclarationId,truncated:false,
});
const topDeclaration=declaration("top","/project/rtl/top.sv",[
  instance("dds_nco_2phase_even_inst","dds_nco_2phase","/project/rtl/top.sv"),
  instance("u_child","child","/project/rtl/top.sv"),
]);
const childDeclaration=declaration("child","/project/rtl/child.sv");
const hierarchy=[{
  key:"top",label:"top",declarationId:topDeclaration.id,state:"resolved",children:[
    {key:"top/0:dds",label:"dds_nco_2phase_even_inst : dds_nco_2phase [unresolved]",instance:instance("dds_nco_2phase_even_inst","dds_nco_2phase","/project/rtl/top.sv"),state:"unresolved",detail:"No module declaration is visible",children:[]},
    {key:"top/1:child",label:"u_child : child",declarationId:childDeclaration.id,instance:instance("u_child","child","/project/rtl/top.sv"),state:"resolved",children:[]},
  ],
}];

test("builds Vivado design, constraints and simulation sections",()=>{
  const nodes=buildProjectTree({root:"/project",snapshot:snapshot([topDeclaration,childDeclaration]),hierarchy,project:project()});
  assert.deepEqual(nodes.map((node)=>node.label),["Design Sources","Constraints","Simulation Sources"]);
  const design=nodes[0];
  assert.deepEqual(design.children.map((node)=>node.label),[
    "Verilog Header",
    "top (top.sv)",
  ]);
  assert.equal(design.children[0].children[0].label,"defs.vh");
  const top=design.children[1];
  assert.deepEqual(top.children.map((node)=>node.label),[
    "dds_nco_2phase_even_inst : dds_nco_2phase (IP)",
    "u_child : child",
  ]);
  assert.equal(top.children[0].artifact,"IP");
  assert.equal(top.children[1].kind,"instance");
  assert.deepEqual(nodes[1].children.map((node)=>node.label),["pins.xdc","timing.xdc"]);
  assert.deepEqual(nodes[2].children.map((node)=>node.label),["sim_1"]);
  assert.deepEqual(nodes[2].children[0].children.map((node)=>node.label),["tb_top.sv"]);
});

test("falls back to the instance hierarchy when no xpr is bound",()=>{
  const nodes=buildProjectTree({root:"/project",snapshot:snapshot([topDeclaration,childDeclaration]),hierarchy});
  assert.deepEqual(nodes.map((node)=>node.label),["top"]);
  assert.deepEqual(nodes[0].children.map((node)=>node.label),[
    "dds_nco_2phase_even_inst : dds_nco_2phase [unresolved]",
    "u_child : child",
  ]);
});

test("empty xpr and empty fallback return no placeholder nodes",()=>{
  assert.deepEqual(buildProjectTree({
    root:"/project",
    snapshot:snapshot([],undefined),
    hierarchy:[],
    project:project({sources:[],constraintFiles:[],ipFiles:[],blockDesignFiles:[]}),
  }),[]);
  assert.deepEqual(buildProjectTree({
    root:"/project",snapshot:snapshot([],null),hierarchy:[],
  }),[]);
});

test("xpr sources with no top still show files and no fake hierarchy",()=>{
  const nodes=buildProjectTree({
    root:"/project",snapshot:snapshot([],null),hierarchy:[],
    project:project({ipFiles:[],blockDesignFiles:[],constraintFiles:[]}),
  });
  assert.deepEqual(nodes.map((node)=>node.label),["Design Sources","Simulation Sources"]);
  const design=nodes[0];
  assert.deepEqual(design.children.map((node)=>node.label),["Verilog Header","top.sv","child.sv"]);
  assert.equal(design.children
    .filter((node)=>node.kind==="file")
    .every((node)=>node.children.length===0),true);
});

test("IP and block-design artifacts are opaque and are not invented as hierarchy",()=>{
  const nodes=buildProjectTree({
    root:"/project",snapshot:snapshot([declaration("top","/project/rtl/top.sv")],null),hierarchy:[],
    project:project({sources:[{path:"/project/rtl/top.sv",language:"systemverilog",fileSet:"sources_1",fileSetType:"DesignSrcs"}],constraintFiles:[],ipFiles:[{path:"/project/ip/dds_nco_2phase.xci",fileSet:"sources_1",kind:"ip"}],blockDesignFiles:[{path:"/project/bd/system.bd",fileSet:"sources_1",kind:"block-design"}]}),
  });
  const design=nodes[0];
  assert.deepEqual(design.children.map((node)=>node.label),["top.sv","dds_nco_2phase.xci (IP)","system.bd (Block Design)"]);
  assert.equal(design.children[1].children.length,0);
  assert.equal(design.children[2].children.length,0);
});

test("netlist artifacts are opaque and marked as Netlist",()=>{
  const nodes=buildProjectTree({
    root:"/project",snapshot:snapshot([declaration("top","/project/rtl/top.sv")],null),hierarchy:[],
    project:project({sources:[{path:"/project/rtl/top.sv",language:"systemverilog",fileSet:"sources_1",fileSetType:"DesignSrcs"}],constraintFiles:[],ipFiles:[],blockDesignFiles:[],netlistFiles:[{path:"/project/netlist/filter.dcp",fileSet:"sources_1",kind:"netlist"}]}),
  });
  const labels=nodes[0].children.map((node)=>node.label);
  assert.ok(labels.includes("filter.dcp (Netlist)"));
  const netlist=nodes[0].children.find((node)=>node.label==="filter.dcp (Netlist)");
  assert.equal(netlist.artifact,"Netlist");
  assert.equal(netlist.children.length,0);
});

test("simulation roots never appear as design tops, even before a top is selected", () => {
  const bench = declaration("tb_top", "/project/sim/tb_top.sv");
  const roots = [...hierarchy, {
    key: "tb", label: "tb_top", declarationId: bench.id, state: "resolved", children: [],
  }];
  for (const selected of [null, topDeclaration.id, bench.id]) {
    const [design, , simulation] = buildProjectTree({
      root: "/project", project: project(), hierarchy: roots,
      snapshot: snapshot([topDeclaration, childDeclaration, bench], selected),
    });
    assert.deepEqual(design.children.filter(node => node.hierarchy).map(node => node.hierarchy.label), ["top"]);
    assert.ok(!design.children.some(node => node.path === bench.filePath));
    assert.deepEqual(simulation.children[0].children.map(node => node.path), [bench.filePath]);
  }
});
