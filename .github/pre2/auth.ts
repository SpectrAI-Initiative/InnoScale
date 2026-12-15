import { buildApp } from "../../apps/api/src/app";
import { loadConfig } from "../../apps/api/src/config";
import { createMemoryDeps } from "../../apps/api/src/testing/memory-deps";

async function main() {
  process.env.AUTH_MODE = "local";
  process.env.AUTH_SECRET = "auth-fixture-only-".repeat(3);
  const { deps } = createMemoryDeps({
    users: [], workspaces: [],
    runtime: { baseUrl: "http://localhost:4096", password: "fixture", sandboxId: "fixture", pin: "2.4.3", forceDeny: [] },
  });
  const config = loadConfig({OPENCODE_PASSWORD: "fixture", RELAY_KEY: "fixture", RELAY_UPSTREAM_API_KEY: "fixture"});
  const api = await buildApp({config, deps, logger:false});
  await api.listen({host: "127.0.0.1", port: 38787});
}
main().catch(error => { console.error(error); process.exit(1); });
