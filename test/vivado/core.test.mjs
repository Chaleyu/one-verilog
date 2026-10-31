import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";

import {
  analyzeTcl,
  completeVivado,
  createHelpDocumentModel,
  detectVivadoContext,
  helpForCommand,
  hoverVivado,
  loadVivadoCatalog,
  loadVivadoHelpDocuments,
  renderVivadoHelpBody,
  selectHelpLanguage,
} from "../../dist/vivado/index.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const catalog = await loadVivadoCatalog(root, "2024.2");
const englishHelp = await loadVivadoHelpDocuments(root, "2024.2", "en");
const chineseHelp = await loadVivadoHelpDocuments(root, "2024.2", "zh-cn");

function offsetOf(text, marker) {
  const offset = text.indexOf(marker);
  assert.notEqual(offset, -1, `Missing test marker: ${marker}`);
  return offset;
}

function commandNames(text) {
  return analyzeTcl(text).commands.map((command) => command.words[0]?.value);
}

test("catalog is sourced from the fixed 2024.2 Gladtbam snapshot", () => {
  assert.equal(catalog.version, "2024.2");
  assert.equal(catalog.commands.length, 730);
  assert.equal(catalog.source.commit, "1224c83da6ad637d162188741cea26070bab4581");
  assert.equal(
    catalog.source.archiveSha256,
    "386a2247d499fb2029e82565aaadd256a1814493cd4ce1b38b3979554ff762d9",
  );
  assert.equal(catalog.source.dataVersion, "2024.2");
  assert.equal(catalog.source.dataFile, "data/vivado_api_2024.2.txt");
  assert.ok(catalog.commands.every((command) =>
    command.versions.length === 1 && command.versions[0] === "2024.2"));
  assert.ok(catalog.commands.every((command) =>
    !command.versions.includes("2026.1")));
});

test("create_clock uses YAML frontmatter options rather than a schema.json", () => {
  const command = catalog.commands.find((candidate) =>
    candidate.name === "create_clock");
  assert.ok(command);
  assert.deepEqual(
    command.arguments.map((argument) => argument.flag),
    ["-period", "-name", "-waveform", "-add", "-quiet", "-verbose"],
  );
  assert.equal(command.shortDescription, "Create a clock object");
  assert.deepEqual(command.categories, ["SDC", "XDC"]);
  assert.ok(command.seeAlso.includes("create_generated_clock"));
});

test("Tcl lexer honors comments, literals, substitutions, and continuations", () => {
  const text = [
    "# create_clock -period 999",
    "set braced {create_clock -period 1; set_property P x}",
    "set quoted \"set_property PACKAGE_PIN A1; create_clock -period 2\"",
    "create_clock -period 10 \\",
    "  [get_ports clk]",
    "set_property PACKAGE_PIN A1 \\",
    "  [get_ports clk]",
  ].join("\n");
  assert.deepEqual(commandNames(text), [
    "set",
    "set",
    "create_clock",
    "get_ports",
    "set_property",
    "get_ports",
  ]);
});

test("comments and quoted or braced strings suppress completion", () => {
  const comment = "# create_clock -pe";
  assert.equal(
    detectVivadoContext(comment, comment.length, "xdc").kind,
    "comment",
  );
  assert.deepEqual(completeVivado({
    text: comment,
    offset: comment.length,
    language: "xdc",
  }, catalog), []);

  const quoted = "set value \"create_clock -pe\"";
  const quoteOffset = offsetOf(quoted, "-pe") + 3;
  assert.equal(detectVivadoContext(quoted, quoteOffset, "xdc").kind, "literal");
  assert.deepEqual(completeVivado({
    text: quoted,
    offset: quoteOffset,
    language: "xdc",
  }, catalog), []);

  const braced = "set value {create_clock -pe}";
  const braceOffset = offsetOf(braced, "-pe") + 3;
  assert.equal(detectVivadoContext(braced, braceOffset, "xdc").kind, "literal");

  const unclosed = "set value \"create_clock -pe";
  assert.equal(
    detectVivadoContext(unclosed, unclosed.length, "xdc").kind,
    "literal",
  );
});

test("root completion is context aware across Tcl, XDC, and SDC", () => {
  const prefix = "cre";
  const labels = completeVivado({
    text: prefix,
    offset: prefix.length,
    language: "sdc",
  }, catalog).map((item) => item.label);
  assert.ok(labels.includes("create_clock"));
  assert.ok(labels.includes("create_generated_clock"));

  const xdc = completeVivado({
    text: "lau",
    offset: 3,
    language: "xdc",
  }, catalog);
  assert.equal(xdc.some((item) => item.label === "launch_runs"), false);
  const tcl = completeVivado({
    text: "lau",
    offset: 3,
    language: "tcl",
  }, catalog);
  assert.equal(tcl.some((item) => item.label === "launch_runs"), true);
});

test("command-specific options work after whitespace and line continuation", () => {
  const text = "create_clock -period 10 \\\n  -";
  const completions = completeVivado({
    text,
    offset: text.length,
    language: "xdc",
  }, catalog);
  assert.deepEqual(
    completions.map((completion) => completion.label),
    ["-add", "-name", "-period", "-quiet", "-verbose", "-waveform"],
  );
  assert.ok(completions.every((completion) => completion.kind === "option"));
  assert.ok(completions.every((completion) => completion.commandName === "create_clock"));
});

test("nested command substitutions complete the innermost command", () => {
  const text = "create_clock -period 10 [get_";
  const completions = completeVivado({
    text,
    offset: text.length,
    language: "xdc",
  }, catalog);
  assert.ok(completions.some((item) => item.label === "get_clocks"));
  assert.ok(completions.some((item) => item.label === "get_ports"));
  assert.ok(completions.every((item) =>
    item.label.toLowerCase().startsWith("get_")));
});

test("hover resolves commands and options from lexical spans", () => {
  const text = "create_clock -period 10 [get_ports clk]";
  const commandHover = hoverVivado({
    text,
    offset: offsetOf(text, "create_clock") + 2,
    language: "xdc",
  }, catalog);
  assert.equal(commandHover?.kind, "command");
  assert.equal(commandHover?.description, "Create a clock object");

  const optionHover = hoverVivado({
    text,
    offset: offsetOf(text, "-period") + 2,
    language: "xdc",
  }, catalog);
  assert.equal(optionHover?.kind, "option");
  assert.match(optionHover?.description ?? "", /Clock period/);
});

test("help language uses source Chinese when requested and falls back to source English", () => {
  const createClock = catalog.commands.find((command) =>
    command.name === "create_clock");
  assert.ok(createClock);
  assert.equal(
    selectHelpLanguage("auto", "zh-cn", createClock),
    "zh-cn",
  );
  assert.equal(
    selectHelpLanguage("zh-cn", "en", createClock),
    "zh-cn",
  );

  const chinese = helpForCommand(
    "create_clock",
    catalog,
    chineseHelp,
    "zh-cn",
    "en",
  );
  assert.equal(chinese?.language, "zh-cn");
  assert.match(chinese?.text ?? "", /创建一个 clock object/);
  assert.match(chinese?.text ?? "", /clock 周期/);
  assert.equal(chinese?.translationAvailable, true);

  const fallback = helpForCommand(
    "create_clock",
    catalog,
    englishHelp,
    "zh-cn",
    "en",
  );
  assert.equal(fallback?.language, "en");
  assert.match(fallback?.text ?? "", /Description:/);

  const openHw = helpForCommand(
    "open_hw",
    catalog,
    englishHelp,
    "zh-cn",
    "en",
  );
  assert.equal(openHw?.language, "en");
  assert.equal(openHw?.translationAvailable, false);
  assert.match(openHw?.text ?? "", /auto loaded by Tcl/);
});

test("help rendering escapes HTML and links only known source commands", () => {
  const html = renderVivadoHelpBody(
    "create_clock\n\nDescription:\n<script>alert(1)</script>\n\nSee Also:\n* create_generated_clock\n* not_in_catalog",
    "create_clock",
    new Set(["create_clock", "create_generated_clock"]),
  );
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /data-command="create_generated_clock"/);
  assert.doesNotMatch(html, /data-command="not_in_catalog"/);
});

test("help model identifies the fixed data baseline and source language", () => {
  const command = catalog.commands.find((candidate) =>
    candidate.name === "create_clock");
  assert.ok(command);
  const entry = helpForCommand(
    command.name,
    catalog,
    chineseHelp,
    "zh-cn",
    "en",
  );
  assert.ok(entry);
  const model = createHelpDocumentModel({
    command,
    helpText: entry.text,
    language: "zh-cn",
    knownCommands: new Set(catalog.commands.map((candidate) =>
      candidate.name)),
    translationAvailable: true,
    canGoBack: true,
    canGoForward: false,
  });
  assert.equal(model.versionLabel, "Vivado 2024.2 data baseline");
  assert.equal(model.languageLabel, "中文来源");
  assert.equal(model.toggleLabel, "Show English source");
  assert.equal(model.canGoBack, true);
  assert.equal(model.canGoForward, false);
});
