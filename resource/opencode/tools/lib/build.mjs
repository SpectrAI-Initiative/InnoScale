import fs from "node:fs";
import path from "node:path";
import { run } from "./exec.mjs";
import { readJson, sha256File, sha256Text, toPosix } from "./pins.mjs";
import { collectFiles } from "./staging.mjs";

/** Path prefix the front end serves a pin's official App under. */
export const APP_BASE_PREFIX = "/opencode-app";
/** Same-origin path the Agent Gateway proxies the OpenCode API under (requirement §6.3.1). */
export const APP_SERVER_URL = "/api/opencode";
export const APP_MANIFEST = "innoscale-app.json";
/** Upstream's own Dockerfile ships this target: no AVX2 requirement, so it runs on any x86-64 host. */
export const DEFAULT_IMAGE_TARGET = "linux-x64-baseline";

/** The offline bundle (requirement F2): the three images `prefetch` saves, and its own manifest. */
export function builderImageTag(pinId) {
  return `innoscale-opencode-builder:${pinId}`;
}
export function runtimeBaseImageTag(pinId) {
  return `innoscale-opencode-runtime-base:${pinId}`;
}
/** The envd image as the bundle carries it, so that an offline build names it like its other two. */
export function envdImageTag(pinId) {
  return `innoscale-opencode-envd:${pinId}`;
}
/**
 * The daemon Agent Sandbox (腾讯云 AGS) manages a custom image through: it has to be in the image and
 * running, or AGS's health check fails. The binary is Tencent's own, copied out of the image its
 * documentation names, pinned by digest so that a build is the same on another day.
 */
export const ENVD_IMAGE = "ccr.ccs.tencentyun.com/ags-image/envd@sha256:339efc1a2186ae32b9cbe388c0069c33f9c844361d7dcbc830f4e9863d6e8e51";
export const ENVD_VERSION = "v0.5.14";
/** Where the runtime image keeps envd. */
export const RUNTIME_ENVD = "/usr/bin/envd";
export const OFFLINE_MANIFEST = "offline-bundle.json";
export const OFFLINE_IMAGES = "images.tar";
/**
 * The stage `prefetch` saves as the bundle's builder: the `cli` stage and, inside the image, Bun's
 * executable for the target. To compile for a target other than its own, Bun fetches that build of its
 * own version into its install cache; online that is a BuildKit cache mount, which belongs to no image
 * and is reclaimed when space is wanted, so an offline build takes the executable from the builder image.
 */
export const BUILDER_STAGE = "offline-builder";
/** Where the bundle's builder image keeps that executable; offline, it is Bun's install cache (BUN_CACHE_DIR). */
export const OFFLINE_BUN_CACHE = "/opt/innoscale/bun-cache";
/** How Bun names the executable it fetches for a target. */
export const bunRuntimeName = (target, version) => `bun-${target}-v${version}`;
/**
 * The same App as a library, for a front end that mounts it into a page of its own instead of the iframe
 * (requirement §6.3.1, "同页 DOM 挂载"). Paths are relative to a pin's App directory.
 */
export const APP_EMBED_DIR = "embed";
export const APP_EMBED_ENTRY = `${APP_EMBED_DIR}/opencode-app.js`;
export const APP_EMBED_STYLE = `${APP_EMBED_DIR}/opencode-app.css`;

export function appBase(pinId) {
  return `${APP_BASE_PREFIX}/${pinId}/`;
}

/** The labels the runtime image carries (the Dockerfile's last stage): what it says it was built from. */
export const IMAGE_LABEL = {
  version: "ai.innoscale.opencode.version",
  upstreamCommit: "ai.innoscale.opencode.upstream-commit",
  patchesSeries: "ai.innoscale.opencode.patches-series",
};

/**
 * Gate I3 of the requirement, down to what a build is made of: under one pin id the patches can
 * change, and an image or an App built before a change is not the build the pin now describes. `built`
 * is what an App manifest or an image's labels say of a build, `pin` the pin's record. Returns the
 * differences as sentences that start with `subject`; none when the two are the pin's current build.
 */
export function buildDrift(subject, built, pin) {
  const expected = { upstreamCommit: pin.upstream.commit, patchesSeries: pin.patchesSeries };
  const problems = [];
  for (const [field, name] of [
    ["upstreamCommit", "upstream commit"],
    ["patchesSeries", "patch series"],
  ]) {
    if (built[field] === undefined) problems.push(`${subject} does not say which ${name} it was built from`);
    else if (built[field] !== expected[field]) {
      problems.push(`${subject} was built from ${name} ${built[field].slice(0, 12)}, the pin's is now ${expected[field].slice(0, 12)}`);
    }
  }
  return problems;
}

/**
 * The environment both of a pin's App builds read: the standalone page and the library. The image's
 * Dockerfile sets the same variables for its `app` stage.
 */
export function appBuildEnv(pinId, version) {
  return {
    OPENCODE_CHANNEL: "latest",
    VITE_OPENCODE_VERSION: version,
    VITE_OPENCODE_SERVER_MODE: "origin",
    VITE_OPENCODE_SERVER_URL: APP_SERVER_URL,
    VITE_INNOSCALE_PIN: pinId,
  };
}

/** Upstream's own version, read from the staged tree instead of being duplicated here. */
export function upstreamVersion(tree) {
  return readJson(path.join(tree, "package.json")).version;
}

/**
 * The Bun executable upstream pins in its `packageManager` field, checked against the one in use:
 * a different Bun produces a different binary.
 */
export function resolveBun(bun, tree) {
  const given = bun ?? process.env.INNOSCALE_BUN ?? "bun";
  // A path, even a relative one, has to keep meaning what the caller typed once builds run elsewhere.
  const candidate = given.includes("/") ? path.resolve(given) : given;
  const version = run(candidate, ["--version"], { capture: true, allowFailure: true});
  if (version.status !== 0) {
    throw new Error(
      `${candidate} is not runnable. Install Bun ${requiredBunVersion(tree)} or pass --bun <path>.`,
    );
  }
  const actual = version.stdout.trim();
  if (actual !== requiredBunVersion(tree)) {
    throw new Error(`Upstream builds with bun@${requiredBunVersion(tree)}, but ${candidate} is bun@${actual}.`);
  }
  return candidate;
}

function requiredBunVersion(tree) {
  const declared = readJson(path.join(tree, "package.json")).packageManager;
  const version = typeof declared === "string" && declared.startsWith("bun@") ? declared.slice(4) : undefined;
  if (!version) throw new Error("The upstream package.json does not declare a `packageManager` Bun version");
  return version;
}

/**
 * The channel and version upstream's own release workflow builds with. "latest" is the
 * published release channel; upstream treats every other channel as a preview build.
 */
export function releaseEnv(tree) {
  return { OPENCODE_CHANNEL: "latest", OPENCODE_VERSION: upstreamVersion(tree) };
}

/** A target this machine can both build and run, for local smoke tests. */
export function hostTarget() {
  const os = { win32: "windows", linux: "linux", darwin: "darwin" }[process.platform];
  if (!os) throw new Error(`No local build target for ${process.platform}`);
  return `${os}-${process.arch}`;
}

export function cliBinaryPath(tree, target) {
  return path.join(tree, "packages", "cli", "dist", cliBinaryDir(target), "bin", cliBinaryName(target));
}

/** Where `bun run build` in packages/cli puts a target's executable, relative to packages/cli/dist. */
export function cliBinaryDir(target) {
  return `cli-${target}`;
}

export function cliBinaryName(target) {
  return target.startsWith("windows-") ? "opencode.exe" : "opencode";
}

/** Where the runtime image keeps the OpenCode executable. */
export const RUNTIME_BINARY = "/usr/local/bin/opencode";

export function bunInstall(tree, { bun, registry, extraArgs = [] }) {
  const args = ["install", "--frozen-lockfile"];
  const url = registry ?? process.env.INNOSCALE_NPM_REGISTRY;
  if (url) args.push(`--registry=${url}`);
  // Upstream's `prepare` script (husky) expects a git checkout; the staging tree is plain files.
  run(bun, [...args, ...extraArgs], { cwd: tree, env: { HUSKY: "0" } });
}

/** Copies a build output to its destination without source maps, replacing what was there. */
export function copyWithoutMaps(source, target) {
  if (fs.existsSync(target)) {
    const ours = fs.existsSync(path.join(target, APP_MANIFEST));
    const empty = fs.readdirSync(target).length === 0;
    if (!ours && !empty) {
      throw new Error(`${target} exists and was not produced by this tool; move it away first`);
    }
    fs.rmSync(target, { recursive: true, force: true });
  }
  fs.cpSync(source, target, {
    recursive: true,
    filter: (file) => !file.endsWith(".map"),
  });
}

/** A content hash over a directory, so two builds of the same pin can be told apart. */
export function directoryDigest(dir) {
  const files = collectFiles(dir);
  const lines = files
    .sort()
    .map((file) => `${toPosix(path.relative(dir, file))}  ${sha256File(file)}\n`);
  return { digest: sha256Text(lines.join("")), files: files.length };
}
