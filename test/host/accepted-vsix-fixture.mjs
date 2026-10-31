import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const environmentNames = Object.freeze({
  path: "REMOTE_ARTIFACT_VSIX",
  sha256: "REMOTE_ARTIFACT_SHA256",
  files: "REMOTE_ARTIFACT_FILES",
  version: "REMOTE_ARTIFACT_VERSION",
});

export function resolveAcceptedFixture(environment = process.env) {
  const supplied = Object.entries(environmentNames)
    .filter(([, name]) => Object.hasOwn(environment, name));
  if (supplied.length === 0) {
    return {
      explicit: false,
      path: join(
        repositoryRoot,
        ".research",
        "acceptance-c3c9921",
        "one-verilog-0.6.0.vsix",
      ),
      sha256:
        "7fba4b9461235c6fc5848a79b4d45e8f5dc6de5e20ab98b66eea885a7d344d93",
      extractedFiles: 142,
      version: "0.6.0",
    };
  }

  const missing = Object.entries(environmentNames)
    .filter(([, name]) => !Object.hasOwn(environment, name))
    .map(([, name]) => name);
  if (missing.length > 0) {
    throw new Error(
      `Explicit VSIX fixture metadata is incomplete; missing: ${missing.join(", ")}.`,
    );
  }
  const fixturePath = environment.REMOTE_ARTIFACT_VSIX?.trim();
  const sha256 = environment.REMOTE_ARTIFACT_SHA256?.trim().toLowerCase();
  const rawFiles = environment.REMOTE_ARTIFACT_FILES?.trim();
  const version = environment.REMOTE_ARTIFACT_VERSION?.trim();
  if (!fixturePath) {
    throw new Error("REMOTE_ARTIFACT_VSIX must be a non-empty path.");
  }
  if (!sha256 || !/^[a-f0-9]{64}$/u.test(sha256)) {
    throw new Error(
      "REMOTE_ARTIFACT_SHA256 must be a 64-character hexadecimal digest.",
    );
  }
  const extractedFiles = Number(rawFiles);
  if (
    !/^[1-9]\d*$/u.test(rawFiles ?? "")
    || !Number.isSafeInteger(extractedFiles)
  ) {
    throw new Error("REMOTE_ARTIFACT_FILES must be a positive safe integer.");
  }
  if (!version) {
    throw new Error("REMOTE_ARTIFACT_VERSION must be non-empty.");
  }
  const resolvedPath = resolve(fixturePath);
  if (!existsSync(resolvedPath)) {
    throw new Error(`Explicit VSIX fixture is unavailable: ${resolvedPath}`);
  }
  return {
    explicit: true,
    path: resolvedPath,
    sha256,
    extractedFiles,
    version,
  };
}
