import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { ToolRunError } from "../../dist/core/ToolRunner.js";
import { buildWindowsBatchInvocation } from "../../dist/core/WindowsBatchInvocation.js";
import {
  PinCheckService,
} from "../../dist/pincheck/host/PinCheckService.js";
import {
  savePreparedBundle,
} from "../../dist/pincheck/host/PreparedBundleExport.js";
import {
  PINCHECK_RUNTIME_OWNER_FILE,
  createPinCheckRuntimeWorkspace,
  disposePinCheckRuntimeWorkspace,
} from "../../dist/pincheck/host/RuntimeWorkspace.js";

const excelJs = await import("exceljs");

const resourcesRoot = path.resolve("resources", "pincheck", "tcl");

test("pre-cancelled CSV check and prepare reject without creating output", async (t) => {
  const directory = sandbox(t);
  const files = project(directory);
  const service = new PinCheckService({ resourcesRoot });
  t.after(() => service.dispose());
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(service.check(files.config, { signal: controller.signal }), /cancelled/u);
  await assert.rejects(service.prepare(files.config, undefined, { signal: controller.signal }), /cancelled/u);
  await assert.rejects(service.run({ ...request(files, "preflight-cancel"), signal: controller.signal }),
    error => error.code === "PINCHECK_CANCELLED");
  assert.equal(existsSync(files.evidenceParent), false);
  assert.deepEqual(service.activeRootKeys(), []);
});

test("unreadable prepared input returns stale without output or uncaught error", async (t) => {
  const directory = sandbox(t);
  const files = project(directory);
  const service = new PinCheckService({ resourcesRoot });
  t.after(() => service.dispose());
  const prepared = await service.prepare(files.config);
  const source = path.join(directory, "top.v");
  rmSync(source);
  mkdirSync(source);
  const result = savePreparedBundle({ prepared, outputParentDirectory: files.evidenceParent });
  assert.equal(result.state, "stale");
  assert.match(result.error, /readable|read/u);
  assert.equal(existsSync(files.evidenceParent), false);
});
const part = "xc7a35tcpg236-1";
const version = "2026.1";
const authorization = {
  userInitiated: true,
  trustedWorkspace: true,
};
const vivado = {
  executable: "fake-vivado",
  searchedExecutables: ["fake-vivado"],
};

function sandbox(t) {
  const directory = mkdtempSync(path.join(tmpdir(), "pincheck-host-service-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function project(directory) {
  const pins = path.join(directory, "pins.csv");
  const source = path.join(directory, "top.v");
  const config = path.join(directory, "pincheck.json");
  const evidenceParent = path.join(directory, "evidence");
  writeFileSync(pins, [
    "port,package_pin,direction,kind,iostandard,bank",
    "led,U16,output,io,LVCMOS33,35",
    "",
  ].join("\n"));
  writeFileSync(
    source,
    "module top(output led); assign led = 1'b1; endmodule\n",
  );
  writeFileSync(config, JSON.stringify({
    schema_version: 1,
    part,
    pins: "pins.csv",
    banks: { "35": 3.3 },
    vivado_version: version,
    implementation: {
      top: "top",
      sources: ["top.v"],
    },
  }, null, 2));
  return { config, evidenceParent };
}

async function xlsxProject(directory) {
  const pins = path.join(directory, "pins.xlsx");
  const source = path.join(directory, "top.v");
  const config = path.join(directory, "pincheck.json");
  const evidenceParent = path.join(directory, "evidence");
  const ExcelJS = excelJs.default ?? excelJs;
  const workbook = new ExcelJS.Workbook();
  const worksheet = workbook.addWorksheet("Pins");
  worksheet.addRow([
    "Signal",
    "Ball",
    "Direction",
    "Standard",
    "Bank",
    "Period",
  ]);
  worksheet.addRow(["clk", "W5", "input", "LVCMOS33", 34, 20]);
  worksheet.addRow(["led", "U16", "output", "LVCMOS33", 14, null]);
  await workbook.xlsx.writeFile(pins);
  writeFileSync(
    source,
    [
      "module top(input clk, output led);",
      "  assign led = clk;",
      "endmodule",
      "",
    ].join("\n"),
  );
  writeFileSync(config, JSON.stringify({
    schema_version: 1,
    part,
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
    banks: { "34": 3.3, "14": 3.3 },
    vivado_version: version,
    implementation: {
      top: "top",
      sources: ["top.v"],
    },
  }, null, 2));
  return { config, evidenceParent, pinsPath: pins };
}

function tokenSequence() {
  let index = 0;
  return () => {
    index += 1;
    return `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
  };
}

function sourceScript(options) {
  const index = options.args.indexOf("-source");
  return index < 0 ? "" : path.basename(options.args[index + 1]);
}

function tclArguments(options) {
  const index = options.args.indexOf("-tclargs");
  return index < 0 ? [] : options.args.slice(index + 1);
}

const twoPinEvidence = [
  {
    port: "clk",
    packagePin: "W5",
    direction: "input",
    bank: "34",
    pinFunc: "IO_L12P_T1_MRCC_34",
  },
  {
    port: "led",
    packagePin: "U16",
    direction: "output",
    bank: "14",
    pinFunc: "IO_L23N_T3_14",
  },
];

function writeImplementationEvidence(
  directory,
  pins = [{
    port: "led",
    packagePin: "U16",
    direction: "output",
    bank: "35",
    pinFunc: "IO_L23N_35",
  }],
) {
  const files = {
    "implementation.ok": `Vivado=${version};Part=${part};Stage=route_design\n`,
    "ports.tsv": pins.map((pin) =>
      `${pin.port}\t${pin.packagePin}\t${pin.direction}\tLVCMOS33`
    ).join("\n") + "\n",
    "bindings.tsv": "",
    "resources.tsv": "",
    "endpoints.tsv": "",
    "drc.tsv": "",
    "drc.rpt": "No DRC violations\n",
    "route_status.rpt": "Fully routed\n",
    "timing_summary.rpt": "Timing report\n",
    "routed.dcp": "fixture dcp\n",
    "command-probe-after-project.tsv":
      "command\tinfo_available\tcallable\tresolution\n"
        + "launch_runs\t1\t1\tdirect\n"
        + "wait_on_runs\t0\t1\tcallable\n",
    "command-probe-after-get-runs.tsv":
      "command\tinfo_available\tcallable\tresolution\n"
        + "launch_runs\t1\t1\tdirect\n"
        + "wait_on_runs\t0\t1\tcallable\n",
    "run-wait.tsv": [
      "run\texpected\tmethod\tattempts\telapsed_seconds\tstatus",
      `synth_1\tsynth_design Complete!\twait_on_runs\t1\t1\tsynth_design Complete!`,
      `impl_1\troute_design Complete!\twait_on_runs\t1\t2\troute_design Complete!`,
      "",
    ].join("\n"),
  };
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(path.join(directory, name), content);
  }
}

function fakeRunner(options = {}) {
  return {
    async run(runOptions) {
      const script = sourceScript(runOptions);
      options.onRunOptions?.(script, runOptions);
      if (options.expectedTimeouts?.[script] !== undefined) {
        assert.equal(
          runOptions.timeoutMs,
          options.expectedTimeouts[script],
          unexpectedTimeoutMessage(script),
        );
      }
      writeFileSync(
        path.join(runOptions.cwd, "vivado.log"),
        `native Vivado log for ${script}\n`,
      );
      if (options.nestedRuntimeEvidence === true) {
        const nested = path.join(
          runOptions.cwd,
          "project",
          "pincheck.runs",
          "synth_1",
          ".Xil",
          "owned",
          `${script}.txt`,
        );
        mkdirSync(path.dirname(nested), { recursive: true });
        writeFileSync(nested, `nested evidence for ${script}\n`);
      }
      if (script === "version.tcl") {
        if (options.versionOutputLimit === true) {
          throw new ToolRunError(
            "output-limit",
            "Fixture version output limit.",
            {
              exitCode: 0,
              stdout: `PINCHECK_VIVADO_VERSION=${options.version ?? version}\n`,
            },
          );
        }
        return {
          stdout: `PINCHECK_VIVADO_VERSION=${options.version ?? version}\n`,
          stderr: "",
          exitCode: 0,
        };
      }
      if (script === "query.tcl") {
        const [queryPart, output, queryVersion, token] = tclArguments(runOptions);
        assert.equal(queryPart, part);
        assert.equal(queryVersion, version);
        assert.equal(
          readFileSync(path.join(output, ".one-verilog-pincheck-owner"), "utf8").trim(),
          token,
        );
        writeFileSync(
          path.join(output, "device_meta.tsv"),
          `part\t${part}\nversion\t${version}\n`,
        );
        const packagePins = options.devicePins ?? [{
          packagePin: "U16",
          bank: options.queryBank ?? "35",
          pinFunc: "IO_L23N_35",
        }];
        writeFileSync(
          path.join(output, "package_properties.tsv"),
          packagePins.flatMap((pin) => [
            `${pin.packagePin}\tBANK\t${pin.bank}`,
            `${pin.packagePin}\tPIN_FUNC\t${pin.pinFunc}`,
            `${pin.packagePin}\tPC_SITES\tIOB_X0Y1`,
          ]).join("\n") + "\n",
        );
        if (options.queryOutputLimit === true) {
          throw new ToolRunError(
            "output-limit",
            "Fixture query output limit.",
            { exitCode: 0, stdout: "query complete\n" },
          );
        }
        return { stdout: "query complete\n", stderr: "", exitCode: 0 };
      }
      if (script === "implement.tcl") {
        const sourceIndex = runOptions.args.indexOf("-source");
        const sourcePath = sourceIndex < 0
          ? undefined
          : path.resolve(runOptions.args[sourceIndex + 1]);
        assert.equal(
          sourcePath,
          path.join(runOptions.cwd, "implement.tcl"),
          "implementation must source its owned prepared bundle",
        );
        assert.ok(
          existsSync(path.join(runOptions.cwd, "settings.tcl")),
          "prepared settings.tcl must be beside the executed implement.tcl",
        );
        if (options.transcriptCollision === true) {
          writeFileSync(
            path.join(runOptions.cwd, "stage-transcript.log"),
            "preexisting fixture transcript\n",
          );
        }
        if (options.blockImplement === true) {
          writeImplementationEvidence(
            runOptions.cwd,
            options.implementationPins,
          );
          options.onImplementBlocked?.();
          if (runOptions.signal.aborted) {
            throw new ToolRunError(
              "aborted",
              "Fixture implementation cancelled.",
              { exitCode: 0 },
            );
          }
          return await new Promise((_, reject) => {
            runOptions.signal.addEventListener("abort", () => {
              reject(new ToolRunError(
                "aborted",
                "Fixture implementation cancelled.",
                { exitCode: 0 },
              ));
            }, { once: true });
          });
        }
        if (options.implementationFailure === true) {
          writeFileSync(
            path.join(runOptions.cwd, "failure.txt"),
            "route_design Complete, Failed Timing!\n",
          );
          return { stdout: "impl failed\n", stderr: "", exitCode: 1 };
        }
        writeImplementationEvidence(
          runOptions.cwd,
          options.implementationPins,
        );
        if (options.implementationOutputLimit === true) {
          throw new ToolRunError(
            "output-limit",
            "Fixture implementation output limit.",
            {
              exitCode: 0,
              stdout: "wrapper output exceeded fixture limit\n",
            },
          );
        }
        return { stdout: "implementation complete\n", stderr: "", exitCode: 0 };
      }
      throw new Error(`Unexpected script: ${script}`);
    },
  };
}

function unexpectedTimeoutMessage(script) {
  return `Unexpected timeout for ${script}`;
}

function request(projectFiles, rootKey = "root-a") {
  return {
    rootKey,
    configPath: projectFiles.config,
    outputParentDirectory: projectFiles.evidenceParent,
    vivado,
    authorization,
  };
}

function reportFormats(result) {
  return Object.keys(result.reports.files).sort();
}

test("Windows batch invocation keeps user values in controlled environment argv", () => {
  const invocation = buildWindowsBatchInvocation({
    batchScript: "C:\\Vivado\\vivado.bat",
    launcher: {
      kind: "cmd-env-argv",
      executable: "C:\\Windows\\System32\\cmd.exe",
      argsBeforeScript: [],
      argsAfterScript: [],
    },
    args: ["-mode", "batch", "C:\\workspace with spaces"],
    cwd: "C:\\owned",
    environmentPrefix: "HDL_TOOLKIT_PINCHECK",
  });
  assert.ok(!invocation.args.join(" ").includes("workspace with spaces"));
  assert.equal(
    invocation.environment.HDL_TOOLKIT_PINCHECK_ARG_002,
    "\"C:\\workspace with spaces\"",
  );
  assert.throws(
    () => buildWindowsBatchInvocation({
      batchScript: "C:\\Vivado\\vivado.bat",
      launcher: {
        kind: "cmd-env-argv",
        executable: "C:\\Windows\\System32\\cmd.exe",
        argsBeforeScript: [],
        argsAfterScript: [],
      },
      args: ["PATH=%PATH%"],
      cwd: "C:\\owned",
      environmentPrefix: "HDL_TOOLKIT_PINCHECK",
    }),
    /percent sign/u,
  );
});

test("check and prepare remain in-memory previews", async (t) => {
  const directory = sandbox(t);
  const files = project(directory);
  const service = new PinCheckService({
    resourcesRoot,
    createToken: tokenSequence(),
  });
  const checked = await service.check(files.config);
  const prepared = await service.prepare(files.config);
  assert.equal(checked.state, "checked");
  assert.equal(prepared.state, "prepared");
  assert.ok(prepared.result.bundle);
  assert.equal(existsSync(files.evidenceParent), false);
  service.dispose();
});

test("real XLSX preload feeds check, prepare, query, and run inside root leases", async (t) => {
  const directory = sandbox(t);
  const files = await xlsxProject(directory);
  const service = new PinCheckService({
    resourcesRoot,
    runner: fakeRunner({
      devicePins: twoPinEvidence,
      implementationPins: twoPinEvidence,
    }),
    createToken: tokenSequence(),
  });
  const checked = await service.check(files.config, { rootKey: "xlsx-check" });
  assert.equal(checked.result.pins.length, 2);
  assert.equal(checked.result.pins[0].port, "clk");
  assert.equal(checked.result.pins[0].periodNs, "20");

  const prepared = await service.prepare(
    files.config,
    10,
    { rootKey: "xlsx-prepare" },
  );
  assert.equal(prepared.state, "prepared");
  assert.match(
    prepared.result.bundle.files["assertions.tcl"],
    /pc_clock "pc_clk" "20" "clk"/u,
  );

  const queried = await service.query({
    ...request(files, "xlsx-query"),
    timeoutMs: 10_000,
  });
  assert.equal(queried.state, "completed");
  assert.equal(queried.report.pin_count, 2);

  const ran = await service.run({
    ...request(files, "xlsx-run"),
    stageTimeoutSeconds: 10,
    timeoutMs: 10_000,
  });
  assert.equal(ran.state, "completed");
  assert.equal(ran.report.pin_count, 2);
  assert.equal(ran.report.status, "passed");
  assert.deepEqual(service.activeRootKeys(), []);
  service.dispose();
});

test("stopping an XLSX preload terminates its worker and releases the root", async (t) => {
  const directory = sandbox(t);
  const files = await xlsxProject(directory);
  const service = new PinCheckService({
    resourcesRoot,
    createToken: tokenSequence(),
  });
  const running = service.check(files.config, { rootKey: "xlsx-cancel" });
  assert.deepEqual(service.activeRootKeys(), ["xlsx-cancel"]);
  assert.equal(service.stop("xlsx-cancel"), true);
  await assert.rejects(running, (error) => error?.code === "XLSX_CANCELLED");
  assert.deepEqual(service.activeRootKeys(), []);
  service.dispose();
});

test("prepared bundle save is explicit and supports cancel, stale, and existing states", async (t) => {
  const directory = sandbox(t);
  const files = project(directory);
  const service = new PinCheckService({
    resourcesRoot,
    createToken: tokenSequence(),
  });
  const prepared = await service.prepare(files.config);
  const cancelled = savePreparedBundle({ prepared });
  assert.equal(cancelled.state, "cancelled");
  assert.equal(existsSync(files.evidenceParent), false);

  const saved = savePreparedBundle({
    prepared,
    outputParentDirectory: files.evidenceParent,
    outputName: "explicit-bundle",
    token: "00000000-0000-4000-8000-000000000099",
  });
  assert.equal(saved.state, "saved");
  assert.ok(saved.outputDirectory && existsSync(saved.outputDirectory));
  assert.deepEqual(Object.keys(saved.reportFiles).sort(), [
    "csv",
    "html",
    "json",
    "junit",
    "markdown",
  ]);
  assert.ok(existsSync(path.join(saved.outputDirectory, "implementation", "pins.xdc")));

  const existing = savePreparedBundle({
    prepared,
    outputParentDirectory: files.evidenceParent,
    outputName: "explicit-bundle",
    token: "00000000-0000-4000-8000-000000000100",
  });
  assert.equal(existing.state, "existing");

  const freshPrepared = await service.prepare(files.config);
  writeFileSync(
    path.join(directory, "top.v"),
    "module top(output led); assign led = 1'b0; endmodule\n",
  );
  const stale = savePreparedBundle({
    prepared: freshPrepared,
    outputParentDirectory: path.join(directory, "stale-parent"),
    outputName: "stale-bundle",
    token: "00000000-0000-4000-8000-000000000101",
  });
  assert.equal(stale.state, "stale");
  assert.equal(existsSync(path.join(directory, "stale-parent")), false);

  writeFileSync(
    path.join(directory, "top.v"),
    "module top(output led); assign led = 1'b1; endmodule\n",
  );
  const configPrepared = await service.prepare(files.config);
  writeFileSync(
    files.config,
    `${readFileSync(files.config, "utf8")}\n`,
  );
  const staleConfig = savePreparedBundle({
    prepared: configPrepared,
    outputParentDirectory: path.join(directory, "stale-config-parent"),
    outputName: "stale-config-bundle",
    token: "00000000-0000-4000-8000-000000000102",
  });
  assert.equal(staleConfig.state, "stale");
  assert.equal(existsSync(path.join(directory, "stale-config-parent")), false);
  service.dispose();
});

test("query writes an exact device snapshot and all five report formats", async (t) => {
  const directory = sandbox(t);
  const files = project(directory);
  const service = new PinCheckService({
    resourcesRoot,
    runner: fakeRunner(),
    createToken: tokenSequence(),
  });
  const result = await service.query({
    ...request(files),
    timeoutMs: 10_000,
  });
  assert.equal(result.state, "completed");
  assert.equal(result.actualVivado, version);
  assert.equal(result.report.status, "incomplete");
  assert.ok(result.devicePath && existsSync(result.devicePath));
  assert.match(
    readFileSync(
      path.join(result.outputDirectory, "version-stage", "vivado.log"),
      "utf8",
    ),
    /version\.tcl/u,
  );
  assert.match(
    readFileSync(
      path.join(result.outputDirectory, "query-stage", "vivado.log"),
      "utf8",
    ),
    /query\.tcl/u,
  );
  assert.match(
    readFileSync(
      path.join(result.outputDirectory, "query-stage", "stage-transcript.log"),
      "utf8",
    ),
    /query complete/u,
  );
  assert.deepEqual(reportFormats(result), [
    "csv",
    "html",
    "json",
    "junit",
    "markdown",
  ]);
  assert.equal(service.activeRootKeys().length, 0);
  service.dispose();
});

test("query validates the returned device snapshot and cannot claim a run passed", async (t) => {
  const directory = sandbox(t);
  const files = project(directory);
  const service = new PinCheckService({
    resourcesRoot,
    runner: fakeRunner({ queryBank: "34" }),
    createToken: tokenSequence(),
  });
  const result = await service.query(request(files));
  assert.equal(result.state, "completed");
  assert.equal(result.report.status, "failed");
  assert.ok(result.report.findings.some((finding) =>
    finding.rule === "BANK_MISMATCH" && finding.evidence === "device"));
  assert.ok(result.report.findings.some((finding) =>
    finding.rule === "IMPLEMENTATION_NOT_VERIFIED"));
  service.dispose();
});

test("version mismatch fails and preserves reports", async (t) => {
  const directory = sandbox(t);
  const files = project(directory);
  const service = new PinCheckService({
    resourcesRoot,
    runner: fakeRunner({ version: "2025.2" }),
    createToken: tokenSequence(),
  });
  const result = await service.query(request(files));
  assert.equal(result.state, "failed");
  assert.ok(result.report.findings.some((finding) =>
    finding.rule === "PINCHECK_VERSION_MISMATCH"));
  assert.equal(reportFormats(result).length, 5);
  service.dispose();
});

test("version and query execution errors remain failures even with exit code zero", async (t) => {
  const directory = sandbox(t);
  const files = project(directory);
  const versionService = new PinCheckService({
    resourcesRoot,
    runner: fakeRunner({ versionOutputLimit: true }),
    createToken: tokenSequence(),
  });
  const versionResult = await versionService.query(
    request(files, "version-output-limit"),
  );
  assert.equal(versionResult.state, "failed");
  assert.ok(versionResult.report.findings.some((finding) =>
    finding.rule === "PINCHECK_VERSION_PROBE_FAILED"
    && /output limit/u.test(finding.message)));
  versionService.dispose();

  const queryService = new PinCheckService({
    resourcesRoot,
    runner: fakeRunner({ queryOutputLimit: true }),
    createToken: tokenSequence(),
  });
  const queryResult = await queryService.query(
    request(files, "query-output-limit"),
  );
  assert.equal(queryResult.state, "failed");
  assert.equal(queryResult.actualVivado, version);
  assert.ok(queryResult.report.findings.some((finding) =>
    finding.rule === "PINCHECK_QUERY_FAILED"
    && /output limit/u.test(finding.message)));
  assert.equal(queryResult.report.stages.device_query, "failed");
  queryService.dispose();
});

test("preparation errors release the per-root operation lease", async (t) => {
  const directory = sandbox(t);
  const files = project(directory);
  const service = new PinCheckService({
    resourcesRoot,
    runner: fakeRunner(),
    createToken: tokenSequence(),
  });
  await assert.rejects(
    service.query({
      ...request(files, "broken-root"),
      configPath: path.join(directory, "missing-pincheck.json"),
    }),
    /Cannot load/u,
  );
  assert.deepEqual(service.activeRootKeys(), []);
  service.dispose();
});

test("owned-output creation failure releases the per-root lease", async (t) => {
  const directory = sandbox(t);
  const files = project(directory);
  const outputFile = path.join(directory, "not-a-directory");
  writeFileSync(outputFile, "file\n");
  const service = new PinCheckService({
    resourcesRoot,
    runner: fakeRunner(),
    createToken: tokenSequence(),
  });
  await assert.rejects(
    service.query({
      ...request(files, "output-failure-root"),
      outputParentDirectory: outputFile,
    }),
  );
  assert.deepEqual(service.activeRootKeys(), []);
  service.dispose();
});

test("run success writes implementation, device, and final reports", async (t) => {
  const directory = sandbox(t);
  const files = project(directory);
  const service = new PinCheckService({
    resourcesRoot,
    runner: fakeRunner(),
    createToken: tokenSequence(),
  });
  const result = await service.run({
    ...request(files),
    stageTimeoutSeconds: 10,
    timeoutMs: 10_000,
  });
  assert.equal(result.state, "completed");
  assert.equal(result.report.status, "passed");
  assert.ok(result.implementationDirectory);
  assert.ok(existsSync(path.join(result.implementationDirectory, "implementation.ok")));
  assert.match(
    readFileSync(
      path.join(result.outputDirectory, "version-stage", "vivado.log"),
      "utf8",
    ),
    /version\.tcl/u,
  );
  assert.ok(result.devicePath);
  const deviceDirectory = path.dirname(result.devicePath);
  assert.match(
    readFileSync(path.join(deviceDirectory, "vivado.log"), "utf8"),
    /query\.tcl/u,
  );
  assert.match(
    readFileSync(
      path.join(result.implementationDirectory, "vivado.log"),
      "utf8",
    ),
    /implement\.tcl/u,
  );
  assert.match(
    readFileSync(
      path.join(result.implementationDirectory, "stage-transcript.log"),
      "utf8",
    ),
    /implementation complete/u,
  );
  assert.equal(reportFormats(result).length, 5);
  service.dispose();
});

test("Windows short runtime preserves nested evidence and cleans owned roots", async (t) => {
  const directory = sandbox(t);
  const files = project(directory);
  files.evidenceParent = path.join(
    directory,
    "visible-evidence",
    "customer-check",
    "long-output-directory",
  );
  const runtimeParentDirectory = path.join(directory, "short-runtime");
  const queryDirectories = [];
  const implementationDirectories = [];
  const service = new PinCheckService({
    resourcesRoot,
    runner: fakeRunner({
      nestedRuntimeEvidence: true,
      onRunOptions: (script, runOptions) => {
        if (script === "query.tcl") queryDirectories.push(runOptions.cwd);
        if (script === "implement.tcl") {
          implementationDirectories.push(runOptions.cwd);
        }
      },
    }),
    createToken: tokenSequence(),
    platform: "win32",
    runtimeParentDirectory,
  });
  const result = await service.run({
    ...request(files),
    stageTimeoutSeconds: 10,
    timeoutMs: 10_000,
  });

  assert.equal(result.state, "completed");
  assert.equal(queryDirectories.length, 1);
  assert.equal(implementationDirectories.length, 1);
  const [queryDirectory] = queryDirectories;
  const [implementationDirectory] = implementationDirectories;
  assert.ok(queryDirectory.startsWith(runtimeParentDirectory));
  assert.ok(implementationDirectory.startsWith(runtimeParentDirectory));
  assert.ok(!queryDirectory.startsWith(files.evidenceParent));
  assert.ok(!implementationDirectory.startsWith(files.evidenceParent));
  assert.ok(
    Buffer.byteLength(implementationDirectory, "utf8")
      < Buffer.byteLength(result.implementationDirectory, "utf8"),
  );
  assert.ok(result.implementationDirectory.startsWith(files.evidenceParent));
  assert.ok(existsSync(path.join(
    result.implementationDirectory,
    "project",
    "pincheck.runs",
    "synth_1",
    ".Xil",
    "owned",
    "implement.tcl.txt",
  )));
  assert.ok(result.devicePath);
  assert.ok(existsSync(path.join(
    path.dirname(result.devicePath),
    "project",
    "pincheck.runs",
    "synth_1",
    ".Xil",
    "owned",
    "query.tcl.txt",
  )));
  assert.equal(existsSync(path.dirname(queryDirectory)), false);
  assert.equal(existsSync(path.dirname(implementationDirectory)), false);
  const queryProvenance = JSON.parse(readFileSync(
    path.join(result.outputDirectory, "runtime-provenance-query.json"),
    "utf8",
  ));
  const runProvenance = JSON.parse(readFileSync(
    path.join(result.outputDirectory, "runtime-provenance-run.json"),
    "utf8",
  ));
  for (const provenance of [queryProvenance, runProvenance]) {
    assert.equal(provenance.mode, "windows-short-runtime");
    assert.equal(provenance.evidence_transfer_completed, true);
    assert.equal(provenance.cleanup_completed, true);
  }
  assert.equal(runProvenance.runtime_root, path.dirname(implementationDirectory));
  assert.ok(Object.values(result.reports.files).every((filePath) =>
    filePath.startsWith(result.outputDirectory)));
  const serializedReport = JSON.parse(
    readFileSync(result.reports.files.json, "utf8"),
  );
  assert.equal(
    serializedReport.artifacts.implementation,
    result.implementationDirectory,
  );
  assert.equal(serializedReport.artifacts.device, result.devicePath);
  assert.ok(
    !JSON.stringify(serializedReport).includes(runProvenance.runtime_root),
  );
  service.dispose();
});

test("evidence copy failure retains runtime and records recovery provenance", async (t) => {
  const directory = sandbox(t);
  const files = project(directory);
  const runtimeParentDirectory = path.join(directory, "runtime-recovery");
  const runtimeRoots = [];
  const service = new PinCheckService({
    resourcesRoot,
    runner: fakeRunner({
      onRunOptions: (script, runOptions) => {
        if (script !== "implement.tcl") return;
        runtimeRoots.push(path.dirname(runOptions.cwd));
        const runName = readdirSync(files.evidenceParent, {
          withFileTypes: true,
        }).find((entry) => entry.isDirectory() && entry.name.startsWith("run-"))
          ?.name;
        assert.ok(runName);
        writeFileSync(
          path.join(files.evidenceParent, runName, "implementation", "project"),
          "evidence transfer collision\n",
        );
        mkdirSync(path.join(runOptions.cwd, "project"), { recursive: true });
        writeFileSync(
          path.join(runOptions.cwd, "project", "runtime.txt"),
          "runtime evidence requiring transfer\n",
        );
      },
    }),
    createToken: tokenSequence(),
    platform: "win32",
    runtimeParentDirectory,
  });
  const result = await service.run({
    ...request(files),
    stageTimeoutSeconds: 10,
    timeoutMs: 10_000,
  });

  assert.equal(result.state, "failed");
  assert.equal(runtimeRoots.length, 1);
  assert.equal(existsSync(runtimeRoots[0]), true);
  const provenance = JSON.parse(readFileSync(
    path.join(result.outputDirectory, "runtime-provenance-run.json"),
    "utf8",
  ));
  assert.equal(provenance.evidence_transfer_completed, false);
  assert.equal(provenance.cleanup_completed, false);
  assert.equal(provenance.runtime_root, runtimeRoots[0]);
  assert.match(provenance.error, /retained for evidence recovery/u);
  assert.equal(result.report.artifacts.implementation, result.implementationDirectory);
  service.dispose();
});

test("run caps version/query at 300 seconds and preserves implementation and Tcl stage budgets", async (t) => {
  const directory = sandbox(t);
  const files = project(directory);
  let implementationDirectory;
  const service = new PinCheckService({
    resourcesRoot,
    runner: fakeRunner({
      expectedTimeouts: {
        "version.tcl": 300_000,
        "query.tcl": 300_000,
        "implement.tcl": 3_600_000,
      },
      onRunOptions: (script, runOptions) => {
        if (script === "implement.tcl") implementationDirectory = runOptions.cwd;
      },
    }),
    createToken: tokenSequence(),
  });
  const result = await service.run({
    ...request(files),
    stageTimeoutSeconds: 1_800,
    timeoutMs: 3_600_000,
  });
  assert.equal(result.state, "completed");
  assert.ok(implementationDirectory);
  assert.match(
    readFileSync(
      path.join(result.implementationDirectory, "settings.tcl"),
      "utf8",
    ),
    /set stage_timeout_seconds 1800/u,
  );
  service.dispose();
});

test("implementation failure cannot pass and still writes reports", async (t) => {
  const directory = sandbox(t);
  const files = project(directory);
  const service = new PinCheckService({
    resourcesRoot,
    runner: fakeRunner({ implementationFailure: true }),
    createToken: tokenSequence(),
  });
  const result = await service.run({
    ...request(files),
    stageTimeoutSeconds: 10,
    timeoutMs: 10_000,
  });
  assert.equal(result.state, "failed");
  assert.notEqual(result.report.status, "passed");
  assert.equal(reportFormats(result).length, 5);
  assert.match(
    readFileSync(path.join(result.implementationDirectory, "failure.txt"), "utf8"),
    /Failed Timing/u,
  );
  service.dispose();
});

test("output-limit after complete artifacts is still failed", async (t) => {
  const directory = sandbox(t);
  const files = project(directory);
  const service = new PinCheckService({
    resourcesRoot,
    runner: fakeRunner({ implementationOutputLimit: true }),
    createToken: tokenSequence(),
  });
  const result = await service.run({
    ...request(files),
    stageTimeoutSeconds: 10,
    timeoutMs: 10_000,
  });
  assert.equal(result.state, "failed");
  assert.equal(result.actualVivado, version);
  assert.ok(result.implementationDirectory);
  assert.ok(existsSync(path.join(result.implementationDirectory, "implementation.ok")));
  assert.ok(result.report.findings.some((finding) =>
    finding.rule === "PINCHECK_HOST_FAILED"
    && /output limit/u.test(finding.message)));
  assert.equal(result.report.stages.ip_generation, "failed");
  assert.equal(result.report.stages.implementation, "failed");
  assert.equal(result.report.stages.drc, "failed");
  service.dispose();
});

test("post-tool transcript failure preserves completed stage progress and actual Vivado", async (t) => {
  const directory = sandbox(t);
  const files = project(directory);
  const service = new PinCheckService({
    resourcesRoot,
    runner: fakeRunner({ transcriptCollision: true }),
    createToken: tokenSequence(),
  });
  const result = await service.run({
    ...request(files),
    stageTimeoutSeconds: 10,
    timeoutMs: 10_000,
  });
  assert.equal(result.state, "failed");
  assert.equal(result.actualVivado, version);
  assert.equal(result.report.actual_vivado, version);
  assert.equal(result.report.stages.device_query, "completed");
  assert.equal(result.report.stages.ip_generation, "completed");
  assert.equal(result.report.stages.implementation, "failed");
  assert.equal(result.report.stages.drc, "failed");
  assert.ok(result.devicePath && existsSync(result.devicePath));
  assert.equal(reportFormats(result).length, 5);
  service.dispose();
});

test("cancellation is isolated per workspace root and still reports", async (t) => {
  const directory = sandbox(t);
  const files = project(directory);
  let blockedImplementations = 0;
  const runtimeRoots = new Set();
  const runtimeParentDirectory = path.join(directory, "runtime-cancel");
  let resolveBlocked;
  const blocked = new Promise((resolve) => {
    resolveBlocked = resolve;
  });
  const service = new PinCheckService({
    resourcesRoot,
    now: () => new Date("2026-11-10T07:46:02.415Z"),
    runner: fakeRunner({
      blockImplement: true,
      onImplementBlocked: () => {
        blockedImplementations += 1;
        if (blockedImplementations === 2) resolveBlocked();
      },
      onRunOptions: (script, runOptions) => {
        if (script === "implement.tcl") {
          runtimeRoots.add(path.dirname(runOptions.cwd));
        }
      },
    }),
    createToken: tokenSequence(),
    platform: "win32",
    runtimeParentDirectory,
  });
  const runA = service.run({
    ...request(files, "root-a"),
    stageTimeoutSeconds: 10,
    timeoutMs: 10_000,
  });
  const runB = service.run({
    ...request(files, "root-b"),
    stageTimeoutSeconds: 10,
    timeoutMs: 10_000,
  });
  await blocked;
  assert.deepEqual(service.activeRootKeys().sort(), ["root-a", "root-b"]);
  await assert.rejects(
    service.run({
      ...request(files, "root-a"),
      stageTimeoutSeconds: 10,
      timeoutMs: 10_000,
    }),
    /already active/u,
  );
  assert.equal(service.stop("root-a"), true);
  const resultA = await runA;
  assert.equal(resultA.state, "cancelled");
  assert.ok(resultA.report.findings.some((finding) =>
    finding.rule === "PINCHECK_CANCELLED"));
  assert.ok(resultA.implementationDirectory);
  assert.ok(existsSync(path.join(resultA.implementationDirectory, "implementation.ok")));
  assert.deepEqual(service.activeRootKeys(), ["root-b"]);
  assert.equal(reportFormats(resultA).length, 5);
  assert.equal(service.stop("root-b"), true);
  const resultB = await runB;
  assert.equal(resultB.state, "cancelled");
  assert.deepEqual(service.activeRootKeys(), []);
  assert.equal(runtimeRoots.size, 2);
  assert.ok([...runtimeRoots].every((runtimeRoot) => !existsSync(runtimeRoot)));
  service.dispose();
});

test("short-runtime cleanup refuses a changed ownership marker", (t) => {
  const directory = sandbox(t);
  const workspace = createPinCheckRuntimeWorkspace({
    platform: "win32",
    parentDirectory: directory,
    token: "00000000-0000-4000-8000-000000000555",
  });
  assert.ok(workspace);
  writeFileSync(
    path.join(workspace.rootDirectory, PINCHECK_RUNTIME_OWNER_FILE),
    "00000000-0000-4000-8000-000000000556\n",
  );
  assert.throws(
    () => disposePinCheckRuntimeWorkspace(workspace),
    /token changed/u,
  );
  assert.equal(existsSync(workspace.rootDirectory), true);
});

test("short-runtime cleanup failure leaves the owned recovery root intact", (t) => {
  const directory = sandbox(t);
  const workspace = createPinCheckRuntimeWorkspace({
    platform: "win32",
    parentDirectory: directory,
    token: "00000000-0000-4000-8000-000000000557",
  });
  assert.ok(workspace);
  assert.throws(
    () => disposePinCheckRuntimeWorkspace(workspace, {
      removeDirectory: () => {
        throw new Error("fixture cleanup lock");
      },
    }),
    /fixture cleanup lock/u,
  );
  assert.equal(existsSync(workspace.rootDirectory), true);
  disposePinCheckRuntimeWorkspace(workspace);
  assert.equal(existsSync(workspace.rootDirectory), false);
});

test("dispose aborts owned work and prevents a later run from taking a lease", async (t) => {
  const directory = sandbox(t);
  const files = project(directory);
  let implementationStarted = false;
  const service = new PinCheckService({
    resourcesRoot,
    runner: fakeRunner({ blockImplement: true, onImplementBlocked: () => { implementationStarted = true; } }),
    createToken: tokenSequence(),
  });
  const running = service.run({
    ...request(files, "dispose-root"),
    stageTimeoutSeconds: 10,
    timeoutMs: 10_000,
  });
  const deadline = Date.now() + 5_000;
  while (!implementationStarted && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.deepEqual(service.activeRootKeys(), ["dispose-root"]);
  assert.equal(implementationStarted, true, "Dispose must exercise cancellation after implementation starts");
  service.dispose();
  const result = await running;
  assert.equal(result.state, "cancelled");
  await assert.rejects(
    service.run({
      ...request(files, "dispose-root"),
      stageTimeoutSeconds: 10,
      timeoutMs: 10_000,
    }),
    /disposed/u,
  );
  assert.deepEqual(service.activeRootKeys(), []);
});
