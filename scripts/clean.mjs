import { rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
for (const name of ["dist"]) {
  const target = join(root, name);
  rmSync(target, { recursive: true, force: true });
}
