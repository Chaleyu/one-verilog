const vscode = require("vscode");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const delay = (milliseconds) =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

async function waitFor(probe, label, timeout = 20_000) {
  const deadline = Date.now() + timeout;
  let value;
  while (Date.now() < deadline) {
    value = await probe();
    if (value) return value;
    await delay(60);
  }
  throw new Error(`Timed out: ${label}; last=${JSON.stringify(value)}`);
}

async function replaceDocument(document, text) {
  const editor = await vscode.window.showTextDocument(document, { preview: false });
  const applied = await editor.edit((builder) => {
    builder.replace(
      new vscode.Range(
        document.positionAt(0),
        document.positionAt(document.getText().length),
      ),
      text,
    );
  });
  assert.equal(applied, true, "Test document edit failed");
}

exports.run = async function run() {
  const extensionRoot = process.env.HDL_WAVEFORM_ROOT;
  const workspace = process.env.HDL_WAVEFORM_WORKSPACE;
  const output = process.env.HDL_WAVEFORM_OUTPUT;
  const checks = [];
  const themeChecks = [];
  let api;

  try {
    assert.ok(extensionRoot, "HDL_WAVEFORM_ROOT is required");
    assert.ok(workspace, "HDL_WAVEFORM_WORKSPACE is required");
    assert.ok(output, "HDL_WAVEFORM_OUTPUT is required");
    const manifest = JSON.parse(
      fs.readFileSync(path.join(extensionRoot, "package.json"), "utf8"),
    );
    const extension = vscode.extensions.getExtension(
      `${manifest.publisher}.${manifest.name}`,
    );
    assert.ok(extension, "Development extension was not loaded");
    assert.equal(extension.id, "local.one-verilog");
    assert.equal(extension.packageJSON.displayName, manifest.displayName);
    api = await extension.activate();
    assert.ok(api?.waveform, "Waveform API is missing");
    checks.push("real extension activation");

    const jsonPath = path.join(workspace, "ordinary.json");
    const json5Path = path.join(workspace, "ordinary.json5");
    fs.writeFileSync(jsonPath, '{"signal":[]}\n');
    fs.writeFileSync(json5Path, "{ signal: [] }\n");
    assert.equal(
      await api.waveform.open(vscode.Uri.file(jsonPath)),
      undefined,
      ".json must not open waveform preview",
    );
    assert.equal(
      await api.waveform.open(vscode.Uri.file(json5Path)),
      undefined,
      ".json5 must not open waveform preview",
    );
    checks.push("jwave-only extension gate");

    const firstPath = path.join(workspace, "timing-a.jwave");
    const secondPath = path.join(workspace, "timing-b.jwave");
    const firstText = JSON.stringify({
      signal: [
        { name: "clk", wave: "p...." },
        {
          name: "data",
          wave: "x.12x",
          node: "a..b.",
          data: ["A", "B"],
        },
      ],
      edge: ["a~>b"],
    });
    const secondText = JSON.stringify({
      signal: [
        { name: "clk", wave: "p....." },
        { name: "valid", wave: "0.1..0" },
      ],
    }, null, 2);
    fs.writeFileSync(firstPath, firstText);
    fs.writeFileSync(secondPath, secondText);
    const firstUri = vscode.Uri.file(firstPath);
    const secondUri = vscode.Uri.file(secondPath);
    const firstDocument = await vscode.workspace.openTextDocument(firstUri);
    const secondDocument = await vscode.workspace.openTextDocument(secondUri);
    const firstReport = await api.waveform.open(firstUri, { live: true });
    assert.ok(firstReport?.render, "First Webview did not render");
    assert.equal(firstReport.surface, "bottom-panel");
    assert.ok(firstReport.render.svg.startsWith("<svg"));
    assert.ok(firstReport.render.width > 0);
    assert.ok(firstReport.render.height > 0);
    assert.match(firstReport.render.svg, /<path\b/);
    assert.ok(firstReport.render.toolbarIcons >= 7, "Codicons were not present in the Webview DOM");
    assert.ok(firstReport.render.labelledControls >= 7, "Webview controls lack accessible labels");
    assert.equal(firstReport.render.iconFontLoaded, true, "Codicon font did not load");
    assert.ok(firstReport.render.iconGlyphCount >= 7, "Codicon glyphs did not render");
    assert.equal(
      firstReport.render.canGenerateSva,
      true,
      "SvaController handler was not connected to the Waveform Webview",
    );
    assert.ok(firstReport.render.layout.toolbarHeight <= 120);
    assert.ok(
      firstReport.render.layout.actionsRight
        <= firstReport.render.layout.viewportWidth + 1,
    );
    assert.ok(firstReport.render.layout.statusTop < 240);
    assert.ok(
      firstReport.render.layout.viewTop
        >= firstReport.render.layout.statusTop,
    );
    assert.ok(
      firstReport.render.layout.bodyScrollWidth
        <= firstReport.render.layout.viewportWidth + 1,
    );
    await vscode.window.showTextDocument(vscode.Uri.file(jsonPath));
    assert.equal(
      api.waveform.reports().find(
        (item) => item.uri === firstUri.toString(),
      )?.render?.version,
      firstReport.render.version,
      "Switching to non-JWave must preserve the bottom-panel binding",
    );
    await vscode.window.showTextDocument(secondDocument);
    const switchedToSecond = await waitFor(() => {
      const report = api.waveform.reports().find(
        (item) => item.uri === secondUri.toString(),
      );
      return report?.surface === "bottom-panel"
        && report.render?.version === secondDocument.version
        ? report
        : undefined;
    }, "active editor rebinds the bottom-panel preview");
    await vscode.window.showTextDocument(vscode.Uri.file(jsonPath));
    assert.equal(
      api.waveform.reports().find(
        (item) => item.uri === secondUri.toString(),
      )?.render?.version,
      switchedToSecond.render.version,
      "Switching to non-JWave must preserve the latest active-editor binding",
    );
    checks.push("active JWave binding and non-JWave stability");

    await vscode.window.showTextDocument(firstDocument);
    await waitFor(() => {
      const report = api.waveform.reports().find(
        (item) => item.uri === firstUri.toString(),
      );
      return report?.surface === "bottom-panel"
        && report.render?.version === firstDocument.version
        ? report
        : undefined;
    }, "active editor rebinds back to the first JWave");
    const secondReport = await api.waveform.openEditor(secondUri, { live: true });
    assert.ok(secondReport?.render, "Second Webview did not render");
    assert.equal(secondReport.surface, "editor");
    checks.push("real Webview non-empty SVG");

    const secondRenderedAt = secondReport.render.renderedAt;
    const secondVersion = secondReport.render.version;
    const liveText = JSON.stringify({
      signal: [
        { name: "clk", wave: "p....." },
        { name: "data", wave: "x.12x", data: ["A", "B"] },
        { name: "ready", wave: "0.1..." },
      ],
    });
    await replaceDocument(firstDocument, liveText);
    const liveFirst = await waitFor(() => {
      const report = api.waveform.reports().find((item) => item.uri === firstUri.toString());
      return report?.render?.version === firstDocument.version ? report : undefined;
    }, "live update for first document");
    assert.equal(liveFirst.diagnostics, 0);
    const unchangedSecond = api.waveform.reports().find(
      (item) => item.uri === secondUri.toString(),
    );
    assert.equal(unchangedSecond?.render?.version, secondVersion);
    assert.equal(unchangedSecond?.render?.renderedAt, secondRenderedAt);
    checks.push("multi-document live binding");

    await replaceDocument(firstDocument, '{"signal": [');
    await replaceDocument(firstDocument, liveText);
    await waitFor(() => {
      const diagnostics = api.waveform.diagnostics(firstUri);
      const report = api.waveform.reports().find((item) => item.uri === firstUri.toString());
      return diagnostics.length === 0
        && report?.render?.version === firstDocument.version;
    }, "stale parse and render discarded");
    checks.push("URI and version freshness");

    const formatEdits = await vscode.commands.executeCommand(
      "vscode.executeFormatDocumentProvider",
      firstUri,
      { tabSize: 2, insertSpaces: true },
    );
    assert.ok(Array.isArray(formatEdits) && formatEdits.length > 0,
      "Built-in JSON formatter did not handle .jwave");

    const correctionPath = path.join(workspace, "correction.jwave");
    const correctionUri = vscode.Uri.file(correctionPath);
    fs.writeFileSync(
      correctionPath,
      '{"signal":[{"name":"clk","wave":"p...."}],}',
    );
    const correctionDocument = await vscode.workspace.openTextDocument(correctionUri);
    await vscode.window.showTextDocument(correctionDocument);
    await delay(100);
    const actions = await vscode.commands.executeCommand(
      "vscode.executeCodeActionProvider",
      correctionUri,
      new vscode.Range(0, 0, 0, 1),
      vscode.CodeActionKind.QuickFix.value,
    );
    assert.ok(
      Array.isArray(actions) && actions.some((action) =>
        action.title?.includes("safe JWave correction")),
      `Expected a safe JWave quick fix, got ${JSON.stringify(actions)}`,
    );
    checks.push("built-in JSON formatter and safe code action");

    const hostilePath = path.join(workspace, "hostile.jwave");
    const hostileUri = vscode.Uri.file(hostilePath);
    fs.writeFileSync(hostilePath, JSON.stringify({
      signal: [{
        name: '</text><script>alert(1)</script><iframe src="https://evil.invalid">',
        wave: "0.1",
      }],
    }));
    const hostileReport = await api.waveform.open(hostileUri, { live: false });
    assert.ok(hostileReport?.render, "Hostile text prevented rendering");
    const unsafeTags = [...hostileReport.render.svg.matchAll(
      /<([a-z][\w:-]*)(\s[^>]*)?>/gi,
    )].filter((match) => {
      const name = match[1].toLowerCase();
      const attributes = match[2] ?? "";
      return ["script", "iframe", "object", "embed", "foreignobject", "image"].includes(name)
        || /(?:^|\s)on[a-z]+\s*=/i.test(attributes)
        || (/(?:^|\s)(?:href|src)\s*=\s*["']([^"']*)["']/i.exec(attributes)?.[1]
          && !/(?:^|\s)(?:href|src)\s*=\s*["']#/i.test(attributes));
    });
    assert.deepEqual(unsafeTags, []);
    checks.push("sanitized SVG and no external links");

    const exportDirectory = path.join(workspace, "exports");
    fs.mkdirSync(exportDirectory, { recursive: true });
    const pngPath = path.join(exportDirectory, "timing.png");
    const svgPath = path.join(exportDirectory, "timing.svg");
    assert.equal(
      await api.waveform.export(firstUri, "png", vscode.Uri.file(pngPath)),
      true,
    );
    const png = fs.readFileSync(pngPath);
    assert.deepEqual(
      [...png.subarray(0, 8)],
      [137, 80, 78, 71, 13, 10, 26, 10],
    );
    assert.equal(png.toString("ascii", 12, 16), "IHDR");
    const pngWidth = png.readUInt32BE(16);
    const pngHeight = png.readUInt32BE(20);
    const currentFirst = api.waveform.reports().find(
      (item) => item.uri === firstUri.toString(),
    );
    assert.ok(pngWidth >= currentFirst.render.width);
    assert.ok(pngHeight >= currentFirst.render.height);
    assert.equal(
      await api.waveform.export(firstUri, "svg", vscode.Uri.file(svgPath)),
      true,
    );
    const svg = fs.readFileSync(svgPath, "utf8");
    assert.match(svg, /^<svg/);
    assert.match(svg, /<path\b/);
    checks.push("real canvas PNG and SVG file exports");

    const existingPath = path.join(exportDirectory, "existing.svg");
    const existing = "existing waveform artifact\n";
    fs.writeFileSync(existingPath, existing);
    assert.equal(
      await api.waveform.export(firstUri, "svg", vscode.Uri.file(existingPath)),
      false,
    );
    assert.equal(fs.readFileSync(existingPath, "utf8"), existing);
    checks.push("exclusive export no overwrite");

    const beforeThemeChange = api.waveform.reports().find(
      (item) => item.uri === firstUri.toString(),
    )?.render?.renderedAt;
    await api.waveform.setOptions(firstUri, "narrow");
    const themed = await waitFor(() => {
      const report = api.waveform.reports().find(
        (item) => item.uri === firstUri.toString(),
      );
      return report?.render?.skin === "narrow"
        && report.render.backgroundTransparent === true
        && report.render.contrastRatio >= 4.5
        && report.render.renderedAt !== beforeThemeChange
        ? report
        : undefined;
    }, "narrow layout skin render");
    assert.ok(themed.render.width > 0);
    const workbench = vscode.workspace.getConfiguration("workbench");
    const assertAutomaticTheme = async (themeName, colorTheme) => {
      const previousRender = api.waveform.reports().find(
        (item) => item.uri === firstUri.toString(),
      )?.render;
      await workbench.update(
        "colorTheme",
        themeName,
        vscode.ConfigurationTarget.Global,
      );
      const report = await waitFor(() => {
        const candidate = api.waveform.reports().find(
          (item) => item.uri === firstUri.toString(),
        );
        return candidate?.render?.colorTheme === colorTheme
          && candidate.render.renderedAt !== previousRender?.renderedAt
          ? candidate
          : undefined;
      }, `automatic ${colorTheme} theme refresh`);
      assert.equal(report.render.backgroundTransparent, true);
      assert.ok(report.render.contrastRatio >= 4.5);
      themeChecks.push({
        theme: colorTheme,
        backgroundTransparent: report.render.backgroundTransparent,
        contrastRatio: report.render.contrastRatio,
        renderedAt: report.render.renderedAt,
      });
    };
    await assertAutomaticTheme("Default Light Modern", "light");
    await assertAutomaticTheme("Default High Contrast", "high-contrast-dark");
    await assertAutomaticTheme("Default Dark Modern", "dark");
    checks.push("layout skin and automatic light/high-contrast/dark themes");

    api.waveform.close(firstUri);
    const hidden = await waitFor(() => {
      const report = api.waveform.reports().find(
        (item) => item.uri === firstUri.toString(),
      );
      return report && report.visible === false ? report : undefined;
    }, "waveform panel hide");
    assert.equal(hidden.surface, "bottom-panel");
    assert.ok(hidden.render, "Hiding the Panel must retain its render session");
    const revived = await api.waveform.open(firstUri, { live: false });
    assert.ok(revived?.render, "Waveform panel did not revive");
    assert.equal(revived.visible, true);
    checks.push("bottom panel close hides, preserves, and revives");

    const documentsBeforeSva = new Set(
      vscode.workspace.textDocuments.map((document) => document.uri.toString()),
    );
    await api.waveform.simulateAction(firstUri, "generate-sva");
    const svaPreview = await waitFor(() =>
      vscode.workspace.textDocuments.find((document) =>
        !documentsBeforeSva.has(document.uri.toString())
        && document.languageId === "systemverilog"
        && document.getText().includes(
          "--- one-verilog SVA generation report ---",
        )),
    "SVA preview created by the Waveform Webview callback");
    assert.equal(svaPreview.isUntitled, true);
    assert.match(svaPreview.getText(), /assert property/);
    checks.push("Waveform SVA callback through SvaController");

    fs.writeFileSync(output, JSON.stringify({
      passed: true,
      vscodeVersion: vscode.version,
      extensionPath: extension.extensionPath,
      render: {
        width: currentFirst.render.width,
        height: currentFirst.render.height,
        svgBytes: Buffer.byteLength(currentFirst.render.svg),
      },
      png: { width: pngWidth, height: pngHeight, bytes: png.length },
      svgBytes: Buffer.byteLength(svg),
      layout: firstReport.render.layout,
      themeChecks,
      checks,
    }, null, 2));
  } catch (error) {
    fs.writeFileSync(output, JSON.stringify({
      passed: false,
      vscodeVersion: vscode.version,
      error: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : undefined,
      checks,
      themeChecks,
      reports: api?.waveform?.reports?.(),
    }, null, 2));
    throw error;
  }
};
