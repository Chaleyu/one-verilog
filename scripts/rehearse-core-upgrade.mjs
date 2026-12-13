// Reuse an isolated profile across two staged development builds, then revert.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { findVsCodeExecutable } from "./vscode-host-vsix.mjs";

assert.equal(process.argv.length, 4, "Supply previous and current staged extension directories");
const sources = process.argv.slice(2).map((p) => realpathSync(p));
const pkg = (dir) => JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
assert.notEqual(pkg(sources[0]).version, pkg(sources[1]).version);
const root = mkdtempSync(join(tmpdir(), "one-hdl-upgrade-"));
try {
  // Keep both extension roots outside the checkout and its development dependencies.
  const builds = sources.map((source, index) => {
    const dir = join(root, "build-" + index);
    mkdirSync(dir);
    for (const name of ["dist", "resources", "package.json", "package.nls.json", "package.nls.zh-cn.json",
      "syntaxes", "snippets", "language-configurations"]) {
      cpSync(join(source, name), join(dir, name), { recursive: true });
    }
    return dir;
  });
  const data = join(root, "data"),
    extensions = join(root, "extensions"),
    workspace = join(root, "workspace");
  for (const dir of [join(data, "User"), extensions, workspace]) mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(data, "User", "settings.json"),
    JSON.stringify({
      "extensions.autoUpdate": false,
      "extensions.autoCheckUpdates": false,
      "update.mode": "none",
      "telemetry.telemetryLevel": "off",
    }),
  );
  const source = "module upgrade; endmodule\n";
  writeFileSync(join(workspace, "upgrade.sv"), source);
  for (const [i, build] of [builds[0], builds[1], builds[0]].entries()) {
    const output = join(root, i + ".json");
    const child = spawnSync(
      findVsCodeExecutable(),
      [
        "--extensionDevelopmentPath=" + build,
        "--extensionTestsPath=" + resolve("test/host/core-upgrade.cjs"),
        "--user-data-dir=" + data,
        "--extensions-dir=" + extensions,
        "--disable-workspace-trust",
        "--disable-extensions",
        "--disable-gpu",
        "--skip-welcome",
        "--skip-release-notes",
        "--new-window",
        "--wait",
        workspace,
      ],
      {
        cwd: root,
        timeout: 90000,
        encoding: "utf8",
        env: { ...process.env, ONE_HDL_TEST_BUILD: build, ONE_HDL_TEST_RESULT: output },
      },
    );
    assert.equal(child.status, 0, child.stderr.slice(-1200));
    const report = JSON.parse(readFileSync(output, "utf8"));
    assert.equal(report.version, pkg(build).version);
    assert.ok(report.ready);
    assert.equal(readFileSync(join(workspace, "upgrade.sv"), "utf8"), source);
    console.log(report);
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
