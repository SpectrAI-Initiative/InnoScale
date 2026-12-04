import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

/** Every directory the pin tool reads or writes, derived from the InnoScale checkout root. */
export function createContext(repoRoot) {
  const root = path.resolve(repoRoot);
  const resourceDir = path.join(root, "resource", "opencode");
  return {
    repoRoot: root,
    resourceDir,
    pinsDir: path.join(resourceDir, "pins"),
    upstreamDir: path.join(resourceDir, "upstream"),
    patchesDir: path.join(resourceDir, "patches"),
    overlaysDir: path.join(resourceDir, "overlays"),
    buildDir: path.join(resourceDir, ".build"),
    cacheDir: path.join(resourceDir, ".cache"),
    distAppDir: path.join(resourceDir, "dist-app"),
  };
}

export const defaultContext = createContext(path.resolve(here, "..", "..", "..", ".."));
