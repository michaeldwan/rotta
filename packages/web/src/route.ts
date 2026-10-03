// Route helpers — the single place the URL grammar is encoded, so App.tsx and
// the tests agree on it:
//
//   /                              every project
//   /<project>/                    the project's forest
//   /<project>/-/<id>              list + focused thing, by its integer id
//       ?subtype=…&tag=…              lenses, stack freely on the list routes
//
// <project> is the project's name, slashes included (/scratch/demo/-/42): the
// path up to the first `-` segment, which no name has. The server reads the
// same grammar (packages/server/src/project.ts, parseDashboardPath), and serves
// the project's API under /<project>/-/api.
//
// The project is a location (path); narrowing the list is a lens (query param).
// There is no search, no show-everything toggle and no status facet in the URL:
// finding one thing is the palette's job, and the list shows live work only. An
// imported thing's old 16-character id, or a unique prefix of it, in the thing
// position is redirected to its integer id — by the server on a page load, and by
// the SPA (Shell) when it gets one some other way.

// ProjectRef names a project: its name, one or more '/'-separated segments. A
// project is a hard boundary — nothing in one links to another.
export type ProjectRef = string;

// Route is what a path names: a project, and the raw thing position after its
// `-` segment, if any. No project is the project list at /.
export interface Route {
  project?: ProjectRef;
  id?: string;
}

// parseRoute reads a path: the project is every segment before the first `-`
// (or the whole path), and the thing position is the segment after it. Each
// segment is percent-decoded after the split, as the server does; a path that
// isn't valid percent-encoding names nothing.
export function parseRoute(pathname: string): Route {
  const segments = pathname.replace(/^\//, "").replace(/\/$/, "").split("/");
  const dash = segments.indexOf("-");
  try {
    const project = (dash < 0 ? segments : segments.slice(0, dash))
      .map((segment) => decodeURIComponent(segment))
      .join("/");
    const id = dash < 0 ? undefined : segments[dash + 1];
    if (project === "") return {};
    return id === undefined || id === "" ? { project } : { project, id: decodeURIComponent(id) };
  } catch {
    return {};
  }
}

// Lenses is the query-param state: the subtype filter and the tag filter.
// Narrowing the list to see patterns is a different job from finding one thing,
// so these two survive while q, all and status are gone. Empty values drop out of
// the URL entirely so a bare list route stays clean. No UI writes them yet — a
// lens arrives from a link.
export interface Lenses {
  subtype: string[];
  // tags is the selected tag values, read from the comma-joined `tag` param (see
  // Param.tag, same shape as subtype) and matched against a thing's own tags
  // (thing.tags).
  tags: string[];
}

export const emptyLenses: Lenses = { subtype: [], tags: [] };

// Param is the reserved lens query-param names. encode (lensQuery) and decode
// (parseLenses) both key off this one vocabulary, so a rename can't drift
// between them.
export const Param = {
  subtype: "subtype",
  tag: "tag",
} as const;

// SearchParams is the shape the client router's useSearchParams exposes: each
// param is a string, a repeated-key string[], or absent.
export type SearchParams = Record<string, string | string[] | undefined>;

// parseLenses decodes the query-param half of the URL grammar into Lenses — the
// read side of lensQuery, kept here so encode and decode share one definition of
// the keys.
export function parseLenses(search: SearchParams): Lenses {
  return {
    subtype: parseList(search[Param.subtype]),
    tags: parseList(search[Param.tag]),
  };
}

// parseList splits a comma-joined multi-value param (subtype, tag) into its
// non-empty members; an absent param is an empty list.
export function parseList(raw: string | string[] | undefined): string[] {
  if (raw == null) return [];
  const joined = Array.isArray(raw) ? raw.join(",") : raw;
  return joined
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== "");
}

// projectPath is a project's list route, with the trailing slash the server
// serves it at. Each segment of the name is its own path segment.
export function projectPath(project: ProjectRef): string {
  return `/${project.split("/").map(encodeURIComponent).join("/")}/`;
}

// thingPath is the two-pane route: a focused thing inside its project.
export function thingPath(project: ProjectRef, id: number): string {
  return `${projectPath(project)}-/${id}`;
}

// apiBase is the root of a project's JSON API.
export function apiBase(project: ProjectRef): string {
  return `${projectPath(project)}-/api`;
}

// parseThingId reads the thing position of a route: a thing's integer id, or
// undefined when the segment is absent or isn't one (an old 16-character id or a
// prefix of one, which the shell resolves and redirects).
export function parseThingId(raw: string | undefined): number | undefined {
  if (raw == null || !/^[1-9][0-9]*$/.test(raw)) return undefined;
  const id = Number(raw);
  return Number.isSafeInteger(id) ? id : undefined;
}

// lensQuery serializes the active lenses into a "?…" string (empty when no lens
// is set), so a path navigation can carry the current filters forward.
export function lensQuery(lenses: Lenses): string {
  const sp = new URLSearchParams();
  if (lenses.subtype.length > 0) sp.set(Param.subtype, lenses.subtype.join(","));
  if (lenses.tags.length > 0) sp.set(Param.tag, lenses.tags.join(","));
  const s = sp.toString();
  return s ? `?${s}` : "";
}
