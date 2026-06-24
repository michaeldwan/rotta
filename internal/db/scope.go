package db

import (
	"fmt"
	"strings"

	"zombiezen.com/go/sqlite"
)

// DistinctScopes returns the sorted set of typed scope ids present across live
// things — the project list the web scope selector is populated from. The values
// are the prefixed kind:value form stored on the column (e.g. project:alpha,
// git:github.com/...); callers show them raw, no stripping.
//
// json_each unrolls each thing's scopes array so a multi-project thing
// contributes every value.
func DistinctScopes(conn *sqlite.Conn) ([]string, error) {
	var out []string
	err := Query(conn,
		`SELECT DISTINCT je.value
		   FROM things_live, json_each(things_live.scopes) je
		  WHERE je.value IS NOT NULL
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

// scopeMatchSQL renders a boolean predicate that is true when the thing under
// the table alias tbl has a scopes-column array containing any of n
// caller-supplied typed ids. The n values are bound as positional `?` parameters
// in order; the caller appends them to its arg slice.
//
// scopes is the multi-value project column, a JSON array of typed kind:value
// ids. json_each unrolls the array so a thing in two projects matches a filter
// on either. tbl is the column-qualified things alias (e.g. `t`,
// `things_live`); the json_each correlates to that row's scopes directly — no
// properties join.
func scopeMatchSQL(tbl string, n int) string {
	// Guard: n==0 would make ph empty, causing ph[:len(ph)-2] to panic.
	// Callers only invoke scopeMatchSQL when they have values to bind (n>0),
	// but return a never-true predicate defensively rather than panic.
	if n <= 0 {
		return "0"
	}
	ph := strings.Repeat("?, ", n)
	ph = ph[:len(ph)-2] // trim trailing ", "
	return "EXISTS (SELECT 1 FROM json_each(" + tbl + ".scopes) je " +
		"WHERE je.value IN (" + ph + "))"
}
