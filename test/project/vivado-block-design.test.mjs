import assert from "node:assert/strict";
import { test } from "node:test";

import {
  parseVivadoBlockDesign,
  renderVivadoBlockDesignMarkdown,
  VIVADO_BLOCK_DESIGN_SCHEMA,
} from "../../dist/project/VivadoBlockDesign.js";

function validBlockDesignText(componentOrder = ["ps7_0", "axi_gpio_0", "my_hier"]) {
  const components = {
    ps7_0: { type: "xilinx.com:ip:processing_system7:5.5", xci_name: "ps7_0" },
    axi_gpio_0: { type: "xilinx.com:ip:axi_gpio:2.0", xci_name: "axi_gpio_0" },
    my_hier: { type: "xilinx.com:user:my_module:1.0" },
  };
  return JSON.stringify({
    some_top_level_unknown: [1, 2, 3],
    design: {
      design_info: {
        name: "design_1",
        device: "xc7z020clg400-1",
        target_language: "Verilog",
        top: "design_1",
        unknown_design_info_key: true,
      },
      components: Object.fromEntries(componentOrder.map((name) => [name, components[name]])),
      interface_ports: [
        { name: "DDR", type: "xilinx.com:interface:ddrx_rtl:1.0", mode: "Master" },
        { name: "S_AXI", type: "xilinx.com:interface:aximm_rtl:1.0" },
      ],
      ports: [],
      connections: {},
      addressing: {},
      unknown_future_key: { nested: true },
    },
  });
}

test("summarizes a valid block design conservatively", () => {
  const summary = parseVivadoBlockDesign(validBlockDesignText(), { filePath: "/virtual/design_1.bd" });

  assert.equal(summary.schema, VIVADO_BLOCK_DESIGN_SCHEMA);
  assert.equal(summary.schemaVersion, 1);
  assert.equal(summary.valid, true);
  assert.equal(summary.truncated, false);
  assert.equal(summary.filePath, "/virtual/design_1.bd");
  assert.equal(summary.designName, "design_1");
  assert.equal(summary.device, "xc7z020clg400-1");
  assert.equal(summary.targetLanguage, "Verilog");
  assert.deepEqual(summary.counts, { instances: 3, ips: 2, interfacePorts: 2 });
  assert.deepEqual(summary.diagnostics, []);
  assert.deepEqual(summary.instances.map((instance) => instance.name), [
    "axi_gpio_0",
    "my_hier",
    "ps7_0",
  ]);
  const byName = Object.fromEntries(summary.instances.map((instance) => [instance.name, instance]));
  assert.equal(byName.axi_gpio_0.kind, "ip");
  assert.equal(byName.axi_gpio_0.reference, "xilinx.com:ip:axi_gpio:2.0");
  assert.equal(byName.axi_gpio_0.vendor, "xilinx.com");
  assert.equal(byName.axi_gpio_0.library, "ip");
  assert.equal(byName.axi_gpio_0.ipName, "axi_gpio");
  assert.equal(byName.axi_gpio_0.version, "2.0");
  assert.equal(byName.my_hier.kind, "other");
  assert.equal(byName.my_hier.ipName, "my_module");
  assert.equal(byName.ps7_0.kind, "ip");
  assert.deepEqual(
    summary.interfacePorts.map((port) => ({
      name: port.name,
      reference: port.reference,
    })),
    [
      { name: "DDR", reference: "xilinx.com:interface:ddrx_rtl:1.0" },
      { name: "S_AXI", reference: "xilinx.com:interface:aximm_rtl:1.0" },
    ],
  );
});

test("renders a short Markdown summary with a clear static-only disclaimer", () => {
  const summary = parseVivadoBlockDesign(validBlockDesignText(), { filePath: "/virtual/design_1.bd" });
  const markdown = renderVivadoBlockDesignMarkdown(summary);

  assert.match(markdown, /^# Block Design: design_1/mu);
  assert.match(markdown, /- File: `\/virtual\/design_1\.bd`/u);
  assert.match(markdown, /- Device: `xc7z020clg400-1`/u);
  assert.match(markdown, /- Block instances: 3 \(IP: 2\)/u);
  assert.match(markdown, /- Interface ports: 2/u);
  assert.match(markdown, /`axi_gpio_0` -> `xilinx\.com:ip:axi_gpio:2\.0`/u);
  assert.match(markdown, /`DDR` -> `xilinx\.com:interface:ddrx_rtl:1\.0`/u);
  assert.match(markdown, /Static JSON summary only\./u);
  assert.match(markdown, /never modified or executed/u);
  assert.doesNotMatch(markdown, /connectivity was/u);
});

test("rejects malformed JSON with a not-json diagnostic", () => {
  const summary = parseVivadoBlockDesign("{ this is not json", { filePath: "/virtual/bad.bd" });

  assert.equal(summary.valid, false);
  assert.equal(summary.filePath, "/virtual/bad.bd");
  assert.equal(summary.counts.instances, 0);
  assert.equal(summary.diagnostics.length, 1);
  assert.equal(summary.diagnostics[0].code, "not-json");
  assert.equal(summary.diagnostics[0].severity, "error");
  assert.match(renderVivadoBlockDesignMarkdown(summary), /not parsed/u);
});

test("rejects empty text and non-object JSON roots", () => {
  for (const text of ["", "   \n"]) {
    const summary = parseVivadoBlockDesign(text);
    assert.equal(summary.valid, false);
    assert.equal(summary.diagnostics[0].code, "not-json", `text: ${JSON.stringify(text)}`);
  }
  for (const text of ["[]", "42", "null"]) {
    const summary = parseVivadoBlockDesign(text);
    assert.equal(summary.valid, false);
    assert.equal(summary.diagnostics[0].code, "malformed", `text: ${text}`);
  }
  const objectWithoutDesign = parseVivadoBlockDesign('{"not_design": {}}');
  assert.equal(objectWithoutDesign.valid, false);
  assert.equal(objectWithoutDesign.diagnostics[0].code, "malformed");
});

test("tolerates unknown keys and reordered JSON deterministically", () => {
  const first = parseVivadoBlockDesign(validBlockDesignText());
  const reordered = parseVivadoBlockDesign(validBlockDesignText(["my_hier", "ps7_0", "axi_gpio_0"]));

  assert.deepEqual(first, reordered);
  assert.deepEqual(first.instances, reordered.instances);
  assert.equal(renderVivadoBlockDesignMarkdown(first), renderVivadoBlockDesignMarkdown(reordered));
});

test("reports malformed sections without throwing", () => {
  const summary = parseVivadoBlockDesign(JSON.stringify({
    design: {
      design_info: "not an object",
      components: [],
      interface_ports: 7,
      unknown_future_key: { ignored: true },
    },
  }));

  assert.equal(summary.valid, true);
  assert.equal(summary.designName, undefined);
  assert.equal(summary.instances.length, 0);
  assert.equal(summary.interfacePorts.length, 0);
  const codes = summary.diagnostics.map((diagnostic) => diagnostic.code);
  assert.ok(codes.includes("malformed"));
  assert.ok(codes.includes("unsupported"));
  assert.ok(summary.diagnostics.every((diagnostic) => diagnostic.severity === "warning"));
});

test("skips malformed component entries and missing references", () => {
  const summary = parseVivadoBlockDesign(JSON.stringify({
    design: {
      components: {
        good_ip: { type: "xilinx.com:ip:fifo_generator:13.2" },
        bad_entry: "not an object",
        missing_type: {},
        hierarchy: { type: "xilinx.com:bd:hier_0:1.0" },
        bad_type: { type: 42 },
      },
    },
  }));

  assert.equal(summary.valid, true);
  assert.deepEqual(summary.instances.map((instance) => instance.name), [
    "bad_type",
    "good_ip",
    "hierarchy",
    "missing_type",
  ]);
  const byName = Object.fromEntries(summary.instances.map((instance) => [instance.name, instance]));
  assert.equal(byName.good_ip.kind, "ip");
  assert.equal(byName.hierarchy.kind, "block-design");
  assert.equal(byName.missing_type.kind, "other");
  assert.equal(byName.missing_type.reference, undefined);
  assert.equal(byName.bad_type.reference, undefined);
  const messages = summary.diagnostics.map((diagnostic) => diagnostic.message).join("\n");
  assert.match(messages, /bad_entry/u);
  assert.match(messages, /bad_type/u);
});

test("rejects Tcl block design text without interpreting it", () => {
  const tcl = [
    "# Vivado block design",
    "create_bd_design \"design_1\"",
    "create_bd_cell -type ip -vlnv xilinx.com:ip:axi_gpio:2.0 axi_gpio_0",
  ].join("\n");
  const summary = parseVivadoBlockDesign(tcl, { filePath: "/virtual/legacy.bd" });

  assert.equal(summary.valid, false);
  assert.equal(summary.instances.length, 0);
  assert.equal(summary.diagnostics[0].code, "unsupported");
  assert.equal(summary.diagnostics[0].severity, "error");
  assert.match(summary.diagnostics[0].message, /Tcl/u);
  assert.match(renderVivadoBlockDesignMarkdown(summary), /not parsed/u);
});

test("honors instance, port, and byte safety limits", () => {
  const instanceLimited = parseVivadoBlockDesign(validBlockDesignText(), { maxInstances: 2 });
  assert.equal(instanceLimited.valid, true);
  assert.equal(instanceLimited.truncated, true);
  assert.equal(instanceLimited.instances.length, 2);
  assert.ok(instanceLimited.diagnostics.some((diagnostic) => diagnostic.code === "limit"));

  const portLimited = parseVivadoBlockDesign(validBlockDesignText(), { maxInterfacePorts: 1 });
  assert.equal(portLimited.truncated, true);
  assert.equal(portLimited.interfacePorts.length, 1);
  assert.ok(portLimited.diagnostics.some((diagnostic) => diagnostic.code === "limit"));

  const byteLimited = parseVivadoBlockDesign(validBlockDesignText(), { maxBytes: 10 });
  assert.equal(byteLimited.valid, false);
  assert.equal(byteLimited.diagnostics[0].code, "limit");
  assert.equal(byteLimited.diagnostics[0].severity, "error");
});
