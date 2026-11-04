import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
  truncateSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
);
const distRoot = process.env.PINCHECK_TEST_DIST
  ? path.resolve(process.env.PINCHECK_TEST_DIST)
  : path.join(repositoryRoot, "dist");
const xlsx = await import(
  pathToFileURL(path.join(distRoot, "pincheck", "xlsx", "index.js")).href
);
const core = await import(
  pathToFileURL(path.join(distRoot, "pincheck", "index.js")).href
);
const zipBudget = await import(
  pathToFileURL(path.join(distRoot, "pincheck", "xlsx", "zip-budget.js")).href
);
const excelJsSpecifier = "exceljs";
let excelJs;
try {
  excelJs = await import(excelJsSpecifier);
} catch {
  excelJs = undefined;
}
const excelJsRequire = createRequire(
  path.join(repositoryRoot, "node_modules", "exceljs", "package.json"),
);
const excelJsInternalRequire = createRequire(
  excelJsRequire.resolve("exceljs/lib/xlsx/xlsx.js"),
);
const JSZip = excelJsInternalRequire("jszip");

function sandbox(t) {
  const directory = mkdtempSync(path.join(tmpdir(), "pincheck-xlsx-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function excelRuntime() {
  return excelJs.default ?? excelJs;
}

async function writeWorkbook(filePath, rows, sheetName = "Pins") {
  const ExcelJS = excelRuntime();
  const workbook = new ExcelJS.Workbook();
  const worksheet = workbook.addWorksheet(sheetName);
  for (const row of rows) worksheet.addRow(row);
  await workbook.xlsx.writeFile(filePath);
  return { workbook, worksheet };
}

function errorCode(code) {
  return (error) => error?.code === code;
}

function sha256Bytes(value) {
  return createHash("sha256").update(value).digest("hex");
}

test("XLSX initial read and freshness reject files that exceed the byte budget", async (t) => {
  const directory = sandbox(t);
  const filePath = path.join(directory, "growing.xlsx");
  await writeWorkbook(filePath, [
    ["port", "package_pin", "direction"],
    ["led", "U16", "output"],
  ]);
  const limit = 64 * 1024;
  const adapter = await xlsx.loadPinCheckXlsxAdapter(filePath, { maxFileBytes: limit });
  assert.equal(adapter.load(filePath, {})[0].port, "led");
  truncateSync(filePath, limit + 1);
  assert.throws(() => adapter.load(filePath, {}), errorCode("XLSX_STALE_INPUT"));
  await assert.rejects(xlsx.loadPinCheckXlsxAdapter(filePath, { maxFileBytes: limit }), errorCode("XLSX_FILE_TOO_LARGE"));
});

test("loader rejects invalid extension, limits, and pre-aborted requests", async (t) => {
  const directory = sandbox(t);
  const textPath = path.join(directory, "pins.csv");
  const xlsxPath = path.join(directory, "pins.xlsx");
  writeFileSync(textPath, "port,package_pin,direction\nled,U16,output\n");
  writeFileSync(xlsxPath, "placeholder");
  await assert.rejects(
    xlsx.loadPinCheckXlsxAdapter(textPath),
    errorCode("XLSX_EXTENSION_REQUIRED"),
  );
  await assert.rejects(
    xlsx.loadPinCheckXlsxAdapter(xlsxPath, { maxFileBytes: 1 }),
    errorCode("XLSX_FILE_TOO_LARGE"),
  );
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    xlsx.loadPinCheckXlsxAdapter(xlsxPath, {
      signal: controller.signal,
    }),
    errorCode("XLSX_CANCELLED"),
  );
});

test("installed XLSX entry loads without node_modules", (t) => {
  const directory = sandbox(t);
  const installedRoot = path.join(directory, "pincheck");
  cpSync(path.join(distRoot, "pincheck"), installedRoot, {
    recursive: true,
  });
  const entry = path.join(installedRoot, "xlsx", "index.js");
  const activation = spawnSync(process.execPath, [
    "-e",
    [
      "const loaded = require(process.argv[1]);",
      "if (typeof loaded.loadPinCheckXlsxAdapter !== 'function') {",
      "  process.exit(2);",
      "}",
    ].join("\n"),
    entry,
  ], {
    cwd: directory,
    encoding: "utf8",
    env: {
      ...process.env,
      NODE_PATH: "",
    },
  });
  assert.equal(
    activation.status,
    0,
    `Installed XLSX entry failed without node_modules:\n${activation.stderr}`,
  );
});

test("worker wall-clock deadline terminates stalled loading", async (t) => {
  const directory = sandbox(t);
  const filePath = path.join(directory, "timeout.xlsx");
  await writeWorkbook(filePath, [
    ["port", "package_pin", "direction"],
    ["led", "U16", "output"],
  ]);
  await assert.rejects(
    xlsx.loadPinCheckXlsxAdapter(filePath, {
      sheet: "Pins",
      maxWorkerTimeMs: 1,
    }),
    errorCode("XLSX_WORKER_TIMEOUT"),
  );
});

test("sync operations accept a preloaded XLSX adapter", async (t) => {
  const directory = sandbox(t);
  const xlsxPath = path.join(directory, "pins.xlsx");
  writeFileSync(xlsxPath, "placeholder");
  const columns = {
    port: "Signal",
    package_pin: "Ball",
    direction: "Direction",
  };
  const configPath = path.join(directory, "pincheck.json");
  writeFileSync(configPath, JSON.stringify({
    schema_version: 1,
    part: "xc7a35tcpg236-1",
    pins: "pins.xlsx",
    sheet: "Pins",
    columns,
  }));
  let request;
  const result = core.checkPinCheck(configPath, {
    xlsx: {
      load(filePath, requestedColumns, sheet) {
        request = { filePath, requestedColumns, sheet };
        return [{
          port: "led",
          packagePin: "U16",
          direction: "output",
          kind: "io",
          iostandard: "LVCMOS33",
          interface: "",
          role: "",
          pair: "",
          polarity: "",
          lane: "",
          bank: "35",
          periodNs: "",
          sourceLine: 2,
          raw: {},
        }];
      },
    },
  });
  assert.equal(result.pins[0].port, "led");
  assert.deepEqual(request, {
    filePath: xlsxPath,
    requestedColumns: columns,
    sheet: "Pins",
  });
});

test("ExcelJS dependency is installed", () => {
  assert.ok(excelJs, "The pinned exceljs dependency must be installed.");
});

test("real ExcelJS workbook preserves sheet, mapping, and numeric cells", async (t) => {
  const directory = sandbox(t);
  const filePath = path.join(directory, "pins.xlsx");
  await writeWorkbook(filePath, [
    ["Signal", "Ball", "Direction", "Standard", "Bank"],
    ["clk", "W5", "input", "LVCMOS33", 34],
    ["led", "U16", "output", "LVCMOS33", 14],
  ]);
  const columns = {
    port: "Signal",
    package_pin: "Ball",
    direction: "Direction",
    iostandard: "Standard",
    bank: "Bank",
  };
  const adapter = await xlsx.loadPinCheckXlsxAdapter(filePath, {
    sheet: "Pins",
    columns,
  });
  const pins = adapter.load(filePath, {
    bank: "Bank",
    direction: "Direction",
    port: "Signal",
    package_pin: "Ball",
    iostandard: "Standard",
  }, "Pins");
  assert.equal(pins[0].port, "clk");
  assert.equal(pins[0].bank, "34");
  assert.equal(pins[1].port, "led");
  assert.throws(
    () => adapter.load(filePath, { ...columns, port: "Wrong" }, "Pins"),
    errorCode("XLSX_ADAPTER_REQUEST_MISMATCH"),
  );
  assert.throws(
    () => adapter.load(filePath, columns, "Other"),
    errorCode("XLSX_ADAPTER_REQUEST_MISMATCH"),
  );
});

test("default sheet follows workbook activeTab while explicit sheet stays exact", async (t) => {
  const directory = sandbox(t);
  const filePath = path.join(directory, "active-tab.xlsx");
  const ExcelJS = excelRuntime();
  const workbook = new ExcelJS.Workbook();
  const first = workbook.addWorksheet("First");
  const second = workbook.addWorksheet("Pins");
  first.addRows([
    ["port", "package_pin", "direction"],
    ["first_wire", "A1", "input"],
  ]);
  second.addRows([
    ["port", "package_pin", "direction"],
    ["active_wire", "B2", "output"],
  ]);
  workbook.views = [{ activeTab: 1 }];
  await workbook.xlsx.writeFile(filePath);

  const activeAdapter = await xlsx.loadPinCheckXlsxAdapter(filePath);
  assert.equal(
    activeAdapter.load(filePath, {})[0].port,
    "active_wire",
  );
  const explicitAdapter = await xlsx.loadPinCheckXlsxAdapter(filePath, {
    sheet: "First",
  });
  assert.equal(
    explicitAdapter.load(filePath, {}, "First")[0].port,
    "first_wire",
  );
});

test("invalid activeTab does not silently select the first sheet", async (t) => {
  const directory = sandbox(t);
  const ExcelJS = excelRuntime();
  const workbook = new ExcelJS.Workbook();
  workbook.addWorksheet("First").addRows([
    ["port", "package_pin", "direction"],
    ["first_wire", "A1", "input"],
  ]);
  workbook.addWorksheet("Second").addRows([
    ["port", "package_pin", "direction"],
    ["second_wire", "B2", "output"],
  ]);
  workbook.views = [{ activeTab: 2 }];
  const invalidPath = path.join(directory, "invalid-active-tab.xlsx");
  await workbook.xlsx.writeFile(invalidPath);
  await assert.rejects(
    xlsx.loadPinCheckXlsxAdapter(invalidPath),
    errorCode("XLSX_ACTIVE_SHEET_INVALID"),
  );

  workbook.views = [{ activeTab: -1 }];
  const negativePath = path.join(directory, "negative-active-tab.xlsx");
  await workbook.xlsx.writeFile(negativePath);
  const negativeAdapter = await xlsx.loadPinCheckXlsxAdapter(negativePath);
  assert.equal(
    negativeAdapter.load(negativePath, {})[0].port,
    "second_wire",
  );
});

test("real ExcelJS rejects empty and missing sheets", async (t) => {
  const directory = sandbox(t);
  const filePath = path.join(directory, "pins.xlsx");
  await writeWorkbook(filePath, [], "Empty");
  await assert.rejects(
    xlsx.loadPinCheckXlsxAdapter(filePath, { sheet: "Empty" }),
    errorCode("XLSX_EMPTY_SHEET"),
  );
  await assert.rejects(
    xlsx.loadPinCheckXlsxAdapter(filePath, { sheet: "Missing" }),
    errorCode("XLSX_SHEET_MISSING"),
  );
});

for (const variant of ["formula", "sharedFormula", "error"]) {
  test(`real ExcelJS rejects ${variant} cells`, async (t) => {
    const directory = sandbox(t);
    const filePath = path.join(directory, `${variant}.xlsx`);
    const { workbook, worksheet } = await writeWorkbook(filePath, [
      ["port", "package_pin", "direction"],
      ["led", "U16", "output"],
    ]);
    const cell = worksheet.getCell("A2");
    if (variant === "formula") {
      cell.value = { formula: "1+1", result: "led" };
    } else if (variant === "sharedFormula") {
      worksheet.getCell("D1").value = { formula: "1+1", result: 2 };
      worksheet.getCell("D2").value = { sharedFormula: "D1", result: 2 };
    } else {
      cell.value = { error: "#DIV/0!" };
    }
    await workbook.xlsx.writeFile(filePath);
    await assert.rejects(
      xlsx.loadPinCheckXlsxAdapter(filePath, { sheet: "Pins" }),
      errorCode(
        variant === "error" ? "XLSX_ERROR_CELL" : "XLSX_FORMULA_REJECTED",
      ),
    );
  });
}

test("ExcelJS enforces sheet row and column limits", async (t) => {
  const directory = sandbox(t);
  const filePath = path.join(directory, "limits.xlsx");
  await writeWorkbook(filePath, [
    ["port", "package_pin", "direction"],
    ["a", "A1", "input"],
    ["b", "A2", "output"],
  ]);
  await assert.rejects(
    xlsx.loadPinCheckXlsxAdapter(filePath, {
      sheet: "Pins",
      maxRows: 2,
    }),
    errorCode("XLSX_ROW_LIMIT"),
  );
  await assert.rejects(
    xlsx.loadPinCheckXlsxAdapter(filePath, {
      sheet: "Pins",
      maxColumns: 2,
    }),
    errorCode("XLSX_COLUMN_LIMIT"),
  );
});

test("worker parses one byte snapshot and returns its SHA-256", () => {
  const workerSource = readFileSync(
    path.join(repositoryRoot, "src", "pincheck", "xlsx", "exceljs-worker.ts"),
    "utf8",
  );
  assert.match(workerSource, /xlsx\.load\(bytes\)/u);
  assert.doesNotMatch(workerSource, /xlsx\.readFile/u);
  assert.match(workerSource, /await import\("exceljs"\)/u);
  assert.doesNotMatch(workerSource, /excelJsSpecifier/u);
  assert.match(workerSource, /createHash\("sha256"\)/u);
  assert.match(workerSource, /sourceSha256/u);
});

test("ZIP metadata budget rejects excessive entries and uncompressed bytes", async () => {
  const manyEntries = new JSZip();
  manyEntries.file("a", "a");
  manyEntries.file("b", "b");
  const manyBytes = await manyEntries.generateAsync({ type: "nodebuffer" });
  await assert.rejects(
    zipBudget.validateXlsxZipBudget(manyBytes, {
      maxEntries: 1,
      maxEntryUncompressedBytes: 64,
      maxTotalUncompressedBytes: 64,
    }),
    errorCode("XLSX_ENTRY_LIMIT"),
  );

  const largeEntry = new JSZip();
  largeEntry.file("xl/worksheets/sheet1.xml", "x".repeat(64));
  const largeBytes = await largeEntry.generateAsync({ type: "nodebuffer" });
  await assert.rejects(
    zipBudget.validateXlsxZipBudget(largeBytes, {
      maxEntries: 100,
      maxEntryUncompressedBytes: 32,
      maxTotalUncompressedBytes: 128,
    }),
    errorCode("XLSX_ENTRY_UNCOMPRESSED_LIMIT"),
  );

  const total = new JSZip();
  total.file("a", "x".repeat(20));
  total.file("b", "y".repeat(20));
  const totalBytes = await total.generateAsync({ type: "nodebuffer" });
  await assert.rejects(
    zipBudget.validateXlsxZipBudget(totalBytes, {
      maxEntries: 100,
      maxEntryUncompressedBytes: 32,
      maxTotalUncompressedBytes: 32,
    }),
    errorCode("XLSX_TOTAL_UNCOMPRESSED_LIMIT"),
  );
});

test("ZIP metadata budget rejects macros, external links, and invalid archives", async () => {
  for (const [entryName, code] of [
    ["xl/vbaProject.bin", "XLSX_MACRO_ENTRY"],
    ["xl/vbaProjectSignature.bin", "XLSX_MACRO_ENTRY"],
    ["xl/externalLinks/externalLink1.xml", "XLSX_EXTERNAL_LINK_ENTRY"],
  ]) {
    const archive = new JSZip();
    archive.file(entryName, "reserved-active-content");
    const bytes = await archive.generateAsync({ type: "nodebuffer" });
    await assert.rejects(
      zipBudget.validateXlsxZipBudget(bytes, {
        maxEntries: 100,
        maxEntryUncompressedBytes: 1024,
        maxTotalUncompressedBytes: 1024,
      }),
      errorCode(code),
    );
  }
  await assert.rejects(
    zipBudget.validateXlsxZipBudget(Buffer.from("not a ZIP archive"), {
      maxEntries: 100,
      maxEntryUncompressedBytes: 1024,
      maxTotalUncompressedBytes: 1024,
    }),
    errorCode("XLSX_INVALID_ARCHIVE"),
  );
});

test("dedicated worker bundler reuses shared package provenance helpers", () => {
  const bundler = readFileSync(
    path.join(repositoryRoot, "scripts", "bundle-pincheck-xlsx.mjs"),
    "utf8",
  );
  assert.match(bundler, /from "\.\/bundle-lsp\.mjs"/u);
  assert.match(bundler, /collectBundledPackages/u);
  assert.match(bundler, /createBundleProvenance/u);
  assert.match(bundler, /portableBundleInputs/u);
  assert.match(bundler, /validateExternalImports/u);
  assert.match(bundler, /pincheck-exceljs-read-only/u);
  assert.match(bundler, /exceljs-read-only\.cjs/u);
  assert.match(bundler, /exceljs-license-fallbacks\.json/u);
  assert.match(bundler, /sourceSha256/u);
  assert.match(bundler, /source file hash mismatch/u);
  assert.match(bundler, /src\/pincheck\/xlsx\/exceljs-worker\.ts/u);
  assert.match(bundler, /dist\/pincheck\/xlsx\/exceljs-worker\.js/u);
  assert.match(bundler, /THIRD_PARTY_LICENSES\.txt/u);
  assert.match(bundler, /bundle-provenance\.json/u);
});

test("license fallbacks bind complete audited source text and hashes", () => {
  const fallbackPath = path.join(
    repositoryRoot,
    "src",
    "pincheck",
    "xlsx",
    "exceljs-license-fallbacks.json",
  );
  const fallback = JSON.parse(readFileSync(fallbackPath, "utf8"));
  assert.equal(fallback.schemaVersion, 2);

  const saxes = fallback.packages["saxes@5.0.1"];
  const saxesBytes = readFileSync(
    path.join(repositoryRoot, saxes.sourceFile),
  );
  assert.equal(sha256Bytes(saxesBytes), saxes.sourceSha256);
  const saxesText = saxesBytes.toString("utf8");
  assert.match(saxesText, /`String\.fromCodePoint`/u);
  assert.match(saxesText, /Copyright Mathias Bynens/u);
  assert.equal(sha256Bytes(saxesText), saxes.licenseTextSha256);

  const isarray = fallback.packages["isarray@1.0.0"];
  const readmeBytes = readFileSync(
    path.join(repositoryRoot, isarray.sourceFile),
  );
  assert.equal(sha256Bytes(readmeBytes), isarray.sourceSha256);
  assert.equal(isarray.sourceTextKind, "excerpt");
  assert.equal(sha256Bytes(isarray.licenseText), isarray.licenseTextSha256);
  assert.match(isarray.licenseText, /<julian@juliangruber\.com>/u);
});

test("real ExcelJS preserves sparse indices and rejects stale bytes", async (t) => {
  const directory = sandbox(t);
  const filePath = path.join(directory, "sparse.xlsx");
  const { workbook, worksheet } = await writeWorkbook(filePath, [], "Sparse");
  worksheet.getRow(1).values = ["port", "package_pin", "direction"];
  worksheet.getRow(100).values = ["led", "U16", "output"];
  await workbook.xlsx.writeFile(filePath);

  const adapter = await xlsx.loadPinCheckXlsxAdapter(filePath, {
    sheet: "Sparse",
  });
  const pins = adapter.load(filePath, {}, "Sparse");
  assert.equal(pins.length, 1);
  assert.equal(pins[0].port, "led");
  assert.equal(pins[0].sourceLine, 100);

  const unchangedTime = Date.now() / 1000 + 30;
  utimesSync(filePath, unchangedTime, unchangedTime);
  assert.equal(adapter.load(filePath, {}, "Sparse")[0].sourceLine, 100);

  await writeWorkbook(filePath, [
    ["port", "package_pin", "direction"],
    ["changed", "U16", "output"],
  ], "Sparse");
  assert.throws(
    () => adapter.load(filePath, {}, "Sparse"),
    errorCode("XLSX_STALE_INPUT"),
  );
});
