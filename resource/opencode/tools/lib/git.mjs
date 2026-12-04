import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { git, gitText } from "./exec.mjs";

function toPosix(value) {
  return value.split(path.sep).join("/");
}

/**
 * Resolves an upstream tag to its commit and tree. The cache is a bare, shallow mirror that only ever
 * holds the tags this repo has vendored.
 */
export function resolveUpstreamTag({ cacheDir, source, tag, refresh = false }) {
  const cache = path.join(cacheDir, "upstream.git");
  if (!fs.existsSync(path.join(cache, "HEAD"))) {
    fs.mkdirSync(cache, { recursive: true });
    git(["init", "--bare", "--quiet", cache]);
    git(["-C", cache, "remote", "add", "origin", source]);
  }
  const existing = git(
    ["-C", cache, "rev-parse", "--verify", "--quiet", `refs/tags/${tag}^{commit}`],
    { capture: true, allowFailure: true },
  );
  if (refresh || existing.status !== 0) {
    git(["-C", cache, "fetch", "--quiet", "--depth=1", "--no-tags", "origin", `+refs/tags/${tag}:refs/tags/${tag}`]);
  }
  const commit = gitText(["-C", cache, "rev-parse", "--verify", `refs/tags/${tag}^{commit}`]);
  const tree = gitText(["-C", cache, "rev-parse", "--verify", `${commit}^{tree}`]);
  return { cache, commit, tree };
}

/**
 * Copies one upstream tree's objects into the repository. Only trees and blobs travel, never the
 * upstream commits, so the InnoScale history never becomes shallow and gains no foreign ancestry.
 */
export function importTreeObjects({ repoRoot, cache, tree }) {
  const packs = path.resolve(repoRoot, gitText(["-C", repoRoot, "rev-parse", "--git-path", "objects/pack"]));
  fs.mkdirSync(packs, { recursive: true });
  const scratch = fs.mkdtempSync(path.join(packs, "tmp-innoscale-"));
  try {
    git(
      ["-C", cache, "pack-objects", "--revs", "--delta-base-offset", path.join(scratch, "pack")],
      { input: `${tree}\n` },
    );
    const packFile = fs.readdirSync(scratch).find((name) => name.endsWith(".pack"));
    if (!packFile) throw new Error("git pack-objects wrote no pack file");
    const target = path.join(packs, packFile);
    // A pack is named after its content, so vendoring the same tree again is a no-op.
    if (!fs.existsSync(target)) fs.copyFileSync(path.join(scratch, packFile), target);
    if (!fs.existsSync(target.replace(/\.pack$/, ".idx"))) {
      git(["-C", repoRoot, "index-pack", target]);
    }
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

/** Puts an upstream tree under `prefix` in the index. Fails when anything already lives there. */
export function mountTreeInIndex({ repoRoot, tree, prefix }) {
  git(["-C", repoRoot, "read-tree", `--prefix=${toPosix(prefix)}/`, tree]);
}

/** Writes the index entries under `prefix` to the working tree. */
export function restoreWorktree({ repoRoot, prefix }) {
  git(["-C", repoRoot, "restore", "--worktree", "--", toPosix(prefix)]);
}

/** Tree id of what the index holds under `prefix`; the id to compare with the upstream tree. */
export function indexTreeAt({ repoRoot, prefix }) {
  return gitText(["-C", repoRoot, "write-tree", `--prefix=${toPosix(prefix)}/`]);
}

/**
 * How the working tree under `prefix` differs from the index, plus its untracked files.
 * Empty means clean. Deliberately ignores the index-to-HEAD distance: a freshly vendored
 * tree is staged but not committed yet.
 */
export function worktreeStatus({ repoRoot, prefix }) {
  const scoped = toPosix(prefix);
  const modified = gitText(["-C", repoRoot, "diff", "--name-status", "--", scoped]);
  const untracked = git(["-C", repoRoot, "ls-files", "--others", "--exclude-standard", "--", scoped], {
    capture: true,
  }).stdout.trimEnd();
  return [modified, untracked].filter(Boolean).join("\n");
}

/** The symlinks a tree holds, as `{ object, path }`: what ls-tree prints for mode 120000. */
function symlinkEntries({ repoRoot, tree }) {
  return gitText(["-C", repoRoot, "ls-tree", "-r", "-z", tree])
    .split("\0")
    .map((record) => /^120000 blob ([0-9a-f]+)\t(.+)$/s.exec(record))
    .filter(Boolean)
    .map((match) => ({ object: match[1], path: match[2] }));
}

/** Contents of the named blobs, in order, through one `cat-file --batch`. */
function blobContents({ repoRoot, objects }) {
  const out = git(["-C", repoRoot, "cat-file", "--batch"], {
    capture: true,
    input: `${objects.join("\n")}\n`,
  }).stdout;
  const contents = [];
  const header = /[0-9a-f]+ blob (\d+)\n/g;
  for (let match = header.exec(out); match; match = header.exec(out)) {
    const start = match.index + match[0].length;
    const size = Number(match[1]);
    contents.push(out.slice(start, start + size));
    header.lastIndex = start + size + 1;
  }
  return contents;
}

/**
 * Where git cannot create symlinks (a Windows checkout without the privilege, or `core.symlinks=false`)
 * it writes each link's target path as a small file instead, and whatever reads through the link gets
 * that text: upstream's icons under packages/app/public, for one. This replaces such files with a copy
 * of their target. Real symlinks are left alone, and so is a file whose content is not the link's
 * target, such as one a patch put in place of the link. Returns how many files were replaced.
 */
export function materializeSymlinks({ repoRoot, tree, destination }) {
  const root = path.resolve(destination);
  const entries = symlinkEntries({ repoRoot, tree }).filter(({ path: relative }) =>
    fs.lstatSync(path.join(root, relative), { throwIfNoEntry: false })?.isFile(),
  );
  if (entries.length === 0) return 0;
  const targets = blobContents({ repoRoot, objects: entries.map((entry) => entry.object) });
  let replaced = 0;
  for (const [index, entry] of entries.entries()) {
    const file = path.join(root, entry.path);
    const target = targets[index];
    if (fs.readFileSync(file, "utf8") !== target) continue;
    const source = path.resolve(path.dirname(file), target);
    if (!source.startsWith(root + path.sep)) {
      throw new Error(`${entry.path} links to ${target}, which is outside the tree`);
    }
    if (!fs.existsSync(source)) continue;
    fs.copyFileSync(source, file);
    replaced += 1;
  }
  return replaced;
}

/** Writes exactly one tree to `destination` through a temporary index, leaving the real index alone. */
export function exportTree({ repoRoot, tree, destination }) {
  fs.mkdirSync(destination, { recursive: true });
  const index = path.join(os.tmpdir(), `innoscale-pin-index-${process.pid}-${Date.now()}`);
  const env = { GIT_INDEX_FILE: index };
  // The blobs as they are, whatever the host's git would do to line endings: Git for Windows installs with
  // core.autocrlf=true, which turned a staging tree into CRLF once, and `git am` then refused every patch.
  const exact = ["-c", "core.autocrlf=false", "-c", "core.eol=lf"];
  try {
    git(["-C", repoRoot, ...exact, "read-tree", tree], { env });
    git(["-C", repoRoot, ...exact, "checkout-index", "-a", "-f", `--prefix=${toPosix(path.resolve(destination))}/`], {
      env,
    });
  } finally {
    fs.rmSync(index, { force: true });
  }
  materializeSymlinks({ repoRoot, tree, destination });
}
