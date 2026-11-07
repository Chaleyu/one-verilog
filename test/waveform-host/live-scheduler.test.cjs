const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');
const { execFileSync } = require('node:child_process');

// Execute the real Controller with a deterministic host clock. No renderer or
// document events are simulated here: these checks exercise scheduler ownership.
function fixture() {
  const file = 'src/waveform/host/WaveformController.ts';
  const source = process.env.WAVEFORM_SCHEDULER_BASELINE
    ? execFileSync('git', ['show', `HEAD:${file}`], { encoding: 'utf8' })
    : fs.readFileSync(file, 'utf8');
  const timers = [];
  const workspace = { textDocuments: [], getConfiguration: () => ({ get: () => 180 }) };
  const window = { activeColorTheme: { kind: 2 } };
  const exports = {};
  vm.runInNewContext(ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText, {
    exports,
    require: (name) => name === 'vscode'
      ? { workspace, window, ExtensionMode: { Test: 3 }, ColorThemeKind: {
        Light: 1, Dark: 2, HighContrast: 3, HighContrastLight: 4,
      } }
      : name === './WaveformPanel' ? { WaveformPanel: {
        create(document, options) {
          const created = panel(document);
          created.renderNow = async () => {};
          created.report = () => ({});
          created.close = () => options.onDisposed(created);
          return created;
        },
      } } : {},
    setTimeout: (callback) => {
      const timer = { callback, cancelled: false, unref() {} };
      timers.push(timer);
      return timer;
    },
    clearTimeout: (timer) => { timer.cancelled = true; },
  });
  const controller = Object.create(exports.WaveformController.prototype);
  Object.assign(controller, {
    panels: new Map(), liveTimers: new Map(), disposed: false, context: {},
    diagnostics: { analyze: () => {} }, log: () => {},
  });
  const document = { uri: { toString: () => 'file:///live.jwave' }, version: 2, isClosed: false };
  workspace.textDocuments.push(document);
  window.activeTextEditor = { document };
  function panel(bound = document) {
    return {
      uri: bound.uri, document: bound, live: true, visible: true, updates: [],
      isBoundTo(candidate) { return this.document === candidate; },
      isVisible() { return this.visible; },
      async documentChanged() { this.updates.push(this.document.version); },
    };
  }
  const bottom = panel();
  const editor = panel();
  controller.bottomSession = bottom;
  controller.panels.set(document.uri.toString(), editor);
  return { controller, document, bottom, editor, timers, workspace, window };
}

test('one URI debounce updates both currently bound live surfaces', () => {
  const f = fixture();
  f.controller.scheduleLive(f.document);
  f.document.version++;
  f.controller.scheduleLive(f.document);
  assert.equal(f.controller.liveTimers.size, 1);
  assert.equal(f.timers[0].cancelled, true);
  f.timers[0].callback(); // Even an already queued stale callback must be harmless.
  assert.equal(f.controller.liveTimers.size, 1);
  assert.deepEqual(f.bottom.updates, []);
  f.timers[1].callback();
  assert.deepEqual(f.bottom.updates, [3]);
  assert.deepEqual(f.editor.updates, [3]);
  assert.equal(f.controller.liveTimers.size, 0);
});

test('a single edit fans out to both live surfaces', () => {
  const f = fixture();
  f.controller.scheduleLive(f.document);
  f.timers[0].callback();
  assert.deepEqual(f.bottom.updates, [2]);
  assert.deepEqual(f.editor.updates, [2]);
});

test('manual or hidden bottom does not suppress the live editor', () => {
  for (const state of ['manual', 'hidden']) {
    const f = fixture();
    if (state === 'manual') f.bottom.live = false;
    else f.bottom.visible = false;
    f.controller.scheduleLive(f.document);
    assert.equal(f.timers.length, 1);
    f.timers[0].callback();
    assert.deepEqual(f.bottom.updates, []);
    assert.deepEqual(f.editor.updates, [2]);
  }
});

test('closing an editor through its actual disposal callback keeps the bottom debounce', async () => {
  const f = fixture();
  f.controller.panels.clear();
  f.controller.documentFor = async () => f.document;
  await f.controller.openEditor(f.document.uri, { live: true });
  f.controller.scheduleLive(f.document);
  f.controller.close(f.document.uri);
  assert.equal(f.controller.panels.size, 0);
  assert.equal(f.controller.liveTimers.size, 1);
  assert.equal(f.timers[0].cancelled, false);
  f.timers[0].callback();
  assert.deepEqual(f.bottom.updates, [2]);
});

test('timer rechecks visibility, live state, binding and remaining surfaces', () => {
  for (const change of ['manual', 'hidden', 'other-uri', 'new-object', 'closed-surface']) {
    const f = fixture();
    f.controller.scheduleLive(f.document);
    if (change === 'manual') f.editor.live = false;
    if (change === 'hidden') f.editor.visible = false;
    if (change === 'other-uri') {
      f.editor.document = { ...f.document, uri: { toString: () => 'file:///other.jwave' } };
      f.editor.uri = f.editor.document.uri;
    }
    if (change === 'new-object') f.editor.document = { ...f.document };
    if (change === 'closed-surface') f.controller.panels.clear();
    f.timers[0].callback();
    assert.deepEqual(f.bottom.updates, [2], change);
    assert.deepEqual(f.editor.updates, [], change);
  }
});

test('old object, version, closed document and disposed controller cannot render', () => {
  for (const change of ['new-object', 'version', 'closed', 'disposed']) {
    const f = fixture();
    f.controller.scheduleLive(f.document);
    if (change === 'new-object') {
      const reopened = { ...f.document };
      f.workspace.textDocuments = [reopened];
      f.window.activeTextEditor = { document: reopened };
    }
    if (change === 'version') f.document.version++;
    if (change === 'closed') f.document.isClosed = true;
    if (change === 'disposed') f.controller.disposed = true;
    f.timers[0].callback();
    assert.deepEqual(f.bottom.updates, [], change);
    assert.deepEqual(f.editor.updates, [], change);
  }
});

test('a late old-object event cannot replace a reopened document debounce', () => {
  const f = fixture();
  const old = { ...f.document };
  f.controller.scheduleLive(f.document);
  f.controller.scheduleLive(old);
  assert.equal(f.timers.length, 1);
  assert.equal(f.timers[0].cancelled, false);
  f.timers[0].callback();
  assert.deepEqual(f.bottom.updates, [2]);
  assert.deepEqual(f.editor.updates, [2]);
});
