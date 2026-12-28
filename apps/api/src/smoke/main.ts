import type { AuthContext } from "@/types/auth";
import { buildApp } from "../app";
import { loadConfig } from "../config";
import { parseList } from "../deps";
import { createMemoryDeps } from "../testing/memory-deps";
import { registerSmokePages } from "./pages";

/**
 * Control plane for the smoke run (`scripts/opencode-smoke.sh`): the real app
 * with the model relay, the binding routes and the Gateway, on in-memory
 * dependencies, in front of a real OpenCode. It is bundled to
 * `apps/api/dist-smoke` by the script and is never part of `dist` or the image.
 *
 * Environment: RELAY_* / DEEPSEEK_* as for the relay; PORT, HOST,
 * OPENCODE_BASE_URL, OPENCODE_PASSWORD, OPENCODE_FORCE_DENY for the runtime;
 * SMOKE_AUTH_SECRET, SMOKE_ALICE_TOKEN, SMOKE_BOB_TOKEN for the two fixture
 * users, whose cookies the script signs itself.
 *
 * For the browser run it also answers what the workspace page of apps/web asks
 * for first (smoke/pages.ts), signing the first fixture user in for a browser.
 */
function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

function fixture(id: string, role: "user" | "admin", token: string): AuthContext {
  const now = "2026-12-01T00:00:00.000Z";
  return {
    user: { id, email: `${id}@smoke.local`, name: id, role, isActive: true, lastLoginAt: null, createdAt: now, updatedAt: now },
    session: { id: `sess-${id}`, expiresAt: "9999-12-31T23:59:59.000Z" },
    token,
  };
}

async function main() {
  // The smoke proves the real cookie checks, so auth is on and the secret is known to the script.
  process.env.AUTH_MODE = "local";
  process.env.AUTH_SECRET = required("SMOKE_AUTH_SECRET");

  const config = loadConfig();
  const tokens = { alice: required("SMOKE_ALICE_TOKEN"), bob: required("SMOKE_BOB_TOKEN") };
  const users = [fixture("alice", "user", tokens.alice), fixture("bob", "user", tokens.bob)];
  // Directories as the sidecar sees them: the Gateway pins runtime sessions to them.
  const workspaces = [
    { id: "ws-smoke", folderPath: "/research", ownerUserId: "alice" },
    { id: "ws-other", folderPath: "/other", ownerUserId: "bob" },
  ];
  const productSessions = ["alice/ws-smoke/ses_product1", "alice/ws-smoke/ses_product2", "bob/ws-other/ses_bob1"];
  const { deps } = createMemoryDeps({
    users,
    workspaces,
    productSessions,
    runtime: {
      baseUrl: config.OPENCODE_BASE_URL,
      password: required("OPENCODE_PASSWORD"),
      sandboxId: "smoke-sidecar",
      pin: config.OPENCODE_RUNTIME_PIN,
      forceDeny: parseList(config.OPENCODE_FORCE_DENY),
    },
  });

  const app = await buildApp({ config, deps, withProduct: false });
  await registerSmokePages(app, { authenticate: deps.authenticate, users, tokens, workspaces, productSessions });
  await app.listen({ host: config.HOST, port: config.PORT });
  app.log.info(`smoke control plane ready: relay and gateway for ${config.OPENCODE_BASE_URL}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
