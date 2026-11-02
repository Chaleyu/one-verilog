import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
);
const distRoot = process.env.PINCHECK_TEST_DIST
  ? path.resolve(process.env.PINCHECK_TEST_DIST)
  : path.join(repositoryRoot, "dist");

export const pincheck = await import(
  pathToFileURL(path.join(distRoot, "pincheck", "index.js")).href
);
