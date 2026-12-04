import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGzip, createGunzip } from "node:zlib";
import {
  APP_EMBED_DIR,
  APP_EMBED_ENTRY,
  APP_EMBED_STYLE,
  APP_MANIFEST,
  APP_SERVER_URL,
  BUILDER_STAGE,
  DEFAULT_IMAGE_TARGET,
  ENVD_IMAGE,
  ENVD_VERSION,
  OFFLINE_BUN_CACHE,
  OFFLINE_IMAGES,
  OFFLINE_MANIFEST,
  RUNTIME_BINARY,
  RUNTIME_ENVD,
  appBase,
  appBuildEnv,
  bunInstall,
  bunRuntimeName,
  builderImageTag,
  cliBinaryDir,
  cliBinaryName,
  cliBinaryPath,
  copyWithoutMaps,
  directoryDigest,
  envdImageTag,
  hostTarget,
  releaseEnv,
  resolveBun,
  runtimeBaseImageTag,
  upstreamVersion,
} from "../build.mjs";
import { run } from "../exec.mjs";
import {
  IMAGE_REPOSITORY,
  appendHistory,
  readHistory,
  readJson,
  readPin,
  readSeries,
  runtimeImageTag,
  sha256File,
  toPosix,
  writeJson,
} from "../pins.mjs";
import { readTarStream, writeTarGz } from "../tar.mjs";
import { applyPin } from "./vendor.mjs";

function describePath(ctx, file) {
  const relative = path.relative(ctx.repoRoot, file);
  return relative.startsWith("..") ? path.resolve(file) : toPosix(relative);
}

/** Materializes the staging tree and installs upstream's dependencies with its pinned Bun. */
function prepare(ctx, { pinId, out, fresh, skipInstall, bun, registry, log }) {
  const staging = applyPin(ctx, { pinId, out, fresh, log });
  const executable = resolveBun(bun, staging.tree);
  if (!skipInstall) bunInstall(staging.tree, { bun: executable, registry });
  return { ...staging, bun: executable };
}

/**
 * Copies a built App to `dist-app/<pinId>/`, names the pin in its page, and writes the manifest that
 * identifies it: the standalone App for the iframe and the library build for a same-page mount.
 */
function publishApp(ctx, { pinId, pin, series, version, source, log }) {
  const target = path.join(ctx.distAppDir, pinId);
  copyWithoutMaps(source, target);
  for (const file of [APP_EMBED_ENTRY, APP_EMBED_STYLE]) {
    if (!fs.existsSync(path.join(target, file))) {
      throw new Error(`The build has no ${file}; the App's library build (vite.innoscale.config.ts) did not run`);
    }
  }
  stampIndex(target, pinId);
  const { digest, files } = directoryDigest(target);
  const base = appBase(pinId);
  const manifest = {
    pinId,
    upstreamTag: pin.upstream.tag,
    upstreamCommit: pin.upstream.commit,
    upstreamTree: pin.upstream.tree,
    patchesSeries: series.series,
    opencodeVersion: version,
    base,
    serverUrl: APP_SERVER_URL,
    // The App as a library: `import(base + embed.entry)`, then `mount(element, { serverUrl })`.
    embed: { entry: `${base}${APP_EMBED_ENTRY}`, style: `${base}${APP_EMBED_STYLE}` },
    files,
    digest,
    builtAt: new Date().toISOString(),
  };
  writeJson(path.join(target, APP_MANIFEST), manifest);
  appendHistory(ctx, { type: "build-app", pin: pinId, base, serverUrl: APP_SERVER_URL, files, digest });
  log(`App ready: ${describePath(ctx, target)}`);
  return manifest;
}

/** Names the pin in the standalone App's page, so a front end can tell which build it loaded. */
function stampIndex(target, pinId) {
  const file = path.join(target, "index.html");
  const html = fs.readFileSync(file, "utf8");
  const meta = `<meta name="innoscale-pin" content="${pinId}">`;
  if (html.includes(meta)) return;
  if (!/<head[^>]*>/i.test(html)) throw new Error(`${file} has no <head> to carry the pin`);
  fs.writeFileSync(file, html.replace(/<head[^>]*>/i, (head) => `${head}${meta}`));
}

export async function buildApp(ctx, { pinId, log = console.log, ...options }) {
  const staging = prepare(ctx, { pinId, log, ...options });
  const pin = readPin(ctx, pinId);
  const series = readSeries(ctx, pinId);
  const version = releaseEnv(staging.tree).OPENCODE_VERSION;
  const base = appBase(pinId);
  const cwd = path.join(staging.tree, "packages", "app");
  const env = { HUSKY: "0", ...appBuildEnv(pinId, version) };
  log(`building the official App ${version} for ${base}`);
  run(staging.bun, ["run", "build", "--base", base, "--emptyOutDir"], { cwd, env });
  log("building the same App as a library for a same-page mount");
  run(staging.bun, ["x", "vite", "build", "--config", "vite.innoscale.config.ts", "--base", `${base}${APP_EMBED_DIR}/`], {
    cwd,
    env,
  });
  return publishApp(ctx, {
    pinId,
    pin,
    series,
    version,
    source: path.join(staging.tree, "packages", "app", "dist"),
    log,
  });
}

export async function buildCli(ctx, { pinId, target = hostTarget(), log = console.log, ...options }) {
  const staging = prepare(ctx, { pinId, log, ...options });
  const version = releaseEnv(staging.tree).OPENCODE_VERSION;
  log(`building the CLI ${version} for ${target}`);
  run(staging.bun, ["run", "build"], {
    cwd: path.join(staging.tree, "packages", "cli"),
    env: { HUSKY: "0", ...releaseEnv(staging.tree), OPENCODE_TARGET: target },
  });
  const binary = cliBinaryPath(staging.tree, target);
  if (!fs.existsSync(binary)) throw new Error(`The build finished without producing ${binary}`);
  appendHistory(ctx, { type: "build-cli", pin: pinId, target });
  log(`CLI ready: ${describePath(ctx, binary)}`);
  return { binary, target, version };
}

/** The staging tree, the pin's identity and the `docker build` arguments every build of a pin shares. */
function imagePlan(ctx, { pinId, out, fresh, target, lean, buildArgs, log }) {
  const staging = applyPin(ctx, { pinId, out, fresh, log });
  const pin = readPin(ctx, pinId);
  const series = readSeries(ctx, pinId);
  const version = upstreamVersion(staging.tree);
  const dockerfile = path.join(staging.tree, "innoscale-image", "Dockerfile");
  if (!fs.existsSync(dockerfile)) throw new Error(`${dockerfile} is missing from the staging tree`);
  const args = [
    "--build-arg",
    `PIN=${pinId}`,
    "--build-arg",
    `OPENCODE_VERSION=${version}`,
    "--build-arg",
    `OPENCODE_TARGET=${target}`,
    "--build-arg",
    `UPSTREAM_COMMIT=${pin.upstream.commit}`,
    "--build-arg",
    `PATCHES_SERIES=${series.series}`,
    // The one place the envd image is named, for the build and for the offline bundle alike.
    "--build-arg",
    `ENVD_IMAGE=${ENVD_IMAGE}`,
    "--build-arg",
    `ENVD_VERSION=${ENVD_VERSION}`,
    ...(lean ? ["--build-arg", "CLI_BUILD_SKIP_INSTALL=true"] : []),
    ...(buildArgs ?? []).flatMap((arg) => ["--build-arg", arg]),
  ];
  return { staging, pin, series, version, dockerfile, args };
}

/** One `docker build` command. Without a provenance attestation, which carries a timestamp, an image rebuilt from identical layers keeps its id, so the id in the history identifies the image's content. */
const dockerBuild = (plan, extra, network) => [
  "build",
  "--provenance=false",
  ...(network ? ["--network", network] : []),
  "--file",
  plan.dockerfile,
  ...plan.args,
  ...extra,
  plan.staging.tree,
];
const DOCKER_ENV = { DOCKER_BUILDKIT: "1" };
const imageId = (image) => run("docker", ["image", "inspect", image, "--format", "{{.Id}}"], { capture: true }).stdout.trim();
/** The sha256 of one file inside an image, read without starting its entrypoint. */
const fileSha256 = (image, file) =>
  run("docker", ["run", "--rm", "--entrypoint", "sha256sum", image, file], { capture: true }).stdout.split(/\s/)[0];

/**
 * Saves what an offline build needs (requirement F2): three images in one tar with a manifest. Two are
 * stages of the same Dockerfile and arguments as an online build: `innoscale-opencode-builder:<pinId>`,
 * the `offline-builder` stage, so it has the build tools, the whole installed dependency tree and Bun's
 * executable for the target (in `OFFLINE_BUN_CACHE`; the build has nowhere else to take it from, see the
 * Dockerfile); and `innoscale-opencode-runtime-base:<pinId>`, Ubuntu with the runtime's packages. The
 * third, `innoscale-opencode-envd:<pinId>`, is the envd image the runtime stage copies its daemon out
 * of, as it was pulled. Run it on a machine with network access; `build-image --offline <dir>` then
 * builds with no network at all.
 */
export function prefetch(ctx, { pinId, target = DEFAULT_IMAGE_TARGET, out, fresh, lean, buildArgs, log = console.log }) {
  assertDocker();
  // `out` is where the bundle goes; the staging tree stays where apply puts it.
  const plan = imagePlan(ctx, { pinId, out: undefined, fresh, target, lean, buildArgs, log });
  const bundleDir = path.resolve(out ?? path.join(ctx.buildDir, "offline", pinId));
  const builder = builderImageTag(pinId);
  const runtimeBase = runtimeBaseImageTag(pinId);
  const envd = envdImageTag(pinId);
  log(`saving the offline bundle for ${pinId} into ${describePath(ctx, bundleDir)}`);
  run("docker", dockerBuild(plan, ["--target", BUILDER_STAGE, "--tag", builder]), { env: DOCKER_ENV });
  run("docker", dockerBuild(plan, ["--target", "runtime-base", "--tag", runtimeBase]), { env: DOCKER_ENV });
  // The runtime stage's COPY takes the binary from this image; the two builds above never reach it.
  run("docker", ["pull", ENVD_IMAGE]);
  run("docker", ["tag", ENVD_IMAGE, envd]);
  // What the online build produced, for the offline build to be held against: the binary the builder
  // image just built. (A layer records the moment of its build, so two builds of identical content
  // never share an image id, on one machine or on another; the binary's hash is what can be compared.)
  const binarySha256 = fileSha256(builder, `/src/packages/cli/dist/${cliBinaryDir(target)}/bin/${cliBinaryName(target)}`);
  // And Bun's executable for the target, which the offline build compiles with. Without it the build
  // would look for it in the cache mount of whichever machine it runs on, and fail where there is none.
  const bunVersion = run("docker", ["run", "--rm", "--entrypoint", "bun", builder, "--version"], { capture: true }).stdout.trim();
  const bunRuntime = `${OFFLINE_BUN_CACHE}/${bunRuntimeName(target, bunVersion)}`;
  const hasRuntime = run("docker", ["run", "--rm", "--entrypoint", "test", builder, "-x", bunRuntime], { capture: true, allowFailure: true });
  if (hasRuntime.status !== 0) throw new Error(`the builder image has no ${bunRuntime}: the ${BUILDER_STAGE} stage did not put it there`);
  fs.mkdirSync(bundleDir, { recursive: true });
  const file = path.join(bundleDir, OFFLINE_IMAGES);
  run("docker", ["save", "--output", file, builder, runtimeBase, envd]);
  const manifest = {
    pinId,
    upstreamTag: plan.pin.upstream.tag,
    upstreamCommit: plan.pin.upstream.commit,
    upstreamTree: plan.pin.upstream.tree,
    patchesSeries: plan.series.series,
    opencodeVersion: plan.version,
    target,
    // Whether build.ts's install of every platform's native packages ran before the builder was saved.
    allPlatformPackages: !lean,
    // The OpenCode binary of the online build, where the runtime image puts it.
    binary: { path: RUNTIME_BINARY, sha256: binarySha256 },
    // Bun's executable for the target, in the builder image, where the offline build names Bun's cache.
    bunRuntime: { version: bunVersion, path: bunRuntime, sha256: fileSha256(builder, bunRuntime) },
    images: {
      builder: { tag: builder, id: imageId(builder) },
      runtimeBase: { tag: runtimeBase, id: imageId(runtimeBase) },
      // With where it was pulled from, by digest.
      envd: { tag: envd, id: imageId(envd), source: ENVD_IMAGE },
    },
    file: OFFLINE_IMAGES,
    sha256: sha256File(file),
    bytes: fs.statSync(file).size,
    builtAt: new Date().toISOString(),
  };
  writeJson(path.join(bundleDir, OFFLINE_MANIFEST), manifest);
  const described = describePath(ctx, bundleDir);
  appendHistory(ctx, {
    type: "prefetch",
    pin: pinId,
    target,
    bundle: described,
    sha256: manifest.sha256,
    bytes: manifest.bytes,
    allPlatformPackages: manifest.allPlatformPackages,
  });
  log(`offline bundle ready: ${described} (${manifest.file}, ${(manifest.bytes / 2 ** 30).toFixed(1)} GiB)`);
  log("on a machine without network access, copy that directory and run: build-image --offline <dir>");
  return manifest;
}

/** The manifest of a bundle `prefetch` wrote, checked against the pin it is used for. */
export function readOfflineBundle(ctx, dir, { pin }) {
  const file = path.join(dir, OFFLINE_MANIFEST);
  if (!fs.existsSync(file)) {
    throw new Error(`${dir} has no ${OFFLINE_MANIFEST}: run prefetch on a machine with network access first`);
  }
  const manifest = readJson(file);
  if (manifest.pinId !== pin.pinId) throw new Error(`the bundle in ${dir} is for ${manifest.pinId}, not ${pin.pinId}`);
  // The builder's installed dependencies belong to one upstream tree; a changed patch series only
  // changes source files, which the build copies over the builder's copy.
  if (manifest.upstreamTree !== pin.upstream.tree) {
    throw new Error(`the bundle in ${dir} was prefetched from another upstream tree (${manifest.upstreamTree})`);
  }
  if (!fs.existsSync(path.join(dir, manifest.file))) throw new Error(`${manifest.file} is missing from ${dir}`);
  return manifest;
}

/** Makes the bundle's images present in Docker, loading them from its tar when they are not. */
function loadOfflineBundle(dir, manifest, log) {
  const present = (ref) => {
    const probe = run("docker", ["image", "inspect", ref.tag, "--format", "{{.Id}}"], { capture: true, allowFailure: true });
    return probe.status === 0 && probe.stdout.trim() === ref.id;
  };
  const images = Object.values(manifest.images);
  if (images.every(present)) {
    log(`offline bundle already loaded (${manifest.images.builder.tag})`);
    return;
  }
  const file = path.join(dir, manifest.file);
  log(`verifying ${manifest.file} (${(manifest.bytes / 2 ** 30).toFixed(1)} GiB)`);
  if (sha256File(file) !== manifest.sha256) throw new Error(`${file} does not match the checksum in ${OFFLINE_MANIFEST}`);
  log("loading the bundle's images into Docker");
  run("docker", ["load", "--input", file]);
  const missing = images.filter((ref) => !present(ref)).map((ref) => ref.tag);
  if (missing.length > 0) throw new Error(`after loading ${manifest.file}, ${missing.join(", ")} still differ from the manifest`);
}

/**
 * Builds `innoscale-opencode-runtime:<pinId>` with Docker from the staging tree. With `withApp`,
 * a second build of the `app-export` stage also yields the official App, so both artifacts come
 * out of one toolchain. With `offline` (a directory `prefetch` wrote), every step runs with
 * `--network=none` from the bundle's images and the install steps are skipped. The image's id is
 * not the online build's (every build's layers record the moment they were built), so the executable's
 * hash is held against the one the bundle recorded from the online build instead.
 */
export function buildImage(
  ctx,
  { pinId, target = DEFAULT_IMAGE_TARGET, tag, out, fresh, withApp, lean, offline, buildArgs, log = console.log },
) {
  assertDocker();
  const plan = imagePlan(ctx, { pinId, out, fresh, target, lean, buildArgs, log });
  const { staging, pin, series, version } = plan;
  const image = tag ?? runtimeImageTag(pinId);
  let network;
  let bundle;

  if (offline) {
    const dir = path.resolve(offline);
    bundle = readOfflineBundle(ctx, dir, { pin });
    if (bundle.target !== target) {
      throw new Error(`the bundle in ${dir} was prefetched for ${bundle.target}, not for ${target}`);
    }
    loadOfflineBundle(dir, bundle, log);
    if (!bundle.images.envd) {
      throw new Error(`the bundle in ${dir} predates the envd image the runtime stage copies its daemon from: run prefetch again on a machine with network access`);
    }
    // Bun compiles with its executable for the target, which it would otherwise fetch into the cache
    // mount: a bundle from before its builder carried one has it nowhere an offline build can take it.
    if (!bundle.bunRuntime) {
      throw new Error(`the bundle in ${dir} predates the builder that carries Bun's executable for the target: run prefetch again on a machine with network access`);
    }
    const hasRuntime = run("docker", ["run", "--rm", "--entrypoint", "test", bundle.images.builder.tag, "-x", bundle.bunRuntime.path], {
      capture: true,
      allowFailure: true,
    });
    if (hasRuntime.status !== 0) {
      throw new Error(`the bundle's builder image has no ${bundle.bunRuntime.path}, which the manifest says it carries: run prefetch again`);
    }
    if (bundle.patchesSeries !== series.series) {
      log(`note: the bundle was prefetched for patch series ${bundle.patchesSeries.slice(0, 12)}, the pin now has ${series.series.slice(0, 12)}; the source is copied over the builder's`);
    }
    plan.args.push(
      "--build-arg",
      `BUN_IMAGE=${bundle.images.builder.tag}`,
      // The runtime stage starts from the bundle's own runtime base, so the apt stage is not built.
      "--build-arg",
      `RUNTIME_IMAGE=${bundle.images.runtimeBase.tag}`,
      "--build-arg",
      `ENVD_IMAGE=${bundle.images.envd.tag}`,
      // Bun's install cache is the builder image's directory, where its executable for the target is.
      "--build-arg",
      `BUN_CACHE_DIR=${path.posix.dirname(bundle.bunRuntime.path)}`,
      "--build-arg",
      "BUN_INSTALL_STEP=skip",
      // build.ts's own install step would need the network; the builder image already has its result,
      // or was saved without it when the bundle has allPlatformPackages false.
      "--build-arg",
      "CLI_BUILD_SKIP_INSTALL=true",
      "--build-arg",
      "DEPS_APT_PACKAGES=",
    );
    lean = !bundle.allPlatformPackages;
    network = "none";
    log(`building ${image} for ${target} offline: every step runs with --network=none`);
  } else {
    log(`building ${image} for ${target} from ${staging.tree}`);
  }

  run("docker", dockerBuild(plan, ["--tag", image], network), { env: DOCKER_ENV });
  const id = imageId(image);
  // What the image holds, as a fact that does not depend on how its layers were transported: the
  // hash of the OpenCode executable. Offline, it is held against the online build's, which the
  // bundle recorded; the layers' digests change through the bundle's tar, so the id cannot be.
  const binarySha256 = fileSha256(image, RUNTIME_BINARY);
  // And of envd, the daemon Agent Sandbox manages the sandbox through, which the entrypoint starts on request.
  const envdSha256 = fileSha256(image, RUNTIME_ENVD);
  let binaryMatchesBundle;
  if (offline) {
    binaryMatchesBundle = bundle.binary ? binarySha256 === bundle.binary.sha256 : undefined;
    if (binaryMatchesBundle === true) {
      log(`the image holds the online build's OpenCode executable (sha256 ${binarySha256.slice(0, 12)})`);
    } else if (binaryMatchesBundle === false && bundle.patchesSeries === series.series) {
      throw new Error(
        `the offline build's ${RUNTIME_BINARY} is ${binarySha256.slice(0, 12)}, the online build's was ${bundle.binary.sha256.slice(0, 12)}: the bundle and the pin no longer describe the same build`,
      );
    } else if (binaryMatchesBundle === false) {
      log(`note: the executable differs from the bundle's recorded one, as expected now that the patch series changed (${binarySha256.slice(0, 12)})`);
    } else {
      log("note: the bundle predates recorded executable hashes, so the executable was not held against the online build's");
    }
  }

  let app;
  if (withApp) {
    const exported = fs.mkdtempSync(path.join(os.tmpdir(), "innoscale-opencode-app-"));
    try {
      // The App a front end loads comes out of this build, not from `build-app` on someone's
      // machine: the bundler's output differs between operating systems (25 chunks of 2,868
      // between Windows and Linux for one pin), so only the image's own build is reproducible.
      run("docker", dockerBuild(plan, ["--target", "app-export", "--output", `type=local,dest=${toPosix(exported)}`], network), {
        env: DOCKER_ENV,
      });
      app = publishApp(ctx, { pinId, pin, series, version, source: exported, log });
    } finally {
      fs.rmSync(exported, { recursive: true, force: true });
    }
  }

  appendHistory(ctx, {
    type: "build-image",
    pin: pinId,
    image,
    target,
    imageId: id,
    binarySha256,
    envdSha256,
    lean: Boolean(lean),
    ...(offline ? { offline: describePath(ctx, path.resolve(offline)), network, binaryMatchesBundle } : {}),
  });
  log(`image ready: ${image} (${id.slice(0, 19)})`);
  return { image, target, imageId: id, binarySha256, envdSha256, version, app, offline: Boolean(offline), binaryMatchesBundle };
}

function assertDocker() {
  let probe = { status: 1 };
  try {
    probe = run("docker", ["version", "--format", "{{.Server.Version}}"], { capture: true, allowFailure: true });
  } catch {
    // docker is not installed; report that instead of the spawn failure.
  }
  if (probe.status !== 0) {
    throw new Error(
      "docker is not runnable here. Build the image on a machine with Docker Engine 24+; the staging tree this tool prepares is all the build needs.",
    );
  }
}

/** Packs `dist-app/<pinId>` into a tarball and writes a matching `.sha256` file. */
export async function packApp(ctx, { pinId, out, log = console.log }) {
  const source = path.join(ctx.distAppDir, pinId);
  if (!fs.existsSync(path.join(source, APP_MANIFEST))) {
    throw new Error(`dist-app/${pinId} has no ${APP_MANIFEST}; build it first with build-app`);
  }
  const file = path.resolve(out ?? path.join(ctx.distAppDir, `innoscale-opencode-app-${pinId}.tar.gz`));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  await writeTarGz(source, file);
  const sha256 = sha256File(file);
  fs.writeFileSync(`${file}.sha256`, `${sha256}  ${path.basename(file)}\n`);
  log(`packed ${file}`);
  return { file, sha256, manifest: readJson(path.join(source, APP_MANIFEST)) };
}

/**
 * Saves the built image as the artefact handed to whoever runs sandboxes: what `docker save` writes,
 * gzipped, with its checksum and a manifest naming what it holds. On the way out every blob of the archive
 * is held against the digest in its name, so a file corrupted on its way to the machine that loads it
 * cannot pass for this image; and the manifest carries the executable's hash from the build's record,
 * which is the same whatever became of the layers' own digests in transit (see `prefetch`).
 */
export async function packImage(ctx, { pinId, image, out, log = console.log }) {
  assertDocker();
  const tag = image ?? runtimeImageTag(pinId);
  const pin = readPin(ctx, pinId);
  const id = imageId(tag);
  const build = readHistory(ctx).findLast((event) => event.type === "build-image" && event.pin === pinId && event.imageId === id);
  if (!build) throw new Error(`${tag} (${id.slice(0, 19)}) is not an image build-image recorded for pin ${pinId}: build it first`);
  const inspect = (format) => run("docker", ["image", "inspect", tag, "--format", format], { capture: true }).stdout.trim();
  const labels = JSON.parse(inspect("{{json .Config.Labels}}"));
  if (labels[LABEL_SERIES] !== pin.patchesSeries || labels[LABEL_UPSTREAM] !== pin.upstream.commit) {
    throw new Error(`${tag} was built from another source than pin ${pinId} is now (label ${LABEL_SERIES} is ${labels[LABEL_SERIES]}): rebuild it with build-image`);
  }
  const file = path.resolve(out ?? path.join(path.dirname(ctx.distAppDir), "dist-image", `${IMAGE_REPOSITORY}-${pinId}.tar.gz`));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const target = describePath(ctx, file);
  log(`saving ${tag} (${id.slice(0, 19)}) to ${target}`);
  const hash = createHash("sha256");
  const counting = new Transform({
    transform(chunk, _encoding, callback) {
      hash.update(chunk);
      callback(null, chunk);
    },
  });
  const saved = spawn("docker", ["save", tag], { stdio: ["ignore", "pipe", "inherit"], windowsHide: true });
  const closed = new Promise((resolve, reject) => saved.once("error", reject).once("close", resolve));
  // A file half written is removed and the writer stopped, so that nothing is left that looks like the image.
  const abandon = async (why) => {
    saved.kill();
    await closed.catch(() => undefined);
    fs.rmSync(file, { force: true });
    throw new Error(`${why}; ${target} was removed`);
  };
  try {
    await pipeline(saved.stdout, createGzip({ level: 6 }), counting, fs.createWriteStream(file));
  } catch (error) {
    await abandon(`saving ${tag} failed: ${error.message}`);
  }
  const code = await closed;
  if (code !== 0) await abandon(`docker save exited with ${code}`);
  const sha256 = hash.digest("hex");
  const held = await holdSavedImage(file);
  if (!held.imageIds.includes(id)) {
    throw new Error(
      `${path.basename(file)} holds the image ${held.imageIds.map((heldId) => heldId.slice(0, 19)).join(" and ")}, not ${tag} (${id.slice(0, 19)})`,
    );
  }
  const [platform, imageBytes] = inspect("{{.Os}}/{{.Architecture}} {{.Size}}").split(" ");
  const manifest = {
    pinId,
    image: tag,
    // The manifest's digest: what an engine with the containerd image store (Docker Desktop, and the load
    // this tool holds) and every registry name the image by. An engine with the classic image store
    // (measured on Docker 24, 26 and 28) shows configDigest instead for the same file.
    imageId: id,
    configDigest: held.configDigest,
    platform,
    imageBytes: Number(imageBytes),
    upstreamTag: pin.upstream.tag,
    upstreamCommit: pin.upstream.commit,
    patchesSeries: pin.patchesSeries,
    opencodeVersion: labels[LABEL_VERSION],
    target: build.target,
    binarySha256: build.binarySha256,
    // The daemon Agent Sandbox manages the sandbox through, from the image it was taken from.
    envd: { image: ENVD_IMAGE, version: labels[LABEL_ENVD], sha256: fileSha256(tag, RUNTIME_ENVD) },
    builtAt: build.at,
    packedAt: new Date().toISOString(),
    file: path.basename(file),
    bytes: fs.statSync(file).size,
    sha256,
    blobs: held.blobs,
  };
  fs.writeFileSync(`${file}.sha256`, `${sha256}  ${path.basename(file)}\n`);
  writeJson(`${file}.json`, manifest);
  appendHistory(ctx, { type: "pack-image", pin: pinId, image: tag, imageId: id, file: target, sha256, bytes: manifest.bytes });
  log(`packed ${target}: ${(manifest.bytes / 2 ** 20).toFixed(0)} MiB, sha256 ${sha256.slice(0, 12)}, ${held.blobs} blobs each hashing to its name`);
  return manifest;
}

/** The image's labels that name what it was built from (overlays/image/Dockerfile). */
const LABEL_SERIES = "ai.innoscale.opencode.patches-series";
const LABEL_UPSTREAM = "ai.innoscale.opencode.upstream-commit";
const LABEL_VERSION = "ai.innoscale.opencode.version";
const LABEL_ENVD = "ai.innoscale.opencode.envd-version";

/**
 * Reads back a gzipped archive `docker save` wrote and hashes every blob in it against the digest in its
 * name. Returns how many there were, and the ids the image in it answers to: the digest of the manifest
 * its index points at, which is the image's id under Docker's containerd image store, and of the
 * configuration blob its manifest points at, its id under the classic store. What the index names, and
 * what that names in turn, is checked to be a blob the archive holds: an archive is complete or refused.
 */
export async function holdSavedImage(file) {
  const blob = /^blobs\/sha256\/([0-9a-f]{64})$/;
  const bare = (digest) => digest.replace(/^sha256:/, "");
  const imageIds = new Set();
  // Every blob hashed, and the small ones kept whole: a manifest and a configuration are small, a layer is not.
  const hashed = new Set();
  const small = new Map();
  // The manifests the index names, whose layers and configuration are to be found among the blobs.
  const manifests = new Set();
  let configDigest;
  const document = (chunks) => JSON.parse(Buffer.concat(chunks).toString("utf8"));
  let blobs = 0;
  for await (const entry of readTarStream(fs.createReadStream(file).pipe(createGunzip()))) {
    if (entry.type !== "file") continue;
    const digest = createHash("sha256");
    const isBlob = blob.test(entry.name);
    // A blob is hashed as it streams past, and kept only while small; the other documents are kept whole.
    let keep = true;
    let kept = 0;
    const chunks = [];
    for await (const chunk of entry.body) {
      if (isBlob) digest.update(chunk);
      if (keep) {
        chunks.push(chunk);
        kept += chunk.length;
        if (isBlob && kept > 262_144) {
          keep = false;
          chunks.length = 0;
        }
      }
    }
    if (isBlob) {
      const named = blob.exec(entry.name)[1];
      if (digest.digest("hex") !== named) {
        throw new Error(`${path.basename(file)}: the blob ${entry.name.slice(-12)} does not hash to its name`);
      }
      blobs += 1;
      hashed.add(named);
      if (keep) {
        try {
          small.set(named, document(chunks));
        } catch {
          // A small layer, not a document.
        }
      }
    } else if (entry.name === "index.json") {
      for (const described of document(chunks).manifests ?? []) {
        imageIds.add(described.digest);
        manifests.add(described.digest);
      }
    } else if (entry.name === "manifest.json") {
      for (const described of document(chunks)) {
        if (!blob.test(described.Config ?? "")) continue;
        configDigest = `sha256:${blob.exec(described.Config)[1]}`;
        imageIds.add(configDigest);
      }
    }
  }
  if (blobs === 0 || imageIds.size === 0) throw new Error(`${path.basename(file)} is not an image archive docker save wrote`);
  // What the index names is in the archive, as the manifest its digest stands for, and so is what that names.
  const named = /^sha256:[0-9a-f]{64}$/;
  for (const digest of manifests) {
    const manifest = small.get(bare(digest));
    if (typeof manifest?.config?.digest !== "string") {
      throw new Error(`${path.basename(file)}: its index names ${digest.slice(0, 19)}, which the archive does not hold as a manifest`);
    }
    const wanted = [manifest.config, ...(manifest.layers ?? [])].map((entry) => (named.test(entry?.digest ?? "") ? bare(entry.digest) : undefined));
    const missing = wanted.filter((blob) => blob === undefined || !hashed.has(blob));
    if (missing.length > 0) {
      throw new Error(`${path.basename(file)}: the manifest ${digest.slice(0, 19)} names ${missing.length} blob(s) the archive does not hold, ${missing[0]?.slice(0, 19) ?? "one by no digest"} first`);
    }
  }
  return { blobs, imageIds: [...imageIds], configDigest };
}
