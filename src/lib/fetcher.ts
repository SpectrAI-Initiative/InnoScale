export async function fetcher<T>(url: string): Promise<T> {
  const res = await fetch(url, { credentials: "include" });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(
      (body && typeof body === "object" && "error" in body && typeof body.error === "string"
        ? body.error
        : null) || `Request failed: ${url} ${res.status}`,
    );
  }
  return res.json();
}

/** JSON fetcher for useSWR — rejects non-OK responses so error bodies are not treated as data. */
export const swrFetcher = async <T,>(url: string): Promise<T> => fetcher<T>(url);
