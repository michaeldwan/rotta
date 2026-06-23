package id

// MinPrefixLen is the floor on adaptive display prefixes: even when one char
// would already disambiguate, a human-facing prefix never renders shorter than
// this, so terse handles stay recognizable and stable as the view changes.
const MinPrefixLen = 3

// ShortestPrefixes maps each id in ids to its shortest prefix that is unique
// across ids, with every prefix at least MinPrefixLen chars (the git short-SHA
// model). An id shorter than its computed prefix maps to itself.
//
// Uniqueness is over the given set only — the ids currently in view — not the
// whole store. That keeps display off the full-store scan path. The tradeoff: a
// copied prefix can collide with an off-screen thing, in which case
// GetThingByPrefix rejects it loudly (AmbiguousPrefixError) and the human types
// one more char. No silent mis-resolution.
//
// A duplicate of the same id in the set is not a collision — it collapses to one
// map entry and resolves as if it appeared once.
func ShortestPrefixes(ids []string) map[string]string {
	out := make(map[string]string, len(ids))
	for _, target := range ids {
		if _, done := out[target]; done {
			continue // already resolved this exact id
		}
		out[target] = shortestPrefix(target, ids)
	}
	return out
}

// shortestPrefix returns the shortest prefix of target (>= MinPrefixLen) that no
// other id in ids shares, or target itself if none is unique.
func shortestPrefix(target string, ids []string) string {
	for n := MinPrefixLen; n <= len(target); n++ {
		prefix := target[:n]
		if uniqueAt(prefix, target, ids) {
			return prefix
		}
	}
	return target
}

// uniqueAt reports whether prefix is shared by no id other than target.
func uniqueAt(prefix, target string, ids []string) bool {
	for _, other := range ids {
		if other == target {
			continue
		}
		if len(other) >= len(prefix) && other[:len(prefix)] == prefix {
			return false
		}
	}
	return true
}
