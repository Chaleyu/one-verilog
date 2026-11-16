import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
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
import { fileURLToPath } from "node:url";
import {
  createInstalledVsixHost,
  findVsCodeExecutable,
  parseVsixOption,
} from "./vscode-host-vsix.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const packageManifest = JSON.parse(
  readFileSync(join(root, "package.json"), "utf8"),
);
const vsixPath = parseVsixOption(process.argv.slice(2), "HDL_VIVADO_PROJECT_VSIX");
const defaultVeribleDirectory = process.platform === "win32"
  ? join(
    root,
    ".research",
    "tools",
    "verible",
    "verible-v0.0-4298-g085eef05-win64",
  )
  : process.platform === "darwin"
    ? join(root, ".research", "tools", "verible-macos", "bin")
    : join(
      root,
      ".research",
      "tools",
      "verible-linux",
      "verible-v0.0-4298-g085eef05",
      "bin",
    );
const veribleDirectory = process.env.HDL_VIVADO_VERIBLE_DIR
  ?? defaultVeribleDirectory;
const veribleSyntax = join(
  veribleDirectory,
  process.platform === "win32" ? "verible-verilog-syntax.exe" : "verible-verilog-syntax",
);
assert.ok(existsSync(veribleSyntax), `Real Verible syntax executable not found: ${veribleSyntax}`);
const codeExecutable = findVsCodeExecutable();
const temporary = mkdtempSync(join(tmpdir(), "one-verilog-vivado-project-"));
const workspaceRoot = join(temporary, "workspace");
const otherRoot = join(workspaceRoot, "other");
const projectRoot = join(temporary, "external-vivado");
const userData = join(temporary, "user-data");
const extensions = join(temporary, "extensions");
const output = join(temporary, "result.json");
const workspaceFile = join(workspaceRoot, "vivado-host.code-workspace");
let vsixHost;
try {
  mkdirSync(otherRoot, { recursive: true });
  mkdirSync(join(projectRoot, "rtl", "include"), { recursive: true });
  mkdirSync(join(projectRoot, "tb"), { recursive: true });
  writeFileSync(join(projectRoot, "rtl", "top.sv"), [
    "module top;",
    "  child u_child();",
    "endmodule",
    "",
  ].join("\n"));
  writeFileSync(join(projectRoot, "rtl", "child.v"), "module child; endmodule\n");
  writeFileSync(join(projectRoot, "tb", "tb.vhd"), [
    "entity tb is end entity;",
    "architecture rtl of tb is begin end architecture;",
    "",
  ].join("\n"));
  writeFileSync(join(projectRoot, "demo.xpr"), [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<Project Version="7">',
    '  <Configuration><Option Name="Part" Val="xc7a35tcpg236-1"/></Configuration>',
    '  <FileSets>',
    '    <FileSet Name="sources_1" Type="DesignSrcs">',
    '      <Config>',
    '        <Option Name="TopModule" Val="top"/>',
    '        <Option Name="IncludePath" Val="$PPRDIR/rtl/include"/>',
    '        <Option Name="VerilogDefines" Val="WIDTH=8 DEBUG"/>',
    '      </Config>',
    '      <File Path="$PPRDIR/rtl/top.sv"/>',
    '      <File Path="$PPRDIR/rtl/child.v"/>',
    '    </FileSet>',
    '    <FileSet Name="sim_1" Type="SimulationSrcs">',
    '      <File Path="$PPRDIR/tb/tb.vhd"/>',
    '    </FileSet>',
    '  </FileSets>',
    '</Project>',
    "",
  ].join("\n"));
  writeFileSync(workspaceFile, JSON.stringify({
    folders: [{ path: "other", name: "other" }],
    settings: {
      "hdlToolkit.verible.path": veribleDirectory,
    },
  }, null, 2));

  if (!vsixPath) {
    mkdirSync(userData, { recursive: true });
    mkdirSync(extensions, { recursive: true });
  }
  vsixHost = vsixPath
    ? createInstalledVsixHost({ vsixPath, manifest: packageManifest })
    : undefined;
  const extensionRoot = vsixHost?.extensionRoot ?? root;
  const launchArguments = vsixHost
    ? vsixHost.launchArguments({
      extensionTestsPath: join(root, "test", "vivado-project-host", "index.cjs"),
      workspace: workspaceFile,
      extraArguments: ["--disable-workspace-trust"],
    })
    : [
      `--extensionDevelopmentPath=${root}`,
      `--extensionTestsPath=${join(root, "test", "vivado-project-host", "index.cjs")}`,
      `--user-data-dir=${userData}`,
      `--extensions-dir=${extensions}`,
      "--disable-extensions",
      "--disable-gpu",
      "--disable-workspace-trust",
      "--skip-welcome",
      "--skip-release-notes",
      "--new-window",
      "--wait",
      workspaceFile,
    ];
  const result = spawnSync(codeExecutable, launchArguments, {
    cwd: temporary,
    encoding: "utf8",
    env: {
      ...process.env,
      HDL_VIVADO_PROJECT_EXTENSION_ROOT: extensionRoot,
      HDL_VIVADO_PROJECT_WORKSPACE: workspaceRoot,
      HDL_VIVADO_PROJECT_SOURCE: projectRoot,
      HDL_VIVADO_PROJECT_OUTPUT: output,
      HDL_VIVADO_PROJECT_VERIBLE_DIR: veribleDirectory,
    },
    timeout: 180_000,
  });
  const report = existsSync(output)
    ? JSON.parse(readFileSync(output, "utf8"))
    : { passed: false, error: "Vivado project host did not write a result." };
  assert.equal(
    result.status,
    0,
    `${JSON.stringify(report, null, 2)}\n${result.stdout ?? ""}\n${result.stderr ?? ""}`,
  );
  assert.equal(report.passed, true, report.error);
  const extensionSource = vsixHost
    ? {
      kind: "installed-vsix",
      extensionRoot,
      version: vsixHost.version,
      sourceVsixPath: vsixHost.sourceVsixPath,
      sha256: vsixHost.sha256,
    }
    : { kind: "repository-development", extensionRoot };
  mkdirSync(join(root, ".research"), { recursive: true });
  writeFileSync(
    join(root, ".research", "m5-vivado-project-host-result.json"),
    `${JSON.stringify({ ...report, extensionSource }, null, 2)}\n`,
  );
  console.log(
    `Vivado project host passed in VS Code ${report.vscodeVersion}: ${report.checks.join(", ")}.`,
  );
} finally {
  vsixHost?.cleanup();
  rmSync(temporary, { recursive: true, force: true });
}
