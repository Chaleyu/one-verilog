import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateRawSync, gzipSync } from "node:zlib";
import { test } from "node:test";

import {
  extractArchiveSafely,
} from "../../dist/tools/archive.js";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

function crc32(data) {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ ((crc & 1) === 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function storedZip(entries) {
  const localParts = [];
  const centralParts = [];
  let localOffset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const data = Buffer.from(entry.data ?? "");
    const uncompressedSize = entry.uncompressedSize ?? data.length;
    const crc = entry.crc ?? crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(entry.method ?? 0, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(uncompressedSize, 22);
    local.writeUInt16LE(name.length, 26);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x0314, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(entry.method ?? 0, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(uncompressedSize, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(entry.externalAttributes ?? 0, 38);
    central.writeUInt32LE(localOffset, 42);

    localParts.push(local, name, data);
    centralParts.push(central, name);
    localOffset += local.length + name.length + data.length;
  }
  const central = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(central.length, 12);
  eocd.writeUInt32LE(localOffset, 16);
  return Buffer.concat([...localParts, central, eocd]);
}

function tarHeader(name, data, type = "0", linkName = "") {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, "utf8");
  header.write("0000755\0", 100, "ascii");
  header.write("0000000\0", 108, "ascii");
  header.write("0000000\0", 116, "ascii");
  header.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124, "ascii");
  header.write("00000000000\0", 136, "ascii");
  header.write("        ", 148, "ascii");
  header.write(type, 156, "ascii");
  header.write(linkName, 157, 100, "utf8");
  header.write("ustar\0", 257, "ascii");
  header.write("00", 263, "ascii");
  let checksum = 0;
  for (const byte of header) {
    checksum += byte;
  }
  header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");
  return header;
}

function tarGzip(entries) {
  const parts = [];
  for (const entry of entries) {
    const data = Buffer.from(entry.data ?? "");
    parts.push(tarHeader(entry.name, data, entry.type, entry.linkName), data);
    const padding = (512 - data.length % 512) % 512;
    parts.push(Buffer.alloc(padding));
  }
  parts.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(parts));
}

async function rejectsArchive(archive, description) {
  const root = await mkdtemp(join(tmpdir(), "archive-safety-"));
  const archivePath = join(root, "payload");
  const destination = join(root, "extract");
  await writeFile(archivePath, archive);
  await assert.rejects(
    () => extractArchiveSafely(
      archivePath,
      destination,
      archive[0] === 0x50 ? "zip" : "tar.gz",
    ),
    (error) => error.code === "archive",
    description,
  );
  return root;
}

test("TAR accepts one root marker and still rejects unsafe prefixed paths", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "archive-prefix-"));
  t.after(() => rm(root, {recursive:true,force:true}));
  const file = join(root,"server.tar.gz");
  await writeFile(file,tarGzip([{name:"./",type:"5"},{name:"./server",data:"server"}]));
  await extractArchiveSafely(file,join(root,"out"),"tar.gz");
  assert.equal(await readFile(join(root,"out/server"),"utf8"),"server");
  for (const name of ["./../bad",".//bad","././bad","./C:/bad"]) {
    const tmp = await rejectsArchive(tarGzip([{name}]),name);
    t.after(() => rm(tmp,{recursive:true,force:true}));
  }
});

test("extracts the real Verible ZIP without executing archive content", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "archive-real-zip-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const destination = join(root, "extract");
  await extractArchiveSafely(
    join(projectRoot, ".research/tools/verible-win64.zip"),
    destination,
    "zip",
  );
  await access(join(
    destination,
    "verible-v0.0-4298-g085eef05-win64/verible-verilog-format.exe",
  ));
  assert.equal(
    await readFile(
      join(destination, "verible-v0.0-4298-g085eef05-win64/verible-patch-tool.exe"),
    ).then((value) => value.length > 0),
    true,
  );
});

test("extracts the real Verible TAR.GZ with safe paths", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "archive-real-tar-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const destination = join(root, "extract");
  await extractArchiveSafely(
    join(projectRoot, ".research/tools/verible-linux-x64.tar.gz"),
    destination,
    "tar.gz",
  );
  await access(join(
    destination,
    "verible-v0.0-4298-g085eef05/bin/verible-verilog-format",
  ));
});

test("rejects ZIP traversal, absolute paths, symlinks, duplicates, and bombs", async (t) => {
  const bombContent = Buffer.alloc(4 * 1024 * 1024);
  const cases = [
    storedZip([{ name: "../escape", data: "bad" }]),
    storedZip([{ name: "/absolute", data: "bad" }]),
    storedZip([{
      name: "link",
      data: "target",
      externalAttributes: (0o120777 << 16) >>> 0,
    }]),
    storedZip([
      { name: "same", data: "one" },
      { name: "SAME", data: "two" },
    ]),
    storedZip([{
      name: "bomb",
      data: deflateRawSync(bombContent),
      method: 8,
      uncompressedSize: bombContent.length,
      crc: crc32(bombContent),
    }]),
  ];
  const roots = [];
  t.after(async () => {
    await Promise.all(roots.map((root) =>
      rm(root, { recursive: true, force: true })));
  });
  for (const archive of cases) {
    roots.push(await rejectsArchive(archive, "malicious ZIP must be rejected"));
  }
});

test("rejects TAR traversal, absolute paths, links, and special entries", async (t) => {
  const cases = [
    tarGzip([{ name: "../escape", data: "bad" }]),
    tarGzip([{ name: "/absolute", data: "bad" }]),
    tarGzip([{ name: "hard", type: "1", linkName: "target" }]),
    tarGzip([{ name: "soft", type: "2", linkName: "target" }]),
    tarGzip([{ name: "fifo", type: "6" }]),
  ];
  const roots = [];
  t.after(async () => {
    await Promise.all(roots.map((root) =>
      rm(root, { recursive: true, force: true })));
  });
  for (const archive of cases) {
    roots.push(await rejectsArchive(archive, "malicious TAR must be rejected"));
  }
});

test("enforces archive bytes, file count, expanded size, and ratio limits", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "archive-limits-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const archive = storedZip([
    { name: "a", data: "a" },
    { name: "b", data: "b" },
  ]);
  const archivePath = join(root, "payload.zip");
  await writeFile(archivePath, archive);
  await assert.rejects(
    () => extractArchiveSafely(
      archivePath,
      join(root, "one"),
      "zip",
      { maxArchiveBytes: archive.length - 1 },
    ),
    (error) => error.code === "archive",
  );
  await assert.rejects(
    () => extractArchiveSafely(
      archivePath,
      join(root, "two"),
      "zip",
      { maxEntries: 1 },
    ),
    (error) => error.code === "archive",
  );
  await assert.rejects(
    () => extractArchiveSafely(
      archivePath,
      join(root, "three"),
      "zip",
      { maxTotalUncompressedBytes: 1 },
    ),
    (error) => error.code === "archive",
  );
});
