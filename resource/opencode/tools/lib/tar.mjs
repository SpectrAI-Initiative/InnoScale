import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGzip, gunzipSync } from "node:zlib";

const BLOCK = 512;

/**
 * Writes a directory to a deterministic `.tar.gz`: every directory and file in sorted order with a
 * fixed owner and timestamp, so the same tree always produces the same bytes and checksum.
 *
 * It is a small tar writer instead of the `tar` command, because which `tar` comes first on PATH
 * varies: Git for Windows ships a GNU tar that reads the `C:` of a Windows path as a remote host.
 * Entries are POSIX ustar; a path that fits neither ustar field is carried in a PAX header.
 */
export async function writeTarGz(dir, file) {
  await pipeline(Readable.from(tarBlocks(dir)), createGzip({ level: 9 }), fs.createWriteStream(file));
}

/** Every directory and file below `dir`, parents before children and siblings in byte order. */
export function tarEntries(dir) {
  const entries = [];
  const walk = (current, prefix) => {
    const items = fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const item of items) {
      const full = path.join(current, item.name);
      const name = prefix ? `${prefix}/${item.name}` : item.name;
      if (item.isDirectory()) {
        entries.push({ name, type: "directory" });
        walk(full, name);
      } else if (item.isFile()) {
        entries.push({ name, type: "file", file: full, size: fs.statSync(full).size });
      } else {
        throw new Error(`${full} is neither a regular file nor a directory`);
      }
    }
  };
  walk(dir, "");
  return entries;
}

async function* tarBlocks(dir) {
  for (const entry of tarEntries(dir)) {
    yield* headerBlocks(entry);
    if (entry.type !== "file") continue;
    yield* fs.createReadStream(entry.file);
    const padding = (BLOCK - (entry.size % BLOCK)) % BLOCK;
    if (padding > 0) yield Buffer.alloc(padding);
  }
  // Two zero blocks end the archive.
  yield Buffer.alloc(BLOCK * 2);
}

function* headerBlocks(entry) {
  const size = entry.size ?? 0;
  let position;
  try {
    position = splitName(entry.name);
  } catch {
    // The path fits neither ustar field, so a PAX header carries it and the ustar name is a stub.
    yield* paxBlocks(entry.name);
    position = { name: entry.name.slice(-100) };
  }
  yield ustarHeader(position.name, position.prefix ?? "", entry.type === "directory" ? 0o755 : 0o644, size, entry.type === "directory" ? "5" : "0");
}

/** A PAX extended header ("x" entry) whose only record is the real path of the entry that follows. */
function* paxBlocks(name) {
  const data = Buffer.from(paxRecord("path", name), "utf8");
  const stub = `PaxHeaders/${name.slice(name.lastIndexOf("/") + 1).slice(0, 80)}`;
  yield ustarHeader(stub, "", 0o644, data.length, "x");
  yield data;
  const padding = (BLOCK - (data.length % BLOCK)) % BLOCK;
  if (padding > 0) yield Buffer.alloc(padding);
}

// A record is "<length> <key>=<value>\n", and the length counts every byte of the record, itself included.
function paxRecord(key, value) {
  let length = Buffer.byteLength(key) + Buffer.byteLength(value) + 4;
  while (String(length).length + Buffer.byteLength(key) + Buffer.byteLength(value) + 3 !== length) {
    length = String(length).length + Buffer.byteLength(key) + Buffer.byteLength(value) + 3;
  }
  return `${length} ${key}=${value}\n`;
}

function ustarHeader(name, prefix, mode, size, typeflag) {
  const block = Buffer.alloc(BLOCK);
  const write = (offset, length, text) => {
    const bytes = Buffer.from(text, "utf8");
    if (bytes.length > length) throw new Error(`${name} does not fit in a tar header field`);
    bytes.copy(block, offset);
  };
  // Numeric fields are octal, zero-padded and NUL-terminated.
  const octal = (digits, value) => value.toString(8).padStart(digits, "0") + "\0";
  write(0, 100, name);
  write(100, 8, octal(7, mode));
  write(108, 8, octal(7, 0));
  write(116, 8, octal(7, 0));
  write(124, 12, octal(11, size));
  write(136, 12, octal(11, 0));
  // The checksum is computed with its own field read as eight spaces.
  block.fill(0x20, 148, 156);
  write(156, 1, typeflag);
  write(257, 6, "ustar\0");
  write(263, 2, "00");
  write(345, 155, prefix);
  const checksum = block.reduce((sum, byte) => sum + byte, 0);
  block.write(`${octal(6, checksum)} `, 148, "ascii");
  return block;
}

/** ustar keeps a path in a 100-byte name and an optional 155-byte prefix, split at a slash. */
function splitName(name) {
  if (Buffer.byteLength(name) <= 100) return { name };
  for (let slash = name.length - 1; slash > 0; slash -= 1) {
    if (name[slash] !== "/") continue;
    const prefix = name.slice(0, slash);
    const rest = name.slice(slash + 1);
    if (Buffer.byteLength(prefix) <= 155 && Buffer.byteLength(rest) <= 100) return { name: rest, prefix };
  }
  throw new Error(`${name} does not fit ustar`);
}

/** Every entry of a `.tar.gz` as `{ name, type, data }`, following PAX path records. */
export function readTarGz(file) {
  const tar = gunzipSync(fs.readFileSync(file));
  const entries = [];
  let pendingPath;
  for (let offset = 0; offset + BLOCK <= tar.length && tar[offset] !== 0; ) {
    const text = (start, end) => tar.subarray(start, end).toString().replace(/\0.*$/, "");
    const size = Number.parseInt(tar.subarray(offset + 124, offset + 136).toString().trim(), 8) || 0;
    const typeflag = String.fromCharCode(tar[offset + 156]);
    const data = tar.subarray(offset + BLOCK, offset + BLOCK + size);
    if (typeflag === "x") {
      pendingPath = /^(?:\d+) path=(.*)$/m.exec(data.toString())?.[1];
    } else {
      const prefix = text(offset + 345, offset + 500);
      const name = text(offset, offset + 100);
      entries.push({
        name: pendingPath ?? (prefix ? `${prefix}/${name}` : name),
        type: typeflag === "5" ? "directory" : "file",
        data,
      });
      pendingPath = undefined;
    }
    offset += BLOCK + Math.ceil(size / BLOCK) * BLOCK;
  }
  return entries;
}

/** The entry names in a `.tar.gz`. */
export function listTarGz(file) {
  return readTarGz(file).map((entry) => entry.name);
}

/**
 * The entries of a tar archive read as a stream, for an archive too large to hold at once (an image's):
 * `{ name, type, body }`, where `body` is an async iterator over the entry's bytes that is read once.
 * An entry's bytes are skipped over before the next entry is produced, whether they were read or not.
 */
export async function* readTarStream(stream) {
  const source = stream[Symbol.asyncIterator]();
  let pending = Buffer.alloc(0);
  let ended = false;
  const take = async (size) => {
    while (pending.length < size && !ended) {
      const { value, done } = await source.next();
      if (done) ended = true;
      else pending = pending.length === 0 ? value : Buffer.concat([pending, value]);
    }
    const taken = pending.subarray(0, size);
    pending = pending.subarray(size);
    return taken;
  };
  let pendingPath;
  for (;;) {
    const header = await take(BLOCK);
    // A short block is the end of the stream; a block of zeroes the end of the archive.
    if (header.length < BLOCK || header.every((byte) => byte === 0)) return;
    const text = (start, end) => header.subarray(start, end).toString().replace(/\0.*$/, "");
    const size = Number.parseInt(text(124, 136).trim(), 8) || 0;
    const typeflag = String.fromCharCode(header[156]);
    if (typeflag === "x") {
      const records = (await take(size)).toString();
      pendingPath = /^(?:\d+) path=(.*)$/m.exec(records)?.[1];
      await take((BLOCK - (size % BLOCK)) % BLOCK);
      continue;
    }
    const prefix = text(345, 500);
    const name = text(0, 100);
    let left = size;
    yield {
      name: pendingPath ?? (prefix ? `${prefix}/${name}` : name),
      type: typeflag === "5" ? "directory" : "file",
      body: (async function* () {
        while (left > 0) {
          const chunk = await take(Math.min(left, 1 << 20));
          if (chunk.length === 0) throw new Error(`the archive ends inside ${name}`);
          left -= chunk.length;
          yield chunk;
        }
      })(),
    };
    pendingPath = undefined;
    // What of the body was not read is skipped over here, then the block's padding.
    while (left > 0) {
      const rest = await take(Math.min(left, 1 << 20));
      if (rest.length === 0) throw new Error(`the archive ends inside ${name}`);
      left -= rest.length;
    }
    await take((BLOCK - (size % BLOCK)) % BLOCK);
  }
}
