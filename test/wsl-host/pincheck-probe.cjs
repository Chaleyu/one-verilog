"use strict";

const { createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const vscode = require("vscode");

const COMMAND_IDS = Object.freeze({
  check: "OneVerilog.pinCheck.check",
  query: "OneVerilog.pinCheck.query",
  prepare: "OneVerilog.pinCheck.prepare",
  run: "OneVerilog.pinCheck.run",
  savePrepared: "OneVerilog.pinCheck.savePrepared",
  stop: "OneVerilog.pinCheck.stop",
});

const FIXTURE_ROOT = path.join(
  __dirname,
  "fixtures",
  "remote-pincheck",
);
const FIXTURE_SHA256 = Object.freeze({
  small: "aac267ee7e95e41ed7422a98448f0967b0039740d7c8918d632423eb70a947fb",
  slow: "643337513c27aa407937fe2aa25c7aaf05b2ea0da0eeeccf81ff3e5310c1518e",
});

function hash(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function linuxPath(check, id, value) {
  check(
    id,
    typeof value === "string"
      && value.startsWith("/")
      && !/^[A-Za-z]:[\\/]/u.test(value),
    String(value),
  );
}

function writeJson(filePath, value) {
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, {
    encoding: "utf8",
    flag: "wx",
  });
}

function pinConfig(top, sources) {
  return {
    schema_version: 1,
    part: "xc7a35tcpg236-1",
    vivado_version: "2026.1",
    pins: "pins.xlsx",
    sheet: "Pins",
    columns: {
      port: "Signal",
      package_pin: "Ball",
      direction: "Direction",
      iostandard: "Standard",
      bank: "Bank",
      period_ns: "Period",
    },
    banks: { "34": 3.3 },
    implementation: {
      top,
      sources,
      constraints: [],
      adapters: [],
      ips: [],
      jobs: 1,
    },
  };
}

function createInputDirectory(directory, fixtureName, expectedSha256, config) {
  fs.mkdirSync(directory, { recursive: false });
  const pinsPath = path.join(directory, "pins.xlsx");
  const configPath = path.join(directory, "pincheck.json");
  fs.copyFileSync(path.join(FIXTURE_ROOT, fixtureName), pinsPath);
  writeJson(configPath, config);
  const sha256 = hash(fs.readFileSync(pinsPath));
  if (sha256 !== expectedSha256) {
    throw new Error(
      `Pin-check fixture hash mismatch: ${fixtureName}; `
        + `${sha256} != ${expectedSha256}`,
    );
  }
  return {
    directory,
    pinsPath,
    configPath,
    configUri: vscode.Uri.file(configPath),
    sha256,
    entries: fs.readdirSync(directory).sort(),
  };
}

async function runPinCheckRemoteProbe({
  rootOne,
  rootTwo,
  product,
  api,
  check,
  evidence,
}) {
  check(
    "pincheck.remote.context",
    process.platform === "linux"
      && product !== undefined
      && api !== undefined
      && rootOne !== undefined
      && rootTwo !== undefined,
    JSON.stringify({
      platform: process.platform,
      product: product?.id,
      rootOne: rootOne?.uri.toString(),
      rootTwo: rootTwo?.uri.toString(),
    }),
  );
  check(
    "pincheck.remote.noNodeModules",
    !fs.existsSync(path.join(product.extensionPath, "node_modules")),
    product.extensionPath,
  );
  linuxPath(check, "pincheck.remote.extensionPath", product.extensionPath);

  const registered = new Set(await vscode.commands.getCommands(true));
  check(
    "pincheck.commands.registered",
    Object.values(COMMAND_IDS).every((id) => registered.has(id)),
    JSON.stringify(Object.values(COMMAND_IDS).filter(
      (id) => !registered.has(id),
    )),
  );

  const runToken =
    `${new Date().toISOString().replaceAll(":", "-").replaceAll(".", "-")}`
    + `-${String(process.pid)}`;
  const rootOneDirectory = path.join(
    rootOne.uri.fsPath,
    `.remote-pincheck-${runToken}`,
  );
  const rootTwoDirectory = path.join(
    rootTwo.uri.fsPath,
    `.remote-pincheck-${runToken}`,
  );
  fs.mkdirSync(rootOneDirectory, { recursive: false });
  fs.mkdirSync(rootTwoDirectory, { recursive: false });

  const validOne = createInputDirectory(
    path.join(rootOneDirectory, "valid"),
    "pins.xlsx",
    FIXTURE_SHA256.small,
    pinConfig("root_one_top", [
      "../../rtl/root_one_top.sv",
      "../../rtl/shared.sv",
    ]),
  );
  const slowOne = createInputDirectory(
    path.join(rootOneDirectory, "cancel"),
    "pins-cancel.xlsx",
    FIXTURE_SHA256.slow,
    pinConfig("root_one_top", [
      "../../rtl/root_one_top.sv",
      "../../rtl/shared.sv",
    ]),
  );
  const validTwo = createInputDirectory(
    path.join(rootTwoDirectory, "valid"),
    "pins.xlsx",
    FIXTURE_SHA256.small,
    pinConfig("root_two_top", [
      "../../rtl/root_two_top.sv",
      "../../rtl/shared.sv",
    ]),
  );

  check(
    "pincheck.fixture.inputOnly",
    JSON.stringify(validOne.entries)
      === JSON.stringify(["pincheck.json", "pins.xlsx"]),
    JSON.stringify(validOne.entries),
  );

  const rootOneKey = rootOne.uri.toString();
  const rootTwoKey = rootTwo.uri.toString();
  const checked = await vscode.commands.executeCommand(COMMAND_IDS.check, {
    configUri: validOne.configUri,
    rootKey: rootOneKey,
  });
  const checkedClock = checked?.result?.pins?.find(
    (pin) => pin.port === "clk",
  );
  check(
    "pincheck.check.bundledXlsx",
    checked?.state === "checked"
      && checked.result.report.status === "incomplete"
      && checked.result.report.pin_count === 1
      && checked.result.config.sheet === "Pins"
      && checkedClock?.periodNs === "20"
      && hash(fs.readFileSync(validOne.pinsPath)) === validOne.sha256,
    JSON.stringify({
      state: checked?.state,
      report: checked?.result?.report,
      config: checked?.result?.config,
      clock: checkedClock,
    }),
  );

  const prepared = await vscode.commands.executeCommand(COMMAND_IDS.prepare, {
    configUri: validOne.configUri,
    rootKey: rootOneKey,
  });
  const assertionText = prepared?.result?.bundle?.files?.["assertions.tcl"];
  check(
    "pincheck.prepare.bundle",
    prepared?.state === "prepared"
      && typeof prepared.previewUri === "string"
      && prepared.result.report.stages.project_generation === "prepared"
      && assertionText?.includes('pc_clock "pc_clk" "20" "clk"') === true
      && prepared.result.bundle.manifest.execution === "not_run"
      && prepared.result.bundle.manifest.inputFiles[validOne.pinsPath]
        === validOne.sha256,
    JSON.stringify({
      state: prepared?.state,
      previewUri: prepared?.previewUri,
      stages: prepared?.result?.report?.stages,
      assertions: assertionText,
    }),
  );

  const saveParent = path.join(rootOneDirectory, "saved-evidence");
  fs.mkdirSync(saveParent, { recursive: false });
  const saved = await vscode.commands.executeCommand(
    COMMAND_IDS.savePrepared,
    {
      previewUri: vscode.Uri.parse(prepared.previewUri),
      outputParentUri: vscode.Uri.file(saveParent),
    },
  );
  const savedOutput = saved?.outputDirectory;
  const savedManifestPath = savedOutput === undefined
    ? undefined
    : path.join(savedOutput, "implementation", "manifest.json");
  const savedManifest = savedManifestPath !== undefined
    && fs.existsSync(savedManifestPath)
    ? JSON.parse(fs.readFileSync(savedManifestPath, "utf8"))
    : undefined;
  const reportFormats = ["json", "html", "markdown", "csv", "junit"];
  check(
    "pincheck.save.prepared",
    saved?.state === "saved"
      && typeof savedOutput === "string"
      && path.dirname(savedOutput) === saveParent
      && fs.existsSync(savedOutput)
      && savedManifest?.execution === "not_run"
      && savedManifest?.inputFiles?.[validOne.pinsPath] === validOne.sha256
      && reportFormats.every((format) =>
        typeof saved.reportFiles?.[format] === "string"
        && fs.existsSync(saved.reportFiles[format]))
      && hash(fs.readFileSync(validOne.pinsPath)) === validOne.sha256,
    JSON.stringify({
      state: saved?.state,
      outputDirectory: savedOutput,
      manifest: savedManifest,
      reportFiles: saved?.reportFiles,
    }),
  );
  linuxPath(check, "pincheck.save.output", savedOutput);

  const cancelledOperation = vscode.commands.executeCommand(
    COMMAND_IDS.check,
    {
      configUri: slowOne.configUri,
      rootKey: rootOneKey,
    },
  );
  const otherRootOperation = vscode.commands.executeCommand(
    COMMAND_IDS.check,
    {
      configUri: validTwo.configUri,
      rootKey: rootTwoKey,
    },
  );

  let stopped;
  for (let attempt = 0; attempt < 200; attempt += 1) {
    stopped = await vscode.commands.executeCommand(COMMAND_IDS.stop, {
      rootKey: rootOneKey,
    });
    if (stopped?.state === "stopped") break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const cancelled = await cancelledOperation;
  const otherRootResult = await otherRootOperation;
  check(
    "pincheck.cancel.sameRoot",
    stopped?.state === "stopped" && cancelled?.state === "cancelled",
    JSON.stringify({ stopped, cancelled }),
  );
  check(
    "pincheck.cancel.otherRoot",
    otherRootResult?.state === "checked"
      && otherRootResult.result.report.status === "incomplete"
      && otherRootResult.result.pins[0]?.periodNs === "20",
    JSON.stringify(otherRootResult),
  );

  const missingVivado = path.join(rootOneDirectory, "missing-vivado");
  fs.writeFileSync(
    missingVivado,
    "#!/bin/sh\nexec /__one_verilog_missing_vivado__ \"$@\"\n",
    { encoding: "utf8", flag: "wx", mode: 0o755 },
  );
  fs.chmodSync(missingVivado, 0o755);
  const queryParent = path.join(rootOneDirectory, "query-failure");
  const runParent = path.join(rootOneDirectory, "run-failure");
  fs.mkdirSync(queryParent, { recursive: false });
  fs.mkdirSync(runParent, { recursive: false });
  const queryResult = await vscode.commands.executeCommand(
    COMMAND_IDS.query,
    {
      configUri: validOne.configUri,
      outputParentUri: vscode.Uri.file(queryParent),
      vivadoPath: missingVivado,
      rootKey: rootOneKey,
    },
  );
  const runResult = await vscode.commands.executeCommand(
    COMMAND_IDS.run,
    {
      configUri: validOne.configUri,
      outputParentUri: vscode.Uri.file(runParent),
      vivadoPath: missingVivado,
      rootKey: rootOneKey,
    },
  );
  const assertMissingVivadoFailure = (result, expectedStages) => {
    const versionFailure = result?.report?.findings?.find(
      (finding) => finding.rule === "PINCHECK_VERSION_PROBE_FAILED",
    );
    return result?.state === "failed"
      && result.error === "Tool exited with code 127."
      && /\/__one_verilog_missing_vivado__: No such file or directory/u.test(
        result.stderr,
      )
      && result.actualVivado == null
      && result.report?.status === "failed"
      && result.report?.actual_vivado == null
      && versionFailure?.severity === "error"
      && versionFailure.message === "Tool exited with code 127."
      && Object.entries(expectedStages).every(
        ([stage, status]) => result.report?.stages?.[stage] === status,
      );
  };
  const queryFailureValid = assertMissingVivadoFailure(queryResult, {
    static: "completed",
    device_query: "failed",
    project_generation: "not_run",
    ip_generation: "not_run",
    implementation: "not_run",
    drc: "not_run",
  });
  const runFailureValid = assertMissingVivadoFailure(runResult, {
    static: "completed",
    device_query: "unavailable_or_failed",
    project_generation: "prepared",
    ip_generation: "not_run",
    implementation: "not_run",
    drc: "not_run",
  });
  check(
    "pincheck.toolMissing.explicitFailure",
    queryFailureValid && runFailureValid,
    JSON.stringify({
      query: queryResult,
      run: runResult,
      note: "No Linux Vivado support is inferred from this probe.",
    }),
  );

  const result = {
    mode: "public extension commands in Remote-WSL/SSH host",
    commandIds: Object.values(COMMAND_IDS),
    platform: process.platform,
    extensionPath: product.extensionPath,
    nodeModulesPresent: fs.existsSync(
      path.join(product.extensionPath, "node_modules"),
    ),
    fixture: {
      generator: "ExcelJS 4.4.0",
      sheet: "Pins",
      activeTab: 0,
      smallSha256: validOne.sha256,
      slowSha256: slowOne.sha256,
    },
    check: {
      state: checked.state,
      status: checked.result.report.status,
      pins: checked.result.report.pin_count,
      clockPeriodNs: checkedClock.periodNs,
    },
    prepare: {
      state: prepared.state,
      previewUri: prepared.previewUri,
      assertionClock: 'pc_clock "pc_clk" "20" "clk"',
      execution: prepared.result.bundle.manifest.execution,
    },
    save: {
      state: saved.state,
      outputDirectory: savedOutput,
      reportFormats,
      inputSha256: savedManifest.inputFiles[validOne.pinsPath],
    },
    cancellation: {
      sameRoot: {
        stopped: stopped.state,
        result: cancelled.state,
        actualBundledXlsxWorker: true,
      },
      otherRoot: {
        state: otherRootResult.state,
        status: otherRootResult.result.report.status,
      },
    },
    missingExecutionTool: {
      query: {
        state: queryResult.state,
        actualVivado: queryResult.actualVivado ?? null,
        error: queryResult.error,
        stderr: queryResult.stderr,
        stages: queryResult.report?.stages,
        versionProbeFinding: queryResult.report?.findings?.find(
          (finding) => finding.rule === "PINCHECK_VERSION_PROBE_FAILED",
        ),
      },
      run: {
        state: runResult.state,
        actualVivado: runResult.actualVivado ?? null,
        error: runResult.error,
        stderr: runResult.stderr,
        stages: runResult.report?.stages,
        versionProbeFinding: runResult.report?.findings?.find(
          (finding) => finding.rule === "PINCHECK_VERSION_PROBE_FAILED",
        ),
      },
      linuxVivadoSupport: "not claimed",
    },
  };
  evidence.remotePinCheck = result;
  return result;
}

module.exports = { runPinCheckRemoteProbe };
