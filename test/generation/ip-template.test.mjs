import assert from "node:assert/strict";
import { test } from "node:test";
import { parseIpTemplate, renderIpTemplate } from "../../dist/generation/IpTemplate.js";

test("extracts Verilog IP ports and renames the default instance", () => {
  const text = `// module fifo\nfifo your_instance_name (\n  .clk(clk),\n  .din(din),\n  .dout(dout)\n);\n`;
  const template = parseIpTemplate(text, "/tmp/fifo.veo");
  assert.equal(template.language, "verilog");
  assert.equal(template.moduleName, "fifo");
  assert.deepEqual(template.ports.map((port) => port.name), ["clk", "din", "dout"]);
  const rendered = renderIpTemplate(template, "u_fifo");
  assert.match(rendered.content, /fifo u_fifo \(/u);
  assert.doesNotMatch(rendered.content, /your_instance_name/u);
});

test("extracts VHDL port maps and strips comments", () => {
  const text = `-- template\nfifo your_instance_name\n  port map (\n    clk => clk,\n    din => din\n  );\n`;
  const template = parseIpTemplate(text, "/tmp/fifo.vho");
  assert.equal(template.language, "vhdl");
  assert.deepEqual(template.ports.map((port) => port.name), ["clk", "din"]);
  assert.doesNotMatch(renderIpTemplate(template, "u_fifo").content, /--/u);
});

test("does not invent ports and reports empty templates", () => {
  const template = parseIpTemplate("// nothing\n", "/tmp/empty.veo");
  assert.deepEqual(template.ports, []);
  assert.equal(template.diagnostics.length, 1);
});
