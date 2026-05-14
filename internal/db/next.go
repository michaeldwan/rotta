package db

import (
	"fmt"

	"zombiezen.com/go/sqlite"
)

// NextActionable returns the next actionable open thing. "Actionable" means
// status="open" and no incoming `blocks` edges from things whose status is
// not "done" or "canceled". If scopeID is non-empty, only descendants of
// scopeID via child_of (any depth) are considered; scopeID itself is excluded.
// Returns nil, nil if nothing is actionable.
func NextActionable(conn *sqlite.Conn, scopeID string) (*Thing, error) {
	var (
		scopeCTE  string
		scopeJoin string
		args      []any
	)
	if scopeID != "" {
		scopeCTE = `,
		descendants(id) AS (
		  SELECT source_id FROM edges WHERE target_id = ? AND type = 'child_of'
		  UNION
		  SELECT e.source_id FROM edges e
		    JOIN descendants d ON e.target_id = d.id
		    WHERE e.type = 'child_of'
		)`
		scopeJoin = `JOIN descendants d ON d.id = t.id`
		args = append(args, scopeID)
	}

	q := `
		WITH RECURSIVE unfinished_blockers(target_id) AS (
		  SELECT e.target_id FROM edges e
		  JOIN things bt ON bt.id = e.source_id
		  WHERE e.type = 'blocks' AND bt.status NOT IN ('done', 'canceled')
		)` + scopeCTE + `
		SELECT t.id FROM things t
		` + scopeJoin + `
		LEFT JOIN properties p ON p.thing_id = t.id AND p.key = 'seq'
		WHERE t.status = 'open'
		  AND t.id NOT IN (SELECT target_id FROM unfinished_blockers)` + seqOrderBy + `
		LIMIT 1`

	var foundID string
	err := QueryRow(conn, q, func(stmt *sqlite.Stmt) error {
		foundID = stmt.ColumnText(0)
		return nil
	}, args...)
	if err != nil {
		return nil, fmt.Errorf("next actionable: %w", err)
	}
	if foundID == "" {
		return nil, nil
	}
	thing, err := GetThing(conn, foundID)
	if err != nil {
		return nil, err
	}
	return &thing, nil
}
