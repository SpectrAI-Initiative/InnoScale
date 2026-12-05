#!/usr/bin/env node
/**
 * Builds the stand-in App (see ./README.md) for one pin into
 * `.mock-app/opencode-app/<pin>/`:
 *
 *   index.html, assets/     page build: a same-origin page for the iframe format
 *   embed.js, embed.css     module build: mounted into `#opencode-slot`
 *   manifest.json           describes the page build (the default format)
 *   manifest.module.json    describes the module build; the mock dev server
 *                           serves it as manifest.json when `?app=module`
 *
 * Assets come out root-relative in the module build and relative in the page
 * build on purpose. That is the difference between the upstream stylesheet's
 * `/assets/...` font URLs and a build made to live under a sub-path.
 *
 * Usage:  node mock-app/build.mjs [pinId]        (default mock-v1)
 */
import { createHash } from "node:crypto";
import { cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import { build } from "vite";
import solid from "vite-plugin-solid";
import { standInManifests } from "./manifests.mjs";

const root = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(root, "..");
const outputRoot = path.join(appDir, ".mock-app", "opencode-app");
const DEFAULT_PIN = "mock-v1";
/** Pins that are the default build under another name, for the pin-mismatch scenario. */
const ALIASES = { "mock-v2": DEFAULT_PIN };

export function standInDir(pin) {
  return path.join(outputRoot, pin);
}

async function sourceHash() {
  const hash = createHash("sha1");
  async function walk(dir) {
    for (const entry of (await readdir(dir)).sort()) {
      const full = path.join(dir, entry);
      if ((await stat(full)).isDirectory()) await walk(full);
      else hash.update(path.relative(root, full)).update("\0").update(await readFile(full)).update("\0");
    }
  }
  await walk(path.join(root, "src"));
  for (const file of ["build.mjs", "manifests.mjs", "tsconfig.json"]) hash.update(await readFile(path.join(root, file)));
  return hash.digest("hex");
}

async function readStamp(dir) {
  try {
    return await readFile(path.join(dir, ".build-hash"), "utf8");
  } catch {
    return null;
  }
}

/** Builds (or reuses) the output of one pin. Skipped when the sources did not change. */
export async function buildStandIn(options = {}) {
  const pin = options.pin ?? DEFAULT_PIN;
  const logLevel = options.logLevel ?? "warn";
  const target = standInDir(pin);
  const hash = await sourceHash();
  if (!options.force && (await readStamp(target)) === hash) return { dir: target, rebuilt: false };

  const staging = `${target}.staging`;
  await rm(staging, { recursive: true, force: true });
  await mkdir(outputRoot, { recursive: true });

  const shared = {
    configFile: false,
    logLevel,
    publicDir: false,
    define: { __MOCK_APP_PIN__: JSON.stringify(pin) },
    plugins: [tailwindcss(), solid()],
  };
  // Assets become files instead of data URLs, so their URLs (and their base) are observable.
  const buildOptions = { target: "es2022", reportCompressedSize: false, assetsInlineLimit: 0 };
  const output = { assetFileNames: "assets/[name]-[hash][extname]" };
  // The module's stylesheet is named by the manifest, so it stays free of hash and directory.
  // Entry exports are kept: a page build drops them, and the shell imports them.
  const embedOutput = {
    entryFileNames: "embed.js",
    assetFileNames: (asset) =>
      (asset.names ?? [asset.name]).some((name) => name.endsWith(".css")) ? "embed.css" : "assets/[name]-[hash][extname]",
  };

  // The page: relative URLs, so it works wherever the directory is served from.
  await build({
    ...shared,
    root: path.join(root, "src/page"),
    base: "./",
    build: {
      ...buildOptions,
      outDir: staging,
      emptyOutDir: true,
      rollupOptions: { input: path.join(root, "src/page/index.html"), output },
    },
  });
  // The module: root-relative URLs, like a build that expects to own the origin.
  // A regular build with a script entry, not library mode: library mode inlines assets.
  await build({
    ...shared,
    root,
    base: "/",
    build: {
      ...buildOptions,
      outDir: staging,
      emptyOutDir: false,
      rollupOptions: {
        input: { embed: path.join(root, "src/embed/main.tsx") },
        // Entry exports are kept: a page build drops them, and the shell imports them.
        preserveEntrySignatures: "strict",
        output: embedOutput,
      },
    },
  });

  for (const [name, value] of standInManifests(pin)) {
    await writeFile(path.join(staging, name), `${JSON.stringify(value, null, 2)}\n`);
  }
  await writeFile(path.join(staging, ".build-hash"), hash);
  await rm(target, { recursive: true, force: true });
  await rename(staging, target);
  return { dir: target, rebuilt: true };
}

const building = new Map();
const aliasing = new Map();

/**
 * Keeps the alias of a pin a copy of its build. Repeated after every rebuild
 * of the source, so "refresh and you have the new version" holds for `mock-v2`
 * as it does for `mock-v1`.
 */
async function refreshAlias(source, pin) {
  const target = standInDir(pin);
  if ((await readStamp(target)) === (await readStamp(standInDir(source)))) return;
  await rm(target, { recursive: true, force: true });
  await cp(standInDir(source), target, { recursive: true });
  for (const [name, value] of standInManifests(pin)) {
    await writeFile(path.join(target, name), `${JSON.stringify(value, null, 2)}\n`);
  }
}

/**
 * Makes sure the build of a pin exists, building it on first use. The mock dev
 * server calls this when `/opencode-app/<pin>/...` is requested. Pins that are
 * not stand-ins answer null, so a scenario like "build not published" keeps
 * its 404.
 */
export async function ensureStandIn(pin) {
  if (pin !== DEFAULT_PIN && !Object.hasOwn(ALIASES, pin)) return null;
  const source = ALIASES[pin] ?? pin;
  let pending = building.get(source);
  if (!pending) {
    pending = buildStandIn({ pin: source }).finally(() => building.delete(source));
    building.set(source, pending);
  }
  const result = await pending;
  if (source === pin) return result;
  // One copy at a time: two requests for the same alias must not replace its directory under each other.
  let copying = aliasing.get(pin);
  if (!copying) {
    copying = refreshAlias(source, pin).finally(() => aliasing.delete(pin));
    aliasing.set(pin, copying);
  }
  await copying;
  return { dir: standInDir(pin), rebuilt: result.rebuilt };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const pin = process.argv[2] ?? DEFAULT_PIN;
  const started = Date.now();
  const result = await ensureStandIn(pin);
  console.log(
    result
      ? `${result.rebuilt ? "built" : "up to date"} ${pin} in ${Date.now() - started} ms → ${path.relative(process.cwd(), result.dir)}`
      : `no stand-in for pin ${pin}`,
  );
}
