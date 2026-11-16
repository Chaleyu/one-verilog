import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { unlinkSync } from "node:fs";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  VERIBLE_INDEX_BATCH_SIZE,
  VeribleStaticIndexer,
} from "../../dist/project/VeribleStaticIndexer.js";

const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const executableDirectory = process.env.VERIBLE_SYNTAX_DIRECTORY
  ? path.resolve(process.env.VERIBLE_SYNTAX_DIRECTORY)
  : process.platform === "win32"
    ? path.join(
      repositoryRoot,
      ".research",
      "tools",
      "verible",
      "verible-v0.0-4298-g085eef05-win64",
    )
    : path.join(
      repositoryRoot,
      ".research",
      "tools",
      "verible-linux",
      "verible-v0.0-4298-g085eef05",
      "bin",
    );
let tempRoot;

function liveSyntaxProcessIds(marker) {
  if (process.platform === "win32") {
    const escapedMarker = marker.replace(/'/g, "''");
    const script = [
      `$marker = '${escapedMarker}';`,
      "@(Get-CimInstance Win32_Process -Filter \"Name='verible-verilog-syntax.exe'\" |",
      "Where-Object { $_.CommandLine -and $_.CommandLine.Contains($marker) } |",
      "ForEach-Object { $_.ProcessId })",
    ].join(" ");
    const output = execFileSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", script],
      { encoding: "utf8", windowsHide: true },
    ).trim();
    return output ? output.split(/\r?\n/).map(Number) : [];
  }
  const output = execFileSync("ps", ["-eo", "pid=,args="], {
    encoding: "utf8",
  });
  return output
    .split(/\r?\n/)
    .filter((line) => (
      line.includes("verible-verilog-syntax")
      && line.includes(marker)
    ))
    .map((line) => Number(line.trim().split(/\s+/)[0]));
}

function wait(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function largeProjectModule(name, declarationCount = 198) {
  const lines = [`module ${name}(input wire [197:0]data_in);`];
  for (let index = 0; index < declarationCount; index += 1) {
    lines.push(
      `wire [197:0]word_${String(index)};assign word_${String(index)}=data_in;`,
    );
  }
  lines.push("endmodule");
  return `${lines.join("\n")}\n`;
}

before(async () => {
  const executableName = process.platform === "win32"
    ? "verible-verilog-syntax.exe"
    : "verible-verilog-syntax";
  await access(path.join(executableDirectory, executableName));
  tempRoot = await mkdtemp(path.join(tmpdir(), "hdl-project-index-"));
});

after(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

test("indexes real Verible CSTs with accurate UTF-16 source locations", async () => {
  const source = [
    "// 中文 🚀",
    "module child;",
    "endmodule",
    "module top;",
    "  child u_child();",
    "endmodule",
    "",
  ].join("\n");
  const filePath = path.join(tempRoot, "design.sv");
  await writeFile(filePath, source);
  const indexer = new VeribleStaticIndexer();
  const phaseObservations = [];
  try {
    const result = await indexer.indexFiles([{
      path: filePath,
      language: "systemverilog",
      origin: "scan",
    }], {
      root: tempRoot,
      explicitVeribleDirectory: executableDirectory,
      timeoutMs: 10_000,
      nativeToolsAllowed: true,
      onPhase: (observation) => phaseObservations.push(observation),
    });
    assert.equal(result.unavailable, undefined);
    assert.equal(result.files.length, 1);
    const top = result.files[0].declarations.find((item) => item.name === "top");
    const child = result.files[0].declarations.find((item) => item.name === "child");
    assert.ok(top);
    assert.ok(child);
    assert.equal(child.nameSpan.start.line, 1);
    assert.equal(child.nameSpan.start.column, 7);
    assert.equal(top.instances[0].name, "u_child");
    assert.equal(top.instances[0].nameSpan.start.line, 4);
    assert.equal(
      source.slice(
        top.instances[0].nameSpan.start.offset,
        top.instances[0].nameSpan.end.offset,
      ),
      "u_child",
    );
    assert.deepEqual(
      phaseObservations.map((observation) => observation.phase),
      [
        "verible-command",
        "json-decode",
        "file-read",
        "cst-extract",
      ],
    );
    assert.ok(phaseObservations.every((observation) => (
      observation.succeeded
      && Number.isFinite(observation.durationMs)
      && observation.durationMs >= 0
    )));
    assert.equal(phaseObservations[0].fileCount, 1);
    assert.ok(phaseObservations[0].stdoutBytes > 0);
  } finally {
    indexer.dispose();
  }

  await writeFile(filePath, "module renamed_top; endmodule\n");
  const reindexed = await new VeribleStaticIndexer().indexFiles([{
    path: filePath,
    language: "systemverilog",
    origin: "scan",
  }], {
    root: tempRoot,
    explicitVeribleDirectory: executableDirectory,
    timeoutMs: 10_000,
    nativeToolsAllowed: true,
  });
  assert.deepEqual(
    reindexed.files[0].declarations.map((item) => item.name),
    ["renamed_top"],
  );
});

test("preserves caller file order across mixed VHDL and Verilog inputs", async () => {
  const firstPath = path.join(tempRoot, "order_first.sv");
  const secondPath = path.join(tempRoot, "order_second.vhd");
  const thirdPath = path.join(tempRoot, "order_third.v");
  await writeFile(firstPath, "module order_first; endmodule\n");
  await writeFile(secondPath, "entity order_second is end entity;\n");
  await writeFile(thirdPath, "module order_third; endmodule\n");
  const indexer = new VeribleStaticIndexer();
  try {
    const result = await indexer.indexFiles([
      {
        path: firstPath,
        language: "systemverilog",
        origin: "scan",
      },
      {
        path: secondPath,
        language: "vhdl",
        origin: "scan",
      },
      {
        path: thirdPath,
        language: "verilog",
        origin: "scan",
      },
    ], {
      root: tempRoot,
      explicitVeribleDirectory: executableDirectory,
      timeoutMs: 10_000,
      nativeToolsAllowed: true,
    });
    assert.deepEqual(
      result.files.map((file) => path.basename(file.filePath)),
      [
        "order_first.sv",
        "order_second.vhd",
        "order_third.v",
      ],
    );
  } finally {
    indexer.dispose();
  }
});

test("preserves order while indexing multiple native batches concurrently", async () => {
  const files = [];
  for (let index = 48; index >= 0; index -= 1) {
    const filePath = path.join(
      tempRoot,
      `batched_${String(index).padStart(2, "0")}.sv`,
    );
    await writeFile(
      filePath,
      `module batched_${String(index)}; endmodule\n`,
    );
    files.push({
      path: filePath,
      language: "systemverilog",
      origin: "scan",
    });
  }
  const phases = [];
  const indexer = new VeribleStaticIndexer();
  try {
    const result = await indexer.indexFiles(files, {
      root: tempRoot,
      explicitVeribleDirectory: executableDirectory,
      timeoutMs: 10_000,
      nativeToolsAllowed: true,
      onPhase: (observation) => phases.push(observation),
    });
    assert.deepEqual(
      result.files.map((file) => file.filePath),
      files.map((file) => file.path),
    );
    assert.equal(result.diagnostics.length, 0);
    const nativePhases = phases.filter(
      (observation) => observation.phase === "verible-command",
    );
    assert.equal(
      nativePhases.length,
      Math.ceil(files.length / VERIBLE_INDEX_BATCH_SIZE),
    );
    assert.equal(
      nativePhases.reduce((sum, observation) => sum + observation.fileCount, 0),
      files.length,
    );
    assert.ok(nativePhases.every((observation) =>
      observation.fileCount <= VERIBLE_INDEX_BATCH_SIZE));
    assert.deepEqual(
      nativePhases
        .map((observation) => observation.batchIndex)
        .sort((left, right) => left - right),
      Array.from(
        { length: nativePhases.length },
        (_, index) => index,
      ),
    );
    assert.equal(
      phases.filter((observation) => observation.phase === "cst-extract").length,
      49,
    );
  } finally {
    indexer.dispose();
  }
});

test("retains the real 64 MiB output-limit boundary", async () => {
  const marker = `limit_${randomUUID().replaceAll("-", "")}`;
  const files = [];
  for (let index = 0; index < 24; index += 1) {
    const filePath = path.join(
      tempRoot,
      `${marker}_${String(index).padStart(2, "0")}.v`,
    );
    await writeFile(filePath, largeProjectModule(
      `${marker}_${String(index)}`,
      330,
    ));
    files.push({
      path: filePath,
      language: "verilog",
      origin: "scan",
    });
  }

  const phases = [];
  const indexer = new VeribleStaticIndexer();
  try {
    const result = await indexer.indexFiles(files, {
      root: tempRoot,
      explicitVeribleDirectory: executableDirectory,
      timeoutMs: 10_000,
      nativeToolsAllowed: true,
      onPhase: (observation) => phases.push(observation),
    });
    const nativePhases = phases.filter(
      (observation) => observation.phase === "verible-command",
    );
    assert.equal(result.truncated, true);
    assert.equal(result.files.length, 0);
    assert.ok(result.diagnostics.some((item) => item.code === "limit"));
    assert.equal(nativePhases.length, 1);
    assert.equal(nativePhases[0].fileCount, 24);
    assert.equal(nativePhases[0].succeeded, false);
    assert.deepEqual(liveSyntaxProcessIds(marker), []);
  } finally {
    indexer.dispose();
  }
});

test("joins every worker after a real mid-index cancellation", async () => {
  const marker = `cancel_${randomUUID().replaceAll("-", "")}`;
  const files = [];
  for (let index = 0; index < 72; index += 1) {
    const filePath = path.join(
      tempRoot,
      `${marker}_${String(index).padStart(2, "0")}.v`,
    );
    await writeFile(filePath, largeProjectModule(
      `${marker}_${String(index)}`,
    ));
    files.push({
      path: filePath,
      language: "verilog",
      origin: "scan",
    });
  }
  const finalPath = path.join(tempRoot, `${marker}_final.v`);
  await writeFile(finalPath, `module ${marker}_final; endmodule\n`);
  files.push({
    path: finalPath,
    language: "verilog",
    origin: "scan",
  });

  const controller = new AbortController();
  const phases = [];
  let abortTriggered = false;
  let settled = false;
  let callbacksAfterRejection = 0;
  const indexer = new VeribleStaticIndexer();
  try {
    await assert.rejects(
      indexer.indexFiles(files, {
        root: tempRoot,
        explicitVeribleDirectory: executableDirectory,
        timeoutMs: 10_000,
        nativeToolsAllowed: true,
        signal: controller.signal,
        onPhase: (observation) => {
          if (settled) callbacksAfterRejection += 1;
          phases.push(observation);
          if (
            !abortTriggered
            && observation.phase === "file-read"
            && observation.batchIndex === 1
          ) {
            abortTriggered = true;
            controller.abort();
          }
        },
      }),
      /cancel/i,
    );
    settled = true;
    assert.equal(abortTriggered, true);
    const nativePhases = phases.filter(
      (observation) => observation.phase === "verible-command",
    );
    assert.deepEqual(
      nativePhases
        .map((observation) => observation.batchIndex)
        .sort((left, right) => left - right),
      [0, 1, 2],
    );
    assert.deepEqual(
      nativePhases.map((observation) => observation.fileCount),
      [24, 24, 24],
    );
    assert.deepEqual(liveSyntaxProcessIds(marker), []);
    const phaseCountAtReturn = phases.length;
    await wait(200);
    assert.equal(phases.length, phaseCountAtReturn);
    assert.equal(callbacksAfterRejection, 0);
    assert.deepEqual(liveSyntaxProcessIds(marker), []);
  } finally {
    indexer.dispose();
  }
});

test("rejects when abort arrives at the final Verilog CST observation", async () => {
  const filePath = path.join(tempRoot, "last_cst_cancel.sv");
  await writeFile(filePath, "module last_cst_cancel; endmodule\n");
  const controller = new AbortController();
  const indexer = new VeribleStaticIndexer();
  try {
    await assert.rejects(
      indexer.indexFiles([{
        path: filePath,
        language: "systemverilog",
        origin: "scan",
      }], {
        root: tempRoot,
        explicitVeribleDirectory: executableDirectory,
        timeoutMs: 10_000,
        nativeToolsAllowed: true,
        signal: controller.signal,
        onPhase: (observation) => {
          if (observation.phase === "cst-extract" && observation.succeeded) {
            controller.abort("cancel after final CST observation");
          }
        },
      }),
      /cancel/i,
    );
  } finally {
    indexer.dispose();
  }
});

test("rejects when abort arrives at the final VHDL parse observation", async () => {
  const filePath = path.join(tempRoot, "last_vhdl_cancel.vhd");
  await writeFile(filePath, "entity last_vhdl_cancel is end entity;\n");
  const controller = new AbortController();
  const indexer = new VeribleStaticIndexer();
  try {
    await assert.rejects(
      indexer.indexFiles([{
        path: filePath,
        language: "vhdl",
        origin: "scan",
      }], {
        root: tempRoot,
        explicitVeribleDirectory: executableDirectory,
        timeoutMs: 10_000,
        nativeToolsAllowed: true,
        signal: controller.signal,
        onPhase: (observation) => {
          if (observation.phase === "vhdl-parse" && observation.succeeded) {
            controller.abort("cancel after final VHDL observation");
          }
        },
      }),
      /cancel/i,
    );
  } finally {
    indexer.dispose();
  }
});

test("preserves successful observation callback error identity", async () => {
  const verilogPath = path.join(tempRoot, "observer_error_verilog.sv");
  const vhdlPath = path.join(tempRoot, "observer_error_vhdl.vhd");
  await writeFile(verilogPath, "module observer_error_verilog; endmodule\n");
  await writeFile(vhdlPath, "entity observer_error_vhdl is end entity;\n");
  const errors = [
    new Error("observer failed on successful JSON observation"),
    new Error("observer failed on successful VHDL observation"),
  ];
  const indexer = new VeribleStaticIndexer();
  try {
    await assert.rejects(
      indexer.indexFiles([{
        path: verilogPath,
        language: "systemverilog",
        origin: "scan",
      }], {
        root: tempRoot,
        explicitVeribleDirectory: executableDirectory,
        timeoutMs: 10_000,
        nativeToolsAllowed: true,
        onPhase: (observation) => {
          if (observation.phase === "json-decode" && observation.succeeded) {
            throw errors[0];
          }
        },
      }),
      (error) => error === errors[0],
    );
    await assert.rejects(
      indexer.indexFiles([{
        path: vhdlPath,
        language: "vhdl",
        origin: "scan",
      }], {
        root: tempRoot,
        explicitVeribleDirectory: executableDirectory,
        timeoutMs: 10_000,
        nativeToolsAllowed: true,
        onPhase: (observation) => {
          if (observation.phase === "vhdl-parse" && observation.succeeded) {
            throw errors[1];
          }
        },
      }),
      (error) => error === errors[1],
    );
  } finally {
    indexer.dispose();
  }
});

test("preserves failed observation callback error identity", async () => {
  const firstPath = path.join(tempRoot, "observer_read_first.sv");
  const missingPath = path.join(tempRoot, "observer_read_missing.sv");
  await writeFile(firstPath, "module observer_read_first; endmodule\n");
  await writeFile(missingPath, "module observer_read_missing; endmodule\n");
  const observerError = new Error("observer failed on failed read observation");
  let fileRemoved = false;
  const indexer = new VeribleStaticIndexer();
  try {
    await assert.rejects(
      indexer.indexFiles([
        {
          path: firstPath,
          language: "systemverilog",
          origin: "scan",
        },
        {
          path: missingPath,
          language: "systemverilog",
          origin: "scan",
        },
      ], {
        root: tempRoot,
        explicitVeribleDirectory: executableDirectory,
        timeoutMs: 10_000,
        nativeToolsAllowed: true,
        onPhase: (observation) => {
          if (
            !fileRemoved
            && observation.phase === "verible-command"
            && observation.succeeded
          ) {
            fileRemoved = true;
            unlinkSync(missingPath);
          }
          if (
            observation.phase === "file-read"
            && !observation.succeeded
            && observation.filePath === missingPath
          ) {
            throw observerError;
          }
        },
      }),
      (error) => error === observerError,
    );
  } finally {
    indexer.dispose();
  }
});

test("joins every worker and preserves the first batch failure", async () => {
  const marker = `failure_${randomUUID().replaceAll("-", "")}`;
  const files = [];
  for (let index = 0; index < 32; index += 1) {
    files.push({
      path: path.join(
        tempRoot,
        `${marker}_${"x".repeat(70_000)}_${String(index)}.sv`,
      ),
      language: "systemverilog",
      origin: "scan",
    });
  }
  const finalPath = path.join(tempRoot, `${marker}_final.sv`);
  await writeFile(finalPath, `module ${marker}_final; endmodule\n`);
  files.push({
    path: finalPath,
    language: "systemverilog",
    origin: "scan",
  });

  const phases = [];
  let settled = false;
  let callbacksAfterRejection = 0;
  let firstError;
  const indexer = new VeribleStaticIndexer();
  try {
    try {
      await indexer.indexFiles(files, {
        root: tempRoot,
        explicitVeribleDirectory: executableDirectory,
        timeoutMs: 10_000,
        nativeToolsAllowed: true,
        onPhase: (observation) => {
          if (settled) callbacksAfterRejection += 1;
          phases.push(observation);
        },
      });
      assert.fail("Expected the first native batch to fail.");
    } catch (error) {
      firstError = error;
    }
    settled = true;
    assert.equal(firstError?.code, "spawn");
    assert.match(firstError.message, /Unable to run tool|Unable to start tool/);
    assert.deepEqual(liveSyntaxProcessIds(marker), []);
    const phaseCountAtReturn = phases.length;
    await wait(200);
    assert.equal(phases.length, phaseCountAtReturn);
    assert.equal(callbacksAfterRejection, 0);
    assert.deepEqual(liveSyntaxProcessIds(marker), []);
  } finally {
    indexer.dispose();
  }
});

test("honors cancellation before starting a native index", async () => {
  const filePath = path.join(tempRoot, "cancelled.sv");
  await writeFile(filePath, "module cancelled; endmodule\n");
  const controller = new AbortController();
  controller.abort();
  const indexer = new VeribleStaticIndexer();
  try {
    await assert.rejects(
      indexer.indexFiles([{
        path: filePath,
        language: "systemverilog",
        origin: "scan",
      }], {
        root: tempRoot,
        explicitVeribleDirectory: executableDirectory,
        timeoutMs: 10_000,
        nativeToolsAllowed: true,
        signal: controller.signal,
      }),
      /cancelled/,
    );
  } finally {
    indexer.dispose();
  }
});

test("reports a missing syntax tool without failing the VHDL index", async () => {
  const filePath = path.join(tempRoot, "only.vhd");
  await writeFile(filePath, "entity only is end entity;\n");
  const indexer = new VeribleStaticIndexer();
  try {
    const result = await indexer.indexFiles([{
      path: filePath,
      language: "vhdl",
      origin: "scan",
    }], {
      root: tempRoot,
      explicitVeribleDirectory: path.join(tempRoot, "missing"),
      timeoutMs: 10_000,
      nativeToolsAllowed: false,
    });
    assert.equal(result.files[0].declarations[0].name, "only");
    assert.equal(result.unavailable, undefined);
  } finally {
    indexer.dispose();
  }
  const svPath = path.join(tempRoot, "only.sv");
  await writeFile(svPath, "module only; endmodule\n");
  const missingIndexer = new VeribleStaticIndexer();
  try {
    const result = await missingIndexer.indexFiles([{
      path: svPath,
      language: "systemverilog",
      origin: "scan",
    }], {
      root: tempRoot,
      explicitVeribleDirectory: path.join(tempRoot, "missing"),
      timeoutMs: 10_000,
      nativeToolsAllowed: false,
    });
    assert.equal(result.unavailable, true);
    assert.ok(result.diagnostics.some((item) => item.code === "missing-tool"));
    assert.match(await readFile(svPath, "utf8"), /module only/);
  } finally {
    missingIndexer.dispose();
  }

  const mixedIndexer = new VeribleStaticIndexer();
  try {
    const result = await mixedIndexer.indexFiles([
      {
        path: svPath,
        language: "systemverilog",
        origin: "scan",
      },
      {
        path: filePath,
        language: "vhdl",
        origin: "vhdl-library",
        libraryNames: ["defaultlib"],
      },
    ], {
      root: tempRoot,
      explicitVeribleDirectory: path.join(tempRoot, "missing"),
      timeoutMs: 10_000,
      nativeToolsAllowed: true,
    });
    assert.equal(result.unavailable, true);
    assert.ok(result.diagnostics.some((item) => item.code === "missing-tool"));
    assert.equal(result.files.length, 1);
    assert.equal(result.files[0].language, "vhdl");
    assert.equal(result.files[0].declarations[0].name, "only");
  } finally {
    mixedIndexer.dispose();
  }

  const restrictedIndexer = new VeribleStaticIndexer();
  try {
    const result = await restrictedIndexer.indexFiles([
      {
        path: svPath,
        language: "systemverilog",
        origin: "scan",
      },
      {
        path: filePath,
        language: "vhdl",
        origin: "vhdl-library",
        libraryNames: ["defaultlib"],
      },
    ], {
      root: tempRoot,
      explicitVeribleDirectory: executableDirectory,
      timeoutMs: 10_000,
      nativeToolsAllowed: false,
    });
    assert.equal(result.unavailable, true);
    assert.equal(result.files.length, 1);
    assert.equal(result.files[0].language, "vhdl");
    assert.equal(result.files[0].declarations[0].name, "only");
  } finally {
    restrictedIndexer.dispose();
  }
});
