import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { exportPatches, initPatchwork, rebasePatches } from "./commands/patchwork.mjs";
import { applyPin, vendorPin, verifyPin } from "./commands/vendor.mjs";
import { git, gitText } from "./exec.mjs";
import { indexTreeAt, worktreeStatus } from "./git.mjs";
import { createContext } from "./paths.mjs";
import { appendHistory, assertPinId, patchesSeries, readHistory, sha256File, upstreamPrefix } from "./pins.mjs";

// Each test spawns dozens of git processes, which is slow on Windows.
vi.setConfig({ testTimeout: 60_000 });

const PIN = "v1.0.0";
const ORIGINAL = "export const server = () => location.origin\n";
const PATCHED = "export const server = () => import.meta.env.VITE_OPENCODE_SERVER_URL ?? location.origin\n";
const quiet = () => {};
const tempDirs = [];

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "innoscale-pin-test-"));
  tempDirs.push(dir);
  return dir;
}

function writeFile(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function writeJson(file, value) {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function configureIdentity(dir) {
  git(["-C", dir, "config", "user.name", "test"]);
  git(["-C", dir, "config", "user.email", "test@localhost"]);
}

/**
 * A stand-in for anomalyco/opencode: a few source files, a file with CRLF line endings,
 * an executable and a symlink, all committed and tagged.
 */
function createUpstream(dir) {
  git(["init", "--quiet", "--initial-branch=main", dir]);
  configureIdentity(dir);
  git(["-C", dir, "config", "core.autocrlf", "false"]);
  writeFile(path.join(dir, "README.md"), "upstream\n");
  writeFile(path.join(dir, "packages/app/src/runtime/platform/web.ts"), ORIGINAL);
  // Names the InnoScale root .gitignore swallows when files are copied instead of mounted.
  writeFile(path.join(dir, "history/entry.ts"), "export const entry = 1\n");
  writeFile(path.join(dir, "reference/notes.md"), "notes\n");
  writeFile(path.join(dir, "crlf.txt"), "a\r\nb\r\n");
  writeFile(path.join(dir, "bin/run.sh"), "#!/bin/sh\necho hi\n");
  writeFile(path.join(dir, "favicon.png"), "png");
  git(["-C", dir, "add", "--all"]);
  // The symlink and the executable bit live in the index, so the fixture also works on Windows.
  const link = gitText(["-C", dir, "hash-object", "-w", "--stdin"], { input: "favicon.png" });
  git(["-C", dir, "update-index", "--add", "--cacheinfo", `120000,${link},link.png`]);
  git(["-C", dir, "update-index", "--chmod=+x", "bin/run.sh"]);
  git(["-C", dir, "commit", "--quiet", "--no-gpg-sign", "--message", "upstream"]);
  git(["-C", dir, "tag", PIN]);
  // Two later releases: one the InnoScale patch still applies to, one that changes the same lines.
  writeFile(path.join(dir, "docs.md"), "docs\n");
  git(["-C", dir, "add", "--all"]);
  git(["-C", dir, "commit", "--quiet", "--no-gpg-sign", "--message", "docs"]);
  git(["-C", dir, "tag", "v1.1.0"]);
  writeFile(path.join(dir, "packages/app/src/runtime/platform/web.ts"), "export const server = () => '/elsewhere'\n");
  git(["-C", dir, "add", "--all"]);
  git(["-C", dir, "commit", "--quiet", "--no-gpg-sign", "--message", "rewrite"]);
  git(["-C", dir, "tag", "v1.2.0"]);
  return {
    dir,
    commit: gitText(["-C", dir, "rev-parse", `${PIN}^{commit}`]),
    tree: gitText(["-C", dir, "rev-parse", `${PIN}^{tree}`]),
  };
}

/** A stand-in for the InnoScale checkout, with the same unanchored ignore rules that matter here. */
function createProduct() {
  const root = path.join(tempDir(), "product");
  git(["init", "--quiet", "--initial-branch=main", root]);
  configureIdentity(root);
  writeFile(path.join(root, ".gitignore"), "history/\nreference/\n");
  writeFile(path.join(root, ".gitattributes"), "* text=auto eol=lf\n");
  writeFile(path.join(root, "app.txt"), "app\n");
  git(["-C", root, "add", "--all"]);
  git(["-C", root, "commit", "--quiet", "--no-gpg-sign", "--message", "product"]);
  for (const name of ["pins", "upstream", "patches", path.join("overlays", "tree"), path.join("overlays", "image")]) {
    fs.mkdirSync(path.join(root, "resource", "opencode", name), { recursive: true });
  }
  return createContext(root);
}

// The upstream fixture is read-only, so every test shares one and it outlives the per-test cleanup.
const upstreamFixture = createUpstream(
  fs.mkdtempSync(path.join(os.tmpdir(), "innoscale-pin-test-upstream-")),
);

function vendored() {
  const upstream = upstreamFixture;
  const ctx = createProduct();
  vendorPin(ctx, { tag: PIN, source: upstream.dir, log: quiet });
  const prefix = upstreamPrefix(ctx, PIN);
  return { ctx, upstream, prefix, base: path.join(ctx.repoRoot, prefix) };
}

/** Authors one InnoScale patch through the patchwork repository, the way a developer would. */
function authorPatch(ctx, content) {
  const { dir } = initPatchwork(ctx, { pinId: PIN, log: quiet });
  const target = path.join(dir, "packages/app/src/runtime/platform/web.ts");
  fs.writeFileSync(target, content);
  git(["-C", dir, "add", "--all"]);
  git(["-C", dir, "commit", "--quiet", "--no-gpg-sign", "--message", "app: configurable server URL"]);
  return exportPatches(ctx, { pinId: PIN, log: quiet });
}

describe("pin ids and records", () => {
  it("accepts names that work as directory names and image tags, and rejects the rest", () => {
    expect(assertPinId("v2.4.3")).toBe("v2.4.3");
    expect(assertPinId("v2.4.3-inno.1")).toBe("v2.4.3-inno.1");
    for (const bad of ["", "../x", "a/b", "a b", "-leading", "中文", undefined]) {
      expect(() => assertPinId(bad)).toThrow(/Invalid pin id/);
    }
  });

  it("identifies a patch series by its file names and contents", () => {
    expect(patchesSeries([])).toBe("none");
    const first = patchesSeries([{ file: "0001-a.patch", sha256: "aaa" }]);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(patchesSeries([{ file: "0001-a.patch", sha256: "aaa" }])).toBe(first);
    expect(patchesSeries([{ file: "0001-a.patch", sha256: "bbb" }])).not.toBe(first);
    expect(patchesSeries([{ file: "0001-b.patch", sha256: "aaa" }])).not.toBe(first);
  });

  it("appends history entries with timestamps and reads them back in order", () => {
    const ctx = createContext(path.join(tempDir(), "repo"));
    appendHistory(ctx, { type: "vendor", pin: PIN });
    appendHistory(ctx, { type: "apply", pin: PIN, reused: false });
    const history = readHistory(ctx);
    expect(history.map((entry) => entry.type)).toEqual(["vendor", "apply"]);
    expect(history.every((entry) => !Number.isNaN(Date.parse(entry.at)))).toBe(true);
  });
});

describe("vendorPin", () => {
  it("mounts the upstream tree byte for byte, whatever the repository's ignore rules say", () => {
    const { ctx, upstream, prefix, base } = vendored();
    const pin = readJson(path.join(ctx.pinsDir, PIN, "pin.json"));
    expect(pin.upstream).toMatchObject({ tag: PIN, commit: upstream.commit, tree: upstream.tree });
    expect(indexTreeAt({ repoRoot: ctx.repoRoot, prefix })).toBe(upstream.tree);

    // These would be silently dropped by the product's .gitignore if files were copied in.
    expect(fs.readFileSync(path.join(base, "history/entry.ts"), "utf8")).toBe("export const entry = 1\n");
    expect(fs.readFileSync(path.join(base, "reference/notes.md"), "utf8")).toBe("notes\n");
    expect(fs.readFileSync(path.join(base, "crlf.txt"), "utf8")).toBe("a\r\nb\r\n");

    const entries = gitText(["-C", ctx.repoRoot, "ls-files", "--stage", "--", prefix]);
    expect(entries).toMatch(new RegExp(`100755 [0-9a-f]{40} 0\\t${prefix}/bin/run.sh`));
    expect(entries).toMatch(new RegExp(`120000 [0-9a-f]{40} 0\\t${prefix}/link.png`));
    const link = path.join(base, "link.png");
    const isSymlink = fs.lstatSync(link).isSymbolicLink();
    expect(isSymlink ? fs.readlinkSync(link) : fs.readFileSync(link, "utf8")).toBe("favicon.png");

    // Nothing is modified or untracked, and the product's own files are untouched.
    expect(worktreeStatus({ repoRoot: ctx.repoRoot, prefix })).toBe("");
    expect(fs.readFileSync(path.join(ctx.repoRoot, "app.txt"), "utf8")).toBe("app\n");
  });

  it("brings trees and blobs only: no shallow file, no upstream commit", () => {
    const { ctx, upstream } = vendored();
    expect(fs.existsSync(path.join(ctx.repoRoot, ".git", "shallow"))).toBe(false);
    const probe = git(["-C", ctx.repoRoot, "cat-file", "-e", upstream.commit], {
      capture: true,
      allowFailure: true,
    });
    expect(probe.status).not.toBe(0);
    expect(gitText(["-C", ctx.repoRoot, "rev-list", "--all", "--count"])).toBe("1");
  });

  it("refuses to vendor an existing pin and reuses the upstream cache for another pin id", () => {
    const { ctx, upstream } = vendored();
    expect(() => vendorPin(ctx, { tag: PIN, source: upstream.dir, log: quiet })).toThrow(/already exists/);
    const second = vendorPin(ctx, { tag: PIN, pinId: "v1.0.0-r2", source: upstream.dir, log: quiet });
    expect(second.upstream.tree).toBe(upstream.tree);
    expect(fs.readdirSync(ctx.upstreamDir).sort()).toEqual(["v1.0.0", "v1.0.0-r2"]);
  });

  it("records where the tree came from in the history", () => {
    const { ctx, upstream } = vendored();
    const [entry] = readHistory(ctx);
    expect(entry).toMatchObject({ type: "vendor", pin: PIN, tag: PIN, commit: upstream.commit, source: upstream.dir });
  });
});

describe("verifyPin", () => {
  it("passes for an untouched pin", () => {
    const { ctx } = vendored();
    const result = verifyPin(ctx, { pinId: PIN, patches: true, log: quiet });
    expect(result.problems).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it("fails once a vendored file is edited or an untracked file appears", () => {
    const { ctx, base } = vendored();
    fs.appendFileSync(path.join(base, "README.md"), "edited\n");
    let result = verifyPin(ctx, { pinId: PIN, log: quiet });
    expect(result.ok).toBe(false);
    expect(result.problems.join("\n")).toMatch(/working tree differs/);

    git(["-C", ctx.repoRoot, "checkout", "--", "resource/opencode/upstream"]);
    writeFile(path.join(base, "scratch.txt"), "scratch\n");
    result = verifyPin(ctx, { pinId: PIN, log: quiet });
    expect(result.ok).toBe(false);
    expect(result.problems.join("\n")).toMatch(/scratch\.txt/);
  });

  it("fails when a patch file was edited after patch-save recorded it", () => {
    const { ctx } = vendored();
    authorPatch(ctx, PATCHED);
    const patch = path.join(ctx.patchesDir, PIN, "0001-app-configurable-server-url.patch");
    fs.appendFileSync(patch, "\n");
    const result = verifyPin(ctx, { pinId: PIN, log: quiet });
    expect(result.ok).toBe(false);
    expect(result.problems.join("\n")).toMatch(/differs from its recorded sha256/);
  });
});

describe("staging", () => {
  it("builds upstream + overlays + patches, keeps the vendored tree pristine, and reuses the result", () => {
    const { ctx } = vendored();
    writeFile(path.join(ctx.overlaysDir, "tree", "packages/app/innoscale.txt"), "overlay\n");
    writeFile(path.join(ctx.overlaysDir, "image", "entrypoint.sh"), "#!/bin/sh\n");
    authorPatch(ctx, PATCHED);

    const staged = applyPin(ctx, { pinId: PIN, log: quiet });
    expect(staged.reused).toBe(false);
    const web = fs.readFileSync(path.join(staged.tree, "packages/app/src/runtime/platform/web.ts"), "utf8");
    expect(web).toContain("VITE_OPENCODE_SERVER_URL");
    expect(fs.readFileSync(path.join(staged.tree, "packages/app/innoscale.txt"), "utf8")).toBe("overlay\n");
    expect(fs.existsSync(path.join(staged.tree, "innoscale-image/entrypoint.sh"))).toBe(true);
    expect(fs.existsSync(path.join(staged.tree, ".git"))).toBe(false);
    expect(verifyPin(ctx, { pinId: PIN, patches: true, log: quiet }).ok).toBe(true);
    // A link git could not create is exported as its target's content, not as its path.
    expect(fs.readFileSync(path.join(staged.tree, "link.png"), "utf8")).toBe("png");

    // A tree exported before links were restored is repaired on reuse, not rebuilt, and a file that is
    // not the link's path, such as one a patch put in its place, is left alone.
    const link = path.join(staged.tree, "link.png");
    const unlink = (content) => {
      fs.rmSync(link, { force: true });
      writeFile(link, content);
    };
    unlink("favicon.png");
    expect(applyPin(ctx, { pinId: PIN, log: quiet }).reused).toBe(true);
    expect(fs.readFileSync(link, "utf8")).toBe("png");
    unlink("replaced by a patch\n");
    expect(applyPin(ctx, { pinId: PIN, log: quiet }).reused).toBe(true);
    expect(fs.readFileSync(link, "utf8")).toBe("replaced by a patch\n");

    // An overlay edit swaps the overlays in place and leaves installed dependencies alone.
    writeFile(path.join(staged.tree, "node_modules", "marker.txt"), "installed\n");
    writeFile(path.join(ctx.overlaysDir, "tree", "packages/app/innoscale.txt"), "overlay v2\n");
    const refreshed = applyPin(ctx, { pinId: PIN, log: quiet });
    expect(refreshed.reused).toBe(false);
    expect(refreshed.refreshed).toBe("overlays");
    expect(fs.readFileSync(path.join(staged.tree, "packages/app/innoscale.txt"), "utf8")).toBe("overlay v2\n");
    expect(fs.readFileSync(path.join(staged.tree, "node_modules/marker.txt"), "utf8")).toBe("installed\n");

    // A changed patch series restores the pristine files in place. Installed dependencies survive,
    // and whatever the earlier series had created is removed.
    const { dir } = initPatchwork(ctx, { pinId: PIN, log: quiet });
    writeFile(path.join(dir, "README.md"), "upstream, patched\n");
    writeFile(path.join(dir, "added-by-patch.txt"), "new\n");
    git(["-C", dir, "add", "--all"]);
    git(["-C", dir, "commit", "--quiet", "--no-gpg-sign", "--message", "readme: second patch"]);
    expect(exportPatches(ctx, { pinId: PIN, log: quiet }).patches).toHaveLength(2);
    const withSecond = applyPin(ctx, { pinId: PIN, log: quiet });
    expect(withSecond.refreshed).toBe("patches");
    expect(fs.existsSync(path.join(withSecond.tree, "node_modules/marker.txt"))).toBe(true);
    expect(fs.readFileSync(path.join(withSecond.tree, "README.md"), "utf8")).toBe("upstream, patched\n");
    expect(fs.existsSync(path.join(withSecond.tree, "added-by-patch.txt"))).toBe(true);
    expect(fs.readFileSync(path.join(withSecond.tree, "packages/app/innoscale.txt"), "utf8")).toBe("overlay v2\n");

    // Dropping that commit again removes its file, brings the pristine README back and keeps the first patch.
    git(["-C", dir, "reset", "--hard", "--quiet", "HEAD~1"]);
    exportPatches(ctx, { pinId: PIN, log: quiet });
    const back = applyPin(ctx, { pinId: PIN, log: quiet });
    expect(back.refreshed).toBe("patches");
    expect(fs.existsSync(path.join(back.tree, "added-by-patch.txt"))).toBe(false);
    expect(fs.readFileSync(path.join(back.tree, "README.md"), "utf8")).toBe("upstream\n");
    expect(fs.readFileSync(path.join(back.tree, "packages/app/src/runtime/platform/web.ts"), "utf8")).toContain(
      "VITE_OPENCODE_SERVER_URL",
    );
    expect(fs.existsSync(path.join(back.tree, "node_modules/marker.txt"))).toBe(true);
  });

  it("fails loudly when a patch does not apply", () => {
    const { ctx } = vendored();
    authorPatch(ctx, PATCHED);
    // Swap the saved patch for one that targets a file the upstream tree does not have,
    // and make every record agree with it so only the replay can catch the problem.
    const patch = path.join(ctx.patchesDir, PIN, "0001-app-configurable-server-url.patch");
    writeFile(
      patch,
      "diff --git a/missing.txt b/missing.txt\n--- a/missing.txt\n+++ b/missing.txt\n@@ -1 +1 @@\n-a\n+b\n",
    );
    const seriesFile = path.join(ctx.patchesDir, PIN, "series.json");
    const series = readJson(seriesFile);
    series.patches[0].sha256 = sha256File(patch);
    writeJson(seriesFile, series);
    const pinFile = path.join(ctx.pinsDir, PIN, "pin.json");
    const pin = readJson(pinFile);
    pin.patchesSeries = patchesSeries(series.patches);
    writeJson(pinFile, pin);

    expect(() => applyPin(ctx, { pinId: PIN, log: quiet })).toThrow(/missing\.txt/);
  });

  it("never deletes a directory it did not prepare", () => {
    const { ctx } = vendored();
    const out = tempDir();
    writeFile(path.join(out, "tree", "keep.txt"), "keep\n");
    expect(() => applyPin(ctx, { pinId: PIN, out, log: quiet })).toThrow(/was not prepared by this tool/);
    expect(fs.readFileSync(path.join(out, "tree", "keep.txt"), "utf8")).toBe("keep\n");
  });
});

describe("patch-rebase", () => {
  it("carries a pin's patches onto the next release when they still apply", () => {
    const { ctx, upstream } = vendored();
    authorPatch(ctx, PATCHED);
    vendorPin(ctx, { tag: "v1.1.0", source: upstream.dir, log: quiet });

    const carried = rebasePatches(ctx, { pinId: "v1.1.0", from: PIN, log: quiet });
    expect(carried.patches.map((patch) => patch.subject)).toEqual(["app: configurable server URL"]);
    expect(verifyPin(ctx, { pinId: "v1.1.0", patches: true, log: quiet }).ok).toBe(true);
    const staged = applyPin(ctx, { pinId: "v1.1.0", log: quiet });
    const web = fs.readFileSync(path.join(staged.tree, "packages/app/src/runtime/platform/web.ts"), "utf8");
    expect(web).toBe(PATCHED);
    expect(fs.readFileSync(path.join(staged.tree, "docs.md"), "utf8")).toBe("docs\n");
  });

  it("stops inside git am when the release changed the same lines", () => {
    const { ctx, upstream } = vendored();
    authorPatch(ctx, PATCHED);
    vendorPin(ctx, { tag: "v1.2.0", source: upstream.dir, log: quiet });

    expect(() => rebasePatches(ctx, { pinId: "v1.2.0", from: PIN, log: quiet })).toThrow(
      /git stopped while carrying a patch from v1.0.0 onto v1.2.0.*git am --continue/s,
    );
    // Nothing was recorded for the new pin, so nobody can build it believing it carries the patch.
    expect(fs.existsSync(path.join(ctx.patchesDir, "v1.2.0", "series.json"))).toBe(false);
    // git am is paused mid-series: the patchwork is left exactly as git explains in the error.
    const { dir } = initPatchwork(ctx, { pinId: "v1.2.0", log: quiet });
    expect(fs.existsSync(path.join(dir, ".git", "rebase-apply"))).toBe(true);
    expect(gitText(["-C", dir, "status", "--short"])).toBe("");
  });
});

afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
});

afterAll(() => {
  fs.rmSync(upstreamFixture.dir, { recursive: true, force: true });
});
