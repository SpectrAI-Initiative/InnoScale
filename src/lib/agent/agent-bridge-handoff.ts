import { NextRequest } from "next/server";

/** Service name of the control plane inside the Compose network. */
const DEFAULT_BRIDGE_URL = "http://api:8787/bridge/agent";

// Recomputed by the fetch runtime; forwarding them would describe the wrong hop.
const HOP_BY_HOP_HEADERS = [
  "host",
  "content-length",
  "connection",
  "keep-alive",
  "transfer-encoding",
  "upgrade",
  "te",
  "trailer",
  "proxy-authorization",
  "proxy-connection",
];

/**
 * Hands `POST /api/agent` over to the control plane (apps/api) unchanged:
 * method, cookies and body go through as-is and the UI message stream is
 * piped back. The browser disconnecting (stop button, page close) aborts the
 * upstream request, which is how the control plane learns to interrupt the run.
 *
 * There is deliberately no fallback to the legacy loop: when
 * `AGENT_RUNTIME=opencode` an unreachable bridge is an error, not a silent
 * engine switch.
 */
export async function forwardToAgentBridge(request: NextRequest): Promise<Response> {
  const target = process.env.AGENT_BRIDGE_URL?.trim() || DEFAULT_BRIDGE_URL;
  const headers = new Headers(request.headers);
  for (const name of HOP_BY_HOP_HEADERS) headers.delete(name);

  let upstream: Response;
  try {
    upstream = await fetch(target, {
      method: "POST",
      headers,
      body: request.body,
      signal: request.signal,
      cache: "no-store",
      // Streaming a request body requires half-duplex in Node's fetch.
      duplex: "half",
    } as RequestInit);
  } catch (error) {
    if (request.signal.aborted) {
      return new Response("Request aborted", { status: 499 });
    }
    console.error("Agent runtime bridge is unreachable:", error);
    return new Response("Agent runtime bridge is unreachable", { status: 502 });
  }

  const responseHeaders = new Headers(upstream.headers);
  responseHeaders.delete("content-length");
  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: responseHeaders,
  });
}
