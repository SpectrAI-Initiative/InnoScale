/** Only for the read-only event subscription. Prompts and mutations must never be replayed. */
export function retryDelay(attempt: number, status: number) {
  if (status >= 400 && status < 500 && status !== 408 && status !== 429) return null;
  return Math.min(10000, 500 * 2 ** Math.min(5, attempt)) + Math.floor(350 * Math.random());
}
