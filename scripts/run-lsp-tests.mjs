import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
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
const embedded = process.argv.includes("--embedded");
const verible = process.env.HDL_INTEGRATION_VERIBLE_DIR
  ?? join(
    root,
    ".research/tools/verible/verible-v0.0-4298-g085eef05-win64",
  );
const executableSuffix = process.platform === "win32" ? ".exe" : "";
const codeExecutable = findVsCodeExecutable();
if (!embedded) for (const file of [
  join(verible, `verible-verilog-ls${executableSuffix}`),
]) {
  assert.ok(existsSync(file), `Real tool required: ${file}`);
}

const vsixPath = parseVsixOption(process.argv.slice(2), "HDL_LSP_VSIX");
const instances = process.argv.includes("--instances") || embedded;
if (embedded) assert.ok(vsixPath, "--embedded requires an installed VSIX");
if (instances && !embedded) {
  assert.ok(existsSync(process.env.HDL_SLANG_CLI ?? "") && process.env.HDL_LSP_SLANG_DIR,
    "Instance tests require HDL_SLANG_CLI and HDL_LSP_SLANG_DIR");
}
const restricted = process.argv.includes("--restricted");
const packageManifest = JSON.parse(
  readFileSync(join(root, "package.json"), "utf8"),
);
const tempRoot = mkdtempSync(join(tmpdir(), "hdl-lsp-host-"));
const workspace = join(tempRoot, "multi.code-workspace");
const output = join(tempRoot, "result.json");
const folders = ["sv-a", "sv-b"];
for (const folder of folders) {
  cpSync(
    join(root, "test/fixtures/lsp", "sv"),
    join(tempRoot, folder),
    {
      recursive: true,
      // Restricted B exercises directory discovery outside A's explicit SV filelist.
      filter: (source) => !(restricted && folder === "sv-b" && source.endsWith("verible.filelist")),
    },
  );
}
if (instances) {
  const dir = join(tempRoot, "sv-a");
  cpSync(join(root,"test/fixtures/slang/design.sv"),join(dir,"design.sv"));
  writeFileSync(join(dir,"tb_saved.sv"), "module tb_saved; top dut(); endmodule\n");
  writeFileSync(join(dir,"verible.filelist"), "child.sv\ntop.sv\ntb_saved.sv\n");
  cpSync(join(root,"test/fixtures/slang/classes.sv"),join(dir,"classes.sv"));
  writeFileSync(join(dir,"classes.fl"), "classes.sv\n");
  for (const name of ["first","second"]) {
    mkdirSync(join(dir,name));
    writeFileSync(join(dir,name,"choice.svh"), '`define ' + name.toUpperCase() + '\n');
  }
  writeFileSync(join(dir,"selected.sv"), [
    '`ifdef PICK',
    '`include "choice.svh"',
    '`endif',
    '`ifdef FIRST',
    'module chosen; wire from_first; endmodule',
    '`else',
    'module chosen; wire fallback; endmodule',
    '`endif',
    'module selected; chosen c(); endmodule',
  ].join("\n"));
  writeFileSync(join(dir,"design.fl"), "design.sv\n");
  cpSync(join(dir,"selected.sv"),join(tempRoot,"sv-b","selected.sv"));
  writeFileSync(join(dir,"select.xpr"), `<Project><FileSet Name="sources_1" Type="DesignSrcs">
    <Option Name="TopModule" Val="selected"/><Option Name="VerilogDefines" Val="PICK"/>
    <Option Name="IncludePath" Val="$PPRDIR/first;$PPRDIR/second"/>
    <File Path="$PPRDIR/selected.sv"/></FileSet></Project>`);
}
if (restricted) {
  writeFileSync(join(tempRoot, "sv-b", "mixed.vhd"), "entity mixed_vhdl is\nend entity;\n");
}
writeFileSync(workspace, JSON.stringify({
  folders: folders.map((name) => ({ path: name })),
  settings: {
    ...(embedded ? {} : {
      "hdlToolkit.verible.path": verible,
      "hdlToolkit.languageServices.enabled": true,
      "hdlToolkit.languageServices.backend": restricted || instances ? "slang" : "verible",
      ...(instances ? { "hdlToolkit.validation.slang.path": process.env.HDL_SLANG_CLI } : {}),
      "hdlToolkit.languageServices.slangServerPath": process.env.HDL_LSP_SLANG_DIR ?? join(tempRoot, "absent-server"),
    }),
    "files.enableTrash": false,
  },
}));

let vsixHost;
try {
  if (vsixPath) {
    vsixHost = createInstalledVsixHost({
      vsixPath,
      manifest: packageManifest,
      expectedSha256: process.env.HDL_LSP_VSIX_SHA256,
      codeExecutable,
      temporaryPrefix: "one-verilog-lsp-vsix-",
    });
  }
  const extensionRoot = vsixHost?.extensionRoot ?? root;
  const userData = vsixHost?.userDataDir ?? join(tempRoot, "user");
  const extensions = vsixHost?.extensionsDir ?? join(tempRoot, "extensions");
  if (restricted) {
    mkdirSync(join(userData, "User"), { recursive: true });
    writeFileSync(join(userData, "User", "settings.json"), JSON.stringify({
      "security.workspace.trust.enabled": true,
      "security.workspace.trust.startupPrompt": "never",
      "security.workspace.trust.banner": "never",
    }));
  }

  const extensionTestsPath = join(
    root,
    restricted ? "test/lsp/restricted.cjs" : instances ? "test/lsp/instances.cjs" : "test/lsp/index.cjs",
  );
  const launchArguments = vsixHost
    ? vsixHost.launchArguments({
      extensionTestsPath,
      workspace,
      extraArguments: restricted ? [] : ["--disable-workspace-trust"],
    })
    : [
      `--extensionDevelopmentPath=${extensionRoot}`,
      `--extensionTestsPath=${extensionTestsPath}`,
      `--user-data-dir=${userData}`,
      `--extensions-dir=${extensions}`,
      "--disable-extensions",
      "--disable-gpu",
      ...(restricted ? [] : ["--disable-workspace-trust"]),
      "--skip-welcome",
      "--skip-release-notes",
      "--new-window",
      "--wait",
      workspace,
    ];
  if (restricted) {
    assert.equal(
      launchArguments.includes("--disable-workspace-trust"),
      false,
      "Restricted LSP host must start with workspace trust enabled",
    );
  }

  const result = spawnSync(codeExecutable, launchArguments, {
    cwd: tempRoot,
    env: {
      ...process.env,
      HDL_LSP_ROOT: root,
      HDL_LSP_EMBEDDED: embedded ? "1" : "0",
      HDL_LSP_EXTENSION_ROOT: extensionRoot,
      HDL_LSP_WORKSPACE: tempRoot,
      HDL_LSP_OUTPUT: output,
      ...(vsixHost
        ? { HDL_LSP_EXPECTED_EXTENSION_ROOT: extensionRoot }
        : {}),
    },
    encoding: "utf8",
    timeout: 180_000,
  });
  const report = existsSync(output)
    ? JSON.parse(readFileSync(output, "utf8"))
    : {
      passed: false,
      error: result.error?.message ?? "No host result",
    };
  const runtimeVerified = result.status === 0 && report.passed === true;
  const extensionSource = vsixHost
    ? {
      kind: "installed-vsix",
      extensionRoot,
      version: vsixHost.version,
      sourceVsixPath: vsixHost.sourceVsixPath,
      pinnedVsixPath: vsixHost.pinnedVsixPath,
      sha256: vsixHost.sha256,
      extensionPathVerified: runtimeVerified,
      extensionUriVerified: runtimeVerified,
      nodeModulesAbsent: true,
    }
    : {
      kind: "repository-development",
      extensionRoot,
    };
  const evidence = restricted
    ? "m3-lsp-restricted-result.json"
    : embedded ? "slang-embedded-result.json" : instances ? "slang-instances-result.json" : vsixHost
        ? "m3-lsp-installed-result.json"
        : "m3-lsp-host-result.json";
  mkdirSync(join(root, ".research"), { recursive: true });
  writeFileSync(
    join(root, ".research", evidence),
    `${JSON.stringify({ ...report, extensionSource }, null, 2)}\n`,
  );
  assert.equal(
    result.status,
    0,
    `${JSON.stringify({ ...report, extensionSource })}\n${result.stderr?.slice(-4000)}`,
  );
  assert.equal(report.passed, true, report.error);
  console.log(
    `Real LSP host checks passed in VS Code ${report.vscodeVersion}: `
    + `${report.checks.join(", ")}`,
  );
} finally {
  vsixHost?.cleanup();
  if (process.env.HDL_LSP_KEEP_OUTPUT) {
    console.log(`LSP host evidence: ${tempRoot}`);
  } else {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}
