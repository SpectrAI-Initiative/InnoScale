/**
 * Remote-preview switches. The control plane imports this module directly.
 */

export function shouldUseRemoteAgent(): boolean {
  return Boolean(
    process.env.REMOTE_AGENT_COOKIE?.trim() &&
      process.env.REMOTE_AGENT_WORKSPACE_ID,
  );
}

/**
 * True when a real model credential is present locally. In that case the
 * local server must call the provider directly instead of proxying upstream.
 */
export function hasLocalModelKey(): boolean {
  const key = process.env.DEEPSEEK_API_KEY?.trim();
  if (!key) return false;
  return !(key === "none" || key.startsWith("ssm:"));
}

/**
 * Local preview mode: a dev server, or a production build that was explicitly
 * started with LOCAL_PREVIEW=1 while auth is disabled. The remote model proxy
 * must never be reachable from a real deployment.
 */
export function localPreviewEnabled(): boolean {
  if (process.env.NODE_ENV !== "production") return true;
  return (
    process.env.LOCAL_PREVIEW === "1" &&
    process.env.AUTH_MODE === "disabled"
  );
}

/** Local preview can use the remote model without exposing its cookie to the browser. */
export function remoteAgentConfigured(): boolean {
  return localPreviewEnabled() && shouldUseRemoteAgent() && !hasLocalModelKey();
}
