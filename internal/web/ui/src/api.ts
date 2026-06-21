import type {
  Forest,
  Thing,
  VersionResponse,
  ApiError,
  Meta,
  StatusWriteRequest,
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
// whose code is "conflict" and detail is {expected, current}. The resolved Thing
// is the server's post-write shape, used to reconcile the optimistic update.
export async function writeStatus(id: string, req: StatusWriteRequest): Promise<Thing> {
  const res = await fetch(`/api/things/${encodeURIComponent(id)}/status`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(req),
  });
  if (!res.ok) throw await parseError(res);
  return (await res.json()) as Thing;
}
