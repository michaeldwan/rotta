// Route helpers — the single place the URL grammar is encoded, so App.tsx and
// the tests agree on it. The locked model (plans/01-web-revamp.md):
//
//   /                              all scopes
//   /scope/<id>                    one scope's forest
//   /scope/<id>/thing/<thingId>    list + focused thing
//   /thing/<id>                    canonical entry → resolves scope, redirects in
//       ?subtype=…&tag=…              lenses, stack freely on the list routes
//
// Scope is a location (path); narrowing the list is a lens (query param). There is
// no search, no show-everything toggle and no status facet in the URL: finding one
// thing is the palette's job, and the list shows live work only. A
// scope id is a typed kind:value (e.g. git:github.com/acme/repo) carrying ':'
// and '/', so it's percent-encoded into its single path segment and decoded back
// out — the client router does not decode params itself.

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
// the keys and the `all` sentinel.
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
  if (lenses.subtype.length > 0) sp.set(Param.subtype, lenses.subtype.join(","));
  if (lenses.tags.length > 0) sp.set(Param.tag, lenses.tags.join(","));
  const s = sp.toString();
  return s ? `?${s}` : "";
}
