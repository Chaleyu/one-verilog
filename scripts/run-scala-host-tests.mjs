import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createSbtFixture } from "./scala-sbt-fixture.mjs";
import { createInstalledVsixHost } from "./vscode-host-vsix.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const fixtures = resolve(process.argv[3] ?? join(root, "core/fixtures"));
const host = createInstalledVsixHost({ vsixPath: process.argv[2], manifest });
const metals = process.env.ONE_HDL_METALS_VSIX;
const sbt = process.env.ONE_HDL_SBT;
try {
  if (metals) {
    assert.ok(process.env.ONE_HDL_SCALA_VSIX, "Provide the Scala language VSIX alongside Metals");
    for (const file of [process.env.ONE_HDL_SCALA_VSIX, metals]) {
      execFileSync(host.codeExecutable, [
        host.cliPath, "--extensions-dir", host.extensionsDir, "--user-data-dir", host.userDataDir,
        "--install-extension", resolve(file), "--do-not-include-pack-dependencies", "--force",
      ], { env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, timeout: 60000 });
    }
  }
  const binary = join(host.extensionRoot, "resources/one-hdl", process.platform === "win32" ? "one-hdl-lsp.exe" : "one-hdl-lsp");
  const project = join(host.temporaryRoot, "m10-sbt");
  if (sbt) createSbtFixture(project, fixtures, binary, sbt);
  const folders = sbt ? [{ name: "m10-sbt", path: project }] : ["chisel", "spinalhdl"].map(name => {
    const path = join(host.temporaryRoot, name);
    cpSync(join(fixtures, name), path, { recursive: true });
    if (metals) writeFileSync(join(path, "Ordinary.scala"), 'object Ordinary { val msg: String = "scala" }\n');
    const args = name === "chisel" ? ["Counter.sv", "Counter.scala"] : ["Top.v", "Top.scala", "Counter.scala"];
    writeFileSync(join(path, ".onehdl-map.json"), execFileSync(binary, ["--source-map", ...args], { cwd: path }));
    return { name, path };
  });
  const workspace = join(host.temporaryRoot, "test.code-workspace");
  writeFileSync(workspace, JSON.stringify({ folders }));
  mkdirSync(join(host.userDataDir, "User"), { recursive: true });
  writeFileSync(join(host.userDataDir, "User/settings.json"), JSON.stringify({
    "telemetry.telemetryLevel": "off", "extensions.autoUpdate": false,
    ...(metals && {
      ...(sbt && { "metals.autoImportBuilds": "all", "metals.sbtScript": sbt }),
      "metals.customServerLauncher": process.env.ONE_HDL_METALS_LAUNCHER,
      "metals.metalsJavaHome": process.env.JAVA_HOME,
      "metals.javaHome": process.env.JAVA_HOME,
    }),
  }));
  const args = host.launchArguments({ workspace, extensionTestsPath: join(root, "test/scala-host/index.cjs"),
    extraArguments: ["--disable-workspace-trust"] }).filter(arg => !metals || arg !== "--disable-extensions");
  const result = spawnSync(host.codeExecutable, args, {
    cwd: host.temporaryRoot, timeout: sbt ? 480000 : metals ? 240000 : 90000, encoding: "utf8", maxBuffer: 4194304,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) console.error(result.stdout, result.stderr);
  assert.equal(result.status, 0);
  if (sbt && metals) {
    const log = readFileSync(join(project, ".metals/metals.log"), "utf8");
    assert.match(log, /Connected to Build server:/i);
    assert.match(log, /indexed workspace/i);
    console.log(log.split("\n").filter(line => /connected to build server|indexed workspace|compiled (chisel|spinalhdl) in/i.test(line)).slice(-6).join("\n"));
  }
  assert.match(result.stdout, /One HDL Scala host passed/);
  if (metals) assert.match(result.stdout, /Metals coexistence passed/);
  if (sbt && metals) assert.match(result.stdout, /sbt dependency resolved/);
  if (sbt) {
    for (const project of ["chisel", "spinalhdl"]) assert.ok(result.stdout.includes("Generated RTL round trip " + project));
    console.log(result.stdout.split("\n").filter(line => line.includes("Generated RTL round trip")).join("\n"));
  }
  console.log("One HDL Scala host passed", host.sha256, [sbt && "sbt", metals && "Metals"].filter(Boolean).join(" + ") || "standalone");
} finally {
  host.cleanup();
}
