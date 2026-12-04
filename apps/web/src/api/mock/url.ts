/**
 * Decodes a path segment or a cookie value. One that was never encoded, or
 * holds a broken `%` escape, comes back as it arrived: a hand-typed URL must
 * end in a 404, not in an exception inside the dev server.
 */
export function decodeLenient(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
