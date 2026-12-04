import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CommandError, detachedFromRepo, git } from "./exec.mjs";
import { exportTree, materializeSymlinks } from "./git.mjs";
import { readJson, sha256File, sha256Text, toPosix, writeJson } from "./pins.mjs";

export const BUILD_RECORD = "innoscale-build.json";

export function collectFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collectFiles(full, out);
    else out.push(full);
  }
  return out;
}

/** sha256 over every overlay file's path and content, so any edit invalidates the staging tree. */
export function overlayDigest(overlaysDir) {
  const lines = collectFiles(overlaysDir)
    .sort()
    .map((file) => `${toPosix(path.relative(overlaysDir, file))}  ${sha256File(file)}\n`);
  return sha256Text(lines.join(""));
}

export function stagingFingerprint({ tree, series, overlays }) {
  return sha256Text(JSON.stringify({ tree, series, overlays }));
}

export function stagingPaths(ctx, pinId, out) {
  const root = path.resolve(out ?? path.join(ctx.buildDir, pinId));
  return { root, tree: path.join(root, "tree") };
}

/** Applies a patch series to a plain directory. Every patch is checked before it is applied. */
export function applyPatches({ tree, patches }) {
  // The staging tree sits inside the InnoScale checkout, so git apply must treat it as plain
  // files. Outside a repository only the user's global git config applies; a machine with
  // `core.autocrlf=true` would otherwise write every patched file with CRLF line endings.
  const options = { cwd: tree, env: detachedFromRepo(path.resolve(tree, "..")) };
  const command = ["-c", "core.autocrlf=false", "-c", "core.eol=lf", "apply"];
  for (const patch of patches) {
    const checked = git([...command, "--check", "--whitespace=nowarn", patch.file], {
      ...options,
      capture: true,
      allowFailure: true,
    });
    if (checked.status !== 0) {
      throw new CommandError(`${path.basename(patch.file)} does not apply:\n${checked.stderr.trim()}`, {
        patch: patch.file,
      });
    }
    git([...command, "--whitespace=nowarn", patch.file], options);
  }
}

/** Where an overlay file lands in the staging tree, as a path relative to that tree. */
function overlayTargets(ctx) {
  const targets = [];
  for (const [source, prefix] of [
    [path.join(ctx.overlaysDir, "tree"), ""],
    [path.join(ctx.overlaysDir, "image"), "innoscale-image"],
  ]) {
    for (const file of collectFiles(source)) {
      targets.push([file, toPosix(path.join(prefix, path.relative(source, file)))]);
    }
  }
  return targets;
}

function copyOverlays(ctx, tree) {
  const files = [];
  for (const [source, relative] of overlayTargets(ctx)) {
    const target = path.join(tree, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(source, target);
    files.push(relative);
  }
  return files;
}

/** Removes previously copied overlay files and the directories they leave empty. */
function removeOverlays(tree, files) {
  for (const relative of files) {
    fs.rmSync(path.join(tree, relative), { force: true });
    for (let dir = path.dirname(path.join(tree, relative)); dir.startsWith(tree) && dir !== tree; dir = path.dirname(dir)) {
      if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
    }
  }
}

/** Only removes a staging tree this tool created, or an empty directory. */
function removeStagingTree(tree) {
  if (!fs.existsSync(tree)) return;
  const ours = fs.existsSync(path.join(tree, BUILD_RECORD));
  const empty = !ours && fs.readdirSync(tree).length === 0;
  if (!ours && !empty) {
    throw new Error(
      `${tree} exists and was not prepared by this tool; move it away or pass --out <dir> somewhere else`,
    );
  }
  fs.rmSync(tree, { recursive: true, force: true });
}

/**
 * Materializes the build tree for a pin: pristine upstream, InnoScale overlays, then the patch series.
 * A staging tree is reused while its fingerprint (upstream tree, patches, overlays) is unchanged.
 * Overlays alone are swapped in place, and a changed patch series restores the pristine files in
 * place, so an expensive `bun install` survives both. A different upstream tree rebuilds everything.
 */
export function materializeStaging(ctx, { pinId, pin, series, out, fresh = false, log = () => {} }) {
  const paths = stagingPaths(ctx, pinId, out);
  const overlays = overlayDigest(ctx.overlaysDir);
  const fingerprint = stagingFingerprint({ tree: pin.upstream.tree, series: series.series, overlays });
  const record = path.join(paths.tree, BUILD_RECORD);
  const existing = fs.existsSync(record) ? readJson(record) : undefined;
  if (!fresh && existing?.fingerprint === fingerprint) {
    log(`staging is up to date: ${paths.tree}`);
    // Cheap enough to repeat, and it repairs a tree exported before links were restored.
    const restored = materializeSymlinks({ repoRoot: ctx.repoRoot, tree: pin.upstream.tree, destination: paths.tree });
    if (restored > 0) log(`restored ${restored} symlink(s) that git could not create`);
    return { ...paths, reused: true, fingerprint };
  }
  const base = {
    pinId,
    upstreamTag: pin.upstream.tag,
    upstreamCommit: pin.upstream.commit,
    upstreamTree: pin.upstream.tree,
    patchesSeries: series.series,
    overlays,
    fingerprint,
    preparedAt: new Date().toISOString(),
  };
  const sameTree = !fresh && existing?.upstreamTree === pin.upstream.tree;
  if (sameTree && existing.patchesSeries === series.series) {
    log(`only overlays changed; swapping them in ${paths.tree}`);
    removeOverlays(paths.tree, existing.overlayFiles ?? []);
    const overlayFiles = copyOverlays(ctx, paths.tree);
    writeJson(record, { ...base, createdFiles: existing.createdFiles ?? [], overlayFiles });
    return { ...paths, reused: false, refreshed: "overlays", fingerprint };
  }
  if (sameTree) {
    log(`the patch series changed; restoring the pristine files in place at ${paths.tree}`);
    for (const relative of existing.createdFiles ?? []) {
      fs.rmSync(path.join(paths.tree, relative), { force: true });
    }
    exportTree({ repoRoot: ctx.repoRoot, tree: pin.upstream.tree, destination: paths.tree });
    removeOverlays(paths.tree, existing.overlayFiles ?? []);
    const createdFiles = applySeries(ctx, { tree: paths.tree, series, log });
    const overlayFiles = copyOverlays(ctx, paths.tree);
    writeJson(record, { ...base, createdFiles, overlayFiles });
    return { ...paths, reused: false, refreshed: "patches", fingerprint };
  }
  removeStagingTree(paths.tree);
  log(`exporting upstream ${pin.upstream.tag} ${pin.upstream.tree.slice(0, 12)}`);
  exportTree({ repoRoot: ctx.repoRoot, tree: pin.upstream.tree, destination: paths.tree });
  const createdFiles = applySeries(ctx, { tree: paths.tree, series, log });
  const overlayFiles = copyOverlays(ctx, paths.tree);
  writeJson(record, { ...base, createdFiles, overlayFiles });
  log(`staging ready: ${paths.tree}`);
  return { ...paths, reused: false, fingerprint };
}

/** Applies the series and returns the paths its patches create, so a later refresh can remove them. */
function applySeries(ctx, { tree, series, log }) {
  const patches = series.patches.map((patch) => ({ ...patch, file: path.join(series.dir, patch.file) }));
  log(`applying ${patches.length} patch(es)`);
  applyPatches({ tree, patches });
  return patches.flatMap(filesCreatedBy);
}

/** Files a patch adds (`--- /dev/null`) or renames something into. */
function filesCreatedBy(patch) {
  const text = fs.readFileSync(patch.file, "utf8");
  const created = [...text.matchAll(/^--- \/dev\/null\n\+\+\+ b\/(.+)$/gm)].map((match) => match[1].trim());
  const renamed = [...text.matchAll(/^rename to (.+)$/gm)].map((match) => match[1].trim());
  return [...created, ...renamed];
}

/** Replays a patch series on a throwaway export of the pristine tree. */
export function replayInTemp({ repoRoot, pin, series }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "innoscale-pin-verify-"));
  try {
    exportTree({ repoRoot, tree: pin.upstream.tree, destination: dir });
    const patches = series.patches.map((patch) => ({ ...patch, file: path.join(series.dir, patch.file) }));
    applyPatches({ tree: dir, patches });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
