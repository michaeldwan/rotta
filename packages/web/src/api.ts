import type {
  ApiError,
  Forest,
  Meta,
  ProjectsResponse,
  SearchResponse,
  ServerStatus,
  StatusWriteRequest,
  StatusWriteResponse,
  Thing,
  VersionResponse,
} from "./types";
import { apiBase, type ProjectRef } from "./route";
import { socketUrl } from "./changes";

// Thin fetch wrappers over the JSON API: a project's at /<project>/-/api,
// and the project list at /_/projects. Errors surface the {error, code, detail}
// envelope every route answers with (packages/server/src/dashboard.ts).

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
    detail = body !== null && "detail" in body ? body.detail : undefined;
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

// fetchProjects lists every project the server serves, for the page at /.
export function fetchProjects(): Promise<ProjectsResponse> {
  return getJSON<ProjectsResponse>("/_/projects");
}

// BACKUP_POLL_MS is how often a page rereads /_/status for its backup warnings:
// the server checks its backups every ten minutes, so a warning lags a check by
// at most this.
export const BACKUP_POLL_MS = 60_000;

// fetchServerStatus reads /_/status: the server's version and the periodic
// backups of each project and of directory.db, for the backup warnings in the
// header and the project list.
export function fetchServerStatus(): Promise<ServerStatus> {
  return getJSON<ServerStatus>("/_/status");
}

// fetchForest loads the project's forest: every root and its child_of subtree.
export function fetchForest(project: ProjectRef): Promise<Forest> {
  return getJSON<Forest>(`${apiBase(project)}/forest`);
}

// fetchThing loads one thing with its detail. id is its integer id or, for an
// imported thing, its old 16-character id or a unique prefix of it, which the
// server resolves.
export function fetchThing(project: ProjectRef, id: number | string): Promise<Thing> {
  return getJSON<Thing>(`${apiBase(project)}/things/${encodeURIComponent(id)}`);
}

// fetchSearch loads recent activity for a blank query, or the things a typed
// query names or whose titles match it. The rows are bare things (no detail);
// has_more reports whether the 50-row response left another result out.
export function fetchSearch(project: ProjectRef, q: string): Promise<SearchResponse> {
  const params = new URLSearchParams({ q });
  return getJSON<SearchResponse>(`${apiBase(project)}/search?${params.toString()}`);
}

export function fetchVersion(project: ProjectRef): Promise<number> {
  return getJSON<VersionResponse>(`${apiBase(project)}/version`).then((v) => v.data_version);
}

// changesUrl is the project's api/changes WebSocket, on the page's own server:
// the hosted server pushes each new data version over it (changes.ts).
export function changesUrl(project: ProjectRef, page: { readonly href: string }): string {
  return socketUrl(`${apiBase(project)}/changes`, page);
}

// metaPromises memoizes one /api/meta fetch per project so every control shares a
// single request rather than re-fetching on each selection move. Everything in it
// is fixed for the server's lifetime.
const metaPromises = new Map<string, Promise<Meta>>();

export function fetchMeta(project: ProjectRef): Promise<Meta> {
  const base = apiBase(project);
  let promise = metaPromises.get(base);
  if (!promise) {
    promise = getJSON<Meta>(`${base}/meta`).catch((err) => {
      // Don't cache a failure — let the next caller retry.
      metaPromises.delete(base);
      throw err;
    });
    metaPromises.set(base, promise);
  }
  return promise;
}

// writeStatus POSTs a compare-and-swap status change. req.from is the observed
// status the server guards on; a mismatch comes back as a 409 ApiRequestError
// whose code is "conflict" and detail is {expected, current}. The response is
// the server's post-write thing plus any cascade effects (e.g. a cancel
// closing open child_of descendants) — used to reconcile the optimistic update
// and to show what else closed.
export async function writeStatus(
  project: ProjectRef,
  id: number,
  req: StatusWriteRequest,
): Promise<StatusWriteResponse> {
  const res = await fetch(`${apiBase(project)}/things/${id}/status`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(req),
  });
  if (!res.ok) throw await parseError(res);
  return (await res.json()) as StatusWriteResponse;
}
