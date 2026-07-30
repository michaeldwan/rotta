// This module has no caller since the detail pane became a document: the edge
// list that displayed adaptive prefixes is gone, replaced by the focused graph,
// and the pane's remaining ids are the thing's own (shown in full) and its
// frontier reasons' (shown by title). It stays for the palette unit
// (bqz4cxr39c08krce), which lists other things' ids in its results — the same
// reason forest.ts keeps idPrefixMatches.
//
// MIN_PREFIX_LEN is the floor on adaptive display prefixes: even when one char
// would already disambiguate, a human-facing prefix never renders shorter than
// this, so terse handles stay recognizable. Mirrors internal/id.MinPrefixLen.
export const MIN_PREFIX_LEN = 3;

// shortestPrefixes maps each id in ids to its shortest prefix that is unique
// across ids, with every prefix at least MIN_PREFIX_LEN chars (the git short-SHA
// model). An id shorter than its computed prefix maps to itself. This is the TS
// twin of internal/id.ShortestPrefixes — keep the two in step.
//
// Uniqueness is over the given set only — the ids currently in view — not the
// whole store, so display stays off the full-store scan path. The tradeoff: a
// copied prefix can collide with an off-screen thing, in which case the CLI's
// GetThingByPrefix rejects it loudly and the human types one more char. No
// silent mis-resolution. A duplicate of the same id is not a collision.
export function shortestPrefixes(ids: string[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const target of ids) {
    if (out.has(target)) continue;
    out.set(target, shortestPrefix(target, ids));
  }
  return out;
}

function shortestPrefix(target: string, ids: string[]): string {
  for (let n = MIN_PREFIX_LEN; n <= target.length; n++) {
    const prefix = target.slice(0, n);
    if (uniqueAt(prefix, target, ids)) return prefix;
  }
  return target;
}

function uniqueAt(prefix: string, target: string, ids: string[]): boolean {
  for (const other of ids) {
    if (other === target) continue;
    if (other.startsWith(prefix)) return false;
  }
  return true;
}
