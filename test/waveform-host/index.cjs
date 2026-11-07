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
  const repoRoot = process.env.HDL_WAVEFORM_REPO_ROOT;
  const workspace = process.env.HDL_WAVEFORM_WORKSPACE;
  const output = process.env.HDL_WAVEFORM_OUTPUT;
  const checks = [];
  const themeChecks = [];
  let api;
  let progressTimer;

  try {
    assert.equal(vscode.workspace.isTrusted, false, "Waveform checks use a restricted workspace");
    assert.ok(extensionRoot, "HDL_WAVEFORM_ROOT is required");
    assert.ok(repoRoot, "HDL_WAVEFORM_REPO_ROOT is required");
    assert.ok(workspace, "HDL_WAVEFORM_WORKSPACE is required");
    assert.ok(output, "HDL_WAVEFORM_OUTPUT is required");
    const writeProgress = () => {
      fs.writeFileSync(output, JSON.stringify({
        passed: false,
        progress: true,
        vscodeVersion: vscode.version,
        workspaceTrusted: vscode.workspace.isTrusted,
        extensionRoot,
        checks,
      }, null, 2));
    };
    writeProgress();
    progressTimer = setInterval(writeProgress, 1_000);
    progressTimer.unref();
    const {
      activateExtensionFromRoot,
    } = require(path.join(
      repoRoot,
      "test",
      "host",
      "assert-extension-root.cjs",
    ));
    const manifest = JSON.parse(
      fs.readFileSync(path.join(extensionRoot, "package.json"), "utf8"),
    );
    const extensionId = `${manifest.publisher}.${manifest.name}`;
    const extension = vscode.extensions.getExtension(extensionId);
    assert.ok(extension, `Extension was not loaded: ${extensionId}`);
    const expectedExtensionRoot =
      process.env.HDL_WAVEFORM_EXPECTED_EXTENSION_ROOT;
    const activated = expectedExtensionRoot
      ? await activateExtensionFromRoot({
        extensionId,
        extensionRoot: expectedExtensionRoot,
      })
      : { extension, api: await extension.activate() };
    assert.equal(extension.id, "local.one-verilog");
    assert.equal(extension.packageJSON.displayName, "one-verilog");
    assert.equal(extension.packageJSON.version, manifest.version);
    api = activated.api;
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

    // Use vscode.open so the test does not retain an openTextDocument model
    // reference. The editor surface must survive a real close/new-object reopen.
    const incarnationPath = path.join(workspace, "incarnation.jwave");
    const incarnationUri = vscode.Uri.file(incarnationPath);
    const incarnationKeepPath = path.join(workspace, "incarnation-keep.txt");
    const staleIncarnationPath = path.join(workspace, "stale-incarnation.svg");
    const freshIncarnationPath = path.join(workspace, "fresh-incarnation.svg");
    fs.writeFileSync(incarnationPath, JSON.stringify({ signal: [{ name: "ORIGINAL", wave: "0101" }] }));
    fs.writeFileSync(incarnationKeepPath, "Keep the source editor group open.");
    // Installed extensions have a different VS Code API object from the test
    // extension. Patch the actual product API, not an unobserved substitute.
    const productVscode = require("node:module").createRequire(
      path.join(extensionRoot, "dist", "extension.js"),
    )("vscode");
    const originalIncarnationSaveDialog = productVscode.window.showSaveDialog;
    let incarnationSaveCalls = 0;
    let incarnationPhase = "stale";
    const incarnationEvents = [];
    const incarnationCloseSubscription = vscode.workspace.onDidCloseTextDocument((document) => {
      if (document.uri.toString() === incarnationUri.toString()) {
        incarnationEvents.push({ document, isClosed: document.isClosed });
      }
    });
    try {
      productVscode.window.showSaveDialog = async () => {
        incarnationSaveCalls += 1;
        return vscode.Uri.file(incarnationPhase === "stale" ? staleIncarnationPath : freshIncarnationPath);
      };
      await vscode.commands.executeCommand("vscode.open", incarnationUri, {
        viewColumn: vscode.ViewColumn.One, preview: false,
      });
      const firstIncarnation = vscode.window.activeTextEditor.document;
      const originalIncarnation = await api.waveform.openEditor(incarnationUri, { live: true });
      assert.match(originalIncarnation?.render?.svg ?? "", /ORIGINAL/);
      const incarnationDelayMs = 5_000;
      const delayedAt = Date.now();
      await api.waveform.simulateAction(incarnationUri, "export-svg", { deliveryDelayMs: incarnationDelayMs });
      await waitFor(() => api.waveform.reports().find((item) =>
        item.uri === incarnationUri.toString())?.testClick?.clicked, "old incarnation export click");
      await vscode.commands.executeCommand("vscode.open", vscode.Uri.file(incarnationKeepPath), {
        viewColumn: vscode.ViewColumn.One, preview: false,
      });
      const incarnationTabs = vscode.window.tabGroups.all.flatMap((group) => group.tabs).filter((tab) =>
        tab.input instanceof vscode.TabInputText && tab.input.uri.toString() === incarnationUri.toString());
      assert.ok(incarnationTabs.length > 0);
      assert.equal(await vscode.window.tabGroups.close(incarnationTabs), true);
      await waitFor(() => firstIncarnation.isClosed, "old incarnation physically closed", 4_000);
      assert.ok(incarnationEvents.some((event) => event.document === firstIncarnation && event.isClosed));
      fs.writeFileSync(incarnationPath, JSON.stringify({ signal: [{ name: "REOPENED", wave: "0101" }] }));
      await vscode.commands.executeCommand("vscode.open", incarnationUri, {
        viewColumn: vscode.ViewColumn.One, preview: false,
      });
      const secondIncarnation = vscode.window.activeTextEditor.document;
      assert.notEqual(secondIncarnation, firstIncarnation);
      assert.equal(secondIncarnation.version, firstIncarnation.version);
      const reopenedIncarnation = await api.waveform.openEditor(incarnationUri, { live: true });
      assert.match(reopenedIncarnation?.render?.svg ?? "", /REOPENED/);
      assert.ok(reopenedIncarnation.render.generation > originalIncarnation.render.generation);
      assert.ok(Date.now() - delayedAt < incarnationDelayMs, "New binding must precede delayed old delivery");
      await delay(Math.max(0, delayedAt + incarnationDelayMs + 200 - Date.now()));
      assert.equal(incarnationSaveCalls, 0, "Old binding export reached the product save dialog");
      assert.equal(fs.existsSync(staleIncarnationPath), false);
      incarnationPhase = "fresh";
      await api.waveform.simulateAction(incarnationUri, "export-svg");
      await waitFor(() => fs.existsSync(freshIncarnationPath)
        && fs.readFileSync(freshIncarnationPath, "utf8").includes("REOPENED"), "current incarnation SVG exported");
      assert.equal(incarnationSaveCalls, 1, "Positive control must reach the product save dialog");
      assert.match(fs.readFileSync(freshIncarnationPath, "utf8"), /REOPENED/);
    } finally {
      productVscode.window.showSaveDialog = originalIncarnationSaveDialog;
      incarnationCloseSubscription.dispose();
      api.waveform.close(incarnationUri);
    }
    checks.push("same-URI new-object export isolation with product save substitute");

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
    const defaultFirstReport = await api.waveform.open(firstUri);
    assert.ok(
      defaultFirstReport?.render,
      "First bottom-panel open without options did not await its initial render",
    );
    assert.match(defaultFirstReport.render.svg, /<path\b/);
    assert.equal(defaultFirstReport.live, false);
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
    const repeatedFirstReport = await api.waveform.open(firstUri);
    assert.equal(
      repeatedFirstReport?.render?.requestId,
      firstReport.render.requestId,
      "Opening the already-bound source must preserve the current render",
    );
    assert.equal(repeatedFirstReport?.render?.renderedAt, firstReport.render.renderedAt);
    assert.equal(repeatedFirstReport?.live, true);
    assert.equal(repeatedFirstReport?.skin, firstReport.skin);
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

    const sameUriEditor = await api.waveform.openEditor(firstUri, { live: true });
    assert.ok(sameUriEditor?.render, "Same-URI editor did not render");
    const bothLiveText = liveText.replace('"ready"', '"both_surfaces_updated"');
    await replaceDocument(firstDocument, bothLiveText);
    await waitFor(() => {
      const reports = api.waveform.reports().filter((item) => item.uri === firstUri.toString());
      return reports.length === 2 && reports.every((item) =>
        item.visible && item.live && item.render?.version === firstDocument.version
          && item.render.svg.includes("both_surfaces_updated"));
    }, "both same-URI live surfaces render the edited source");
    api.waveform.close(firstUri); // Closes only the explicit editor surface.
    await waitFor(() => api.waveform.reports().filter((item) =>
      item.uri === firstUri.toString()).length === 1, "same-URI editor closed");
    checks.push("same-URI dual surface live update");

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

    const documentDeliveryDelayMs = 400;
    const staleExportPath = path.join(exportDirectory, "stale-a.png");
    const originalDelayedSaveDialog = vscode.window.showSaveDialog;
    let delayedSaveDialogCalls = 0;
    let secondReportBeforeDelayedExport;
    try {
      vscode.window.showSaveDialog = async () => {
        delayedSaveDialogCalls += 1;
        return vscode.Uri.file(staleExportPath);
      };
      await vscode.window.showTextDocument(firstDocument);
      await api.waveform.open(firstUri, { live: true });
      await api.waveform.simulateAction(firstUri, "export-png", {
        deliveryDelayMs: documentDeliveryDelayMs,
      });
      const deferredExportClick = await waitFor(() => {
        const result = api.waveform.reports().find((item) =>
          item.uri === firstUri.toString())?.testClick;
        return result?.action === "export-png"
          && result.deliveryDelayMs === documentDeliveryDelayMs
          ? result
          : undefined;
      }, "deferred A PNG export was requested by the Webview");
      assert.equal(deferredExportClick.clicked, true);
      await vscode.window.showTextDocument(secondDocument);
      secondReportBeforeDelayedExport = await waitFor(() => {
        const report = api.waveform.reports().find((item) =>
          item.uri === secondUri.toString()
          && item.surface === "bottom-panel");
        return report?.render?.version === secondDocument.version
          ? report
          : undefined;
      }, "bottom panel rebind before delayed export arrival");
      await delay(documentDeliveryDelayMs + 120);
      assert.equal(
        delayedSaveDialogCalls,
        0,
        "A stale export request must be rejected before showing a save dialog",
      );
      assert.equal(fs.existsSync(staleExportPath), false);
      const secondReportAfterDelayedExport = api.waveform.reports().find((item) =>
        item.uri === secondUri.toString()
        && item.surface === "bottom-panel");
      assert.equal(
        secondReportAfterDelayedExport?.render?.renderedAt,
        secondReportBeforeDelayedExport.render.renderedAt,
      );
      assert.equal(secondReportAfterDelayedExport?.clipboard, undefined);
    } finally {
      vscode.window.showSaveDialog = originalDelayedSaveDialog;
    }
    checks.push("delayed old-URI export request cannot export rebound document");

    const currentBPngPath = path.join(exportDirectory, "timing-b.png");
    const currentBSvgPath = path.join(exportDirectory, "timing-b.svg");
    assert.equal(
      await api.waveform.export(
        secondUri,
        "png",
        vscode.Uri.file(currentBPngPath),
      ),
      true,
    );
    const currentBPng = fs.readFileSync(currentBPngPath);
    assert.deepEqual(
      [...currentBPng.subarray(0, 8)],
      [137, 80, 78, 71, 13, 10, 26, 10],
    );
    assert.ok(currentBPng.readUInt32BE(16) > 0);
    assert.ok(currentBPng.readUInt32BE(20) > 0);
    assert.equal(
      await api.waveform.export(
        secondUri,
        "svg",
        vscode.Uri.file(currentBSvgPath),
      ),
      true,
    );
    const currentBSvg = fs.readFileSync(currentBSvgPath, "utf8");
    assert.match(currentBSvg, /^<svg/);
    assert.match(currentBSvg, /<path\b/);
    checks.push("current rebound document still exports real PNG and SVG");

    const staleVersionExportPath = path.join(
      exportDirectory,
      "stale-version.svg",
    );
    const originalVersionSaveDialog = vscode.window.showSaveDialog;
    let versionSaveDialogCalls = 0;
    try {
      vscode.window.showSaveDialog = async () => {
        versionSaveDialogCalls += 1;
        return vscode.Uri.file(staleVersionExportPath);
      };
      const isolatedBReport = await api.waveform.openEditor(secondUri, {
        live: false,
      });
      assert.equal(isolatedBReport?.surface, "editor");
      const isolatedBVersion = isolatedBReport.render.version;
      const isolatedBRenderedAt = isolatedBReport.render.renderedAt;
      await vscode.window.showTextDocument(firstDocument);
      await api.waveform.open(firstUri, { live: false });
      await api.waveform.simulateAction(firstUri, "export-svg", {
        deliveryDelayMs: documentDeliveryDelayMs,
      });
      await waitFor(() => {
        const result = api.waveform.reports().find((item) =>
          item.uri === firstUri.toString())?.testClick;
        return result?.action === "export-svg"
          && result.deliveryDelayMs === documentDeliveryDelayMs
          ? result
          : undefined;
      }, "deferred old-version SVG export was requested by the Webview");
      await replaceDocument(firstDocument, JSON.stringify({
        signal: [
          { name: "clk", wave: "p......" },
          { name: "data", wave: "x.12x..", data: ["A", "B"] },
          { name: "ready", wave: "0.1...." },
        ],
      }));
      await waitFor(() => {
        const report = api.waveform.reports().find((item) =>
          item.uri === firstUri.toString()
          && item.surface === "bottom-panel");
        return report?.version === firstDocument.version
          ? report
          : undefined;
      }, "manual source version advanced before delayed export arrival");
      await delay(documentDeliveryDelayMs + 120);
      assert.equal(
        versionSaveDialogCalls,
        0,
        "A stale-version export request must be rejected before the save dialog",
      );
      assert.equal(fs.existsSync(staleVersionExportPath), false);
      const isolatedBAfter = api.waveform.reports().find((item) =>
        item.uri === secondUri.toString() && item.surface === "editor");
      assert.equal(isolatedBAfter?.render?.version, isolatedBVersion);
      assert.equal(isolatedBAfter?.render?.renderedAt, isolatedBRenderedAt);
    } finally {
      vscode.window.showSaveDialog = originalVersionSaveDialog;
    }
    checks.push("delayed old-version export request cannot write current document");

    const revealAPath = path.join(workspace, "reveal-a.jwave");
    const revealBPath = path.join(workspace, "reveal-b.jwave");
    const revealText = JSON.stringify({
      signal: [{ name: "clk", wave: "p...." }],
      assign: [],
    });
    const revealBText = JSON.stringify({
      signal: [{ name: "clk", wave: "p...." }],
    });
    fs.writeFileSync(revealAPath, revealText);
    fs.writeFileSync(revealBPath, revealBText);
    const revealAUri = vscode.Uri.file(revealAPath);
    const revealBUri = vscode.Uri.file(revealBPath);
    const revealADocument = await vscode.workspace.openTextDocument(revealAUri);
    const revealBDocument = await vscode.workspace.openTextDocument(revealBUri);
    await vscode.window.showTextDocument(revealADocument);
    await api.waveform.open(revealAUri, { live: false });
    assert.ok(api.waveform.diagnostics(revealAUri).length > 0);
    await api.waveform.simulateAction(revealAUri, "reveal", {
      deliveryDelayMs: documentDeliveryDelayMs,
    });
    const deferredRevealClick = await waitFor(() => {
      const result = api.waveform.reports().find((item) =>
        item.uri === revealAUri.toString())?.testClick;
      return result?.action === "reveal"
        && result.deliveryDelayMs === documentDeliveryDelayMs
        ? result
        : undefined;
    }, "deferred diagnostic reveal was requested by the Webview");
    assert.equal(deferredRevealClick.clicked, true);
    await vscode.window.showTextDocument(revealBDocument);
    const revealBReportBefore = await waitFor(() => {
      const report = api.waveform.reports().find((item) =>
        item.uri === revealBUri.toString()
        && item.surface === "bottom-panel");
      return report?.render?.version === revealBDocument.version
        ? report
        : undefined;
    }, "bottom panel rebound before delayed reveal arrival");
    await delay(documentDeliveryDelayMs + 120);
    assert.equal(
      vscode.window.activeTextEditor?.document.uri.toString(),
      revealBUri.toString(),
      "A stale reveal must not navigate away from the rebound document",
    );
    const revealBReportAfter = api.waveform.reports().find((item) =>
      item.uri === revealBUri.toString()
      && item.surface === "bottom-panel");
    assert.equal(
      revealBReportAfter?.render?.renderedAt,
      revealBReportBefore.render.renderedAt,
    );
    checks.push("delayed old-URI diagnostic reveal cannot navigate new document");

    await vscode.window.showTextDocument(firstDocument);
    await api.waveform.open(firstUri, { live: true });
    await api.waveform.simulateAction(firstUri, "copy-image", {
      deliveryDelayMs: documentDeliveryDelayMs,
    });
    await waitFor(() => {
      const result = api.waveform.reports().find((item) =>
        item.uri === firstUri.toString())?.testClick;
      return result?.action === "copy-image"
        && result.deliveryDelayMs === documentDeliveryDelayMs
        ? result
        : undefined;
    }, "delayed clipboard result was requested by the Webview");
    await vscode.window.showTextDocument(revealBDocument);
    const clipboardBReportBefore = await waitFor(() => {
      const report = api.waveform.reports().find((item) =>
        item.uri === revealBUri.toString()
        && item.surface === "bottom-panel");
      return report?.render?.version === revealBDocument.version
        ? report
        : undefined;
    }, "bottom panel rebound before delayed clipboard result");
    await delay(documentDeliveryDelayMs + 120);
    const clipboardBReportAfter = api.waveform.reports().find((item) =>
      item.uri === revealBUri.toString()
      && item.surface === "bottom-panel");
    assert.equal(clipboardBReportAfter?.clipboard, undefined);
    assert.equal(
      clipboardBReportAfter?.render?.renderedAt,
      clipboardBReportBefore.render.renderedAt,
    );
    checks.push("stale clipboard result cannot attach to rebound document report");

    await vscode.window.showTextDocument(firstDocument);
    await api.waveform.open(firstUri, { live: true });
    await api.waveform.simulateAction(firstUri, "copy-image");
    const currentClipboard = await waitFor(() => {
      const result = api.waveform.reports().find((item) =>
        item.uri === firstUri.toString())?.clipboard;
      return result;
    }, "current clipboard result before rebind");
    assert.equal(currentClipboard.uri, firstUri.toString());
    await vscode.window.showTextDocument(revealBDocument);
    const reboundWithoutClipboard = await waitFor(() => {
      const report = api.waveform.reports().find((item) =>
        item.uri === revealBUri.toString()
        && item.surface === "bottom-panel");
      return report?.render?.version === revealBDocument.version
        ? report
        : undefined;
    }, "rebind clears previous clipboard report");
    assert.equal(reboundWithoutClipboard.clipboard, undefined);

    await vscode.window.showTextDocument(firstDocument);
    await api.waveform.open(firstUri, { live: true });
    await api.waveform.simulateAction(firstUri, "copy-image");
    await waitFor(() =>
      api.waveform.reports().find((item) =>
        item.uri === firstUri.toString())?.clipboard,
    "clipboard result before source version change");
    await replaceDocument(firstDocument, JSON.stringify({
      signal: [
        { name: "clk", wave: "p......" },
        { name: "data", wave: "x.12x..", data: ["A", "B"] },
      ],
    }));
    const versionedWithoutClipboard = await waitFor(() => {
      const report = api.waveform.reports().find((item) =>
        item.uri === firstUri.toString());
      return report?.version === firstDocument.version
        ? report
        : undefined;
    }, "source version clears clipboard report");
    assert.equal(versionedWithoutClipboard.clipboard, undefined);
    checks.push("clipboard report clears on rebind and source version change");

    await vscode.window.showTextDocument(firstDocument);
    await api.waveform.open(firstUri, { live: true });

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

    const svaInputText = JSON.stringify({
      signal: [
        { name: "clk", wave: "p...." },
        { name: "req", wave: "0.1..", node: ".a..." },
        { name: "ack", wave: "0...1", node: "....b" },
      ],
      edge: ["a->b"],
    });
    await replaceDocument(firstDocument, svaInputText);
    await vscode.window.showTextDocument(firstDocument);
    await api.waveform.open(firstUri, { live: true });

    const documentsBeforeSva = new Set(
      vscode.workspace.textDocuments.map((document) => document.uri.toString()),
    );
    const unexpectedSvaPrompts = [];
    const originalSvaInputBox = vscode.window.showInputBox;
    const originalSvaQuickPick = vscode.window.showQuickPick;
    let svaPreview;
    let svaSuccess;
    try {
      vscode.window.showInputBox = async (options) => {
        unexpectedSvaPrompts.push(`input:${options?.title ?? "untitled"}`);
        return undefined;
      };
      vscode.window.showQuickPick = async (items, options) => {
        unexpectedSvaPrompts.push(`pick:${options?.title ?? "untitled"}`);
        return undefined;
      };
      await api.waveform.simulateAction(firstUri, "generate-sva");
      const svaClick = await waitFor(() => {
        const result = api.waveform.reports().find((item) =>
          item.uri === firstUri.toString())?.testClick;
        return result?.action === "generate-sva" ? result : undefined;
      }, "Waveform SVA test click acknowledgement");
      assert.equal(
        svaClick.clicked,
        true,
        `SVA button was not clickable: ${JSON.stringify(svaClick)}`,
      );
      assert.equal(svaClick.canGenerateSva, true);
      assert.equal(svaClick.testMode, true);
      const svaRequestId = await waitFor(() => {
        const requestId = api.waveform.reports().find((item) =>
          item.uri === firstUri.toString())?.svaRequestId;
        return requestId;
      }, "Waveform SVA request reached host");
      assert.match(svaRequestId, /^[A-Za-z0-9._-]{1,96}$/);
      const svaResult = await waitFor(() => {
        const result = api.waveform.reports().find((item) =>
          item.uri === firstUri.toString())?.sva;
        return result?.requestId === svaRequestId ? result : undefined;
      }, "Waveform Webview SVA result");
      assert.equal(
        svaResult.ok,
        true,
        `${svaResult.message}\nprompts=${JSON.stringify(unexpectedSvaPrompts)}`,
      );
      svaSuccess = svaResult;
      svaPreview = await waitFor(() =>
        vscode.workspace.textDocuments.find((document) =>
          !documentsBeforeSva.has(document.uri.toString())
          && document.languageId === "systemverilog"
          && document.getText().includes(
            "--- one-verilog SVA generation report ---",
          )),
      "SVA preview created by the Waveform Webview callback");
      assert.deepEqual(unexpectedSvaPrompts, []);
    } finally {
      vscode.window.showInputBox = originalSvaInputBox;
      vscode.window.showQuickPick = originalSvaQuickPick;
    }
    assert.equal(svaPreview.isUntitled, true);
    assert.match(svaPreview.getText(), /assert property/);
    assert.match(svaSuccess.message, /SVA/iu);
    assert.match(svaSuccess.preview, /assert property/);
    assert.equal(svaSuccess.uri, firstUri.toString());
    assert.equal(svaSuccess.version, firstDocument.version);
    checks.push("Waveform SVA callback through SvaController");

    const installedMode = Boolean(expectedExtensionRoot);
    const writeSuccessReport = () => {
      clearInterval(progressTimer);
      const actualExtensionApiChecks = checks.slice(
        0,
        checks.indexOf("Waveform SVA callback through SvaController") + 1,
      );
      const postApiChecks = checks.slice(actualExtensionApiChecks.length);
      const developmentLifecycleCheckNames = [
        "language close/open preserves waveform controls and SVA state",
        "Waveform SVA preview and real SvaController export",
        "SvaController AbortSignal blocks stale preview publication",
        "delayed old-URI SVA request is rejected before handler",
        "current document SVA button remains functional after stale URI",
        "delayed old-version SVA request is rejected before handler",
        "host-command SVA positive result remains visible",
        "same-document SVA terminal correlation uses requestId",
        "pending SVA request stays isolated across document rebind",
        "pending SVA request stays isolated across source versions",
        "disposed waveform panel cancels its pending SVA request",
        "ambiguous clock rejection and panel isolation",
      ];
      const coverage = {
        mode: installedMode
          ? "installed-vsix"
          : "repository-development",
        executedChecks: checks,
        actualExtensionApiChecks,
        installedRootClassProbeChecks: installedMode ? postApiChecks : [],
        developmentLifecycleChecks: installedMode ? [] : postApiChecks,
        unexecutedInteractiveLifecycleChecks: installedMode
          ? developmentLifecycleCheckNames.map((check) => ({
            check,
            reason:
              "vscode.window prompt/dialog monkeypatches do not cross the installed extension API boundary.",
          }))
          : [],
        developmentEvidence: installedMode
          ? {
            mode: "repository-development",
            checkCount: 30,
            note:
              "The separate dev host run executes the full interactive lifecycle suite.",
          }
          : {
            mode: "repository-development",
            checkCount: checks.length,
          },
      };
      fs.writeFileSync(output, JSON.stringify({
        passed: true,
        testMode: coverage.mode,
        vscodeVersion: vscode.version,
        workspaceTrusted: vscode.workspace.isTrusted,
        extensionPath: extension.extensionPath,
        extensionVersion: extension.packageJSON.version,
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
        coverage,
      }, null, 2));
    };
    if (installedMode) {
      const {
        SvaController,
      } = require(path.join(
        extensionRoot,
        "dist",
        "features",
        "SvaController.js",
      ));
      const controller = new SvaController({
        log: () => undefined,
        settings: () => ({
          clock: "clk",
          edge: "posedge",
          period: 1,
          phase: 0,
          resetEnabled: false,
        }),
      });
      try {
        const installedPreview = await controller.generateSvaPreview({
          resource: firstUri,
          reset: null,
        });
        assert.equal(
          installedPreview.ok,
          true,
          installedPreview.message,
        );
        assert.match(installedPreview.preview ?? "", /assert property/);

        const aborted = new AbortController();
        aborted.abort("Installed-root controlled cancellation probe.");
        const installedCancelled = await controller.generateSvaPreview({
          resource: firstUri,
          reset: null,
          signal: aborted.signal,
        });
        assert.equal(installedCancelled.ok, false);
        assert.equal(installedCancelled.cancelled, true);
        assert.equal(installedCancelled.preview, undefined);
      } finally {
        controller.dispose();
      }
      checks.push("installed-root SvaController preview and cancellation probe");
      writeSuccessReport();
      return;
    }

    // Development-host dialog substitutes share the extension's VS Code API.
    // This exercises Webview button dispatch, not the native save dialog UI.
    await vscode.window.showTextDocument(firstDocument);
    const beforeLanguageChange = await api.waveform.open(firstUri);
    assert.ok(beforeLanguageChange?.render);
    assert.deepEqual(beforeLanguageChange.sva, svaSuccess);
    const originalLanguage = firstDocument.languageId;
    const originalLanguageSaveDialog = vscode.window.showSaveDialog;
    const originalLanguageInputBox = vscode.window.showInputBox;
    const originalLanguageQuickPick = vscode.window.showQuickPick;
    const languageEvents = [];
    let languageSaveDialogCalls = 0;
    let languageSamplingPrompts = 0;
    const languageCloseSubscription = vscode.workspace.onDidCloseTextDocument((document) => {
      if (document.uri.toString() === firstUri.toString()) {
        languageEvents.push({ type: "close", sameObject: document === firstDocument, closed: document.isClosed });
      }
    });
    const languageOpenSubscription = vscode.workspace.onDidOpenTextDocument((document) => {
      if (document.uri.toString() === firstUri.toString()) {
        languageEvents.push({ type: "open", sameObject: document === firstDocument, closed: document.isClosed });
      }
    });
    try {
      vscode.window.showSaveDialog = async () => {
        languageSaveDialogCalls += 1;
        return undefined;
      };
      vscode.window.showInputBox = async () => {
        languageSamplingPrompts += 1;
        return undefined;
      };
      vscode.window.showQuickPick = async () => {
        languageSamplingPrompts += 1;
        return undefined;
      };
      for (const language of ["plaintext", "json"]) {
        const eventStart = languageEvents.length;
        const changed = await vscode.languages.setTextDocumentLanguage(firstDocument, language);
        assert.equal(changed, firstDocument, "Language switch must retain the document object");
        assert.equal(changed.isClosed, false);
        assert.equal(changed.version, beforeLanguageChange.version);
        await waitFor(() => languageEvents.length >= eventStart + 2,
          `language ${language} close/open events`);
        assert.deepEqual(languageEvents.slice(eventStart), [
          { type: "close", sameObject: true, closed: false },
          { type: "open", sameObject: true, closed: false },
        ]);
        const reopened = await api.waveform.open(firstUri);
        assert.equal(reopened.render.requestId, beforeLanguageChange.render.requestId);
        assert.equal(reopened.render.generation, beforeLanguageChange.render.generation);
        assert.equal(reopened.render.renderedAt, beforeLanguageChange.render.renderedAt);
        assert.equal(reopened.live, beforeLanguageChange.live);
        assert.equal(reopened.skin, beforeLanguageChange.skin);
        assert.equal(reopened.svaRequestId, beforeLanguageChange.svaRequestId);
        assert.deepEqual(reopened.sva, beforeLanguageChange.sva);
        assert.deepEqual(reopened.clipboard, beforeLanguageChange.clipboard);
        const previousClick = reopened.testClick;
        await api.waveform.simulateAction(firstUri, "export-svg");
        const exportClick = await waitFor(() => {
          const click = api.waveform.reports().find((item) =>
            item.uri === firstUri.toString() && item.surface === "bottom-panel")?.testClick;
          return click !== previousClick && click?.action === "export-svg" ? click : undefined;
        }, `export button after language ${language}`);
        assert.equal(exportClick.disabled, false);
        assert.equal(exportClick.clicked, true);
        await waitFor(() => languageSaveDialogCalls === (language === "plaintext" ? 1 : 2),
          `export reached save dialog substitute after language ${language}`);
      }
      assert.equal(languageSamplingPrompts, 0, "Language changes must not request or infer SVA sampling");
    } finally {
      languageCloseSubscription.dispose();
      languageOpenSubscription.dispose();
      vscode.window.showSaveDialog = originalLanguageSaveDialog;
      vscode.window.showInputBox = originalLanguageInputBox;
      vscode.window.showQuickPick = originalLanguageQuickPick;
      if (firstDocument.languageId !== originalLanguage) {
        await vscode.languages.setTextDocumentLanguage(firstDocument, originalLanguage);
      }
    }
    checks.push("language close/open preserves waveform controls and SVA state");

    const svaExportPath = path.join(exportDirectory, "waveform-generated.sv");
    const originalSvaSaveDialog = vscode.window.showSaveDialog;
    let svaExport;
    try {
      vscode.window.showSaveDialog = async () =>
        vscode.Uri.file(svaExportPath);
      svaExport = await api.sva.exportSva(firstUri);
    } finally {
      vscode.window.showSaveDialog = originalSvaSaveDialog;
    }
    assert.equal(svaExport?.ok, true, JSON.stringify(svaExport));
    assert.match(fs.readFileSync(svaExportPath, "utf8"), /assert property/);
    checks.push("Waveform SVA preview and real SvaController export");

    const {
      SvaController,
    } = require(path.join(extensionRoot, "dist", "features", "SvaController.js"));
    const {
      parseJwave,
      flattenWaveSignals,
    } = require(path.join(extensionRoot, "dist", "waveform", "model", "index.js"));
    const createAnalysis = (document) => {
      const parsed = parseJwave(document.getText());
      assert.equal(parsed.ok, true, JSON.stringify(parsed.diagnostics));
      return {
        uri: document.uri,
        version: document.version,
        result: parsed,
        source: JSON.parse(document.getText()),
        rowCount: flattenWaveSignals(parsed.document).length,
      };
    };

    const directCancellationController = new SvaController({
      log: () => undefined,
      settings: () => ({
        edge: "posedge",
        period: 1,
        phase: 0,
        resetEnabled: false,
      }),
    });
    const documentsBeforeDirectCancellation = new Set(
      vscode.workspace.textDocuments.map((document) => document.uri.toString()),
    );
    const originalDirectInputBox = vscode.window.showInputBox;
    try {
      let releaseClock;
      let signalClockPrompt;
      const clockPromptSeen = new Promise((resolve) => {
        signalClockPrompt = resolve;
      });
      vscode.window.showInputBox = async (options) => {
        assert.match(options?.title ?? "", /SVA sampling clock/u);
        signalClockPrompt();
        return await new Promise((resolve) => {
          releaseClock = resolve;
        });
      };
      const abortController = new AbortController();
      const handler = directCancellationController.createWaveformSvaHandler();
      const handlerPromise = handler(
        firstDocument,
        createAnalysis(firstDocument),
        {
          requestId: "sva-direct-cancel",
          uri: firstUri,
          version: firstDocument.version,
          signal: abortController.signal,
        },
      );
      await clockPromptSeen;
      abortController.abort("The Waveform Panel was rebound.");
      releaseClock("clk");
      const cancelledResult = await handlerPromise;
      assert.equal(cancelledResult.ok, false);
      assert.match(cancelledResult.message, /cancel/iu);
      assert.equal(
        vscode.workspace.textDocuments.some((document) =>
          !documentsBeforeDirectCancellation.has(document.uri.toString())
          && document.languageId === "systemverilog"),
        false,
        "An aborted SvaController waveform request must not open a preview",
      );
    } finally {
      vscode.window.showInputBox = originalDirectInputBox;
      directCancellationController.dispose();
    }
    checks.push("SvaController AbortSignal blocks stale preview publication");

    const clockConfiguration = vscode.workspace.getConfiguration(
      "hdlToolkit",
      firstUri,
    );
    const originalClock = clockConfiguration.get("sva.sampling.clock");
    await replaceDocument(secondDocument, svaInputText);
    await waitFor(() => {
      const report = api.waveform.reports().find((item) =>
        item.uri === secondUri.toString());
      return report?.render?.version === secondDocument.version
        ? report
        : undefined;
    }, "second document render before delayed SVA requests");

    const staleDeliveryDelayMs = 400;
    const originalStaleUriInputBox = vscode.window.showInputBox;
    let staleUriPromptCalls = 0;
    const documentsBeforeStaleUri = new Set(
      vscode.workspace.textDocuments.map((document) => document.uri.toString()),
    );
    try {
      await clockConfiguration.update(
        "sva.sampling.clock",
        undefined,
        vscode.ConfigurationTarget.Global,
      );
      vscode.window.showInputBox = async () => {
        staleUriPromptCalls += 1;
        return undefined;
      };
      await vscode.window.showTextDocument(firstDocument);
      await api.waveform.open(firstUri, { live: true });
      await api.waveform.simulateAction(firstUri, "generate-sva", {
        svaDeliveryDelayMs: staleDeliveryDelayMs,
      });
      const deferredClick = await waitFor(() => {
        const result = api.waveform.reports().find((item) =>
          item.uri === firstUri.toString())?.testClick;
        return result?.action === "generate-sva"
          && result.svaDeliveryDelayMs === staleDeliveryDelayMs
          ? result
          : undefined;
      }, "deferred A SVA request was created in the Webview");
      assert.equal(deferredClick.clicked, true);
      assert.equal(
        api.waveform.reports().find((item) =>
          item.uri === firstUri.toString())?.svaRequestId,
        undefined,
      );
      await vscode.window.showTextDocument(secondDocument);
      const reboundBeforeDelivery = await waitFor(() => {
        const report = api.waveform.reports().find((item) =>
          item.uri === secondUri.toString()
          && item.surface === "bottom-panel");
        return report?.render?.version === secondDocument.version
          ? report
          : undefined;
      }, "bottom panel rebound before delayed SVA arrival");
      await delay(staleDeliveryDelayMs + 120);
      assert.equal(
        staleUriPromptCalls,
        0,
        "A stale SVA envelope must be rejected before invoking the handler",
      );
      const reboundAfterDelivery = api.waveform.reports().find((item) =>
        item.uri === secondUri.toString()
        && item.surface === "bottom-panel");
      assert.equal(reboundAfterDelivery?.svaRequestId, undefined);
      assert.equal(reboundAfterDelivery?.sva, undefined);
      assert.equal(
        reboundAfterDelivery?.render?.renderedAt,
        reboundBeforeDelivery.render.renderedAt,
      );
      assert.equal(
        vscode.workspace.textDocuments.some((document) =>
          !documentsBeforeStaleUri.has(document.uri.toString())
          && document.languageId === "systemverilog"),
        false,
        "A stale URI SVA envelope must not create a preview",
      );
    } finally {
      vscode.window.showInputBox = originalStaleUriInputBox;
      await clockConfiguration.update(
        "sva.sampling.clock",
        originalClock,
        vscode.ConfigurationTarget.Global,
      );
    }
    checks.push("delayed old-URI SVA request is rejected before handler");

    const documentsBeforeCurrentB = new Set(
      vscode.workspace.textDocuments.map((document) => document.uri.toString()),
    );
    await api.waveform.simulateAction(secondUri, "generate-sva");
    const currentBRequestId = await waitFor(() => {
      const requestId = api.waveform.reports().find((item) =>
        item.uri === secondUri.toString()
        && item.surface === "bottom-panel")?.svaRequestId;
      return requestId;
    }, "current B SVA request after stale A rejection");
    const currentBResult = await waitFor(() => {
      const result = api.waveform.reports().find((item) =>
        item.uri === secondUri.toString()
        && item.surface === "bottom-panel")?.sva;
      return result?.requestId === currentBRequestId ? result : undefined;
    }, "current B SVA result after stale A rejection");
    assert.equal(currentBResult.ok, true, currentBResult.message);
    assert.equal(currentBResult.uri, secondUri.toString());
    assert.equal(currentBResult.version, secondDocument.version);
    await waitFor(() =>
      vscode.workspace.textDocuments.find((document) =>
        !documentsBeforeCurrentB.has(document.uri.toString())
        && document.languageId === "systemverilog"
        && document.getText().includes("assert property")),
    "current B SVA preview after stale A rejection");
    checks.push("current document SVA button remains functional after stale URI");

    const originalStaleVersionInputBox = vscode.window.showInputBox;
    let staleVersionPromptCalls = 0;
    const documentsBeforeStaleVersion = new Set(
      vscode.workspace.textDocuments.map((document) => document.uri.toString()),
    );
    let secondEditorBeforeStaleVersion;
    try {
      await clockConfiguration.update(
        "sva.sampling.clock",
        undefined,
        vscode.ConfigurationTarget.Global,
      );
      vscode.window.showInputBox = async () => {
        staleVersionPromptCalls += 1;
        return undefined;
      };
      const isolatedBReport = await api.waveform.openEditor(secondUri, {
        live: false,
      });
      assert.equal(isolatedBReport?.surface, "editor");
      secondEditorBeforeStaleVersion = api.waveform.reports().find((item) =>
        item.uri === secondUri.toString() && item.surface === "editor");
      assert.ok(secondEditorBeforeStaleVersion?.render);
      await vscode.window.showTextDocument(firstDocument);
      await api.waveform.open(firstUri, { live: false });
      await api.waveform.simulateAction(firstUri, "generate-sva", {
        svaDeliveryDelayMs: staleDeliveryDelayMs,
      });
      await waitFor(() => {
        const result = api.waveform.reports().find((item) =>
          item.uri === firstUri.toString())?.testClick;
        return result?.action === "generate-sva"
          && result.svaDeliveryDelayMs === staleDeliveryDelayMs
          ? result
          : undefined;
      }, "deferred old-version SVA request was created in the Webview");
      assert.equal(
        api.waveform.reports().find((item) =>
          item.uri === firstUri.toString())?.svaRequestId,
        undefined,
      );
      await replaceDocument(firstDocument, JSON.stringify({
        signal: [
          { name: "clk", wave: "p......" },
          { name: "req", wave: "0.1....", node: ".a...." },
          { name: "ack", wave: "0..1...", node: "...b.." },
        ],
        edge: ["a->b"],
      }));
      await waitFor(() => {
        const report = api.waveform.reports().find((item) =>
          item.uri === firstUri.toString()
          && item.surface === "bottom-panel");
        return report?.version === firstDocument.version
          ? report
          : undefined;
      }, "manual source version advanced before delayed SVA arrival");
      await delay(staleDeliveryDelayMs + 120);
      assert.equal(
        staleVersionPromptCalls,
        0,
        "An old-version SVA envelope must be rejected before invoking the handler",
      );
      const changedVersionReport = api.waveform.reports().find((item) =>
        item.uri === firstUri.toString()
        && item.surface === "bottom-panel");
      assert.equal(changedVersionReport?.svaRequestId, undefined);
      assert.equal(changedVersionReport?.sva, undefined);
      const secondEditorAfterStaleVersion = api.waveform.reports().find((item) =>
        item.uri === secondUri.toString() && item.surface === "editor");
      assert.equal(
        secondEditorAfterStaleVersion?.render?.renderedAt,
        secondEditorBeforeStaleVersion.render.renderedAt,
      );
      assert.equal(secondEditorAfterStaleVersion?.sva, undefined);
      assert.equal(
        vscode.workspace.textDocuments.some((document) =>
          !documentsBeforeStaleVersion.has(document.uri.toString())
          && document.languageId === "systemverilog"),
        false,
        "A stale-version SVA envelope must not create a preview",
      );
    } finally {
      vscode.window.showInputBox = originalStaleVersionInputBox;
      await clockConfiguration.update(
        "sva.sampling.clock",
        originalClock,
        vscode.ConfigurationTarget.Global,
      );
    }
    checks.push("delayed old-version SVA request is rejected before handler");

    await vscode.window.showTextDocument(firstDocument);
    await api.waveform.open(firstUri, { live: true });
    await clockConfiguration.update(
      "sva.sampling.clock",
      "clk",
      vscode.ConfigurationTarget.Global,
    );
    const documentsBeforeHostSva = new Set(
      vscode.workspace.textDocuments.map((document) => document.uri.toString()),
    );
    await api.waveform.simulateAction(firstUri, "host-sva-request");
    const hostSvaResult = await waitFor(() => {
      const result = api.waveform.reports().find((item) =>
        item.uri === firstUri.toString())?.sva;
      return result?.requestId.startsWith("sva-command-") && result.ok
        ? result
        : undefined;
    }, "host-command SVA result without a Webview pending request");
    assert.equal(hostSvaResult.uri, firstUri.toString());
    assert.equal(hostSvaResult.version, firstDocument.version);
    await waitFor(() =>
      vscode.workspace.textDocuments.find((document) =>
        !documentsBeforeHostSva.has(document.uri.toString())
        && document.languageId === "systemverilog"
        && document.getText().includes("assert property")),
    "host-command SVA positive preview");
    checks.push("host-command SVA positive result remains visible");

    await clockConfiguration.update(
      "sva.sampling.clock",
      undefined,
      vscode.ConfigurationTarget.Global,
    );
    const originalSupersedeInputBox = vscode.window.showInputBox;
    const supersedePrompts = [];
    let supersedePromptCount = 0;
    try {
      vscode.window.showInputBox = async (options) => {
        assert.match(options?.title ?? "", /SVA sampling clock/u);
        supersedePromptCount += 1;
        return await new Promise((resolve) => {
          supersedePrompts.push(resolve);
        });
      };
      await api.waveform.simulateAction(firstUri, "host-sva-request");
      await waitFor(
        () => supersedePromptCount >= 1 ? true : undefined,
        "host-command SVA prompt",
      );
      const hostRequestId = api.waveform.reports().find((item) =>
        item.uri === firstUri.toString())?.svaRequestId;
      assert.match(hostRequestId, /^sva-command-/u);

      await api.waveform.simulateAction(firstUri, "generate-sva");
      await waitFor(
        () => supersedePromptCount >= 2 ? true : undefined,
        "Webview SVA prompt superseded the host request",
      );
      const webviewRequestId = api.waveform.reports().find((item) =>
        item.uri === firstUri.toString())?.svaRequestId;
      assert.match(webviewRequestId, /^[A-Za-z0-9._-]{1,96}$/);
      assert.notEqual(webviewRequestId, hostRequestId);

      await api.waveform.simulateAction(firstUri, "generate-sva", {
        svaDeliveryDelayMs: 1,
      });
      const blockedClick = await waitFor(() => {
        const result = api.waveform.reports().find((item) =>
          item.uri === firstUri.toString())?.testClick;
        return result?.svaDeliveryDelayMs === 1 ? result : undefined;
      }, "Webview SVA busy state after superseded host terminal");
      assert.equal(
        blockedClick.clicked,
        false,
        "An old host-command terminal must not clear the newer Webview request",
      );
      assert.equal(supersedePromptCount, 2);

      supersedePrompts[0]("clk");
      await delay(60);
      supersedePrompts[1]("clk");
      const supersededResult = await waitFor(() => {
        const result = api.waveform.reports().find((item) =>
          item.uri === firstUri.toString())?.sva;
        return result?.requestId === webviewRequestId ? result : undefined;
      }, "new Webview SVA result after host-command supersede");
      assert.equal(supersededResult.ok, true, supersededResult.message);
    } finally {
      for (const resolve of supersedePrompts) resolve(undefined);
      vscode.window.showInputBox = originalSupersedeInputBox;
      await clockConfiguration.update(
        "sva.sampling.clock",
        originalClock,
        vscode.ConfigurationTarget.Global,
      );
    }
    checks.push("same-document SVA terminal correlation uses requestId");

    await clockConfiguration.update(
      "sva.sampling.clock",
      undefined,
      vscode.ConfigurationTarget.Global,
    );
    const originalRaceInputBox = vscode.window.showInputBox;
    let releaseRebindClock;
    let signalRebindPrompt;
    const rebindPromptSeen = new Promise((resolve) => {
      signalRebindPrompt = resolve;
    });
    const documentsBeforeRebind = new Set(
      vscode.workspace.textDocuments.map((document) => document.uri.toString()),
    );
    let rebindRequestId;
    try {
      vscode.window.showInputBox = async (options) => {
        assert.match(options?.title ?? "", /SVA sampling clock/u);
        signalRebindPrompt();
        return await new Promise((resolve) => {
          releaseRebindClock = resolve;
        });
      };
      await vscode.window.showTextDocument(firstDocument);
      await api.waveform.open(firstUri, { live: true });
      await api.waveform.simulateAction(firstUri, "generate-sva");
      await rebindPromptSeen;
      rebindRequestId = api.waveform.reports().find((item) =>
        item.uri === firstUri.toString())?.svaRequestId;
      assert.match(rebindRequestId, /^[A-Za-z0-9._-]{1,96}$/);
      await vscode.window.showTextDocument(secondDocument);
      const rebound = await waitFor(() => {
        const report = api.waveform.reports().find((item) =>
          item.uri === secondUri.toString());
        return report?.surface === "bottom-panel" ? report : undefined;
      }, "waveform rebind while SVA request is pending");
      assert.equal(rebound.svaRequestId, undefined);
      assert.equal(rebound.sva, undefined);
      releaseRebindClock("clk");
      await delay(120);
      assert.equal(
        api.waveform.reports().find((item) => item.uri === secondUri.toString())
          ?.sva?.requestId,
        undefined,
        "The old SVA result must not attach to the rebound document",
      );
      assert.equal(
        vscode.workspace.textDocuments.some((document) =>
          !documentsBeforeRebind.has(document.uri.toString())
          && document.languageId === "systemverilog"),
        false,
        "Rebinding the panel must cancel the old SVA preview request",
      );
    } finally {
      if (releaseRebindClock) releaseRebindClock("clk");
      vscode.window.showInputBox = originalRaceInputBox;
      await clockConfiguration.update(
        "sva.sampling.clock",
        originalClock,
        vscode.ConfigurationTarget.Global,
      );
    }
    checks.push("pending SVA request stays isolated across document rebind");

    await clockConfiguration.update(
      "sva.sampling.clock",
      undefined,
      vscode.ConfigurationTarget.Global,
    );
    const originalVersionInputBox = vscode.window.showInputBox;
    let releaseVersionClock;
    let signalVersionPrompt;
    const versionPromptSeen = new Promise((resolve) => {
      signalVersionPrompt = resolve;
    });
    const documentsBeforeVersionRace = new Set(
      vscode.workspace.textDocuments.map((document) => document.uri.toString()),
    );
    try {
      vscode.window.showInputBox = async (options) => {
        assert.match(options?.title ?? "", /SVA sampling clock/u);
        signalVersionPrompt();
        return await new Promise((resolve) => {
          releaseVersionClock = resolve;
        });
      };
      await vscode.window.showTextDocument(firstDocument);
      await api.waveform.open(firstUri, { live: true });
      await api.waveform.simulateAction(firstUri, "generate-sva");
      await versionPromptSeen;
      const staleRequestId = api.waveform.reports().find((item) =>
        item.uri === firstUri.toString())?.svaRequestId;
      assert.match(staleRequestId, /^[A-Za-z0-9._-]{1,96}$/);
      await replaceDocument(firstDocument, JSON.stringify({
        signal: [
          { name: "clk", wave: "p....." },
          { name: "req", wave: "0.1...", node: ".a..." },
          { name: "ack", wave: "0..1..", node: "...b." },
        ],
        edge: ["a->b"],
      }));
      const changed = await waitFor(() => {
        const report = api.waveform.reports().find((item) =>
          item.uri === firstUri.toString());
        return report?.render?.version === firstDocument.version
          ? report
          : undefined;
      }, "render after source change during SVA request");
      assert.equal(changed.svaRequestId, undefined);
      assert.equal(changed.sva, undefined);
      releaseVersionClock("clk");
      await delay(120);
      assert.equal(
        api.waveform.reports().find((item) => item.uri === firstUri.toString())
          ?.sva,
        undefined,
        "A result from the old source version must be discarded",
      );
      assert.equal(
        vscode.workspace.textDocuments.some((document) =>
          !documentsBeforeVersionRace.has(document.uri.toString())
          && document.languageId === "systemverilog"),
        false,
        "Changing the source version must cancel the pending SVA preview",
      );
    } finally {
      if (releaseVersionClock) releaseVersionClock("clk");
      vscode.window.showInputBox = originalVersionInputBox;
      await clockConfiguration.update(
        "sva.sampling.clock",
        originalClock,
        vscode.ConfigurationTarget.Global,
      );
    }
    checks.push("pending SVA request stays isolated across source versions");

    const disposalPath = path.join(workspace, "dispose-race.jwave");
    fs.writeFileSync(disposalPath, svaInputText);
    const disposalUri = vscode.Uri.file(disposalPath);
    const disposalDocument = await vscode.workspace.openTextDocument(disposalUri);
    const disposalReport = await api.waveform.openEditor(disposalUri, {
      live: false,
    });
    assert.equal(disposalReport?.surface, "editor");
    const disposalConfiguration = vscode.workspace.getConfiguration(
      "hdlToolkit",
      disposalUri,
    );
    const originalDisposalClock = disposalConfiguration.get(
      "sva.sampling.clock",
    );
    await disposalConfiguration.update(
      "sva.sampling.clock",
      undefined,
      vscode.ConfigurationTarget.Global,
    );
    const originalDisposalInputBox = vscode.window.showInputBox;
    let releaseDisposalClock;
    let signalDisposalPrompt;
    const disposalPromptSeen = new Promise((resolve) => {
      signalDisposalPrompt = resolve;
    });
    const documentsBeforeDisposalRace = new Set(
      vscode.workspace.textDocuments.map((document) => document.uri.toString()),
    );
    try {
      vscode.window.showInputBox = async (options) => {
        assert.match(options?.title ?? "", /SVA sampling clock/u);
        signalDisposalPrompt();
        return await new Promise((resolve) => {
          releaseDisposalClock = resolve;
        });
      };
      await api.waveform.simulateAction(disposalUri, "generate-sva");
      await disposalPromptSeen;
      const requestId = api.waveform.reports().find((item) =>
        item.uri === disposalUri.toString())?.svaRequestId;
      assert.match(requestId, /^[A-Za-z0-9._-]{1,96}$/);
      api.waveform.close(disposalUri);
      assert.equal(
        api.waveform.reports().some((item) =>
          item.uri === disposalUri.toString()),
        false,
      );
      releaseDisposalClock("clk");
      await delay(120);
      assert.equal(
        vscode.workspace.textDocuments.some((document) =>
          !documentsBeforeDisposalRace.has(document.uri.toString())
          && document.languageId === "systemverilog"),
        false,
        "Disposing the Webview must cancel the pending SVA preview",
      );
    } finally {
      if (releaseDisposalClock) releaseDisposalClock("clk");
      vscode.window.showInputBox = originalDisposalInputBox;
      await disposalConfiguration.update(
        "sva.sampling.clock",
        originalDisposalClock,
        vscode.ConfigurationTarget.Global,
      );
    }
    await vscode.window.showTextDocument(disposalDocument);
    checks.push("disposed waveform panel cancels its pending SVA request");

    const ambiguousPath = path.join(workspace, "ambiguous-clock.jwave");
    const ambiguousText = JSON.stringify({
      signal: [
        { name: "clk_a", wave: "p...." },
        { name: "clk_b", wave: "p...." },
        { name: "req", wave: "0.1..", node: ".a..." },
        { name: "ack", wave: "0..1.", node: "...b." },
      ],
      edge: ["a->b"],
    });
    fs.writeFileSync(ambiguousPath, ambiguousText);
    const ambiguousUri = vscode.Uri.file(ambiguousPath);
    const ambiguousDocument = await vscode.workspace.openTextDocument(
      ambiguousUri,
    );
    await vscode.window.showTextDocument(ambiguousDocument);
    const ambiguousReport = await api.waveform.open(ambiguousUri, {
      live: true,
    });
    assert.ok(ambiguousReport?.render);
    const previousSvaRequestId = api.waveform.reports().find((item) =>
      item.uri === firstUri.toString())?.sva?.requestId;
    const secondEditorRenderVersion = api.waveform.reports().find((item) =>
      item.uri === secondUri.toString())?.render?.version;
    const secondEditorRenderedAt = api.waveform.reports().find((item) =>
      item.uri === secondUri.toString())?.render?.renderedAt;
    const documentsBeforeSvaRejections = new Set(
      vscode.workspace.textDocuments.map((document) => document.uri.toString()),
    );
    const svaConfiguration = vscode.workspace.getConfiguration(
      "hdlToolkit",
      ambiguousUri,
    );
    const samplingKeys = [
      "sva.sampling.clock",
      "sva.sampling.edge",
      "sva.sampling.period",
      "sva.sampling.phase",
    ];
    const originalSamplingValues = samplingKeys.map((key) =>
      svaConfiguration.get(key));
    const originalInputBox = vscode.window.showInputBox;
    try {
      for (const key of samplingKeys) {
        await svaConfiguration.update(
          key,
          undefined,
          vscode.ConfigurationTarget.Global,
        );
      }
      vscode.window.showInputBox = async () => undefined;
      await api.waveform.simulateAction(ambiguousUri, "generate-sva");
      const rejected = await waitFor(() => {
        const result = api.waveform.reports().find((item) =>
          item.uri === ambiguousUri.toString())?.sva;
        return result
          && result.requestId !== previousSvaRequestId
          && result.ok === false
          ? result
          : undefined;
      }, "ambiguous clock SVA rejection");
      assert.match(rejected.message, /cancel|clock|sampling/iu);
      assert.equal(
        vscode.workspace.textDocuments.some((document) =>
          !documentsBeforeSvaRejections.has(document.uri.toString())
          && document.languageId === "systemverilog"),
        false,
        "Rejected SVA generation must not create a preview document",
      );
      const isolatedEditor = api.waveform.reports().find((item) =>
        item.uri === secondUri.toString())?.render;
      assert.equal(isolatedEditor?.version, secondEditorRenderVersion);
      assert.equal(isolatedEditor?.renderedAt, secondEditorRenderedAt);
    } finally {
      vscode.window.showInputBox = originalInputBox;
      for (const [index, key] of samplingKeys.entries()) {
        await svaConfiguration.update(
          key,
          originalSamplingValues[index],
          vscode.ConfigurationTarget.Global,
        );
      }
    }
    checks.push("ambiguous clock rejection and panel isolation");
    writeSuccessReport();
  } catch (error) {
    clearInterval(progressTimer);
    fs.writeFileSync(output, JSON.stringify({
      passed: false,
      vscodeVersion: vscode.version,
      workspaceTrusted: vscode.workspace.isTrusted,
      extensionRoot,
      error: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : undefined,
      checks,
      themeChecks,
      reports: api?.waveform?.reports?.(),
    }, null, 2));
    throw error;
  }
};
