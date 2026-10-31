import { open } from "node:fs/promises";

export function executableFileName(
  baseName: string,
  platform: NodeJS.Platform,
): string {
  return platform === "win32" && !baseName.toLowerCase().endsWith(".exe")
    ? `${baseName}.exe`
    : baseName;
}

function readCpuType(buffer: Buffer, offset: number, littleEndian: boolean): number {
  return littleEndian
    ? buffer.readUInt32LE(offset)
    : buffer.readUInt32BE(offset);
}

function architectureName(cpuType: number): string | undefined {
  switch (cpuType) {
    case 0x01000007:
      return "x64";
    case 0x0100000c:
      return "arm64";
    case 7:
      return "x86";
    case 12:
      return "arm";
    default:
      return undefined;
  }
}

function inspectMachO(buffer: Buffer): readonly string[] {
  if (buffer.length < 8) {
    return [];
  }
  const magicBe = buffer.readUInt32BE(0);
  if (magicBe === 0xcafebabe || magicBe === 0xcafebabf) {
    const isFat64 = magicBe === 0xcafebabf;
    const count = buffer.readUInt32BE(4);
    if (count === 0 || count > 32) {
      return [];
    }
    const recordSize = isFat64 ? 32 : 20;
    if (8 + count * recordSize > buffer.length) {
      return [];
    }
    const cpus: string[] = [];
    for (let index = 0; index < count; index += 1) {
      const offset = 8 + index * recordSize;
      const name = architectureName(buffer.readUInt32BE(offset));
      if (name !== undefined) {
        cpus.push(name);
      }
    }
    return cpus;
  }

  const magicLe = buffer.readUInt32LE(0);
  if (magicLe === 0xfeedface || magicLe === 0xfeedfacf) {
    const name = architectureName(readCpuType(buffer, 4, true));
    return name === undefined ? [] : [name];
  }
  if (magicBe === 0xfeedface || magicBe === 0xfeedfacf) {
    const name = architectureName(readCpuType(buffer, 4, false));
    return name === undefined ? [] : [name];
  }
  return [];
}

function inspectPe(buffer: Buffer): readonly string[] {
  if (
    buffer.length < 0x40
    || buffer[0] !== 0x4d
    || buffer[1] !== 0x5a
  ) {
    return [];
  }
  const peOffset = buffer.readUInt32LE(0x3c);
  if (
    peOffset + 6 > buffer.length
    || buffer.readUInt32BE(peOffset) !== 0x50450000
  ) {
    return [];
  }
  const machine = buffer.readUInt16LE(peOffset + 4);
  switch (machine) {
    case 0x8664:
      return ["x64"];
    case 0xaa64:
      return ["arm64"];
    case 0x014c:
      return ["x86"];
    default:
      return [];
  }
}

function inspectElf(buffer: Buffer): readonly string[] {
  if (
    buffer.length < 20
    || buffer[0] !== 0x7f
    || buffer[1] !== 0x45
    || buffer[2] !== 0x4c
    || buffer[3] !== 0x46
  ) {
    return [];
  }
  const littleEndian = buffer[5] === 1;
  const machine = littleEndian
    ? buffer.readUInt16LE(18)
    : buffer.readUInt16BE(18);
  switch (machine) {
    case 62:
      return ["x64"];
    case 183:
      return ["arm64"];
    case 3:
      return ["x86"];
    case 40:
      return ["arm"];
    default:
      return [];
  }
}

export async function inspectExecutableArchitectures(
  executablePath: string,
): Promise<readonly string[]> {
  const handle = await open(executablePath, "r");
  try {
    const buffer = Buffer.alloc(65_536);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const header = buffer.subarray(0, bytesRead);
    return [
      ...new Set([
        ...inspectMachO(header),
        ...inspectPe(header),
        ...inspectElf(header),
      ]),
    ];
  } finally {
    await handle.close();
  }
}
