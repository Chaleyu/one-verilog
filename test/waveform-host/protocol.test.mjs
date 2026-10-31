import assert from "node:assert/strict";
import { test } from "node:test";

import {
  createHostExportStatusMessage,
  parseHostMessage,
  parseWebviewMessage,
} from "../../dist/waveform/host/protocol.js";

test("validates typed host render messages without accepting script fields", () => {
  const message = {
    type: "render",
    requestId: "render-1",
    uri: "file:///tmp/demo.jwave",
    fileName: "demo.jwave",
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
  assert.equal(
    parseHostMessage({ ...message, colorTheme: "purple" }),
    undefined,
  );
  assert.equal(parseHostMessage({ ...message, requestId: "../bad" }), undefined);
  const svaResult = {
    type: "sva-result",
    requestId: "sva-request-1",
    uri: "file:///tmp/demo.jwave",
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
    parseHostMessage({ type: "test-click", action: "generate-sva" }),
    { type: "test-click", action: "generate-sva" },
  );
  assert.deepEqual(parseHostMessage({
    type: "test-click",
    action: "generate-sva",
    svaDeliveryDelayMs: 350,
  }), {
    type: "test-click",
    action: "generate-sva",
    svaDeliveryDelayMs: 350,
  });
  assert.equal(parseHostMessage({
    type: "test-click",
    action: "generate-sva",
    svaDeliveryDelayMs: -1,
  }), undefined);
  const svaRequest = {
    type: "sva-request",
    requestId: "sva-request-uri-version",
    uri: "file:///tmp/demo.jwave",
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
    version: 3,
    deliveryDelayMs: 250,
  });
  const exportRequest = {
    type: "export-request",
    requestId: "export-1",
    format: "svg",
    uri: "file:///tmp/demo.jwave",
    version: 3,
  };
  assert.deepEqual(parseWebviewMessage(exportRequest), exportRequest);
  assert.equal(parseWebviewMessage({ ...exportRequest, uri: undefined }), undefined);
  const reveal = {
    type: "reveal",
    pointer: "/signal/0/wave",
    uri: "file:///tmp/demo.jwave",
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
  assert.equal(parseWebviewMessage({ ...rendered, width: 0 }), undefined);
  assert.equal(parseWebviewMessage({
    type: "png-result",
    requestId: "png-1",
    uri: "file:///tmp/demo.jwave",
    version: 3,
    ok: true,
    data: "aGVsbG8=",
    width: 240,
    height: 80,
  })?.ok, true);
  assert.equal(parseWebviewMessage({
    type: "clipboard-result",
    uri: "file:///tmp/demo.jwave",
    version: 3,
    ok: false,
    message: "Clipboard unavailable",
  })?.ok, false);
  assert.deepEqual(parseWebviewMessage({
    type: "clipboard-result",
    uri: "file:///tmp/demo.jwave",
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
    version: 3,
  };
  assert.deepEqual(parseHostMessage(pngRequest), pngRequest);
  assert.equal(parseHostMessage({ ...pngRequest, version: undefined }), undefined);
  const dirtyExportRequestIdentity = {
    type: "export-request",
    requestId: "must-not-override-result",
    format: "svg",
    uri: "file:///tmp/demo.jwave",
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
    version: 1,
    svg: "x".repeat(16 * 1024 * 1024 + 1),
    width: 10,
    height: 10,
    skin: "narrow",
    colorTheme: "light",
    waveDromVersion: "3.7.0",
  }), undefined);
});
