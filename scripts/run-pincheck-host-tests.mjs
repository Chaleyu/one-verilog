import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  createInstalledVsixHost,
  findVsCodeExecutable,
  parseVsixOption,
} from "./vscode-host-vsix.mjs";

const excelJsModule = await import("exceljs");
const ExcelJS = excelJsModule.default ?? excelJsModule;

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const codeExecutable = findVsCodeExecutable();
const vsixPath = parseVsixOption(process.argv.slice(2), "HDL_PINCHECK_VSIX");
const packageManifest = JSON.parse(
  readFileSync(join(root, "package.json"), "utf8"),
);
const tempRoot = mkdtempSync(join(tmpdir(), "one-verilog-pincheck-host-"));
const workspace = join(tempRoot, "workspace");
const outputParent = join(tempRoot, "evidence");
const configPath = join(workspace, "pincheck.json");
const xlsxConfigPath = join(workspace, "pincheck-xlsx.json");
const xlsxCancelConfigPath = join(workspace, "pincheck-xlsx-cancel.json");
const pinsPath = join(workspace, "pins.csv");
const xlsxPinsPath = join(workspace, "pins.xlsx");
const xlsxCancelPinsPath = join(workspace, "pins-cancel.xlsx");
const sourcePath = join(workspace, "top.v");
const output = join(tempRoot, "result.json");
const userData = join(tempRoot, "user-data");
const extensions = join(tempRoot, "extensions");
const workspaceFile = join(tempRoot, "pincheck.code-workspace");
let extensionRoot = root;
let vsixHost;

function writeRestrictedUserSettings(userDataDirectory) {
  mkdirSync(join(userDataDirectory, "User"), { recursive: true });
  writeFileSync(
    join(userDataDirectory, "User", "settings.json"),
    JSON.stringify({
      "security.workspace.trust.enabled": true,
      "security.workspace.trust.startupPrompt": "never",
      "security.workspace.trust.banner": "never",
    }),
  );
}

mkdirSync(workspace, { recursive: true });
writeFileSync(pinsPath, [
  "port,package_pin,direction,kind,iostandard,bank,period_ns",
  "clk,W5,input,io,LVCMOS33,34,20",
  "led,U16,output,io,LVCMOS33,14,",
  "",
].join("\n"));
writeFileSync(sourcePath, [
  "module top(input clk, output led);",
  "  assign led = clk;",
  "endmodule",
  "",
].join("\n"));
writeFileSync(configPath, JSON.stringify({
  schema_version: 1,
  part: "xc7a35tcpg236-1",
  pins: "pins.csv",
  banks: { "34": 3.3, "14": 3.3 },
  vivado_version: "2026.1",
  implementation: {
    top: "top",
    sources: ["top.v"],
  },
}, null, 2));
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
await workbook.xlsx.writeFile(xlsxPinsPath);
writeFileSync(xlsxConfigPath, JSON.stringify({
  schema_version: 1,
  part: "xc7a35tcpg236-1",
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
  vivado_version: "2026.1",
  implementation: {
    top: "top",
    sources: ["top.v"],
  },
}, null, 2));
const cancelWorkbook = new ExcelJS.Workbook();
const cancelWorksheet = cancelWorkbook.addWorksheet("Pins");
cancelWorksheet.addRow([
  "Signal",
  "Ball",
  "Direction",
  "Standard",
  "Bank",
]);
for (let index = 1; index <= 8_000; index += 1) {
  cancelWorksheet.addRow([
    `pin_${String(index)}`,
    `A${String(index)}`,
    "input",
    "LVCMOS33",
    34,
  ]);
}
await cancelWorkbook.xlsx.writeFile(xlsxCancelPinsPath);
writeFileSync(xlsxCancelConfigPath, JSON.stringify({
  schema_version: 1,
  part: "xc7a35tcpg236-1",
  pins: "pins-cancel.xlsx",
  sheet: "Pins",
  columns: {
    port: "Signal",
    package_pin: "Ball",
    direction: "Direction",
    iostandard: "Standard",
    bank: "Bank",
  },
  banks: { "34": 3.3 },
  vivado_version: "2026.1",
  implementation: {
    top: "top",
    sources: ["top.v"],
  },
}, null, 2));
writeFileSync(workspaceFile, JSON.stringify({
  folders: [{ path: "workspace", name: "pincheck-workspace" }],
  settings: {
    "hdlToolkit.languageServices.enabled": false,
    "hdlToolkit.pinCheck.vivadoPath": "",
  },
}, null, 2));

try {
  if (vsixPath) {
    vsixHost = createInstalledVsixHost({
      vsixPath,
      manifest: packageManifest,
      expectedSha256: process.env.HDL_PINCHECK_VSIX_SHA256,
      codeExecutable,
      temporaryPrefix: "one-verilog-pincheck-vsix-",
    });
    extensionRoot = vsixHost.extensionRoot;
    writeRestrictedUserSettings(vsixHost.userDataDir);
  } else {
    mkdirSync(userData, { recursive: true });
    mkdirSync(extensions, { recursive: true });
    writeRestrictedUserSettings(userData);
  }
  const launchArguments = vsixHost
    ? vsixHost.launchArguments({
      extensionTestsPath: join(root, "test", "pincheck-host", "index.cjs"),
      workspace: workspaceFile,
    })
    : [
      `--extensionDevelopmentPath=${root}`,
      `--extensionTestsPath=${join(root, "test", "pincheck-host", "index.cjs")}`,
      `--user-data-dir=${userData}`,
      `--extensions-dir=${extensions}`,
      "--disable-extensions",
      "--disable-gpu",
      "--skip-welcome",
      "--skip-release-notes",
      "--new-window",
      "--wait",
      workspaceFile,
    ];
  assert.equal(
    launchArguments.includes("--disable-workspace-trust"),
    false,
    "Restricted pin-check host must start with workspace trust enabled",
  );
  const execution = spawnSync(codeExecutable, launchArguments, {
    cwd: workspace,
    encoding: "utf8",
    env: {
      ...process.env,
      HDL_PINCHECK_EXTENSION_ROOT: extensionRoot,
      HDL_PINCHECK_CONFIG: configPath,
      HDL_PINCHECK_XLSX_CONFIG: xlsxConfigPath,
      HDL_PINCHECK_XLSX_CANCEL_CONFIG: xlsxCancelConfigPath,
      HDL_PINCHECK_OUTPUT_PARENT: outputParent,
      HDL_PINCHECK_HOST_RESULT: output,
      ...(vsixHost
        ? { HDL_PINCHECK_EXPECTED_EXTENSION_ROOT: extensionRoot }
        : {}),
    },
    timeout: 180_000,
    windowsHide: true,
  });
  if (execution.error) throw execution.error;
  const report = existsSync(output)
    ? JSON.parse(readFileSync(output, "utf8"))
    : { passed: false, error: "Pin-check host produced no result." };
  assert.equal(
    execution.status,
    0,
    `${JSON.stringify(report)}\n${execution.stdout}\n${execution.stderr}`,
  );
  assert.equal(report.passed, true, report.error);
  const recorded = {
    ...report,
    extensionSource: vsixHost
      ? {
        kind: "installed-vsix",
        extensionRoot,
        version: vsixHost.version,
        sha256: vsixHost.sha256,
      }
      : {
        kind: "repository-development",
        extensionRoot,
      },
  };
  mkdirSync(join(root, ".research"), { recursive: true });
  writeFileSync(
    join(root, ".research", "pincheck-host-result.json"),
    `${JSON.stringify(recorded, null, 2)}\n`,
  );
  console.log(JSON.stringify(recorded, null, 2));
} finally {
  vsixHost?.cleanup();
  if (process.env.HDL_PINCHECK_KEEP_OUTPUT) {
    console.log(`Pin-check host workspace: ${tempRoot}`);
  } else {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}
