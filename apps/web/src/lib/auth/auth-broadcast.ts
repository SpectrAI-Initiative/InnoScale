/**
 * Tells the other tabs of this browser what happened to the shared session
 * cookie. Without it a tab that stays open keeps showing a signed-in page after
 * the user signed out, or after the session ended, in another tab.
 */
export type AuthBroadcast = { type: "logout" } | { type: "session-expired" };

const CHANNEL_NAME = "innoscale:auth";

let channel: BroadcastChannel | null = null;

function sharedChannel(): BroadcastChannel | null {
  if (typeof BroadcastChannel === "undefined") return null;
  if (!channel) {
    try {
      channel = new BroadcastChannel(CHANNEL_NAME);
    } catch {
      return null;
    }
  }
  return channel;
}

export function broadcastAuth(message: AuthBroadcast): void {
  sharedChannel()?.postMessage(message);
}

export function parseAuthBroadcast(value: unknown): AuthBroadcast | null {
  if (typeof value === "object" && value !== null && "type" in value) {
    const type = (value as { type: unknown }).type;
    if (type === "logout" || type === "session-expired") return { type };
  }
  return null;
}

export function subscribeAuthBroadcast(onMessage: (message: AuthBroadcast) => void): () => void {
  const shared = sharedChannel();
  if (!shared) return () => {};
  const listener = (event: MessageEvent<unknown>) => {
    const message = parseAuthBroadcast(event.data);
    if (message) onMessage(message);
  };
  shared.addEventListener("message", listener);
  return () => shared.removeEventListener("message", listener);
}
