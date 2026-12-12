import { randomBytes } from "node:crypto";
import * as vscode from "vscode";

export function createWaveformWebviewHtml(
  webview: vscode.Webview,
  extensionUri: vscode.Uri,
): string {
  const nonce = randomBytes(24).toString("base64");
  const scriptUri = webview.asWebviewUri(
    vscode.Uri.joinPath(extensionUri, "dist", "waveform", "webview.js"),
  );
  const styleUri = webview.asWebviewUri(
    vscode.Uri.joinPath(extensionUri, "dist", "waveform", "webview.css"),
  );
  const source = webview.cspSource;
  return `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${source} blob: data:; style-src ${source} 'unsafe-inline'; script-src 'nonce-${nonce}' ${source}; font-src ${source}; connect-src 'none'; media-src 'none'; frame-src 'none'; child-src 'none'; worker-src 'none';">
    <link rel="stylesheet" href="${styleUri}">
    <title>One Verilog Waveform</title>
  </head>
  <body>
    <header class="toolbar" aria-label="Waveform preview controls">
      <div class="identity">
        <strong>Waveform</strong>
        <span id="document-name">No document</span>
        <span id="document-version" class="version"></span>
      </div>
      <div class="actions">
        <button id="refresh" class="icon-button" type="button" title="Refresh waveform" aria-label="Refresh waveform">
          <span class="codicon codicon-refresh" aria-hidden="true"></span>
        </button>
        <button id="live" type="button" title="Enable live waveform updates" aria-label="Enable live waveform updates" aria-pressed="false">
          <span class="codicon codicon-pulse" aria-hidden="true"></span><span id="live-label">Live</span>
        </button>
        <label class="compact-control" title="WaveDrom skin">
          <span class="codicon codicon-symbol-color" aria-hidden="true"></span>
          <select id="skin" aria-label="WaveDrom skin" title="WaveDrom skin">
            <option value="auto">Auto</option>
            <option value="narrow">Narrow</option>
            <option value="narrower">Narrower</option>
            <option value="narrowerer">Narrower still</option>
          </select>
        </label>
        <button id="export-png" type="button" title="Export waveform as PNG" aria-label="Export waveform as PNG">
          <span class="codicon codicon-save" aria-hidden="true"></span><span>PNG</span>
        </button>
        <button id="export-svg" type="button" title="Export waveform as SVG" aria-label="Export waveform as SVG">
          <span class="codicon codicon-save" aria-hidden="true"></span><span>SVG</span>
        </button>
        <button id="copy-image" class="icon-button" type="button" title="Copy waveform image" aria-label="Copy waveform image">
          <span class="codicon codicon-copy" aria-hidden="true"></span>
        </button>
        <button id="generate-sva" type="button" hidden title="SVA integration is not connected yet" aria-label="Generate SVA preview">
          <span class="codicon codicon-checklist" aria-hidden="true"></span><span>SVA</span>
        </button>
      </div>
    </header>
    <p id="status" class="status" role="status" aria-live="polite">Connecting to the extension host.</p>
    <main class="workspace">
      <section id="view" class="view" aria-label="Rendered waveform">
        <div class="empty">Open a .jwave document to render a waveform.</div>
      </section>
      <aside class="diagnostics-panel" aria-labelledby="diagnostics-heading">
        <div class="diagnostics-heading">
          <h1 id="diagnostics-heading">Diagnostics</h1>
          <span id="diagnostic-count">0</span>
        </div>
        <ol id="diagnostics" class="diagnostics"></ol>
      </aside>
    </main>
    <script nonce="${nonce}" src="${scriptUri}"></script>
  </body>
</html>`;
}
