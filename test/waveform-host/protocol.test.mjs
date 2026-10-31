import assert from "node:assert/strict";
import { test } from "node:test";

import {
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
});

test("allows test-driven SVA button activation without user source input", () => {
  assert.deepEqual(
    parseHostMessage({ type: "test-click", action: "generate-sva" }),
    { type: "test-click", action: "generate-sva" },
  );
});

test("validates Webview render and PNG envelopes", () => {
  const rendered = {
    type: "rendered",
    requestId: "render-2",
    uri: "file:///tmp/demo.jwave",
    version: 3,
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
    ok: true,
    data: "aGVsbG8=",
    width: 240,
    height: 80,
  })?.ok, true);
  assert.equal(parseWebviewMessage({
    type: "clipboard-result",
    ok: false,
    message: "Clipboard unavailable",
  })?.ok, false);
  assert.deepEqual(parseWebviewMessage({
    type: "clipboard-result",
    ok: true,
    message: "Waveform image copied",
    width: 1440,
    height: 180,
    trustedClick: true,
    userActivation: true,
  }), {
    type: "clipboard-result",
    ok: true,
    message: "Waveform image copied",
    width: 1440,
    height: 180,
    trustedClick: true,
    userActivation: true,
  });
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
