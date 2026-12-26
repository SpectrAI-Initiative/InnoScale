import { setTimeout as delay } from "node:timers/promises";
import type { RuntimeTarget } from "../deps";
import { arrived, ownHeaders, readBody, READ_LIMIT, send, targetFor } from "../gateway/upstream";
import type { SessionLauncherLogger } from "./session-launcher";

// OpenCode can serve /api/info and create sessions before its MCP clients
// finish connecting. Wait in the same directory that will receive the prompt.
export async function waitForWebSearch(runtime: RuntimeTarget, directory: string, log: SessionLauncherLogger) {
  if (!runtime.expectWebSearch) return;
  const target = targetFor(runtime, "/api/mcp", directory);
  const deadline = Date.now() + 5000;
  let reason = "pending";
  while (Date.now() < deadline) {
    const req = send(target, "GET", ownHeaders(runtime, directory));
    const timer = setTimeout(() => req.destroy(), Math.max(1, deadline - Date.now()));
    try {
      const response = await arrived(req);
      const body = await readBody(response, READ_LIMIT);
      if (response.statusCode !== 200 || !body) {
        reason = "status " + response.statusCode;
        break;
      }
      const servers: unknown = JSON.parse(body.toString()).data;
      const web = Array.isArray(servers) && servers.find(server => server?.name === "web");
      if (web?.status?.status === "connected") return;
      if (["disabled", "failed"].includes(web?.status?.status)) {
        reason = web.status.status;
        break;
      }
    } catch {
      reason = "probe failed";
      break;
    } finally {
      clearTimeout(timer);
    }
    await delay(Math.min(200, Math.max(0, deadline - Date.now())));
  }
  // A search outage must not prevent unrelated work or discard an import.
  log.warn({ sandboxId: runtime.sandboxId, reason }, "web search MCP not ready at session launch");
}
