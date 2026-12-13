import { createHash, randomUUID } from "node:crypto";
import {
  access,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { extractArchiveSafely } from "../../dist/tools/archive.js";

const vsixLimits = {
  maxArchiveBytes: 256 * 1024 * 1024,
  maxEntries: 8192,
  maxTotalUncompressedBytes: 256 * 1024 * 1024,
  maxFileBytes: 256 * 1024 * 1024,
};

const requiredExtensionEntries = [
  "dist/extension.js",
  "dist/features/ValidationController.js",
  "dist/tools/installer.js",
  "dist/validation/index.js",
  "resources/tools/manifest.json",
  "LICENSE.txt",
];

/** @param {Buffer} buffer */
export function sha256(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

/**
 * @param {string} destination
 * @param {Buffer} bytes
 * @param {string} [expectedSha256]
 */
export async function pinVsixBytes(
  destination,
  bytes,
  expectedSha256 = sha256(bytes),
) {
  const target = path.resolve(destination);
  await mkdir(path.dirname(target), { recursive: true, mode: 0o755 });
  await writeFile(target, bytes, {
    flag: "wx",
    mode: 0o600,
  });
  const pinnedBytes = await readFile(target);
  const pinnedSha256 = sha256(pinnedBytes);
  if (pinnedSha256 !== expectedSha256) {
    await rm(target, { force: true });
    throw new Error(
      `Pinned VSIX hash ${pinnedSha256} does not match source hash ${expectedSha256}.`,
    );
  }
  return {
    path: target,
    bytes: pinnedBytes,
    sha256: pinnedSha256,
  };
}

/**
 * Reads the source exactly once and writes an immutable-for-this-run copy.
 *
 * @param {string} sourcePath
 * @param {string} destination
 */
export async function pinVsixFile(sourcePath, destination) {
  const bytes = await readFile(sourcePath);
  return await pinVsixBytes(destination, bytes);
}

/**
 * @param {string} root
 * @returns {Promise<{ extractedBytes: number, extractedFiles: number }>}
 */
async function measureDirectory(root) {
  let extractedBytes = 0;
  let extractedFiles = 0;
  const pending = [root];
  while (pending.length > 0) {
    const directory = /** @type {string} */ (pending.pop());
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const target = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        pending.push(target);
      } else if (entry.isFile()) {
        extractedBytes += (await lstat(target)).size;
        extractedFiles += 1;
      }
    }
  }
  return { extractedBytes, extractedFiles };
}

/**
 * @param {string} vsixPath
 * @param {string} stageRoot
 * @returns {Promise<string>}
 */
async function extractToStage(vsixPath, stageRoot) {
  await mkdir(stageRoot, { mode: 0o700 });
  await extractArchiveSafely(
    vsixPath,
    stageRoot,
    "zip",
    vsixLimits,
  );
  const extensionRoot = path.join(stageRoot, "extension");
  await access(path.join(extensionRoot, "package.json"));
  return extensionRoot;
}

/**
 * @param {string} vsixPath
 * @param {string} expectedVersion
 */
export async function inspectVsix(vsixPath, expectedVersion, requireLinuxCore = false) {
  const bytes = await readFile(vsixPath);
  if (bytes.length > vsixLimits.maxArchiveBytes) {
    throw new Error("Product VSIX exceeds the 256 MiB validation limit.");
  }
  const inspectionRoot = await mkdtemp(
    path.join(tmpdir(), "one-hdl-wsl-vsix-inspect-"),
  );
  try {
    const pinned = await pinVsixBytes(
      path.join(inspectionRoot, "pinned.vsix"),
      bytes,
    );
    const extensionRoot = await extractToStage(
      pinned.path,
      path.join(inspectionRoot, "payload"),
    );
    for (const required of requiredExtensionEntries) {
      await access(path.join(extensionRoot, ...required.split("/")));
    }
    const packageJson = JSON.parse(
      await readFile(path.join(extensionRoot, "package.json"), "utf8"),
    );
    const id = `${String(packageJson.publisher)}.${String(packageJson.name)}`;
    if (id !== "chale.one-hdl") {
      throw new Error(`VSIX id is ${id}; expected chale.one-hdl.`);
    }
    if (packageJson.version !== expectedVersion) {
      throw new Error(
        `VSIX version ${String(packageJson.version)} does not match package.json ${expectedVersion}; refusing stale evidence.`,
      );
    }
    if (
      !Array.isArray(packageJson.extensionKind)
      || !packageJson.extensionKind.includes("workspace")
    ) {
      throw new Error("Product VSIX is not declared as a workspace extension.");
    }
    if (packageJson.main !== "./dist/extension.js") {
      throw new Error(`Unexpected product main entry: ${String(packageJson.main)}.`);
    }
    if (requireLinuxCore) await inspectLinuxCore(extensionRoot,expectedVersion);
    const manifest = JSON.parse(
      await readFile(
        path.join(
          extensionRoot,
          "resources",
          "tools",
          "manifest.json",
        ),
        "utf8",
      ),
    );
    const verible = manifest.tools.find(
      (/** @type {{ id?: string }} */ tool) => tool.id === "verible",
    );
    if (!verible) {
      throw new Error("Packaged tool manifest has no Verible descriptor.");
    }
    const linuxAsset = verible.platformAssets.find(
      (/** @type {{ platform?: string, arch?: string, format?: string }} */ asset) =>
        asset.platform === "linux"
        && asset.arch === "x64"
        && asset.format === "tar.gz",
    );
    if (!linuxAsset) {
      throw new Error(
        "Packaged tool manifest has no Linux x64 Verible archive.",
      );
    }
    const extensionPayload = await readFile(
      path.join(extensionRoot, "dist", "extension.js"),
    );
    return {
      bytes: pinned.bytes,
      sha256: pinned.sha256,
      extensionPayloadSha256: sha256(extensionPayload),
      packageJson,
      manifest,
      verible,
      linuxAsset,
    };
  } finally {
    await rm(inspectionRoot, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 50,
    });
  }
}

/**
 * @param {Buffer} bytes
 * @param {string} expectedId
 * @param {string} expectedVersion
 */
export async function inspectExtensionPackageBytes(
  bytes,
  expectedId,
  expectedVersion,
) {
  const inspectionRoot = await mkdtemp(
    path.join(tmpdir(), "one-hdl-wsl-extension-inspect-"),
  );
  try {
    const pinned = await pinVsixBytes(
      path.join(inspectionRoot, "pinned.vsix"),
      bytes,
    );
    const extensionRoot = await extractToStage(
      pinned.path,
      path.join(inspectionRoot, "payload"),
    );
    const packageJson = JSON.parse(
      await readFile(path.join(extensionRoot, "package.json"), "utf8"),
    );
    const id = `${String(packageJson.publisher)}.${String(packageJson.name)}`;
    if (id !== expectedId) {
      throw new Error(`VSIX id is ${id}; expected ${expectedId}.`);
    }
    if (packageJson.version !== expectedVersion) {
      throw new Error(
        `VSIX version ${String(packageJson.version)} does not match expected ${expectedVersion}.`,
      );
    }
    return {
      bytes: pinned.bytes,
      sha256: pinned.sha256,
      packageJson,
    };
  } finally {
    await rm(inspectionRoot, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 50,
    });
  }
}

/**
 * @param {Buffer} bytes
 * @param {string} destinationRoot
 * @param {string} expectedSha256
 */
export async function extractVsixExtension(
  bytes,
  destinationRoot,
  expectedSha256,
) {
  const destination = path.resolve(destinationRoot);
  const stageRoot = path.join(
    path.dirname(destination),
    `.vsix-stage-${randomUUID()}`,
  );
  try {
    await mkdir(stageRoot, { mode: 0o700 });
    const pinned = await pinVsixBytes(
      path.join(stageRoot, "pinned.vsix"),
      bytes,
      expectedSha256,
    );
    const extensionRoot = await extractToStage(
      pinned.path,
      path.join(stageRoot, "payload"),
    );
    const measurement = await measureDirectory(extensionRoot);
    await rename(extensionRoot, destination);
    return {
      destination,
      ...measurement,
      sha256: pinned.sha256,
    };
  } finally {
    await rm(stageRoot, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 50,
    });
  }
}

/** @param {string} root @param {string} version */
export async function inspectLinuxCore(root, version) {
  const dir = path.join(root, "resources", "one-hdl");
  const meta = JSON.parse(await readFile(path.join(dir, "manifest.json"), "utf8"));
  if (meta.version !== version || meta.host !== "x86_64-unknown-linux-gnu" ||
      meta.file !== "one-hdl-lsp" || meta.capabilities?.version !== version ||
      meta.capabilities?.experimental?.OneHDLProject !== 1 ||
      meta.capabilities?.experimental?.OneHDLStructure !== 1 ||
      sha256(await readFile(path.join(dir, "one-hdl-lsp"))) !== meta.sha256 ||
      sha256(await readFile(path.join(dir, "LICENSES.txt"))) !== meta.licenseSha256) {
    throw new Error("Remote acceptance requires the matching verified Linux x64 Core and license notices.");
  }
}
