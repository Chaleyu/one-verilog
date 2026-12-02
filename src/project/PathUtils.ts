import * as path from "node:path";

export function canonicalPath(filePath: string): string {
  const resolved = path.resolve(filePath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function pathsEqual(left: string, right: string): boolean {
  return canonicalPath(left) === canonicalPath(right);
}

export function isWithinRoot(root: string, candidate: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return relative === ""
    || (
      relative !== ".."
      && !relative.startsWith(`..${path.sep}`)
      && !path.isAbsolute(relative)
    );
}

export function displayPath(root: string, filePath: string): string {
  const relative = path.relative(root, filePath);
  return relative || path.basename(filePath);
}

export function languageForPath(filePath: string): "verilog" | "systemverilog" | "vhdl" | undefined {
  switch (path.extname(filePath).toLowerCase()) {
    case ".v":
    case ".vh":
    case ".vl":
      return "verilog";
    case ".sv":
    case ".svh":
      return "systemverilog";
    case ".vhd":
    case ".vhdl":
      return "vhdl";
    default:
      return undefined;
  }
}

export function globToRegExp(pattern: string): RegExp {
  const normalized = pattern.replaceAll("\\", "/").replace(/^\.\//, "");
  let source = "^";
  for (let index = 0; index < normalized.length; index += 1) {
    const character = normalized[index];
    if (character === "*") {
      if (normalized[index + 1] === "*") {
        index += 1;
        if (normalized[index + 1] === "/") {
          index += 1;
          source += "(?:.*/)?";
        } else {
          source += ".*";
        }
      } else {
        source += "[^/]*";
      }
    } else if (character === "?") {
      source += "[^/]";
    } else {
      source += character.replace(/[|\\{}()[\]^$+?.]/g, "\\$&");
    }
  }
  source += "$";
  return new RegExp(source, process.platform === "win32" ? "i" : "");
}

export function matchesProjectExclude(
  root: string,
  candidate: string,
  excludes: readonly string[],
): boolean {
  const relative = path.relative(root, candidate).replaceAll("\\", "/");
  return excludes.some((raw) => {
    const exclude = raw.trim().replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/$/, "");
    if (!exclude) return false;
    if (!/[*?]/.test(exclude)) {
      return relative === exclude || relative.startsWith(`${exclude}/`);
    }
    return globToRegExp(exclude).test(relative);
  });
}
