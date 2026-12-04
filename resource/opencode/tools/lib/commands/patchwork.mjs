import fs from "node:fs";
import path from "node:path";
import { git, gitText } from "../exec.mjs";
import { exportTree } from "../git.mjs";
import {
  appendHistory,
  patchesSeries,
  pinPaths,
  readPin,
  readSeries,
  seriesPaths,
  sha256File,
  writeJson,
} from "../pins.mjs";

/**
 * A throwaway git repository whose first commit is the pristine upstream tree, so InnoScale patches
 * are authored as ordinary commits and re-targeted with `git rebase` or `git am`.
 */
export function initPatchwork(ctx, { pinId, log = console.log }) {
  const pin = readPin(ctx, pinId);
  const dir = path.join(ctx.buildDir, pinId, "patchwork");
  const exported = fs.existsSync(path.join(dir, ".git"));
  const committed =
    exported && gitText(["-C", dir, "rev-parse", "--verify", "--quiet", "HEAD"], { allowFailure: true }) !== "";
  if (committed) return { dir, pin };
  if (!exported) {
    if (fs.existsSync(dir)) {
      if (fs.readdirSync(dir).length > 0) {
        throw new Error(`${dir} exists and is not a patchwork repository; remove it first`);
      }
      fs.rmdirSync(dir);
    }
    exportTree({ repoRoot: ctx.repoRoot, tree: pin.upstream.tree, destination: dir });
    git(["init", "--quiet", "--initial-branch=main", dir]);
  }
  for (const [key, value] of [
    ["core.autocrlf", "false"],
    // Upstream has paths beyond Windows' 260-character limit.
    ["core.longpaths", "true"],
    ["user.name", "innoscale-pin"],
    ["user.email", "innoscale-pin@localhost"],
  ]) {
    git(["-C", dir, "config", key, value]);
  }
  // Upstream tracks a few files its own .gitignore matches, so the baseline needs a forced add.
  git(["-C", dir, "add", "--force", "--all"]);
  git([
    "-C",
    dir,
    "commit",
    "--quiet",
    "--no-gpg-sign",
    "--message",
    `upstream ${pin.upstream.tag} (${pin.upstream.commit})`,
  ]);
  log(`patchwork ready: ${dir}`);
  return { dir, pin };
}

/** Exports the commits on top of the pristine baseline as `patches/<pinId>/*.patch`. */
export function exportPatches(ctx, { pinId, log = console.log }) {
  const { dir } = initPatchwork(ctx, { pinId, log });
  const base = gitText(["-C", dir, "rev-list", "--max-parents=0", "HEAD"]);
  const range = `${base}..HEAD`;
  const target = seriesPaths(ctx, pinId).dir;
  fs.mkdirSync(target, { recursive: true });
  for (const name of fs.readdirSync(target)) {
    if (name.endsWith(".patch")) fs.rmSync(path.join(target, name));
  }
  if (gitText(["-C", dir, "rev-list", "--count", range]) !== "0") {
    git(["-C", dir, "format-patch", "--zero-commit", "--no-signature", "--output-directory", target, range]);
  }
  const patches = fs
    .readdirSync(target)
    .filter((name) => name.endsWith(".patch"))
    .sort()
    .map((name) => {
      const file = path.join(target, name);
      const subject = patchSubject(fs.readFileSync(file, "utf8"));
      return { file: name, sha256: sha256File(file), subject };
    });
  writeJson(seriesPaths(ctx, pinId).record, { patches });
  const pin = readPin(ctx, pinId);
  pin.patchesSeries = patchesSeries(patches);
  writeJson(pinPaths(ctx, pinId).record, pin);
  appendHistory(ctx, { type: "patches", pin: pinId, count: patches.length, series: pin.patchesSeries });
  log(`${patches.length} patch(es) saved to ${path.relative(ctx.repoRoot, target)}; series ${pin.patchesSeries}`);
  return { dir, patches, series: pin.patchesSeries };
}

/**
 * The subject of a patch file as `git format-patch` wrote it. Git folds a long subject over lines the way
 * mail headers are folded, each continuation starting with a space; the line breaks come out, the words stay.
 */
export function patchSubject(text) {
  const lines = text.split("\n");
  const start = lines.findIndex((line) => line.startsWith("Subject: "));
  if (start === -1) return "";
  const words = [];
  for (const line of lines.slice(start)) {
    if (words.length > 0 && !/^[ \t]/.test(line)) break;
    words.push(line);
  }
  return words
    .join("")
    .replace(/^Subject: (\[PATCH[^\]]*\] )?/, "")
    .trim();
}

/**
 * Carries another pin's patch series onto this pin, the step an upgrade needs when the patches
 * still apply. On a conflict the patchwork is left in the middle of `git am`: resolve it there,
 * run `git am --continue`, then `patch-save`.
 */
export function rebasePatches(ctx, { pinId, from, log = console.log }) {
  const { dir } = initPatchwork(ctx, { pinId, log });
  if (gitText(["-C", dir, "rev-list", "--count", `${baseline(dir)}..HEAD`]) !== "0") {
    throw new Error(`${pinId} already has commits in ${dir}; run patch-save instead`);
  }
  const source = seriesPaths(ctx, from).dir;
  const files = readSeries(ctx, from).patches.map((patch) => path.join(source, patch.file));
  if (files.length === 0) {
    log(`${from} has no patches to carry over`);
    return exportPatches(ctx, { pinId, log });
  }
  const applied = git(["-C", dir, "am", "--3way", ...files], { capture: true, allowFailure: true });
  if (applied.status !== 0) {
    throw new Error(
      `git stopped while carrying a patch from ${from} onto ${pinId}. In ${dir}, bring the files it names to the intended result, \`git add\` them and run \`git am --continue\` (or \`--skip\`/\`--abort\`), then run: node resource/opencode/tools/pin.mjs patch-save --pin ${pinId}\n${applied.stdout}${applied.stderr}`.trim(),
    );
  }
  return exportPatches(ctx, { pinId, log });
}

function baseline(dir) {
  return gitText(["-C", dir, "rev-list", "--max-parents=0", "HEAD"]);
}
