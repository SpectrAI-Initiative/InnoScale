/**
 * The manifests the stand-in App build ships, in the shape the shell's loader
 * reads (`src/features/agent-runtime/opencode/manifest.ts`, contract(uanu2002)).
 * Kept apart from the build so a test can feed them to the shell's parser.
 */
const PAGE_ENTRY =
  "index.html?session={sessionId}&productSession={productSessionId}&server={server}&theme={theme}&locale={locale}";

/** `[file name, manifest]` pairs for one pin: the page build, then the module build. */
export function standInManifests(pin) {
  return [
    ["manifest.json", { pinId: pin, version: "mock", entry: { format: "iframe", url: PAGE_ENTRY } }],
    ["manifest.module.json", { pinId: pin, version: "mock", entry: { format: "module", url: "embed.js" }, css: ["embed.css"] }],
  ];
}
