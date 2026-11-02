import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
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

const resourcesRoot = path.resolve("resources", "pincheck", "tcl");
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

function writeImplementationEvidence(directory) {
  const files = {
    "implementation.ok": `Vivado=${version};Part=${part};Stage=route_design\n`,
    "ports.tsv": "led\tU16\toutput\tLVCMOS33\n",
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
      writeFileSync(
        path.join(runOptions.cwd, "vivado.log"),
        `native Vivado log for ${script}\n`,
      );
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
        writeFileSync(
          path.join(output, "package_properties.tsv"),
          `U16\tBANK\t${options.queryBank ?? "35"}\n`
            + "U16\tPIN_FUNC\tIO_L23N_35\n"
            + "U16\tPC_SITES\tIOB_X0Y1\n",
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
          writeImplementationEvidence(runOptions.cwd);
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
        writeImplementationEvidence(runOptions.cwd);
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

test("check and prepare remain in-memory previews", (t) => {
  const directory = sandbox(t);
  const files = project(directory);
  const service = new PinCheckService({
    resourcesRoot,
    createToken: tokenSequence(),
  });
  const checked = service.check(files.config);
  const prepared = service.prepare(files.config);
  assert.equal(checked.state, "checked");
  assert.equal(prepared.state, "prepared");
  assert.ok(prepared.result.bundle);
  assert.equal(existsSync(files.evidenceParent), false);
  service.dispose();
});

test("prepared bundle save is explicit and supports cancel, stale, and existing states", (t) => {
  const directory = sandbox(t);
  const files = project(directory);
  const service = new PinCheckService({
    resourcesRoot,
    createToken: tokenSequence(),
  });
  const prepared = service.prepare(files.config);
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

  const freshPrepared = service.prepare(files.config);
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
  const configPrepared = service.prepare(files.config);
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
  let resolveBlocked;
  const blocked = new Promise((resolve) => {
    resolveBlocked = resolve;
  });
  const service = new PinCheckService({
    resourcesRoot,
    runner: fakeRunner({
      blockImplement: true,
      onImplementBlocked: () => {
        blockedImplementations += 1;
        if (blockedImplementations === 2) resolveBlocked();
      },
    }),
    createToken: tokenSequence(),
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
  service.dispose();
});

test("dispose aborts owned work and prevents a later run from taking a lease", async (t) => {
  const directory = sandbox(t);
  const files = project(directory);
  const service = new PinCheckService({
    resourcesRoot,
    runner: fakeRunner({ blockImplement: true }),
    createToken: tokenSequence(),
  });
  const running = service.run({
    ...request(files, "dispose-root"),
    stageTimeoutSeconds: 10,
    timeoutMs: 10_000,
  });
  const deadline = Date.now() + 5_000;
  while (service.activeRootKeys().length === 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.deepEqual(service.activeRootKeys(), ["dispose-root"]);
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
