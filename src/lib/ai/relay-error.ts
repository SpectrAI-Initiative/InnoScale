/**
 * Relay failures are embedded in model text as JSON. Pure parser, safe for
 * the Fastify control plane and any other caller.
 */
export function relayErrorFromText(text: string): string | null {
  try {
    const parsed = JSON.parse(text.trim()) as Record<string, unknown>;
    const message = parsed.__relay_error__;
    return typeof message === "string" && message ? message : null;
  } catch {
    return null;
  }
}
