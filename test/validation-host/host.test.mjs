import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import { ValidationHost } from "../../dist/validation-host/ValidationHost.js";

let tempRoot;
let sourcePath;

before(async () => {
  tempRoot = await mkdtemp(path.join(tmpdir(), "validation-host-unit-"));
  sourcePath = path.join(tempRoot, "top.sv");
  await writeFile(sourcePath, "module top; endmodule\n");
});

after(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

function root(overrides = {}) {
  return {
    key: "file:///workspace/a",
    uri: "file:///workspace/a",
    fsPath: tempRoot,
    name: "a",
    scheme: "file",
    ...overrides,
  };
}

function context(overrides = {}) {
  return {
    generation: 3,
    orderedFiles: [{
      path: sourcePath,
      language: "systemverilog",
    }],
    includeDirectories: [],
    defines: [],
    libraries: [],
    complete: true,
    ...overrides,
  };
}

function document(overrides = {}) {
  return {
    uri: "file:///workspace/a/top.sv",
    fsPath: sourcePath,
    rootKey: "file:///workspace/a",
    languageId: "systemverilog",
    version: 7,
    isDirty: false,
    ...overrides,
  };
}

function userConfiguration(enabled, problems = []) {
  return {
    enabled,
    path: enabled ? process.execPath : "",
    args: [],
    problems,
  };
}

function result(request, backendId, overrides = {}) {
  const now = Date.now();
  return {
    root: request.plan.root,
    backendId,
    requestVersion: request.requestVersion,
    documentVersion: request.savedSnapshot.documentVersion,
    startedAt: now,
    completedAt: now,
    durationMs: 0,
    status: "completed",
    diagnosticBasis: "saved-file",
    diagnostics: [],
    stdout: "",
    stderr: "",
    exitCode: 0,
    invocations: [],
    commandOutputs: [],
    workDirectoryRemoved: true,
    ...overrides,
  };
}

class FakeSink {
  constructor(key) {
    this.key = key;
    this.replacements = [];
    this.clearCount = 0;
    this.disposed = false;
  }

  clear() {
    this.clearCount += 1;
  }

  replace(diagnostics) {
    this.replacements.push([...diagnostics]);
  }

  dispose() {
    this.disposed = true;
  }
}

class FakeRunner {
  constructor(handler) {
    this.handler = handler;
    this.calls = [];
    this.cancelled = [];
    this.rootCancels = [];
    this.disposed = false;
  }

  validate(request, backendIds, configuration) {
    this.calls.push({ request, backendIds: [...backendIds], configuration });
    return this.handler(request, backendIds, configuration, this);
  }

  cancel(rootPath, backendId, requestVersion) {
    this.cancelled.push({ rootPath, backendId, requestVersion });
    return true;
  }

  cancelRoot(rootPath) {
    this.rootCancels.push(rootPath);
  }

  dispose() {
    this.disposed = true;
  }
}

function createHost(options = {}) {
  const sinks = new Map();
  const roots = options.roots ?? [root()];
  const runner = options.runner ?? new FakeRunner(async (request, ids) => ({
    root: request.plan.root,
    requestVersion: request.requestVersion,
    results: ids.map((backendId) => result(request, backendId)),
  }));
  const host = new ValidationHost({
    roots,
    runner,
    ownsRunner: true,
    platform: process.platform,
    environment: process.env,
    isTrusted: options.isTrusted ?? (() => true),
    readBackendConfiguration:
      options.readBackendConfiguration ?? (() => userConfiguration(false)),
    readProjectContext: options.readProjectContext ?? (async () => context()),
    documentVersion:
      options.documentVersion ?? (() => document().version),
    currentProjectGeneration: options.currentProjectGeneration,
    createDiagnosticSink: (rootValue, backendId) => {
      const sink = new FakeSink(`${rootValue.key}:${backendId}`);
      sinks.set(sink.key, sink);
      return sink;
    },
    veribleDiagnosticsEnabled: options.veribleDiagnosticsEnabled,
    maxConcurrency: 2,
    log: () => undefined,
  });
  return { host, runner, sinks, roots };
}

test("stopping a backend during indexing also cancels its queued validation", async t => {
  const index = Promise.withResolvers();
  const { host, runner } = createHost({
    readProjectContext: () => index.promise,
    readBackendConfiguration: (_, id) => userConfiguration(id === "xvlog"),
  });
  t.after(() => host.dispose());
  const pending = host.validateDocument(document());
  host.stop(root().key, "xvlog");
  index.resolve(context());
  assert.equal((await pending)[0].state, "cancelled");
  assert.equal(runner.calls.length, 0);
  await host.validateDocument(document());
  assert.equal(runner.calls.length, 1);
});

test("bundled validation stays lazy and checks cancellation before running", async t => {
  let trusted = false, resolves = 0;
  const started = Promise.withResolvers();
  const tool = Promise.withResolvers();
  const {host,runner} = createHost({
    isTrusted:()=>trusted,
    readBackendConfiguration:(_,id)=>id==="slang"
      ? {enabled:true,path:"",args:[],resolveDefault:async()=>{ resolves++; started.resolve(); return tool.promise; }}
      : userConfiguration(false),
  });
  t.after(()=>host.dispose());
  await host.validateDocument(document());
  trusted = true;
  host.availability();
  assert.equal(resolves,0);
  const pending = host.validateDocument(document());
  await started.promise;
  host.stop(root().key,"slang");
  tool.resolve(process.execPath);
  assert.equal((await pending)[0].state,"stale");
  assert.equal(runner.calls.length,0);
  await host.validateDocument(document());
  assert.equal(runner.calls[0].configuration.backends.slang.executable,process.execPath);
});

test("reports independent availability and LSP ownership without CLI runs", () => {
  const { host } = createHost({
    readBackendConfiguration: (_root, backendId) =>
      backendId === "xvlog" ? userConfiguration(true) : userConfiguration(false),
    veribleDiagnosticsEnabled: () => true,
  });
  const reports = host.availability();
  const byId = new Map(reports.map((report) => [report.backendId, report]));
  assert.equal(byId.get("xvlog").state, "available");
  assert.equal(byId.get("verible-syntax").state, "lsp-owned");
  assert.equal(byId.get("verible-lint").state, "lsp-owned");
  assert.equal(byId.get("vlog").state, "disabled");
  assert.equal(byId.get("vlog").descriptor.commercial, true);
  assert.equal(byId.has("xvhdl"), false);
  assert.equal(byId.has("vcom"), false);
  assert.equal(byId.has("ghdl"), false);
  host.dispose();
});

test("runs every enabled backend independently through one shared host", async () => {
  let active = 0;
  let maximumActive = 0;
  const runner = new FakeRunner(async (request, ids) => {
    active += 1;
    maximumActive = Math.max(maximumActive, active);
    await new Promise((resolve) => setTimeout(resolve, 10));
    active -= 1;
    const backendId = ids[0];
    return {
      root: request.plan.root,
      requestVersion: request.requestVersion,
      results: [result(request, backendId, {
        diagnostics: [{
          source: backendId,
          path: sourcePath,
          line: 1,
          column: 1,
          severity: "error",
          code: backendId,
          message: `${backendId} issue`,
        }],
      })],
    };
  });
  const { host, sinks } = createHost({
    runner,
    readProjectContext: async () => context({
      fileHashes: [{
        path: sourcePath,
        contentHash: "a".repeat(64),
      }],
    }),
    readBackendConfiguration: (_root, backendId) =>
      backendId === "verible-syntax" || backendId === "xvlog"
        ? userConfiguration(true)
        : userConfiguration(false),
  });
  const outcomes = await host.validateDocument(document());
  assert.equal(outcomes.length, 2);
  assert.ok(outcomes.every((outcome) => outcome.state === "completed"));
  assert.equal(maximumActive, 2);
  assert.equal(runner.calls.length, 2);
  assert.equal(
    runner.calls[0].request.savedSnapshot.fileHashes[0].path,
    sourcePath,
  );
  assert.equal(sinks.size, 2);
  assert.deepEqual(
    sinks.get(`${root().key}:verible-syntax`).replacements[0].map((item) => item.source),
    ["verible-syntax"],
  );
  assert.deepEqual(
    sinks.get(`${root().key}:xvlog`).replacements[0].map((item) => item.source),
    ["xvlog"],
  );
  host.dispose();
  assert.equal(runner.disposed, true);
});

test("dirty requests are skipped by policy and never retain saved diagnostics", async () => {
  const runner = new FakeRunner(async (request, ids) => ({
    root: request.plan.root,
    requestVersion: request.requestVersion,
    results: [result(request, ids[0], {
      status: "skipped",
      skipReason: "dirty-document",
      diagnostics: [],
    })],
  }));
  const { host, sinks } = createHost({
    runner,
    readBackendConfiguration: (_root, backendId) =>
      backendId === "xvlog" ? userConfiguration(true) : userConfiguration(false),
  });
  const outcomes = await host.validateDocument(document({ isDirty: true }));
  assert.equal(outcomes[0].state, "skipped");
  assert.equal(runner.calls[0].request.savedSnapshot.dirty, true);
  assert.deepEqual(
    sinks.get(`${root().key}:xvlog`).replacements,
    [[]],
  );
  host.dispose();
});

test("clears only the backend affected by configuration or stop", async () => {
  const { host, sinks } = createHost({
    readBackendConfiguration: (_root, backendId) =>
      backendId === "verible-syntax" || backendId === "xvlog"
        ? userConfiguration(true)
        : userConfiguration(false),
  });
  await host.validateDocument(document());
  const veribleSink = sinks.get(`${root().key}:verible-syntax`);
  const xvlogSink = sinks.get(`${root().key}:xvlog`);
  const veribleReplacements = veribleSink.replacements.length;
  const xvlogReplacements = xvlogSink.replacements.length;

  host.handleConfigurationChange(root().key, "xvlog");
  assert.ok(xvlogSink.clearCount >= 1);
  assert.equal(veribleSink.replacements.length, veribleReplacements);
  assert.equal(xvlogSink.replacements.length, xvlogReplacements);

  host.stop(root().key, "verible-syntax");
  assert.ok(veribleSink.clearCount >= 1);
  assert.equal(xvlogSink.replacements.length, xvlogReplacements);
  host.dispose();
});

test("suppresses late diagnostics after document version or backend stop changes", async () => {
  let documentVersion = 7;
  let release;
  const pending = new Promise((resolve) => {
    release = resolve;
  });
  const runner = new FakeRunner(async (request, ids) => {
    await pending;
    return {
      root: request.plan.root,
      requestVersion: request.requestVersion,
      results: [result(request, ids[0], {
        diagnostics: [{
          source: ids[0],
          path: sourcePath,
          line: 1,
          column: 1,
          severity: "error",
          code: "late",
          message: "late diagnostic",
        }],
      })],
    };
  });
  const { host, sinks } = createHost({
    runner,
    documentVersion: () => documentVersion,
    readBackendConfiguration: (_root, backendId) =>
      backendId === "xvlog" ? userConfiguration(true) : userConfiguration(false),
  });
  const run = host.validateDocument(document());
  await new Promise((resolve) => setTimeout(resolve, 10));
  documentVersion = 8;
  release();
  const outcomes = await run;
  assert.equal(outcomes[0].state, "stale");
  assert.equal(outcomes[0].published, false);
  assert.equal(
    sinks.get(`${root().key}:xvlog`)?.replacements.length ?? 0,
    0,
  );

  let backendRelease;
  const backendPending = new Promise((resolve) => {
    backendRelease = resolve;
  });
  runner.handler = async (request, ids) => {
    await backendPending;
    return {
      root: request.plan.root,
      requestVersion: request.requestVersion,
      results: [result(request, ids[0])],
    };
  };
  const second = host.validateDocument(document({ version: 9 }));
  await new Promise((resolve) => setTimeout(resolve, 10));
  host.stop(root().key, "xvlog");
  backendRelease();
  const secondOutcomes = await second;
  assert.equal(secondOutcomes[0].state, "stale");
  assert.ok(runner.cancelled.some((item) => item.backendId === "xvlog"));
  assert.equal(
    host.availability(root().key).find((item) => item.backendId === "xvlog")
      .lastRun.status,
    "cancelled",
  );
  host.dispose();
});

test("does not run against incomplete or untrusted project context", async () => {
  const { host, runner } = createHost({
    readBackendConfiguration: (_root, backendId) =>
      backendId === "xvlog" ? userConfiguration(true) : userConfiguration(false),
    readProjectContext: async () => context({
      complete: false,
      reason: "filelist has ambiguous source order",
    }),
  });
  const outcomes = await host.validateDocument(document());
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0].state, "project-context-unavailable");
  assert.match(outcomes[0].message, /ambiguous source order/);
  assert.equal(runner.calls.length, 0);

  const untrusted = createHost({
    isTrusted: () => false,
    readBackendConfiguration: (_root, backendId) =>
      backendId === "xvlog" ? userConfiguration(true) : userConfiguration(false),
  });
  const blocked = await untrusted.host.validateDocument(document());
  assert.equal(blocked[0].state, "blocked");
  assert.match(blocked[0].message, /trust/i);
  assert.equal(untrusted.runner.calls.length, 0);
  host.dispose();
  untrusted.host.dispose();
});

test("project generation changes invalidate an in-flight backend", async () => {
  let generation = 3;
  let release;
  const pending = new Promise((resolve) => {
    release = resolve;
  });
  const runner = new FakeRunner(async (request, ids) => {
    await pending;
    return {
      root: request.plan.root,
      requestVersion: request.requestVersion,
      results: [result(request, ids[0])],
    };
  });
  const { host } = createHost({
    runner,
    currentProjectGeneration: () => generation,
    readBackendConfiguration: (_root, backendId) =>
      backendId === "xvlog" ? userConfiguration(true) : userConfiguration(false),
  });
  const run = host.validateDocument(document());
  await new Promise((resolve) => setTimeout(resolve, 10));
  generation = 4;
  release();
  const outcomes = await run;
  assert.equal(outcomes[0].state, "stale");
  assert.match(outcomes[0].message, /generation/i);
  host.dispose();
});

test("removing a root cancels and disposes only that root's collections", async () => {
  const rootA = root();
  const rootB = root({
    key: "file:///workspace/b",
    uri: "file:///workspace/b",
    name: "b",
  });
  const { host, sinks, runner } = createHost({
    roots: [rootA, rootB],
    readBackendConfiguration: (_root, backendId) =>
      backendId === "xvlog" ? userConfiguration(true) : userConfiguration(false),
    readProjectContext: async (rootValue) => context({
      orderedFiles: [{
        path: sourcePath,
        language: "systemverilog",
      }],
      root: rootValue.fsPath,
    }),
  });
  await host.validateDocument(document());
  const sinkA = sinks.get(`${rootA.key}:xvlog`);
  const sinkB = sinks.get(`${rootB.key}:xvlog`);
  assert.ok(sinkA);
  assert.equal(sinkB, undefined);

  host.handleRootsChanged([rootB]);
  assert.equal(sinkA.disposed, true);
  assert.ok(runner.rootCancels.includes(rootA.fsPath));
  assert.deepEqual(
    host.availability().map((report) => report.rootKey),
    Array(7).fill(rootB.key),
  );
  host.dispose();
});

test("save retries only a stale generation once and respects a stop during reindexing", async t => {
  for (const stop of [false, true]) {
    let generation = 3;
    const runner = new FakeRunner(async (request, ids) => {
      if (generation === 3) generation++;
      return { root: request.plan.root, requestVersion: request.requestVersion,
        results: [result(request, ids[0])] };
    });
    const { host } = createHost({
      runner,
      currentProjectGeneration: () => generation,
      readProjectContext: async () => {
        if (stop && generation === 4) host.stop(root().key, "slang");
        return context({ generation });
      },
      readBackendConfiguration: (_root, id) => userConfiguration(id === "slang"),
    });
    t.after(() => host.dispose());
    const [outcome] = await host.validateDocument(document(), "save");
    assert.equal(runner.calls.length, stop ? 1 : 2);
    assert.equal(outcome.published, !stop);
    assert.equal(outcome.projectGeneration, stop ? 3 : 4);
  }
});
