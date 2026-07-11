import type {
  Forest,
  Thing,
  VersionResponse,
  ApiError,
  Meta,
  StatusWriteRequest,
  StatusWriteResponse,
} from "./types.gen";

// Thin fetch wrappers over the JSON API. Errors surface the {error,code,detail}
// envelope the Go handlers emit (web/handlers.go writeError).

// ApiRequestError carries the structured envelope so callers can branch on the
// machine code (e.g. "conflict") and read detail (the live status on a 409)
// instead of re-parsing the human message.
export class ApiRequestError extends Error {
  readonly code: string;
  readonly detail: unknown;
  readonly httpStatus: number;
  constructor(message: string, code: string, detail: unknown, httpStatus: number) {
    super(message);
    this.name = "ApiRequestError";
    this.code = code;
    this.detail = detail;
    this.httpStatus = httpStatus;
  }
}

// parseError turns a non-ok response into an ApiRequestError, falling back to the
// status line when the body is not the JSON envelope.
async function parseError(res: Response): Promise<ApiRequestError> {
  let message = `${res.status} ${res.statusText}`;
  let code = "";
  let detail: unknown;
  try {
    const body = (await res.json()) as ApiError;
    if (body?.error) message = body.error;
    if (body?.code) code = body.code;
    detail = body?.detail;
  } catch {
    // Non-JSON error body; keep the status line.
  }
  return new ApiRequestError(message, code, detail, res.status);
}

async function getJSON<T>(path: string): Promise<T> {
  const res = await fetch(path, { headers: { Accept: "application/json" } });
  if (!res.ok) throw await parseError(res);
  return (await res.json()) as T;
}

// fetchForest loads the forest, optionally narrowed to one project scope. An
// empty scope loads every project (so does "all" — the server owns that alias,
// but the UI's selector only ever emits "" for the all-projects option).
export function fetchForest(scope?: string): Promise<Forest> {
  const path = scope ? `/api/forest?scope=${encodeURIComponent(scope)}` : "/api/forest";
  return getJSON<Forest>(path);
}

export function fetchThing(id: string): Promise<Thing> {
  return getJSON<Thing>(`/api/things/${encodeURIComponent(id)}`);
}

// fetchSearch runs the full-text search (GET /api/search): case-insensitive
// substring across title/body, goals' outcome/verification, and comments, optionally narrowed
// to one scope. A blank q comes back as an empty list (the server won't dump the
// live set), so callers gate on a non-empty query before calling. The rows are
// bare things (no edges/comments hydration) — enough for a result list and a
// jump by id.
export function fetchSearch(q: string, scope?: string): Promise<Thing[]> {
  const params = new URLSearchParams({ q });
  if (scope) params.set("scope", scope);
  return getJSON<Thing[]>(`/api/search?${params.toString()}`);
}

// ThingScope is the GET /api/things/{id}/scope payload: the scope the canonical
// /thing/<id> entry should redirect into (server-resolved, preferring the cwd
// scope for a multi-scope thing). scope is "" for a scopeless thing — the caller
// then falls back to the all-scopes view.
export interface ThingScope {
  scope: string;
}

export function fetchThingScope(id: string): Promise<ThingScope> {
  return getJSON<ThingScope>(`/api/things/${encodeURIComponent(id)}/scope`);
}

export function fetchVersion(): Promise<number> {
  return getJSON<VersionResponse>("/api/version").then((v) => v.data_version);
}

// metaPromise memoizes the one /api/meta fetch so every control shares a single
// request rather than re-fetching on each selection move. statuses/terminal are
// static for the server's lifetime; scopes can drift (a project created after
// load won't appear in the selector until a page reload) — acceptable for a
// dashboard, called out here so the staleness isn't a surprise.
let metaPromise: Promise<Meta> | undefined;

export function fetchMeta(): Promise<Meta> {
  metaPromise ??= getJSON<Meta>("/api/meta").catch((err) => {
    // Don't cache a failure — let the next caller retry.
    metaPromise = undefined;
    throw err;
  });
  return metaPromise;
}

// writeStatus POSTs a compare-and-swap status change. req.from is the observed
// status the server guards on; a mismatch comes back as a 409 ApiRequestError
// whose code is "conflict" and detail is {expected, current}. The response is
// the server's post-write thing plus any cascade effects (e.g. a cancel
// closing open child_of descendants) — used to reconcile the optimistic update
// and to show what else closed.
export async function writeStatus(id: string, req: StatusWriteRequest): Promise<StatusWriteResponse> {
  const res = await fetch(`/api/things/${encodeURIComponent(id)}/status`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(req),
  });
  if (!res.ok) throw await parseError(res);
  return (await res.json()) as StatusWriteResponse;
}
