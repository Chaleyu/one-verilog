import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import vm from "node:vm";

import {
  createHostExportStatusMessage,
  matchesWaveformDocumentIdentity,
  parseHostMessage,
  parseWebviewMessage,
} from "../../dist/waveform/host/protocol.js";

const identity = { uri: "file:///tmp/demo.jwave", version: 1, generation: 2 };

test("requires a positive safe binding generation on document messages in both directions", () => {
  const webviewMessages = [
    { type: "refresh" },
    { type: "toggle-live" },
    { type: "options-changed", skin: "narrow" },
    { type: "export-request", requestId: "export-1", format: "svg" },
    { type: "png-result", requestId: "png-1", ok: false, message: "Cancelled" },
    { type: "clipboard-result", ok: false, message: "Unavailable" },
    { type: "reveal", pointer: "/signal/0" },
    { type: "sva-request", requestId: "sva-1" },
    { type: "render-error", requestId: "render-1", message: "Invalid source" },
    { type: "test-click-result", action: "export-svg", clicked: true,
      disabled: false, hidden: false, testMode: true, canGenerateSva: false },
  ];
  const hostMessages = [
    { type: "document-state", state: "open" },
    { type: "document-state", state: "closed" },
    { type: "png-request", requestId: "png-1" },
    { type: "export-status", requestId: "export-1", ok: false, message: "Cancelled" },
    { type: "sva-result", requestId: "sva-1", ok: true, message: "Generated" },
    { type: "test-click", action: "export-svg" },
  ];
  for (const [parse, messages] of [[parseWebviewMessage, webviewMessages], [parseHostMessage, hostMessages]]) {
    for (const message of messages) {
      const current = { ...message, ...identity };
      assert.ok(parse(current), `${message.type} positive control`);
      for (const generation of [undefined, null, 0, -1, 1.5, "2", Number.MAX_SAFE_INTEGER + 1]) {
        assert.equal(parse({ ...current, generation }), undefined, `${message.type}: ${generation}`);
      }
      const old = parse({ ...current, generation: 1 });
      assert.ok(old, "Old generation is structurally valid; binding owners must reject it");
      assert.equal(matchesWaveformDocumentIdentity(old, identity), false);
      assert.equal(matchesWaveformDocumentIdentity(parse(current), identity), true);
    }
  }
  assert.deepEqual(parseWebviewMessage({ type: "ready" }), { type: "ready" });
});

function panelBindingFixture() {
  const require = createRequire(import.meta.url);
  const protocol = require("../../dist/waveform/host/protocol.js");
  const exports = {};
  const calls = { dialogs: 0, sva: 0, renders: 0 };
  const messages = [];
  const vscode = {
    Uri: { file: (fsPath) => ({ fsPath }) },
    window: { showSaveDialog: async () => { calls.dialogs++; return undefined; } },
  };
  vm.runInNewContext(readFileSync(new URL("../../dist/waveform/host/WaveformPanel.js", import.meta.url), "utf8"), {
    exports, AbortController, setTimeout, clearTimeout,
    require: (name) => name === "vscode" ? vscode
      : name === "./protocol" ? protocol : name === "node:path" ? require(name) : {},
  });
  const document = {
    uri: { scheme: "file", fsPath: "/tmp/demo.jwave", toString: () => identity.uri },
    version: 1, isClosed: false,
  };
  const panel = Object.create(exports.WaveformPanel.prototype);
  Object.assign(panel, {
    document, bindingGeneration: 1, disposed: false,
    liveState: true, skinState: "narrow", colorTheme: "dark",
    renderWaiters: new Map(), pngWaiters: new Map(), activeSvaRequests: new Map(),
    options: { log() {}, diagnostics: { analyze: () => ({}) },
      svaHandler: async () => { calls.sva++; return { ok: true, message: "Generated" }; } },
    post: (message) => messages.push(message),
    // Rendering is outside this binding/dispatch test; rebind and handlers are real.
    renderNow: async () => { calls.renders++; },
  });
  return { panel, document, calls, messages };
}

test("Panel generations survive same-object rebind and isolate A to B to A requests", async () => {
  const { panel, document, calls, messages } = panelBindingFixture();
  const original = panel.currentDocumentIdentity();
  const oldRenderRequest = panel.captureRenderRequest();
  await panel.rebind(document);
  assert.equal(panel.currentDocumentIdentity().generation, original.generation);
  assert.equal(calls.renders, 0);
  await panel.rebind({ ...document });
  await panel.rebind(document);
  const current = panel.currentDocumentIdentity();
  assert.equal(current.generation, original.generation + 2);
  assert.equal(current.uri, original.uri);
  assert.equal(current.version, original.version);
  assert.equal(panel.isCurrentRenderRequest(oldRenderRequest), false,
    "A queued A request must stay stale after A to B to the original A object");
  const renders = calls.renders;
  for (const action of [
    { type: "export-request", requestId: "old-export", format: "svg" },
    { type: "sva-request", requestId: "old-sva" },
    { type: "toggle-live" },
    { type: "refresh" },
    { type: "options-changed", skin: "auto" },
    { type: "clipboard-result", ok: true, message: "Old clipboard" },
    { type: "reveal", pointer: "/signal/0" },
  ]) {
    const parsed = parseWebviewMessage({ ...action, ...original });
    assert.ok(parsed);
    panel.handleMessage(parsed);
  }
  assert.equal(calls.dialogs, 0);
  assert.equal(calls.sva, 0);
  assert.equal(calls.renders, renders);
  assert.equal(panel.live, true);
  assert.equal(panel.skinState, "narrow");
  assert.equal(panel.clipboardResult, undefined);
  panel.handleMessage(parseWebviewMessage({ type: "export-request", requestId: "fresh-export", format: "svg", ...current }));
  panel.handleMessage(parseWebviewMessage({ type: "sva-request", requestId: "fresh-sva", ...current }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.dialogs, 1, "Current request reaches the real export handler before cancelling the dialog");
  assert.equal(calls.sva, 1);
  assert.ok(messages.some((message) => message.type === "export-status" && message.generation === current.generation));
  assert.ok(messages.some((message) => message.type === "sva-result" && message.generation === current.generation));
  const pngPromise = panel.waitForPng("pending-png", current, document);
  panel.handleMessage(parseWebviewMessage({ type: "png-result", requestId: "pending-png",
    ok: false, message: "Old PNG", ...original }));
  assert.equal(panel.pngWaiters.has("pending-png"), true, "Old response must not consume the current waiter");
  panel.handleMessage(parseWebviewMessage({ type: "png-result", requestId: "pending-png",
    ok: false, message: "Current PNG", ...current }));
  assert.equal((await pngPromise).generation, current.generation);
  assert.equal(panel.pngWaiters.size, 0);
  await panel.setOptions("narrower");
  await panel.setColorTheme("light");
  assert.equal(panel.currentDocumentIdentity().generation, current.generation,
    "Skin and theme refreshes must retain the document binding generation");
});

test("Webview ignores old-generation responses and diagnoses missing tokens without replacing current status", () => {
  const require = createRequire(import.meta.url);
  const protocol = require("../../dist/waveform/host/protocol.js");
  const ts = require("typescript");
  class Element {
    dataset = {};
    textContent = "";
    disabled = false;
    addEventListener() {}
    setAttribute() {}
    removeAttribute() {}
  }
  const elements = new Map();
  const posted = [];
  const warnings = [];
  let receive;
  vm.runInNewContext(ts.transpileModule(
    readFileSync(new URL("../../src/waveform/webview/main.ts", import.meta.url), "utf8"),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
  ).outputText, {
    exports: {},
    require: (name) => name === "../host/protocol" ? protocol : { default: [] },
    acquireVsCodeApi: () => ({ postMessage: (message) => posted.push(message) }),
    console: { warn: (message) => warnings.push(message) },
    HTMLElement: Element, HTMLButtonElement: Element, HTMLSelectElement: Element, HTMLOListElement: Element,
    document: {
      documentElement: new Element(),
      getElementById: (id) => {
        if (!elements.has(id)) elements.set(id, new Element());
        return elements.get(id);
      },
    },
    window: { addEventListener: (_type, callback) => { receive = callback; } },
  });
  const send = (message) => receive({ data: message });
  send({ type: "document-state", state: "open", ...identity });
  send({ type: "export-status", requestId: "fresh", ok: true, message: "Current export", ...identity });
  const old = { ...identity, generation: 1 };
  for (const message of [
    { type: "export-status", requestId: "old", ok: false, message: "Old error" },
    { type: "sva-result", requestId: "old", ok: false, message: "Old SVA" },
    { type: "document-state", state: "closed" },
    { type: "png-request", requestId: "old" },
    { type: "render", requestId: "old-render", fileName: "demo.jwave", source: null,
      diagnostics: [], colorTheme: "dark", skin: "auto", live: true, canGenerateSva: false, testMode: false },
  ]) send({ ...message, ...old });
  assert.equal(elements.get("status").textContent, "Current export");
  assert.equal(elements.get("export-svg").disabled, false);
  assert.equal(posted.length, 1, "Only the initial ready handshake is sent for old responses");
  send({ type: "export-status", requestId: "missing", ok: false, message: "Missing token", ...identity, generation: undefined });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /invalid waveform host message/);
  assert.equal(elements.get("status").textContent, "Current export");
  send({ type: "sva-result", requestId: "fresh-sva", ok: true, message: "Current SVA", ...identity });
  assert.equal(elements.get("status").textContent, "Current SVA");
  send({ type: "png-request", requestId: "fresh-png", ...identity });
  assert.equal(posted.length, 2);
  assert.equal(posted[1].type, "png-result");
  assert.equal(posted[1].generation, identity.generation);
});

test("validates typed host render messages without accepting script fields", () => {
  const message = {
    type: "render",
    requestId: "render-1",
    uri: "file:///tmp/demo.jwave",
    fileName: "demo.jwave",
    generation: 1,
    version: 2,
    source: { signal: [{ name: "clk", wave: "p..." }] },
    diagnostics: [{
      code: "invalid-wave",
      severity: "warning",
      pointer: "/signal/0/wave",
      message: "Example",
    }],
    colorTheme: "dark",
    skin: "narrow",
    live: true,
    canGenerateSva: false,
    testMode: false,
  };
  assert.deepEqual(parseHostMessage(message), message);
  assert.equal(parseHostMessage({ ...message, generation: undefined }), undefined);
  assert.equal(
    parseHostMessage({ ...message, colorTheme: "purple" }),
    undefined,
  );
  assert.equal(parseHostMessage({ ...message, requestId: "../bad" }), undefined);
  const svaResult = {
    type: "sva-result",
    requestId: "sva-request-1",
    uri: "file:///tmp/demo.jwave",
    generation: 1,
    version: 2,
    ok: true,
    message: "Generated SVA.",
    preview: "assert property (@(posedge clk) req |-> ack);",
  };
  assert.deepEqual(parseHostMessage(svaResult), svaResult);
  assert.equal(parseHostMessage({ ...svaResult, uri: undefined }), undefined);
});

test("allows test-driven SVA button activation without user source input", () => {
  assert.deepEqual(
    parseHostMessage({ type: "test-click", action: "generate-sva", uri: "file:///tmp/demo.jwave", version: 3, generation: 1 }),
    { type: "test-click", action: "generate-sva", uri: "file:///tmp/demo.jwave", version: 3, generation: 1 },
  );
  assert.deepEqual(parseHostMessage({
    type: "test-click",
    uri: "file:///tmp/demo.jwave", version: 3, generation: 1,
    action: "generate-sva",
    svaDeliveryDelayMs: 350,
  }), {
    type: "test-click",
    uri: "file:///tmp/demo.jwave", version: 3, generation: 1,
    action: "generate-sva",
    svaDeliveryDelayMs: 350,
  });
  assert.equal(parseHostMessage({
    type: "test-click",
    uri: "file:///tmp/demo.jwave", version: 3, generation: 1,
    action: "generate-sva",
    svaDeliveryDelayMs: -1,
  }), undefined);
  const svaRequest = {
    type: "sva-request",
    requestId: "sva-request-uri-version",
    uri: "file:///tmp/demo.jwave",
    generation: 1,
    version: 7,
  };
  assert.deepEqual(parseWebviewMessage(svaRequest), svaRequest);
  assert.equal(parseWebviewMessage({ ...svaRequest, uri: undefined }), undefined);
  assert.equal(parseWebviewMessage({ ...svaRequest, version: undefined }), undefined);
  assert.deepEqual(parseWebviewMessage({
    type: "test-click-result",
    action: "generate-sva",
    clicked: true,
    disabled: false,
    hidden: false,
    canGenerateSva: true,
    testMode: true,
    uri: "file:///tmp/demo.jwave",
    generation: 1,
    version: 3,
    deliveryDelayMs: 250,
  }), {
    type: "test-click-result",
    action: "generate-sva",
    clicked: true,
    disabled: false,
    hidden: false,
    canGenerateSva: true,
    testMode: true,
    uri: "file:///tmp/demo.jwave",
    generation: 1,
    version: 3,
    deliveryDelayMs: 250,
  });
  const exportRequest = {
    type: "export-request",
    requestId: "export-1",
    format: "svg",
    uri: "file:///tmp/demo.jwave",
    generation: 1,
    version: 3,
  };
  assert.deepEqual(parseWebviewMessage(exportRequest), exportRequest);
  assert.equal(parseWebviewMessage({ ...exportRequest, uri: undefined }), undefined);
  const reveal = {
    type: "reveal",
    pointer: "/signal/0/wave",
    uri: "file:///tmp/demo.jwave",
    generation: 1,
    version: 3,
  };
  assert.deepEqual(parseWebviewMessage(reveal), reveal);
  assert.equal(parseWebviewMessage({ ...reveal, version: undefined }), undefined);
});

test("validates Webview render and PNG envelopes", () => {
  const rendered = {
    type: "rendered",
    requestId: "render-2",
    uri: "file:///tmp/demo.jwave",
    generation: 1,
    version: 3,
    live: true,
    svg: "<svg xmlns=\"http://www.w3.org/2000/svg\"><path d=\"M0 0\"/></svg>",
    width: 120,
    height: 40,
    skin: "narrow",
    colorTheme: "dark",
    waveDromVersion: "3.7.0",
    toolbarIcons: 7,
    labelledControls: 7,
    iconFontLoaded: true,
    iconGlyphCount: 7,
    backgroundTransparent: true,
    contrastRatio: 12.6,
    layout: {
      viewportWidth: 720,
      viewportHeight: 500,
      toolbarHeight: 72,
      actionsTop: 52,
      actionsRight: 710,
      statusTop: 128,
      viewTop: 152,
      bodyScrollWidth: 720,
    },
  };
  assert.deepEqual(parseWebviewMessage(rendered), rendered);
  assert.equal(parseWebviewMessage({ ...rendered, generation: undefined }), undefined);
  assert.equal(matchesWaveformDocumentIdentity(rendered, { ...rendered, generation: 2 }), false);
  assert.equal(parseWebviewMessage({ ...rendered, width: 0 }), undefined);
  assert.equal(parseWebviewMessage({
    type: "png-result",
    requestId: "png-1",
    uri: "file:///tmp/demo.jwave",
    generation: 1,
    version: 3,
    ok: true,
    data: "aGVsbG8=",
    width: 240,
    height: 80,
  })?.ok, true);
  assert.equal(parseWebviewMessage({
    type: "clipboard-result",
    uri: "file:///tmp/demo.jwave",
    generation: 1,
    version: 3,
    ok: false,
    message: "Clipboard unavailable",
  })?.ok, false);
  assert.deepEqual(parseWebviewMessage({
    type: "clipboard-result",
    uri: "file:///tmp/demo.jwave",
    generation: 1,
    version: 3,
    ok: true,
    message: "Waveform image copied",
    width: 1440,
    height: 180,
    trustedClick: true,
    userActivation: true,
  }), {
    type: "clipboard-result",
    uri: "file:///tmp/demo.jwave",
    generation: 1,
    version: 3,
    ok: true,
    message: "Waveform image copied",
    width: 1440,
    height: 180,
    trustedClick: true,
    userActivation: true,
  });
  const pngRequest = {
    type: "png-request",
    requestId: "png-2",
    uri: "file:///tmp/demo.jwave",
    generation: 1,
    version: 3,
  };
  assert.deepEqual(parseHostMessage(pngRequest), pngRequest);
  assert.equal(parseHostMessage({ ...pngRequest, version: undefined }), undefined);
  const dirtyExportRequestIdentity = {
    type: "export-request",
    requestId: "must-not-override-result",
    format: "svg",
    uri: "file:///tmp/demo.jwave",
    generation: 1,
    version: 3,
  };
  for (const [ok, message] of [
    [true, "Created demo.svg."],
    [false, "Export cancelled. No file was created."],
    [false, "Could not create demo.svg."],
  ]) {
    const exportStatus = createHostExportStatusMessage(
      dirtyExportRequestIdentity,
      "export-status-1",
      ok,
      message,
    );
    assert.deepEqual(exportStatus, {
      type: "export-status",
      requestId: "export-status-1",
      uri: "file:///tmp/demo.jwave",
      generation: 1,
      version: 3,
      ok,
      message,
    });
    assert.deepEqual(parseHostMessage(exportStatus), exportStatus);
  }
});

test("rejects unknown or oversized protocol data", () => {
  assert.equal(parseHostMessage({ type: "execute-script", code: "alert(1)" }), undefined);
  assert.equal(parseWebviewMessage({
    type: "rendered",
    requestId: "render-3",
    uri: "file:///tmp/demo.jwave",
    generation: 1,
    version: 1,
    svg: "x".repeat(16 * 1024 * 1024 + 1),
    width: 10,
    height: 10,
    skin: "narrow",
    colorTheme: "light",
    waveDromVersion: "3.7.0",
  }), undefined);
});
