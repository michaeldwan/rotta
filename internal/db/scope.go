package db

import (
	"fmt"
	"strings"

	"zombiezen.com/go/sqlite"
)

// DistinctScopes returns the sorted set of scope-facet values present across
// live things — the project list the web scope selector is populated from.
//
// scope is auto-populated on every thing (deriveScope) but is not necessarily a
// declared facet, so this reads the properties table directly rather than going
// through FacetDistribution (which requires a declaration). json_each unrolls
// each thing's scope array so a multi-project thing contributes every value.
func DistinctScopes(conn *sqlite.Conn) ([]string, error) {
	var out []string
	err := Query(conn,
		`SELECT DISTINCT je.value
		   FROM properties p, json_each(p.value) je
		   JOIN things_live t ON t.id = p.thing_id
		  WHERE p.key = 'scope' AND p.deleted_at IS NULL AND je.value IS NOT NULL
		  ORDER BY je.value`,
		func(stmt *sqlite.Stmt) error {
			out = append(out, stmt.ColumnText(0))
			return nil
		},
	)
	if err != nil {
		return nil, fmt.Errorf("distinct scopes: %w", err)
	}
	return out, nil
}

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
