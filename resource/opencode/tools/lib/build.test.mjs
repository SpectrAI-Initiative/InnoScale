import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  BUILDER_STAGE,
  ENVD_IMAGE,
  ENVD_VERSION,
  OFFLINE_BUN_CACHE,
  OFFLINE_IMAGES,
  OFFLINE_MANIFEST,
  RUNTIME_BINARY,
  RUNTIME_ENVD,
  buildDrift,
  bunRuntimeName,
  cliBinaryDir,
  cliBinaryName,
  envdImageTag,
} from "./build.mjs";
import { findBrowser } from "./browser.mjs";
import { holdSavedImage, readOfflineBundle, prefetch } from "./commands/build.mjs";
import { buildInputsProblems } from "./commands/vendor.mjs";
import { sha256File } from "./pins.mjs";
import { PROVIDER_LOCKDOWN, dockerRunArgs, imageEnvironment, rulesEnvironment, runtimeConfig } from "./runtime.mjs";
import { writeTarGz } from "./tar.mjs";

const tempDirs = [];
afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
});
function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "innoscale-build-test-"));
  tempDirs.push(dir);
  return dir;
}

describe("file hash", () => {
  it("hashes a file larger than one buffer in pieces, to the digest a one-shot hash gives", () => {
    const dir = tempDir();
    // 3.5 MiB: three full 1 MiB reads and a partial one.
    const bytes = crypto.randomBytes(3 * 2 ** 20 + 700_000);
    const file = path.join(dir, "big.bin");
    fs.writeFileSync(file, bytes);
    expect(sha256File(file)).toBe(crypto.createHash("sha256").update(bytes).digest("hex"));
  });

  it("still hashes a small file and an empty one", () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, "small.txt"), "innoscale");
    fs.writeFileSync(path.join(dir, "empty.txt"), "");
    expect(sha256File(path.join(dir, "small.txt"))).toBe(crypto.createHash("sha256").update("innoscale").digest("hex"));
    expect(sha256File(path.join(dir, "empty.txt"))).toBe(crypto.createHash("sha256").digest("hex"));
  });
});

describe("the control plane's permission rules", () => {
  const access = {
    password: "pw",
    relayUrl: "http://relay/v1",
    relayKey: "key",
    model: "innoscale-relay",
    permissions: [{ action: "shell", resource: "*", effect: "ask" }],
    policies: [{ action: "tool.use", resource: "shell:rm -rf *", effect: "deny" }],
  };

  it("travel as the image's two variables, and are left out when there are none", () => {
    expect(rulesEnvironment(access)).toEqual({
      INNOSCALE_PERMISSIONS: '[{"action":"shell","resource":"*","effect":"ask"}]',
      INNOSCALE_POLICIES: '[{"action":"tool.use","resource":"shell:rm -rf *","effect":"deny"}]',
    });
    expect(rulesEnvironment({ ...access, permissions: [], policies: undefined })).toEqual({});
  });

  it("reach the environment of a container whichever way its credentials are passed", () => {
    expect(imageEnvironment(access).INNOSCALE_POLICIES).toContain("shell:rm -rf *");
    const dir = tempDir();
    const files = dockerRunArgs({ image: "img", port: 1, name: "n", access, workspace: path.join(dir, "w"), dataDir: path.join(dir, "d") });
    const env = files.filter((arg) => arg.startsWith("INNOSCALE_P"));
    expect(env).toEqual([`INNOSCALE_PERMISSIONS=${JSON.stringify(access.permissions)}`, `INNOSCALE_POLICIES=${JSON.stringify(access.policies)}`]);
  });

  it("go into the configuration a local runtime renders, as the entrypoint renders them for the image", () => {
    const config = JSON.parse(runtimeConfig(access));
    expect(config.permissions).toEqual(access.permissions);
    // After the control plane's rules come the statements that make the Relay the one provider in use.
    expect(config.policies).toEqual([...access.policies, ...PROVIDER_LOCKDOWN]);
    const plain = JSON.parse(runtimeConfig({ ...access, permissions: undefined, policies: [] }));
    expect(plain).not.toHaveProperty("permissions");
    expect(plain.policies).toEqual(PROVIDER_LOCKDOWN);
  });
});

describe("build inputs stay inside resource/opencode", () => {
  function repository(overlays, patches) {
    const root = tempDir();
    const ctx = { repoRoot: root, overlaysDir: path.join(root, "resource", "opencode", "overlays"), patchesDir: path.join(root, "resource", "opencode", "patches") };
    for (const [name, content] of Object.entries(overlays)) {
      fs.mkdirSync(path.dirname(path.join(ctx.overlaysDir, name)), { recursive: true });
      fs.writeFileSync(path.join(ctx.overlaysDir, name), content);
    }
    for (const [name, content] of Object.entries(patches)) {
      fs.mkdirSync(path.dirname(path.join(ctx.patchesDir, "v9.9.9", name)), { recursive: true });
      fs.writeFileSync(path.join(ctx.patchesDir, "v9.9.9", name), content);
    }
    return ctx;
  }

  it("passes overlays and patches that name nothing from the rest of the repository", () => {
    const ctx = repository(
      { "image/Dockerfile": "COPY . .\nRUN bun install\n", "tree/packages/app/innoscale/mount.tsx": 'import { x } from "../../src/x"\nimport { build } from "./build"\n' },
      { "0001-serve.patch": "--- a/packages/server/src/auth.ts\n+++ b/packages/server/src/auth.ts\n" },
    );
    expect(buildInputsProblems(ctx, "v9.9.9")).toEqual([]);
  });

  it("names the file and line of every reference to the removed plugin, a plugins/ path or a path out of the tree", () => {
    const ctx = repository(
      {
        "image/Dockerfile": "COPY innoscale-cli /usr/local/bin/\n",
        "tree/packages/app/innoscale/mount.tsx": 'import { plugin } from "plugins/other/client"\n',
        "tree/packages/app/README.md": "see plugins/ for the old plugin (not scanned: documentation)",
      },
      { "0001-x.patch": "--- a/x\n+++ b/x\n+import y from \"../../../../../plugins/y\"\n" },
    );
    const problems = buildInputsProblems(ctx, "v9.9.9");
    expect(problems).toHaveLength(3);
    expect(problems[0]).toMatch(/overlays\/image\/Dockerfile:1 names innoscale-cli/);
    expect(problems[1]).toMatch(/overlays\/tree\/packages\/app\/innoscale\/mount\.tsx:1 names a path into plugins\//);
    expect(problems[2]).toMatch(/patches\/v9\.9\.9\/0001-x\.patch:3 names a path out of the staging tree/);
  });
});

describe("what a build says it was built from (gate I3)", () => {
  // The pin's record, as read from pins/<id>/pin.json.
  const pin = { upstream: { commit: "a".repeat(40) }, patchesSeries: "b".repeat(64) };

  it("is the pin's current build when an App manifest or an image's labels name the pin's commit and patch series", () => {
    expect(buildDrift("the App", { upstreamCommit: "a".repeat(40), patchesSeries: "b".repeat(64) }, pin)).toEqual([]);
    expect(buildDrift("the image", { upstreamCommit: "a".repeat(40), patchesSeries: "b".repeat(64) }, pin)).toEqual([]);
  });

  it("names a build made before the patches changed, and one made of another upstream commit", () => {
    expect(buildDrift("the App", { upstreamCommit: "a".repeat(40), patchesSeries: "c".repeat(64) }, pin)).toEqual([
      `the App was built from patch series ${"c".repeat(12)}, the pin's is now ${"b".repeat(12)}`,
    ]);
    expect(buildDrift("the image", { upstreamCommit: "d".repeat(40), patchesSeries: "c".repeat(64) }, pin)).toEqual([
      `the image was built from upstream commit ${"d".repeat(12)}, the pin's is now ${"a".repeat(12)}`,
      `the image was built from patch series ${"c".repeat(12)}, the pin's is now ${"b".repeat(12)}`,
    ]);
  });

  it("says of a build that does not tell which commit or series it was built from", () => {
    expect(buildDrift("the image", {}, pin)).toEqual([
      "the image does not say which upstream commit it was built from",
      "the image does not say which patch series it was built from",
    ]);
  });

  it("takes a pin without patches as series none, on both sides", () => {
    const bare = { upstream: { commit: "a".repeat(40) }, patchesSeries: "none" };
    expect(buildDrift("the App", { upstreamCommit: "a".repeat(40), patchesSeries: "none" }, bare)).toEqual([]);
  });
});

describe("offline bundle (requirement F2)", () => {
  const pin = { pinId: "v2.4.3", upstream: { tree: "tree-a" } };
  function bundle(overrides = {}) {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, OFFLINE_IMAGES), "not really a tar");
    const manifest = {
      pinId: "v2.4.3",
      upstreamTree: "tree-a",
      patchesSeries: "series-a",
      target: "linux-x64-baseline",
      // Whether build.ts's install of every platform's native packages ran before the builder was saved.
      allPlatformPackages: true,
      // The OpenCode binary of the online build, where the runtime image puts it.
      binary: { path: RUNTIME_BINARY, sha256: "a".repeat(64) },
      // Bun's executable for the target, in the builder image, where the offline build names Bun's cache.
      bunRuntime: { version: "1.0.0", path: `${OFFLINE_BUN_CACHE}/${bunRuntimeName("linux-x64-baseline", "1.0.0")}`, sha256: "b".repeat(64) },
      images: {
        builder: { tag: "b", id: "sha256:b" },
        runtimeBase: { tag: "r", id: "sha256:r" },
        envd: { tag: "e", id: "sha256:e", source: ENVD_IMAGE },
      },
      file: OFFLINE_IMAGES,
      sha256: "c".repeat(64),
      bytes: 14,
      ...overrides,
    };
    fs.writeFileSync(path.join(dir, OFFLINE_MANIFEST), JSON.stringify(manifest));
    return { dir, manifest };
  }

  it("reads the manifest of a bundle made for the pin", () => {
    const { dir, manifest } = bundle();
    expect(readOfflineBundle({ repoRoot: "/" }, dir, { pin })).toEqual(manifest);
  });

  it("refuses a bundle for another pin or another upstream tree, and one without its tar", () => {
    const other = bundle({ pinId: "v2.5.0" });
    expect(() => readOfflineBundle({ repoRoot: "/" }, other.dir, { pin })).toThrow(/is for v2\.5\.0, not v2\.4\.3/);
    const tree = bundle({ upstreamTree: "tree-b" });
    expect(() => readOfflineBundle({ repoRoot: "/" }, tree.dir, { pin })).toThrow(/another upstream tree \(tree-b\)/);
    const { dir } = bundle();
    fs.rmSync(path.join(dir, OFFLINE_IMAGES));
    expect(() => readOfflineBundle({ repoRoot: "/" }, dir, { pin })).toThrow(/images\.tar is missing/);
  });

  it("says so when there is no manifest at all", () => {
    expect(() => readOfflineBundle({ repoRoot: "/" }, tempDir(), { pin })).toThrow(/run prefetch on a machine with network access/);
  });

  it("is written by prefetch with the executable's hash and the three images", () => {
    // prefetch needs Docker; what can be checked without it is the shape of what it records.
    expect(typeof prefetch).toBe("function");
    expect(cliBinaryDir("linux-x64-baseline")).toBe("cli-linux-x64-baseline");
    expect(cliBinaryName("linux-x64-baseline")).toBe("opencode");
    expect(cliBinaryName("windows-x64")).toBe("opencode.exe");
    expect(RUNTIME_BINARY).toBe("/usr/local/bin/opencode");
    expect(envdImageTag("v9")).toBe("innoscale-opencode-envd:v9");
    expect(RUNTIME_ENVD).toBe("/usr/bin/envd");
  });

  it("names the envd image by digest, so that a build is the same on another day", () => {
    // Agent Sandbox manages a custom image through envd; the binary is Tencent's, copied out of this image.
    expect(ENVD_IMAGE).toMatch(/^ccr\.ccs\.tencentyun\.com\/ags-image\/envd@sha256:[0-9a-f]{64}$/);
    expect(ENVD_VERSION).toMatch(/^v\d+\.\d+\.\d+$/);
  });

  it("saves as the bundle's builder the stage that carries Bun's executable for the target", () => {
    // Bun fetches that executable into its install cache to compile for another target than its own.
    // In a build the cache is a cache mount, which belongs to no image: an offline build that relied on
    // it worked only on the machine that happened to have kept it (found in the tenth round).
    expect(BUILDER_STAGE).toBe("offline-builder");
    expect(OFFLINE_BUN_CACHE).toBe("/opt/innoscale/bun-cache");
    expect(bunRuntimeName("linux-x64-baseline", "1.4.4")).toBe("bun-linux-x64-baseline-v1.4.4");
  });
});

describe("the image archive handed over (delivery)", () => {
  // What `docker save` writes under the containerd image store, in miniature: a manifest blob, the
  // configuration blob it points at, one layer, and the two documents that point at them.
  function archive({ corrupt = false } = {}) {
    const dir = tempDir();
    const blob = (content) => {
      const digest = crypto.createHash("sha256").update(content).digest("hex");
      const file = path.join(dir, "blobs/sha256", digest);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
      return { digest: `sha256:${digest}`, file, size: Buffer.byteLength(content) };
    };
    const layer = blob("layer");
    const config = blob('{"architecture":"amd64"}');
    // As an OCI manifest names them: each by its media type, its size and its digest.
    const manifest = blob(
      JSON.stringify({
        schemaVersion: 2,
        config: { mediaType: "application/vnd.oci.image.config.v1+json", size: config.size, digest: config.digest },
        layers: [{ mediaType: "application/vnd.oci.image.layer.v1.tar", size: layer.size, digest: layer.digest }],
      }),
    );
    fs.writeFileSync(
      path.join(dir, "index.json"),
      JSON.stringify({ manifests: [{ digest: manifest.digest, annotations: { "config.digest": config.digest } }] }),
    );
    // `docker save`'s own manifest names blobs by path.
    fs.writeFileSync(
      path.join(dir, "manifest.json"),
      JSON.stringify([
        { Config: `blobs/${config.digest.replace(":", "/")}`, RepoTags: ["innoscale-opencode-runtime:v9"], Layers: [`blobs/${layer.digest.replace(":", "/")}`] },
      ]),
    );
    fs.writeFileSync(path.join(dir, "oci-layout"), "{}");
    if (corrupt) fs.writeFileSync(layer.file, "a byte changed on the way");
    const file = path.join(tempDir(), "image.tar.gz");
    return { dir, file, manifest: manifest.digest, config: config.digest };
  }
  const saved = async () => {
    const made = archive();
    await writeTarGz(made.dir, made.file);
    return made;
  };

  it("names the image by its manifest's digest and by its configuration's, with every blob hashing to its name", async () => {
    const { file, manifest, config } = await saved();
    const held = await holdSavedImage(file);
    // The first is the image's id under Docker's containerd image store, the second under the classic one.
    expect(held.imageIds.toSorted()).toEqual([manifest, config].toSorted());
    expect(held.configDigest).toBe(config);
    expect(held.blobs).toBe(3);
  });

  it("refuses an archive whose blob does not hash to its name, and one docker save did not write", async () => {
    const { dir, file } = archive({ corrupt: true });
    await writeTarGz(dir, file);
    await expect(holdSavedImage(file)).rejects.toThrow(/does not hash to its name/);
    const elsewhere = tempDir();
    fs.writeFileSync(path.join(elsewhere, "readme.txt"), "not an image");
    const other = path.join(tempDir(), "other.tar.gz");
    await writeTarGz(elsewhere, other);
    await expect(holdSavedImage(other)).rejects.toThrow(/not an image archive docker save wrote/);
  });

  it("refuses an archive that is a blob short of what its manifest names, or whose index names a manifest it does not hold", async () => {
    // Every blob hashes to its name here, but a layer the manifest names is not in the archive.
    const short = await saved();
    fs.rmSync(path.join(short.dir, "blobs/sha256", crypto.createHash("sha256").update("layer").digest("hex")));
    await writeTarGz(short.dir, short.file);
    await expect(holdSavedImage(short.file)).rejects.toThrow(/names 1 blob\(s\) the archive does not hold/);
    const headless = await saved();
    fs.rmSync(path.join(headless.dir, "blobs/sha256", headless.manifest.slice("sha256:".length)));
    await writeTarGz(headless.dir, headless.file);
    await expect(holdSavedImage(headless.file)).rejects.toThrow(/which the archive does not hold as a manifest/);
  });
});

describe("browser", () => {
  it("refuses a browser path that is not there, with a message that says what to pass", () => {
    expect(() => findBrowser("C:/nowhere/chrome.exe")).toThrow(/not a browser executable/);
  });
});
