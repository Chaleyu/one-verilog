import assert from 'node:assert/strict';
import {test} from 'node:test';
import {parseNavigationSource,resolveNavigationSymbol} from '../../dist/navigation/NavigationIndex.js';

const parse=(text,uri='file:///project/top.sv',language='systemverilog')=>parseNavigationSource(uri,text,language);
const at=(file,query,files=[file])=>resolveNavigationSymbol(file,file.text.lastIndexOf(query),files);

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
