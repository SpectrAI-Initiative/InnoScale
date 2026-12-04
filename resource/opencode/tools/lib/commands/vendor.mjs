import fs from "node:fs";
import path from "node:path";
import { APP_SERVER_URL, appBase } from "../build.mjs";
import { git } from "../exec.mjs";
import {
  ACTIVE_FILE,
  appendHistory,
  assertPinId,
  listPins,
  pinPaths,
  readActive,
  readJson,
  readPin,
  readSeries,
  runtimeImageTag,
  toPosix,
  UPSTREAM_REPOSITORY,
  upstreamPrefix,
  writeJson,
} from "../pins.mjs";
import { latestSmokeReport } from "../protocol.mjs";
import {
  importTreeObjects,
  indexTreeAt,
  mountTreeInIndex,
  resolveUpstreamTag,
  restoreWorktree,
  worktreeStatus,
} from "../git.mjs";
import { collectFiles, materializeStaging, replayInTemp } from "../staging.mjs";

/** Vendors one upstream tag under `resource/opencode/upstream/<pinId>` as an immutable tree. */
export function vendorPin(ctx, { tag, pinId = tag, source = UPSTREAM_REPOSITORY, refresh = false, log = console.log }) {
  assertPinId(pinId);
  const record = pinPaths(ctx, pinId).record;
  if (fs.existsSync(record)) {
    throw new Error(`Pin ${pinId} already exists; vendored trees are immutable. Use --pin <newId> for another revision of ${tag}.`);
  }
  log(`resolving ${source} ${tag}`);
  const { cache, commit, tree } = resolveUpstreamTag({ cacheDir: ctx.cacheDir, source, tag, refresh });
  log(`commit ${commit}\ntree   ${tree}`);
  const prefix = upstreamPrefix(ctx, pinId);
  const mounted = git(["-C", ctx.repoRoot, "write-tree", `--prefix=${prefix}/`], { capture: true, allowFailure: true });
  if (mounted.status === 0 && mounted.stdout.trim() !== tree) {
    throw new Error(`${prefix} is already in the index with a different tree; remove it before vendoring ${pinId} again.`);
  }
  if (mounted.status !== 0) {
    importTreeObjects({ repoRoot: ctx.repoRoot, cache, tree });
    mountTreeInIndex({ repoRoot: ctx.repoRoot, tree, prefix });
  } else {
    // An earlier run stopped between mounting the index and writing the working tree.
    log("the index already holds this tree; writing the working tree again");
  }
  ensureLongPaths(ctx);
  restoreWorktree({ repoRoot: ctx.repoRoot, prefix });
  const pin = {
    pinId,
    upstream: { repository: UPSTREAM_REPOSITORY, tag, commit, tree },
    vendoredAt: new Date().toISOString(),
    patchesSeries: "none",
  };
  writeJson(record, pin);
  appendHistory(ctx, {
    type: "vendor",
    pin: pinId,
    tag,
    commit,
    tree,
    ...(source === UPSTREAM_REPOSITORY ? {} : { source }),
  });
  log(`vendored ${pinId} under ${prefix}`);
  log("The tree is staged, not committed: review `git status` and commit it yourself.");
  return pin;
}

/**
 * Upstream contains paths longer than Windows' 260-character limit. Without this, git stops
 * half way through writing the working tree. It is repository-local configuration, so every
 * Windows checkout sets it when the first pin is vendored.
 */
function ensureLongPaths(ctx) {
  if (process.platform !== "win32") return;
  git(["-C", ctx.repoRoot, "config", "core.longpaths", "true"]);
}

/**
 * What builds a pin is its upstream tree, the overlays and its patches, and nothing else from this
 * repository (requirement §8.3, item 8: the artifacts must not depend on the removed plugins/). Returns
 * every place an overlay or a patch reaches outside that: the old plugin's name, a path into a
 * `plugins/` directory, or a relative path that climbs out of the staging tree.
 */
export function buildInputsProblems(ctx, pinId) {
  const scanned = [
    ...collectFiles(ctx.overlaysDir),
    ...collectFiles(path.join(ctx.patchesDir, pinId)).filter((file) => file.endsWith(".patch")),
  ].filter((file) => !/\.(md|txt|lock)$/i.test(file));
  const escapes = [
    ["innoscale-cli", /innoscale-cli/],
    ["a path into plugins/", /(^|[^A-Za-z0-9_./-])plugins\//],
    ["a path out of the staging tree", /(?:\.\.\/){4,}/],
  ];
  const problems = [];
  for (const file of scanned) {
    const lines = fs.readFileSync(file, "utf8").split("\n");
    lines.forEach((line, index) => {
      const what = escapes.find(([, pattern]) => pattern.test(line));
      if (what) problems.push(`${toPosix(path.relative(ctx.repoRoot, file))}:${index + 1} names ${what[0]}: ${line.trim().slice(0, 120)}`);
    });
  }
  return problems;
}

/** Checks that the index and working tree still hold exactly the recorded upstream tree. */
export function verifyPin(ctx, { pinId, patches = false, log = console.log }) {
  const pin = readPin(ctx, pinId);
  const prefix = upstreamPrefix(ctx, pinId);
  const problems = [...buildInputsProblems(ctx, pinId)];
  let tree;
  let series;
  try {
    tree = indexTreeAt({ repoRoot: ctx.repoRoot, prefix });
    if (tree !== pin.upstream.tree) {
      problems.push(`index tree ${tree} differs from the recorded upstream tree ${pin.upstream.tree}`);
    }
  } catch (error) {
    problems.push(`the index does not hold ${prefix}: ${error.message}`);
  }
  const status = worktreeStatus({ repoRoot: ctx.repoRoot, prefix });
  if (status) problems.push(`working tree differs from the index:\n${status}`);
  try {
    series = readSeries(ctx, pinId);
    if (series.series !== pin.patchesSeries) {
      problems.push(`patches are ${series.series} but the pin record says ${pin.patchesSeries}`);
    }
  } catch (error) {
    problems.push(error.message);
  }
  if (patches && series && problems.length === 0) {
    try {
      replayInTemp({ repoRoot: ctx.repoRoot, pin, series });
    } catch (error) {
      problems.push(`patch series does not apply to the pristine tree: ${error.message}`);
    }
  }
  for (const problem of problems) log(`problem: ${problem}`);
  if (problems.length === 0) {
    log(`${pinId} verified: tree ${pin.upstream.tree}, patches ${series.series}; overlays and patches build from resource/opencode alone`);
  }
  return { ok: problems.length === 0, problems, pin, tree, series };
}

/** Materializes the staging tree that builds and images are produced from. */
export function applyPin(ctx, { pinId, out, fresh = false, log = console.log }) {
  const pin = readPin(ctx, pinId);
  const series = readSeries(ctx, pinId);
  const staging = materializeStaging(ctx, { pinId, pin, series, out, fresh, log });
  // A tree staged elsewhere (another drive, a short path on Windows) is named by where it is, not by a chain of "..".
  const relative = path.relative(ctx.repoRoot, staging.tree);
  appendHistory(ctx, {
    type: "apply",
    pin: pinId,
    tree: relative.startsWith("..") ? toPosix(path.resolve(staging.tree)) : toPosix(relative),
    reused: staging.reused,
  });
  return staging;
}

/**
 * Makes a pin the active one. New sandboxes start on the pin in `pins/active.json`; sandboxes that
 * already exist keep the pin they were created with. Refuses a pin that does not verify or whose
 * newest smoke run did not pass.
 */
export function activatePin(ctx, { pinId, force = false, log = console.log }) {
  const verification = verifyPin(ctx, { pinId, log });
  if (!verification.ok && !force) {
    throw new Error(`${pinId} did not verify (see above). Fix that first, or pass --force knowingly.`);
  }
  const report = latestSmokeReport(ctx);
  const smoked = report?.pinId === pinId && report.ok === true;
  if (!smoked && !force) {
    throw new Error(
      `the newest smoke report is not a passing run for ${pinId}. Run: node resource/opencode/tools/pin.mjs smoke --pin ${pinId} --binary <opencode>`,
    );
  }
  const pin = readPin(ctx, pinId);
  const series = readSeries(ctx, pinId);
  const version = readJson(path.join(ctx.upstreamDir, pinId, "package.json")).version;
  const previous = readActive(ctx)?.pinId;
  const active = {
    pinId,
    upstreamTag: pin.upstream.tag,
    upstreamCommit: pin.upstream.commit,
    upstreamTree: pin.upstream.tree,
    runtimeImageTag: runtimeImageTag(pinId),
    patchesSeries: series.series,
    opencodeVersion: version,
    app: { base: appBase(pinId), serverUrl: APP_SERVER_URL },
    activatedAt: new Date().toISOString(),
  };
  writeJson(path.join(ctx.pinsDir, ACTIVE_FILE), active);
  appendHistory(ctx, { type: "activate", pin: pinId, previous, forced: !smoked || !verification.ok });
  log(`${pinId} is now the active pin${previous && previous !== pinId ? ` (was ${previous})` : ""}.`);
  log("Existing sandboxes keep the pin they were created with; only new ones start on this one.");
  return active;
}

export function pinStatus(ctx) {
  const active = readActive(ctx);
  return {
    active: active?.pinId ?? null,
    pins: listPins(ctx).map((pinId) => {
      const pin = readPin(ctx, pinId);
      return {
        pinId,
        tag: pin.upstream.tag,
        commit: pin.upstream.commit,
        tree: pin.upstream.tree,
        patchesSeries: pin.patchesSeries,
      };
    }),
  };
}
