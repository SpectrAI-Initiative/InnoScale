import { describe, expect, it } from "vitest";
import { parseOpenCodeAppManifest } from "./manifest";

const MANIFEST_URL = "http://localhost/opencode-app/v2.4.2/manifest.json";

describe("parseOpenCodeAppManifest", () => {
  it("accepts a same-page module build with relative URLs", () => {
    const manifest = parseOpenCodeAppManifest(
      { pinId: "v2.4.2", version: "v2.4.2", entry: { format: "module", url: "app.js" }, css: ["app.css"] },
      "v2.4.2",
      MANIFEST_URL,
    );
    expect(manifest).toEqual({
      pinId: "v2.4.2",
      version: "v2.4.2",
      entry: {
        format: "module",
        url: "http://localhost/opencode-app/v2.4.2/app.js",
        css: ["http://localhost/opencode-app/v2.4.2/app.css"],
      },
    });
  });

  it("accepts the iframe fallback and keeps its session placeholder", () => {
    const manifest = parseOpenCodeAppManifest(
      { pinId: "v2.4.2", entry: { format: "iframe", url: "index.html?session={sessionId}" } },
      "v2.4.2",
      MANIFEST_URL,
    );
    expect(manifest.entry).toEqual({ format: "iframe", url: "http://localhost/opencode-app/v2.4.2/index.html?session={sessionId}" });
    expect(manifest.version).toBeNull();
  });

  it("refuses a manifest that belongs to another pin", () => {
    expect(() => parseOpenCodeAppManifest({ pinId: "v2.3.0", entry: { format: "module", url: "app.js" } }, "v2.4.2", MANIFEST_URL))
      .toThrow(expect.objectContaining({ code: "pin_mismatch" }));
  });

  it("refuses entry points and stylesheets on another origin", () => {
    expect(() => parseOpenCodeAppManifest({ pinId: "v2.4.2", entry: { format: "iframe", url: "http://10.0.0.5:4096/" } }, "v2.4.2", MANIFEST_URL))
      .toThrow(/must be same-origin/);
    expect(() => parseOpenCodeAppManifest(
      { pinId: "v2.4.2", entry: { format: "module", url: "app.js" }, css: ["//evil.example/app.css"] },
      "v2.4.2",
      MANIFEST_URL,
    )).toThrow(/same-origin/);
  });

  it.each([
    ["a response without pinId", {}],
    ["an unknown entry format", { pinId: "v2.4.2", entry: { format: "script", url: "app.js" } }],
    ["a missing entry URL", { pinId: "v2.4.2", entry: { format: "module" } }],
  ])("rejects %s", (_label, value) => {
    expect(() => parseOpenCodeAppManifest(value, "v2.4.2", MANIFEST_URL)).toThrow(expect.objectContaining({ code: "invalid" }));
  });
});
