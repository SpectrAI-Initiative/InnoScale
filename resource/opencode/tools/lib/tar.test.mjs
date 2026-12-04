import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createGunzip } from "node:zlib";
import { readTarGz, readTarStream, tarEntries, writeTarGz } from "./tar.mjs";

const tempDirs = [];

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "innoscale-tar-test-"));
  tempDirs.push(dir);
  fs.mkdirSync(path.join(dir, "_assets", "nested"), { recursive: true });
  fs.writeFileSync(path.join(dir, "index.html"), "<html>\n");
  // 513 bytes: one full block plus one, so the padding path is exercised.
  fs.writeFileSync(path.join(dir, "_assets", "app.js"), "x".repeat(513));
  fs.writeFileSync(path.join(dir, "_assets", "nested", "deep.js"), "y".repeat(10));
  fs.mkdirSync(path.join(dir, "empty"), { recursive: true });
  return dir;
}

// The archives are written beside the tree they pack, so they never pack themselves.
function archiveFor(dir, suffix = "") {
  const file = path.join(path.dirname(dir), `${path.basename(dir)}${suffix}.tar.gz`);
  tempFiles.push(file);
  return file;
}
const tempFiles = [];

/** A tar implementation that was not written by this module, when the machine has one. */
function systemTar() {
  const candidates =
    process.platform === "win32" ? [path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe")] : ["tar"];
  return candidates.find((candidate) => spawnSync(candidate, ["--version"], { encoding: "utf8" }).status === 0);
}

afterEach(() => {
  for (const file of tempFiles.splice(0)) fs.rmSync(file, { force: true });
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
});

describe("tar writer", () => {
  it("writes directories and files in order, with their contents intact", async () => {
    const dir = fixture();
    const file = archiveFor(dir);
    await writeTarGz(dir, file);
    const entries = readTarGz(file);
    expect(entries.map((entry) => `${entry.type} ${entry.name}`)).toEqual([
      "directory _assets",
      "file _assets/app.js",
      "directory _assets/nested",
      "file _assets/nested/deep.js",
      "directory empty",
      "file index.html",
    ]);
    expect(entries[1].data.toString()).toBe("x".repeat(513));
    expect(entries[3].data.toString()).toBe("y".repeat(10));
    expect(entries[5].data.toString()).toBe("<html>\n");
  });

  it("splits a long path into the ustar prefix and name fields", async () => {
    const dir = fixture();
    const folder = path.join(dir, "_assets", "a-long-directory-name-".repeat(3).slice(0, 90));
    fs.mkdirSync(folder, { recursive: true });
    const name = path.relative(dir, path.join(folder, `${"b".repeat(60)}.js`)).split(path.sep).join("/");
    fs.writeFileSync(path.join(dir, name), "long\n");
    expect(Buffer.byteLength(name)).toBeGreaterThan(100);
    const file = archiveFor(dir);
    await writeTarGz(dir, file);
    expect(readTarGz(file).find((entry) => entry.name === name)?.data.toString()).toBe("long\n");
  });

  it("carries a path no ustar field can hold in a PAX header that other tar implementations read", async () => {
    const dir = fixture();
    // One path segment longer than 100 bytes cannot be split into prefix and name at all.
    const segment = "a-very-long-directory-name-".repeat(4);
    const name = path.join("_assets", segment, `${"b".repeat(60)}.js`).split(path.sep).join("/");
    fs.mkdirSync(path.join(dir, "_assets", segment), { recursive: true });
    fs.writeFileSync(path.join(dir, name), "pax\n");
    const file = archiveFor(dir);
    await writeTarGz(dir, file);
    const entry = readTarGz(file).find((item) => item.name === name);
    expect(entry?.data.toString()).toBe("pax\n");
    // The directory entry with the long segment is listed under its full name too.
    expect(readTarGz(file).map((item) => item.name)).toContain(`_assets/${segment}`);

    const tar = systemTar();
    if (tar) {
      const listed = spawnSync(tar, ["-tzf", file], { encoding: "utf8" });
      expect(listed.status).toBe(0);
      expect(listed.stdout.split(/\r?\n/)).toContain(name);
      const extracted = spawnSync(tar, ["-xOzf", file, name], { encoding: "utf8" });
      expect(extracted.stdout).toBe("pax\n");
    }
  });

  it("is deterministic: the same tree packs to the same bytes", async () => {
    const dir = fixture();
    const first = archiveFor(dir, "-1");
    const second = archiveFor(dir, "-2");
    await writeTarGz(dir, first);
    await new Promise((resolve) => setTimeout(resolve, 1100));
    await writeTarGz(dir, second);
    expect(fs.readFileSync(first).equals(fs.readFileSync(second))).toBe(true);
    expect(tarEntries(dir)).toHaveLength(6);
  });
});

// The reader that streams an archive too large to hold at once, as an image's is.
describe("readTarStream", () => {
  it("reads back what writeTarGz wrote, body by body, read whole, read in part or skipped", async () => {
    const dir = fixture();
    // Past a megabyte, so that its body arrives in several chunks.
    const big = Buffer.alloc(3 * 1024 * 1024 + 515);
    for (let index = 0; index < big.length; index += 1) big[index] = (index * 7 + 13) % 251;
    fs.writeFileSync(path.join(dir, "big.bin"), big);
    const file = archiveFor(dir);
    await writeTarGz(dir, file);
    const expected = readTarGz(file).map((entry) => [entry.name, entry.type, entry.data.toString("latin1")]);
    const read = async (howMuch) => {
      const entries = [];
      for await (const entry of readTarStream(fs.createReadStream(file).pipe(createGunzip()))) {
        const chunks = [];
        // "whole" takes every chunk, "part" one, "none" not a first one.
        for await (const chunk of entry.body) {
          chunks.push(chunk);
          if (howMuch === "part") break;
        }
        entries.push([entry.name, entry.type, Buffer.concat(chunks).toString("latin1")]);
      }
      return entries;
    };
    expect(await read("whole")).toEqual(expected);
    expect(expected.find(([name]) => name === "big.bin")?.[2].length).toBe(big.length);
    const names = expected.map(([name, type]) => [name, type]);
    for (const howMuch of ["part", "none"]) {
      expect((await read(howMuch)).map(([name, type]) => [name, type]), howMuch).toEqual(names);
    }
  });
});
