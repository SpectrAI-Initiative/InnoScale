/**
 * Relay failures are embedded in model text as JSON. This parser has no
 * Next.js types, so the control plane can use it without loading `next/server`.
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
