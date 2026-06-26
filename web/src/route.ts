// Route helpers — the single place the URL grammar is encoded, so App.tsx and
// the tests agree on it. The locked model (plans/01-web-revamp.md):
//
//   /                              all scopes
//   /scope/<id>                    one scope's forest
//   /scope/<id>/thing/<thingId>    list + focused thing
//   /thing/<id>                    canonical entry → resolves scope, redirects in
//       ?status=…&subtype=…&q=…&all=1   lenses, stack freely on the list routes
//
// Scope is a location (path); filters and search are lenses (query params). A
// scope id is a typed kind:value (e.g. git:github.com/acme/repo) carrying ':'
// and '/', so it's percent-encoded into its single path segment and decoded back
// out — the client router does not decode params itself.

// Lenses is the query-param state: the full-text search (q, served by
// /api/search), the done/canceled toggle (all), the status filter, the subtype
// filter, and the generic facet filters (one entry per declared facet key, its
// vocabulary from /api/meta). Empty values drop out of the URL entirely so a
// bare list route stays clean.
export interface Lenses {
  query: string;
  showAll: boolean;
  status: string[];
  subtype: string[];
  // facets maps a declared facet key (e.g. "area") to its selected values. Each
  // rides the URL as a namespaced param (FACET_PREFIX + key) so an arbitrary
  // facet key can't collide with q/all/status/subtype or any future reserved
  // lens param.
  facets: Record<string, string[]>;
}

export const emptyLenses: Lenses = { query: "", showAll: false, status: [], subtype: [], facets: {} };

// Param is the reserved lens query-param names. encode (lensQuery), decode
// (parseLenses), and the incremental writers (App's setSearch patches) all key
// off this one vocabulary, so a rename can't drift between them.
export const Param = {
  query: "q",
  all: "all",
  status: "status",
  subtype: "subtype",
} as const;

// ALL_ON is the truthy value of the done/canceled toggle's `all` param — a
// presence flag, so any non-matching value (including absence) reads as off.
const ALL_ON = "1";

// FACET_PREFIX namespaces a declared facet's URL param. `?f.area=web` is the
// area facet; the prefix keeps facet keys out of the reserved-param space.
const FACET_PREFIX = "f.";

// facetParam is the URL param name a facet key writes/reads through — the single
// place the prefix is applied, so the chip writer and parseLenses agree.
export function facetParam(key: string): string {
  return FACET_PREFIX + key;
}

// SearchParams is the shape the client router's useSearchParams exposes: each
// param is a string, a repeated-key string[], or absent.
export type SearchParams = Record<string, string | string[] | undefined>;

// parseLenses decodes the query-param half of the URL grammar into Lenses — the
// read side of lensQuery, kept here so encode and decode share one definition of
// the keys and the `all` sentinel.
export function parseLenses(search: SearchParams): Lenses {
  const q = search[Param.query];
  const facets: Record<string, string[]> = {};
  for (const [param, raw] of Object.entries(search)) {
    if (!param.startsWith(FACET_PREFIX)) continue;
    const values = parseList(raw);
    if (values.length > 0) facets[param.slice(FACET_PREFIX.length)] = values;
  }
  return {
    query: typeof q === "string" ? q : "",
    showAll: search[Param.all] === ALL_ON,
    status: parseList(search[Param.status]),
    subtype: parseList(search[Param.subtype]),
    facets,
  };
}

// allParam encodes the done/canceled toggle for an incremental URL patch: the
// sentinel when on, null to drop the param when off.
export function allParam(on: boolean): string | null {
  return on ? ALL_ON : null;
}

// parseList splits a comma-joined multi-value param (status, subtype) into its
// non-empty members; an absent param is an empty list.
export function parseList(raw: string | string[] | undefined): string[] {
  if (raw == null) return [];
  const joined = Array.isArray(raw) ? raw.join(",") : raw;
  return joined
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== "");
}

// scopePath is the list route for a scope; "" is the all-scopes root.
export function scopePath(scope: string): string {
  return scope ? `/scope/${encodeURIComponent(scope)}` : "/";
}

// thingPath is the two-pane route: a focused thing inside its scope. A focused
// thing always implies a scope (the locked model has no scopeless focus), so an
// empty scope falls back to the canonical /thing/<id> entry, which resolves one.
export function thingPath(scope: string, id: string): string {
  return scope ? `${scopePath(scope)}/thing/${encodeURIComponent(id)}` : canonicalThingPath(id);
}

// canonicalThingPath is the /thing/<id> path — the scope-resolving entry the
// router redirects through (ThingRedirect). thingPath falls back to it when no
// scope is known.
export function canonicalThingPath(id: string): string {
  return `/thing/${encodeURIComponent(id)}`;
}

// lensQuery serializes the active lenses into a "?…" string (empty when no lens
// is set), so a path navigation can carry the current filters forward.
export function lensQuery(lenses: Lenses): string {
  const sp = new URLSearchParams();
  if (lenses.query) sp.set(Param.query, lenses.query);
  if (lenses.showAll) sp.set(Param.all, ALL_ON);
  if (lenses.status.length > 0) sp.set(Param.status, lenses.status.join(","));
  if (lenses.subtype.length > 0) sp.set(Param.subtype, lenses.subtype.join(","));
  // Sorted so the serialization is deterministic (the round-trip tests pin it).
  for (const key of Object.keys(lenses.facets).sort()) {
    const values = lenses.facets[key];
    if (values.length > 0) sp.set(facetParam(key), values.join(","));
  }
  const s = sp.toString();
  return s ? `?${s}` : "";
}
