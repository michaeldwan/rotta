package db

import "strings"

// scopeMatchSQL renders a boolean predicate that is true when the thing
// identified by idExpr has a `scope` property whose array contains any of n
// caller-supplied values. The n values are bound as positional `?` parameters
// in order; the caller appends them to its arg slice.
//
// scope is the multi-value project facet, stored as a JSON array in a single
// properties row (key='scope'). json_each unrolls the array so a thing in two
// projects matches a filter on either. Soft-deleted rows are excluded.
func scopeMatchSQL(idExpr string, n int) string {
	// Guard: n==0 would make ph empty, causing ph[:len(ph)-2] to panic.
	// Callers only invoke scopeMatchSQL when they have values to bind (n>0),
	// but return a never-true predicate defensively rather than panic.
	if n <= 0 {
		return "0"
	}
	ph := strings.Repeat("?, ", n)
	ph = ph[:len(ph)-2] // trim trailing ", "
	return "EXISTS (SELECT 1 FROM properties sp, json_each(sp.value) je " +
		"WHERE sp.thing_id = " + idExpr + " AND sp.key = 'scope' " +
		"AND sp.deleted_at IS NULL AND je.value IN (" + ph + "))"
}
