import * as path from "node:path";
import type { ProjectSourceFile } from "./ProjectTypes";

export interface ProjectInitializationPreview {
  readonly targetPath: string;
  readonly fileName: "verible.filelist" | "vhdl_ls.toml";
  readonly content: string;
  readonly exists: boolean;
  readonly writesFile: false;
}

function filelistEntry(root: string, filePath: string): string {
  const relative = path.relative(root, filePath).replaceAll("\\", "/");
  return /[\s"#]/.test(relative)
    ? `"${relative.replaceAll("\\", "\\\\").replaceAll("\"", "\\\"")}"`
    : relative;
}

function tomlString(value: string): string {
  return `"${value
    .replaceAll("\\", "\\\\")
    .replaceAll("\"", "\\\"")
    .replaceAll("\r", "\\r")
    .replaceAll("\n", "\\n")}"`;
}

export function createProjectInitializationPreviews(
  root: string,
  sources: readonly ProjectSourceFile[],
): readonly ProjectInitializationPreview[] {
  const result: ProjectInitializationPreview[] = [];
  const verilog = sources
    .filter((source) =>
      source.language === "verilog" || source.language === "systemverilog")
    .map((source) => filelistEntry(root, source.path))
    .sort((left, right) => left.localeCompare(right));
  if (verilog.length > 0) {
    result.push({
      targetPath: path.join(root, "verible.filelist"),
      fileName: "verible.filelist",
      content: [
        "# one-verilog-toolkit initialization preview. Review, then save explicitly.",
        ...verilog,
        "",
      ].join("\n"),
      exists: false,
      writesFile: false,
    });
  }
  const vhdl = sources
    .filter((source) => source.language === "vhdl")
    .map((source) => tomlString(path.relative(root, source.path).replaceAll("\\", "/")))
    .sort((left, right) => left.localeCompare(right));
  if (vhdl.length > 0) {
    result.push({
      targetPath: path.join(root, "vhdl_ls.toml"),
      fileName: "vhdl_ls.toml",
      content: [
        "# one-verilog-toolkit initialization preview. Review, then save explicitly.",
        "[libraries]",
        `defaultlib.files = [${vhdl.join(", ")}]`,
        "",
      ].join("\n"),
      exists: false,
      writesFile: false,
    });
  }
  return result;
}
