import type { Forest, Thing, VersionResponse, ApiError } from "./types.gen";

// Thin fetch wrappers over the read API. Errors surface the {error,code} envelope
// the Go handlers emit (web/handlers.go writeError).

async function getJSON<T>(path: string): Promise<T> {
  const res = await fetch(path, { headers: { Accept: "application/json" } });
  if (!res.ok) {
    let detail = `${res.status} ${res.statusText}`;
    try {
      const body = (await res.json()) as ApiError;
      if (body?.error) detail = body.error;
    } catch {
      // Non-JSON error body; keep the status line.
    }
    throw new Error(detail);
  }
  return (await res.json()) as T;
}

export function fetchForest(): Promise<Forest> {
  return getJSON<Forest>("/api/forest");
}

export function fetchThing(id: string): Promise<Thing> {
  return getJSON<Thing>(`/api/things/${encodeURIComponent(id)}`);
}

export function fetchVersion(): Promise<number> {
  return getJSON<VersionResponse>("/api/version").then((v) => v.data_version);
}
