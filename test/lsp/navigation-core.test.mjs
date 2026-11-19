import assert from 'node:assert/strict';
import {test} from 'node:test';
import {parseNavigationSource,resolveNavigationSymbol} from '../../dist/navigation/NavigationIndex.js';
import {completeModuleNames} from '../../dist/navigation/ModuleCompletion.js';

const parse=(text,uri='file:///project/top.sv',language='systemverilog')=>parseNavigationSource(uri,text,language);
const at=(file,query,files=[file])=>resolveNavigationSymbol(file,file.text.lastIndexOf(query),files);

test('module completion preserves source identity and excludes other languages and nonmodules',()=>{
  const caller=parse('module top;\n  chi\nendmodule');
  const first=parse('module child(input clk); endmodule','file:///project/a.sv');
  const second=parse('interface child_bus; endinterface','file:///project/b.sv');
  const foreign=parse('entity child_vhdl is end entity;','file:///project/a.vhd','vhdl');
  const variable=parse('module unrelated; logic child_signal; endmodule','file:///project/c.sv');
  const results=completeModuleNames(caller,caller.text.indexOf('chi')+3,[caller,first,second,foreign,variable,first]);
  assert.deepEqual(results.map(item=>item.symbol.name),['child','child_bus']);
  assert.equal(results[0].source.uri,first.uri);
  assert.match(results[0].symbol.declaration,/input clk/u);
});

test('module completion does not suggest inside comments strings directives or member access',()=>{
  const target=parse('module child; endmodule','file:///project/child.sv');
  for(const line of ['// chi','/*\nchi\n*/','initial $display("chi");','`define NAME chi','object.chi','module chi','logic chi']) {
    const caller=parse(`module top;\n${line}\nendmodule`);
    assert.deepEqual(completeModuleNames(caller,caller.text.indexOf('chi')+3,[caller,target]),[],line);
  }
});

test('same-name module suggestions retain both origins instead of choosing an arbitrary declaration',()=>{
  const caller=parse('module top;\nchi\nendmodule');
  const targets=['a','b'].map(name=>parse('module child; endmodule',`file:///project/${name}.sv`));
  assert.deepEqual(completeModuleNames(caller,caller.text.indexOf('chi')+3,targets).map(item=>item.source.uri),targets.map(item=>item.uri));
});

test('unopened module resolves without native tools or a filelist',()=>{
  const child=parse('module child(input logic clk, output logic led); endmodule','file:///project/child.sv');
  const top=parse('module top; child u_child(.clk(clock), .led(out)); endmodule');
  assert.equal(at(top,'child u_child',[top,child])[0]?.source.uri,child.uri);
  assert.equal(at(top,'clk(clock)',[top,child])[0]?.symbol.name,'clk');
});
test('ports, parameters and comma-separated variables retain declarations',()=>{
  const file=parse('module top #(parameter WIDTH=8)(input logic clk, rst, output logic [WIDTH-1:0] data); wire ready, valid; assign data = WIDTH + ready + valid + rst; endmodule');
  for(const name of ['WIDTH','ready','valid','rst']) assert.equal(at(file,name)[0]?.symbol.name,name);
  assert.match(at(file,'rst')[0].symbol.declaration,/input logic.*rst/u);
});
test('nearest block declaration wins and sibling scopes do not leak',()=>{
  const file=parse('module top; logic value; initial begin logic value; value = 1; end initial begin value = 0; end endmodule');
  const first=resolveNavigationSymbol(file,file.text.indexOf('value = 1'),[file]);
  const second=resolveNavigationSymbol(file,file.text.indexOf('value = 0'),[file]);
  assert.notEqual(first[0].symbol.start,second[0].symbol.start);
  assert.equal(second[0].symbol.start,file.text.indexOf('value'));
});
test('comments and strings are never treated as references',()=>{
  const file=parse('module top; logic value; // value\n initial $display("value"); endmodule');
  assert.deepEqual(resolveNavigationSymbol(file,file.text.indexOf('value\n'),[file]),[]);
  assert.deepEqual(resolveNavigationSymbol(file,file.text.indexOf('value"'),[file]),[]);
});
test('duplicate global modules return candidates instead of choosing one',()=>{
  const a=parse('module child; endmodule','file:///p/a.sv');
  const b=parse('module child; endmodule','file:///p/b.sv');
  const top=parse('module top; child inst(); endmodule');
  assert.equal(at(top,'child',[top,a,b]).length,2);
});
test('caller-scoped project set does not search foreign roots',()=>{
  const foreign=parse('module child; endmodule','file:///foreign/child.sv');
  const top=parse('module top; child inst(); endmodule');
  assert.equal(at(top,'child',[top]).length,0);
  assert.equal(at(top,'child',[top,foreign]).length,1);
});
test('instance member lookup returns the module port rather than a local namesake',()=>{
  const child=parse('module child(input logic clk); endmodule','file:///p/child.sv');
  const top=parse('module top; logic clk; child dut(); assign out = dut.clk; endmodule');
  const result=at(top,'clk',[top,child]);
  assert.equal(result[0]?.source.uri,child.uri);
});
test('function parameters and return declaration resolve in function scope',()=>{
  const file=parse('module top; function automatic int plus(input int a, b); plus = a + b; endfunction initial result = plus(1,2); endmodule');
  assert.equal(at(file,'plus(1')[0]?.symbol.kind,'function');
  assert.equal(resolveNavigationSymbol(file,file.text.indexOf('a + b'),[file])[0]?.symbol.name,'a');
  assert.equal(resolveNavigationSymbol(file,file.text.indexOf('b;'),[file])[0]?.symbol.name,'b');
});
test('declaration documentation is retained for hover',()=>{
  const file=parse('// Ready flag\nmodule top;\n// asserted on valid data\nlogic ready;\nassign out=ready; endmodule');
  assert.equal(at(file,'ready')[0]?.symbol.documentation,'asserted on valid data');
});
test('escaped Verilog identifiers preserve exact spelling',()=>{
  const file=parse('module top; wire \\a.b ; assign out = \\a.b ; endmodule');
  assert.equal(at(file,'\\a.b')[0]?.symbol.name,'\\a.b');
});
test('VHDL entity and port navigation is case insensitive',()=>{
  const entity=parse('entity Child is port (CLK : in bit); end entity;','file:///p/child.vhd','vhdl');
  const top=parse('entity Top is end entity; architecture rtl of Top is begin dut: entity work.CHILD port map(CLK => clock); end architecture;','file:///p/top.vhd','vhdl');
  assert.equal(at(top,'CHILD',[top,entity])[0]?.source.uri,entity.uri);
});
test('VHDL architecture sees its entity ports and local signals',()=>{
  const file=parse('entity top is port (clk: in bit); end entity; architecture rtl of top is signal value: bit; begin value <= clk; end architecture;','file:///p/top.vhd','vhdl');
  assert.equal(at(file,'clk')[0]?.symbol.kind,'port');
  assert.equal(at(file,'value <=')[0]?.symbol.kind,'variable');
});

test('VHDL named association resolves formal port rather than local namesake',()=>{
  const child=parse('entity child is port(clk: in bit); end entity;','file:///p/child.vhd','vhdl');
  const top=parse('entity top is end entity; architecture rtl of top is signal clk: bit; begin dut: entity work.child port map(clk=>clk); end architecture;','file:///p/top.vhd','vhdl');
  assert.equal(at(top,'clk=>',[top,child])[0]?.source.uri,child.uri);
  assert.equal(at(top,'clk);',[top,child])[0]?.source.uri,top.uri);
});

test('SV qualified package member does not bind a local namesake',()=>{
  const pkg=parse('package settings; parameter WIDTH=8; endpackage','file:///p/settings.sv');
  const top=parse('module top; parameter WIDTH=1; localparam SIZE=settings::WIDTH; endmodule');
  assert.equal(at(top,'WIDTH;',[top,pkg])[0]?.source.uri,pkg.uri);
});

test('unknown member does not fall back to unrelated local variable',()=>{
  const top=parse('module top; logic absent; child dut(); assign out=dut.absent; endmodule');
  const child=parse('module child; endmodule','file:///p/child.sv');
  assert.deepEqual(at(top,'absent;',[top,child]),[]);
});

test('named parameter before instance label resolves the module parameter',()=>{
  const child=parse('module child #(parameter WIDTH=8)(); endmodule','file:///p/child.sv');
  const top=parse('module top; child #(.WIDTH(16)) dut(); endmodule');
  assert.equal(at(top,'WIDTH(16)',[top,child])[0]?.symbol.kind,'parameter');
});

test('macro body is not indexed as a concrete module declaration',()=>{
  const file=parse('`define MAKE module fake; endmodule\nmodule top; fake dut(); endmodule');
  assert.equal(at(file,'fake dut').length,0);
});

test('VHDL package qualified constants resolve across unopened files',()=>{
  const pkg=parse('package config is constant WIDTH: integer := 8; end package;','file:///p/config.vhd','vhdl');
  const top=parse('entity top is end entity; architecture rtl of top is constant SIZE: integer := work.config.WIDTH; begin end architecture;','file:///p/top.vhd','vhdl');
  assert.equal(at(top,'WIDTH',[top,pkg])[0]?.source.uri,pkg.uri);
});

test('VHDL process local declarations do not leak to sibling processes',()=>{
  const text='entity top is end entity; architecture rtl of top is signal value: integer; begin p1: process is variable value: integer; begin value := 1; wait; end process; p2: process begin value <= 2; wait; end process; end architecture;';
  const file=parse(text,'file:///p/top.vhd','vhdl');
  const first=resolveNavigationSymbol(file,text.indexOf('value := 1'),[file]);
  const second=resolveNavigationSymbol(file,text.indexOf('value <= 2'),[file]);
  assert.equal(first[0]?.symbol.start,text.indexOf('value: integer',text.indexOf('variable')));
  assert.equal(second[0]?.symbol.start,text.indexOf('value: integer'));
});

test('VHDL function signature, parameters and locals retain their own scope',()=>{
  const text='entity top is end entity; architecture rtl of top is function plus(a, b: integer) return integer is variable sum: integer; begin sum := a + b; return sum; end function; begin result <= plus(1,2); end architecture;';
  const file=parse(text,'file:///p/top.vhd','vhdl');
  assert.equal(at(file,'plus(1')[0]?.symbol.kind,'function');
  assert.equal(resolveNavigationSymbol(file,text.indexOf('a + b'),[file])[0]?.symbol.name,'a');
  assert.equal(resolveNavigationSymbol(file,text.indexOf('b; return'),[file])[0]?.symbol.name,'b');
  assert.equal(at(file,'sum;')[0]?.symbol.kind,'variable');
});

test('VHDL use clauses apply to their design unit and its architecture, not unrelated entities',()=>{
  const pkg=parse('package config is constant WIDTH: integer := 8; end package;','file:///p/config.vhd','vhdl');
  const text='use work.config.all; entity one is end entity; architecture rtl of one is constant SIZE: integer := WIDTH; begin end architecture; entity two is generic(SIZE: integer := WIDTH); end entity;';
  const top=parse(text,'file:///p/top.vhd','vhdl');
  assert.equal(resolveNavigationSymbol(top,text.indexOf('WIDTH;'),[top,pkg])[0]?.source.uri,pkg.uri);
  assert.deepEqual(at(top,'WIDTH);',[top,pkg]),[]);
});

test('SV package imports respect scope and explicit member names',()=>{
  const pkg=parse('package settings_pkg; parameter WIDTH=8; parameter OTHER=2; endpackage','file:///p/settings_pkg.sv');
  const top=parse('module one; import settings_pkg::WIDTH; localparam SIZE=WIDTH; localparam BAD=OTHER; endmodule module two; localparam SIZE=WIDTH; endmodule');
  assert.equal(resolveNavigationSymbol(top,top.text.indexOf('WIDTH; localparam'),[top,pkg])[0]?.source.uri,pkg.uri);
  assert.deepEqual(at(top,'OTHER;',[top,pkg]),[]);
  assert.deepEqual(at(top,'WIDTH;',[top,pkg]),[]);
});

test('SV wildcard imports retain ambiguity and local declarations take precedence',()=>{
  const a=parse('package first; parameter WIDTH=8; endpackage','file:///p/first.sv');
  const b=parse('package second; parameter WIDTH=16; endpackage','file:///p/second.sv');
  const ambiguous=parse('module top; import first::*; import second::*; localparam SIZE=WIDTH; endmodule');
  assert.equal(at(ambiguous,'WIDTH;',[ambiguous,a,b]).length,2);
  const local=parse('module top; import first::*; parameter WIDTH=4; localparam SIZE=WIDTH; endmodule');
  assert.equal(at(local,'WIDTH;',[local,a])[0]?.source.uri,local.uri);
});

test('multiline macro bodies do not invent concrete modules',()=>{
  const file=parse('`define MAKE \\\nmodule ghost; \\\nendmodule\nmodule top; ghost dut(); endmodule');
  assert.deepEqual(at(file,'ghost dut'),[]);
});

test('VHDL block comments do not expose declarations or references',()=>{
  const file=parse('/* package ghost is constant WIDTH: integer := 1; end package; */\nentity top is generic(SIZE: integer := ghost.WIDTH); end entity;','file:///p/top.vhd','vhdl');
  assert.deepEqual(at(file,'WIDTH'),[]);
});

test('SV enum literals resolve to their declaration',()=>{
  const file=parse('module top; typedef enum logic [1:0] { IDLE=0, BUSY=1 } state_t; state_t state; initial state=BUSY; endmodule');
  assert.equal(at(file,'BUSY;')[0]?.symbol.kind,'enumMember');
  assert.equal(at(file,'BUSY;')[0]?.symbol.start,file.text.indexOf('BUSY=1'));
});

test('SV struct fields stay within their type and resolve through variables',()=>{
  const file=parse('module top; logic data; typedef struct packed { logic ready; logic [7:0] data; } packet_t; packet_t packet; assign out=packet.data; endmodule');
  const result=at(file,'data;');
  assert.equal(result[0]?.symbol.start,file.text.indexOf('data; }'));
  assert.match(result[0]?.symbol.declaration??'',/logic \[7:0\] data/u);
  assert.equal(file.symbols.find(symbol=>symbol.start===file.text.indexOf('ready;')).scope,
    file.symbols.find(symbol=>symbol.name==='packet_t').bodyScope);
});

test('multiple module instances retain separate named port spans',()=>{
  const child=parse('module child(input bit clk); endmodule','file:///p/child.sv');
  const top=parse('module top; child first(.clk(a)), second(.clk(b)); assign out=second.clk; endmodule');
  assert.equal(at(top,'clk(b)',[top,child])[0]?.source.uri,child.uri);
  assert.equal(at(top,'clk;',[top,child])[0]?.source.uri,child.uri);
});

test('SV package-qualified struct variables resolve fields without leaking them',()=>{
  const pkg=parse('package payloads; typedef struct packed { logic valid; logic [7:0] data; } packet_t; endpackage','file:///p/payloads.sv');
  const top=parse('module top; payloads::packet_t first, second; assign out=second.data; assign wrong=valid; endmodule');
  assert.equal(at(top,'data;',[top,pkg])[0]?.source.uri,pkg.uri);
  assert.deepEqual(at(top,'valid;',[top,pkg]),[]);
});

test('SV nested struct member lookup uses declaration types',()=>{
  const file=parse('module top; typedef struct packed { logic valid; } header_t; typedef struct packed { header_t header; } packet_t; packet_t packet; assign out=packet.header.valid; endmodule');
  assert.equal(at(file,'valid;')[0]?.symbol.start,file.text.indexOf('valid;'));
});

test('VHDL record fields resolve through declared signal types',()=>{
  const file=parse('entity top is end entity; architecture rtl of top is type packet_t is record ready: bit; data: integer; end record; signal packet: packet_t; signal data: integer; begin data <= packet.data; end architecture;','file:///p/top.vhd','vhdl');
  assert.equal(at(file,'data;')[0]?.symbol.start,file.text.indexOf('data: integer'));
});

test('VHDL enum members and imported record types resolve without leaking fields',()=>{
  const pkg=parse('package types_pkg is type state_t is (IDLE, BUSY); type packet_t is record data: integer; end record; end package;','file:///p/types.vhd','vhdl');
  const top=parse('use work.types_pkg.all; entity top is end entity; architecture rtl of top is signal packet: packet_t; signal state: state_t; begin packet.data <= 1; state <= BUSY; end architecture;','file:///p/top.vhd','vhdl');
  assert.equal(at(top,'data <=',[top,pkg])[0]?.symbol.kind,'field');
  assert.equal(at(top,'BUSY;',[top,pkg])[0]?.symbol.kind,'enumMember');
});

test('VHDL record ports preserve their imported type for member navigation',()=>{
  const pkg=parse('package types_pkg is type packet_t is record data: integer; end record; end package;','file:///p/types.vhd','vhdl');
  const top=parse('use work.types_pkg.all; entity top is port(packet: in packet_t); end entity; architecture rtl of top is signal result: integer; begin result <= packet.data; end architecture;','file:///p/top.vhd','vhdl');
  assert.equal(at(top,'data;',[top,pkg])[0]?.source.uri,pkg.uri);
});

test('SV indexed struct and instance arrays resolve member declarations',()=>{
  const child=parse('module child(input bit clk); endmodule','file:///p/child.sv');
  const top=parse('module top; typedef struct packed { bit valid; } packet_t; packet_t packets[2]; child instances[2](.clk(clock)); assign a=packets[0].valid; assign b=instances[0].clk; endmodule');
  assert.equal(at(top,'valid;',[top,child])[0]?.symbol.start,top.text.indexOf('valid;'));
  assert.equal(at(top,'clk;',[top,child])[0]?.source.uri,child.uri);
});

test('SV modport declarations are interface-scoped symbols with hover declaration text',()=>{
  const bus=parse('interface bus_if;\n  logic clk, data;\n  // master drives the shared bus\n  modport master (input clk, output data);\n  modport slave (input data), monitor (input clk, data);\nendinterface','file:///p/bus_if.sv');
  const iface=bus.symbols.find(symbol=>symbol.kind==='interface');
  const master=at(bus,'master')[0]?.symbol;
  assert.equal(master?.kind,'modport');
  assert.equal(master?.name,'master');
  assert.equal(master?.scope,iface?.bodyScope);
  assert.equal(master?.declarationStart,bus.text.indexOf('modport master'));
  assert.equal(bus.text.slice(master.declarationStart,master.declarationEnd).trim(),master?.declaration);
  assert.equal(master?.declaration,'modport master (input clk, output data);');
  assert.equal(master?.documentation,'master drives the shared bus');
  for(const name of ['slave','monitor']){
    const symbol=bus.symbols.find(candidate=>candidate.name===name);
    assert.equal(symbol?.kind,'modport',name);
    assert.equal(symbol?.declaration,'modport slave (input data), monitor (input clk, data);',name);
  }
  assert.equal(bus.symbols.some(symbol=>symbol.name==='modport'),false);
  const top=parse('module top; bus_if.master mp; endmodule','file:///p/top.sv');
  const reference=resolveNavigationSymbol(top,top.text.indexOf('master'),[top,bus]);
  assert.equal(reference[0]?.source.uri,bus.uri);
  assert.equal(reference[0]?.symbol.kind,'modport');
  assert.match(reference[0]?.symbol.declaration??'',/modport master/u);
});

test('SV modport member directions and names are not indexed as ports variables or instances',()=>{
  const file=parse('interface bus_if; logic clk; modport master (input clk, output logic [7:0] ready, import task drive); modport passive (input clk); endinterface');
  assert.deepEqual(file.symbols.map(symbol=>`${symbol.kind}:${symbol.name}`),[
    'interface:bus_if','variable:clk','modport:master','modport:passive',
  ]);
  assert.deepEqual(file.symbols.filter(symbol=>['port','instance'].includes(symbol.kind)),[]);
  assert.equal(at(file,'clk')[0]?.symbol.kind,'variable');
});

test('SV package members and macros still resolve after modport indexing',()=>{
  const pkg=parse('package cfg; parameter WIDTH=8; endpackage','file:///p/cfg.sv');
  const file=parse('`define WIDTH_DEFAULT 4\ninterface bus_if; logic clk; modport master (input clk); endinterface\nmodule top; import cfg::WIDTH; localparam SIZE=WIDTH; localparam DFLT=`WIDTH_DEFAULT; assign out=UNKNOWN_MACRO_BODY; endmodule','file:///p/top.sv');
  assert.equal(at(file,'WIDTH;',[file,pkg])[0]?.source.uri,pkg.uri);
  const macro=at(file,'WIDTH_DEFAULT;',[file,pkg])[0]?.symbol;
  assert.equal(macro?.kind,'macro');
  assert.equal(macro?.declaration,'`define WIDTH_DEFAULT 4');
  assert.equal(at(file,'clk;')[0]?.symbol.kind,'variable');
});

test('SV interface instances retain their type and port navigation',()=>{
  const bus=parse('interface bus_if(input logic clk); modport master (input clk); endinterface','file:///p/bus_if.sv');
  const top=parse('module top; bus_if dut(.clk(clock)); assign out=dut.clk; endmodule','file:///p/top.sv');
  const instance=top.symbols.find(symbol=>symbol.kind==='instance'&&symbol.name==='dut');
  assert.equal(instance?.typeName,'bus_if');
  assert.equal(at(top,'bus_if',[top,bus])[0]?.symbol.kind,'interface');
  assert.equal(at(top,'clk(clock)',[top,bus])[0]?.source.uri,bus.uri);
  assert.equal(at(top,'clk;',[top,bus])[0]?.source.uri,bus.uri);
  assert.equal(top.symbols.some(symbol=>symbol.kind==='modport'),false);
});
