import { createReadStream, createWriteStream, statSync } from "node:fs";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import * as zlib from "node:zlib";
import { EditError } from "./parse.ts";

const crcTable = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let i = 0; i < 8; i++) n = (n >>> 1) ^ (n & 1 ? 0xedb88320 : 0);
  return n;
});
const MAX = 0xffffffff;
const FLAGS = 0x008; // a data descriptor follows the streamed content (the entry names are the kit's fixed ASCII names: no UTF-8 flag)

/** CRC-32 of `b` continuing from `crc`, by table: what zlib.crc32 computes, for Node 22.0 and 22.1 (engines >= 22), which lack it. */
export function tableCrc32(b: Uint8Array, crc = 0) {
  crc ^= MAX;
  for (let i = 0; i < b.length; i++) crc = (crc >>> 8) ^ crcTable[(crc ^ b[i]) & 255];
  return (crc ^ MAX) >>> 0;
}
const crc32 = zlib.crc32 ?? tableCrc32;

/** Write a ZIP32 archive into a private staging folder. The only buffered metadata is the central directory. */
export async function storeZip(dir: string, names: string[], out: string, signal?: AbortSignal) {
  const files = [...names].sort().map((name) => {
    const path = join(dir, name);
    return { path, name: Buffer.from(name), size: statSync(path).size };
  });
  if (files.reduce((n, f) => n + 92 + 2 * f.name.length + f.size, 22) >= MAX)
    throw new EditError("the kit exceeds the ZIP32 limit (4 GiB)", "too_large", "build the folder without ZIP");

  async function* archive() {
    const directory: Buffer[] = [];
    let offset = 0, centralSize = 0;
    for (const { path, name, size } of files) {
      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50);
      local.writeUInt16LE(20, 4);
      local.writeUInt16LE(FLAGS, 6);
      local.writeUInt16LE(33, 12); // 1980-01-01, fixed for reproducibility
      local.writeUInt32LE(size, 18);
      local.writeUInt32LE(size, 22);
      local.writeUInt16LE(name.length, 26);
      yield local;
      yield name;
      let crc = 0;
      for await (const b of createReadStream(path, { highWaterMark: 256 * 1024, signal })) {
        crc = crc32(b, crc);
        yield b;
      }
      const descriptor = Buffer.alloc(16);
      descriptor.writeUInt32LE(0x08074b50);
      descriptor.writeUInt32LE(crc, 4);
      descriptor.writeUInt32LE(size, 8);
      descriptor.writeUInt32LE(size, 12);
      yield descriptor;
      const central = Buffer.alloc(46);
      central.writeUInt32LE(0x02014b50);
      central.writeUInt16LE(20, 4);
      central.writeUInt16LE(20, 6);
      central.writeUInt16LE(FLAGS, 8);
      central.writeUInt16LE(33, 14);
      central.writeUInt32LE(crc, 16);
      central.writeUInt32LE(size, 20);
      central.writeUInt32LE(size, 24);
      central.writeUInt16LE(name.length, 28);
      central.writeUInt32LE(offset, 42);
      directory.push(central, name);
      centralSize += central.length + name.length;
      offset += local.length + name.length + size + descriptor.length;
    }
    yield* directory;
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50);
    end.writeUInt16LE(files.length, 8);
    end.writeUInt16LE(files.length, 10);
    end.writeUInt32LE(centralSize, 12);
    end.writeUInt32LE(offset, 16);
    yield end;
  }
  // a stop rejects the pipeline with a generic AbortError: report the stop's own reason (code aborted), so a cancelled job reads as cancelled
  try { await pipeline(archive(), createWriteStream(out, { flags: "wx" }), { signal }); }
  catch (e) { signal?.throwIfAborted(); throw e; }
}
