/** `[file name, manifest]` pairs for one pin: the page build, then the module build. */
export function standInManifests(pin: string): (readonly [string, Record<string, unknown>])[];
