import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Only run the test-owned build in a new temporary directory.
export function createSbtFixture(root, fixtures, binary, sbt) {
  mkdirSync(root);
  mkdirSync(join(root, "project"));
  writeFileSync(join(root, "project/build.properties"), "sbt.version=1.10.11\n");
  writeFileSync(join(root, "build.sbt"), `ThisBuild / scalaVersion := "2.13.18"
ThisBuild / Compile / run / fork := true
ThisBuild / scalacOptions += "-language:reflectiveCalls"
lazy val root = project.in(file(".")).aggregate(chisel, spinalhdl)
lazy val chisel = project.in(file("chisel")).settings(
  libraryDependencies += "org.chipsalliance" %% "chisel" % "7.17.0",
  addCompilerPlugin("org.chipsalliance" % "chisel-plugin" % "7.17.0" cross CrossVersion.full)
)
lazy val spinalhdl = project.in(file("spinalhdl")).settings(
  libraryDependencies += "com.github.spinalhdl" %% "spinalhdl-core" % "1.15.1",
  addCompilerPlugin("com.github.spinalhdl" %% "spinalhdl-idsl-plugin" % "1.15.1")
)
`);
  const groups = [];
  for (const name of ["chisel", "spinalhdl"]) {
    const dir = name + "/src/main/scala";
    mkdirSync(join(root, dir), { recursive: true });
    const spinal = name === "spinalhdl";
    for (const file of ["Top.scala", "Counter.scala"]) {
      let source = readFileSync(join(fixtures, name, file), "utf8");
      if (!spinal && file === "Top.scala") {
        // The standalone Top fixture uses Scala 3 indentation.
        source = source.replace("import chisel3.*", "import chisel3._")
          .replace("extends Module:", "extends Module {") + "\n}\n";
      }
      writeFileSync(join(root, dir, file), source);
    }
    const generator = spinal ? readFileSync(join(fixtures, name, "Generate.scala"), "utf8") :
      `import circt.stage.ChiselStage
object Generate extends App {
  ChiselStage.emitSystemVerilogFile(new Top, Array("--target-dir", "rtl"))
}
`;
    writeFileSync(join(root, dir, "Generate.scala"), generator);
    // firtool splits the top and the counter, while Spinal emits both in Top.v.
    for (const output of spinal ? ["Top.v"] : ["Counter.sv", "Top.sv"]) {
      groups.push(name + "/rtl/" + output, dir + "/Counter.scala", dir + "/Top.scala", dir + "/Generate.scala");
    }
  }
  writeFileSync(join(root, "spinalhdl/src/main/scala/Ordinary.scala"),
    'package demo\nobject Ordinary { val msg: String = "scala"; val config = spinal.core.SpinalConfig() }\n');
  execFileSync(sbt, ["compile", "chisel/runMain Generate", "spinalhdl/runMain demo.Generate"], { cwd: root, timeout: 600000, stdio: "inherit" });
  writeFileSync(join(root, ".onehdl-map.json"), execFileSync(binary, ["--source-map", ...groups], { cwd: root }));
}
