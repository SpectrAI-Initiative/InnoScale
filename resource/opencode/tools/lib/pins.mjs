import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const UPSTREAM_REPOSITORY = "https://github.com/anomalyco/opencode.git";
export const IMAGE_REPOSITORY = "innoscale-opencode-runtime";
export const ACTIVE_FILE = "active.json";
export const HISTORY_FILE = "history.jsonl";
export const PIN_RECORD = "pin.json";
export const SERIES_RECORD = "series.json";

const PIN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** Pin ids double as directory names and Docker image tags, so the allowed set is small. */
export function assertPinId(pinId) {
  if (typeof pinId !== "string" || !PIN_ID.test(pinId)) {
    throw new Error(
      `Invalid pin id ${JSON.stringify(pinId)}: use letters, digits, "." or "-", starting with a letter or digit`,
    );
  }
  return pinId;
}

/** Hashes a file of any size: the offline bundle's tar is several GiB, past what one Buffer can hold. */
export function sha256File(file) {
  const hash = crypto.createHash("sha256");
  const size = 1 << 20;
  const buffer = Buffer.allocUnsafe(size);
  const descriptor = fs.openSync(file, "r");
  try {
    for (let read = fs.readSync(descriptor, buffer, 0, size, null); read > 0; read = fs.readSync(descriptor, buffer, 0, size, null)) {
      hash.update(buffer.subarray(0, read));
    }
  } finally {
    fs.closeSync(descriptor);
  }
  return hash.digest("hex");
}

export function sha256Text(text) {
  return crypto.createHash("sha256").update(text).digest("hex");
}

export function toPosix(value) {
  return value.split(path.sep).join("/");
}

export function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`${path.relative(process.cwd(), file) || file} is not valid JSON: ${error.message}`);
  }
}

export function readJsonIfPresent(file) {
  return fs.existsSync(file) ? readJson(file) : undefined;
}

export function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

export function pinPaths(ctx, pinId) {
  const dir = path.join(ctx.pinsDir, pinId);
  return { dir, record: path.join(dir, PIN_RECORD) };
}

export function seriesPaths(ctx, pinId) {
  const dir = path.join(ctx.patchesDir, pinId);
  return { dir, record: path.join(dir, SERIES_RECORD) };
}

/** Repository-relative path of a pin's vendored tree, with forward slashes. */
export function upstreamPrefix(ctx, pinId) {
  return toPosix(path.relative(ctx.repoRoot, ctx.upstreamDir)) + "/" + pinId;
}

export function runtimeImageTag(pinId) {
  return `${IMAGE_REPOSITORY}:${pinId}`;
}

export function listPins(ctx) {
  if (!fs.existsSync(ctx.pinsDir)) return [];
  return fs
    .readdirSync(ctx.pinsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(ctx.pinsDir, entry.name, PIN_RECORD)))
    .map((entry) => entry.name)
    .sort();
}

export function readPin(ctx, pinId) {
  const { record } = pinPaths(ctx, pinId);
  if (!fs.existsSync(record)) {
    throw new Error(`Pin ${pinId} is not vendored. Vendor it first: node resource/opencode/tools/pin.mjs vendor --tag <tag>`);
  }
  return readJson(record);
}

export function writePin(ctx, pin) {
  writeJson(pinPaths(ctx, pin.pinId).record, pin);
}

export function readActive(ctx) {
  return readJsonIfPresent(path.join(ctx.pinsDir, ACTIVE_FILE));
}

/** Resolves the pin a command should act on: the one given, otherwise the active one. */
export function resolvePinId(ctx, pinId) {
  if (pinId !== undefined) return assertPinId(pinId);
  const active = readActive(ctx);
  if (!active) {
    throw new Error("No active pin. Pass --pin <id>, or activate one with: node resource/opencode/tools/pin.mjs activate --pin <id>");
  }
  return assertPinId(active.pinId);
}

/** Stable identity of a patch series: "none" when the pin has no patches. */
export function patchesSeries(patches) {
  if (patches.length === 0) return "none";
  return sha256Text(patches.map((patch) => `${patch.file}  ${patch.sha256}`).join("\n"));
}

/** Reads `patches/<pinId>/series.json` and checks every listed patch is still the recorded file. */
export function readSeries(ctx, pinId) {
  const { dir, record } = seriesPaths(ctx, pinId);
  if (!fs.existsSync(dir)) return { dir, patches: [], series: "none" };
  if (!fs.existsSync(record)) {
    throw new Error(`${path.relative(ctx.repoRoot, dir)} has no ${SERIES_RECORD}; run: node resource/opencode/tools/pin.mjs patch-save --pin ${pinId}`);
  }
  const listed = readJson(record).patches;
  if (!Array.isArray(listed)) throw new Error(`${record}: "patches" must be an array`);
  const patches = listed.map((patch) => {
    const file = path.join(dir, patch.file);
    if (!fs.existsSync(file)) throw new Error(`${patch.file} is listed in ${SERIES_RECORD} but missing from ${dir}`);
    const actual = sha256File(file);
    if (actual !== patch.sha256) {
      throw new Error(`${patch.file} differs from its recorded sha256; run: node resource/opencode/tools/pin.mjs patch-save --pin ${pinId}`);
    }
    return { file: patch.file, sha256: actual, subject: patch.subject };
  });
  const orphans = fs
    .readdirSync(dir)
    .filter((name) => name.endsWith(".patch") && !patches.some((patch) => patch.file === name));
  if (orphans.length > 0) {
    throw new Error(`${dir} contains patches that ${SERIES_RECORD} does not list: ${orphans.join(", ")}`);
  }
  return { dir, patches, series: patchesSeries(patches) };
}

export function appendHistory(ctx, event) {
  fs.mkdirSync(ctx.pinsDir, { recursive: true });
  const line = `${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`;
  fs.appendFileSync(path.join(ctx.pinsDir, HISTORY_FILE), line);
}

export function readHistory(ctx) {
  const file = path.join(ctx.pinsDir, HISTORY_FILE);
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
}
