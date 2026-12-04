import { describe, expect, it } from "vitest";
import { standInManifests } from "../../../../mock-app/manifests.mjs";
import { parseOpenCodeAppManifest } from "./manifest";

/**
 * The stand-in App (mock-app/) stands in for the Runtime owner's build, so its
 * manifests have to pass the shell's parser. They are written separately from
 * it: a module build whose stylesheet the parser does not find mounts unstyled.
 */
const PIN = "mock-v1";
const BASE = `http://localhost/opencode-app/${PIN}/manifest.json`;

function standIn(file: "manifest.json" | "manifest.module.json"): Record<string, unknown> {
  const entry = standInManifests(PIN).find(([name]) => name === file);
  if (!entry) throw new Error(`the stand-in build has no ${file}`);
  return entry[1];
}

describe("the stand-in App's manifests", () => {
  it("pass the shell's parser for the pin they are written for", () => {
    for (const [name, value] of standInManifests(PIN)) {
      expect(() => parseOpenCodeAppManifest(value, PIN, BASE), name).not.toThrow();
    }
  });

  it("page build: an iframe entry with every placeholder the shell fills in", () => {
    const { entry } = parseOpenCodeAppManifest(standIn("manifest.json"), PIN, BASE);
    expect(entry.format).toBe("iframe");
    if (entry.format !== "iframe") throw new Error("expected the page build");
    expect(entry.url).toContain("/opencode-app/mock-v1/index.html?");
    for (const placeholder of [
      "session={sessionId}",
      "productSession={productSessionId}",
      "server={server}",
      "theme={theme}",
      "locale={locale}",
    ]) {
      expect(entry.url).toContain(placeholder);
    }
  });

  it("module build: names its stylesheet where the shell reads it", () => {
    const { entry } = parseOpenCodeAppManifest(standIn("manifest.module.json"), PIN, BASE);
    expect(entry).toEqual({
      format: "module",
      url: "http://localhost/opencode-app/mock-v1/embed.js",
      css: ["http://localhost/opencode-app/mock-v1/embed.css"],
    });
  });

  it("declare the pin of the directory they are served from", () => {
    const [, aliased] = standInManifests("mock-v2")[1];
    expect(() => parseOpenCodeAppManifest(aliased, PIN, "http://localhost/opencode-app/mock-v2/manifest.json")).toThrow(
      /declares pin mock-v2/,
    );
  });
});
