import { createServer } from "node:http";
import { expect, it, vi } from "vitest";
import { waitForWebSearch } from "./search-ready";

it("waits for web in the bound directory and reports an unavailable server", async () => {
  const seen: string[] = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url!, "http://local");
    seen.push(url.pathname + ":" + url.searchParams.get("location[directory]"));
    const status = seen.length === 3 ? "pending" : seen.length === 4 ? "connected" : "failed";
    res.end(JSON.stringify({ data: seen.length === 1 ? [] : [{ name: "web", status: { status } }] }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no listener");
    const runtime = {
      baseUrl: `http://127.0.0.1:${address.port}`, password: "", sandboxId: "sandbox",
      forceDeny: [], pin: "2.4.3", expectWebSearch: true,
    };
    const log = { warn: vi.fn(), error: vi.fn() };
    await waitForWebSearch({ ...runtime, expectWebSearch: false }, "/skip", log);
    await waitForWebSearch(runtime, "/workspace", log);
    expect(seen).toEqual(["/api/mcp:/workspace", "/api/config:/workspace", "/api/mcp:/workspace", "/api/mcp:/workspace"]);
    expect(log.warn).not.toHaveBeenCalled();
    await waitForWebSearch(runtime, "/workspace", log);
    expect(log.warn).toHaveBeenCalledWith({ sandboxId: "sandbox", reason: "failed" }, expect.any(String));
  } finally {
    server.close();
  }
});
