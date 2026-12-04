import fs from "node:fs";
import path from "node:path";
import { readJson, readPin, toPosix } from "../pins.mjs";
import { latestSmokeReport, writeProtocol } from "../protocol.mjs";

/** Writes `pins/<pinId>/protocol.md` from the vendored OpenAPI document and the newest smoke report. */
export function protocol(ctx, { pinId, smoke, generatedAt = new Date().toISOString(), log = console.log }) {
  const pin = readPin(ctx, pinId);
  const root = path.join(ctx.upstreamDir, pinId);
  const openapiFile = path.join(root, "packages", "protocol", "openapi.json");
  if (!fs.existsSync(openapiFile)) {
    throw new Error(`${toPosix(path.relative(ctx.repoRoot, openapiFile))} is missing; is ${pinId} vendored and checked out?`);
  }
  const openapi = readJson(openapiFile);
  const version = readJson(path.join(root, "package.json")).version;
  const report = smoke ? readJson(path.resolve(smoke)) : latestSmokeReport(ctx);
  const usable = report && (report.pinId === undefined || report.pinId === pinId) ? report : undefined;
  const file = writeProtocol(ctx, { pin, version, openapi, smoke: usable, generatedAt });
  const shown = toPosix(path.relative(ctx.repoRoot, file));
  log(`protocol notes: ${shown}`);
  if (report && !usable) log("the newest smoke report belongs to another pin, so it was not used");
  return {
    file,
    version,
    routes: Object.keys(openapi.paths ?? {}).length,
    observedEventTypes: usable?.eventTypes.length ?? 0,
  };
}
