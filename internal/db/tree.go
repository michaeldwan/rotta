package db

import (
	"fmt"

	"zombiezen.com/go/sqlite"
)

// ListRootThings returns things with no `child_of` parent — the roots of the
// forest. Ordered by the priority column descending (higher = more important),
// then by created_at ascending. Properties and edges are attached.
//
// scopes is the project filter: a non-empty list restricts roots to those whose
// scopes column contains one of the values (scopeMatchSQL); nil/empty returns all.
//
// Properties, edges, goals, and the derived frontier are all attached in bulk so
// the forest walk reads each root's frontier without a per-node query.
func ListRootThings(conn *sqlite.Conn, scopes []string) ([]Thing, error) {
	scopePred := ""
	var args []any
	if len(scopes) > 0 {
		scopePred = " AND " + scopeMatchSQL("t", len(scopes))
		for _, s := range scopes {
			args = append(args, s)
		}
	}
	q := `
		SELECT ` + thingColumnsT + `
		FROM things_live t
		WHERE NOT EXISTS (
		  SELECT 1 FROM edges_live e WHERE e.source_id = t.id AND e.type = ` + sqlEnum(EdgeTypeChildOf) + `
		)` + scopePred + siblingOrderBy

	var things []Thing
	err := Query(conn, q, func(stmt *sqlite.Stmt) error {
		things = append(things, scanThing(stmt))
		return nil
	}, args...)
	if err != nil {
		return nil, fmt.Errorf("list root things: %w", err)
	}
	if err := attachPropertiesBulk(conn, things); err != nil {
		return nil, err
	}
	if err := attachEdgesBulk(conn, things); err != nil {
		return nil, err
	}
	if err := attachGoalsBulk(conn, things); err != nil {
		return nil, err
	}
	if err := attachFrontierBulk(conn, things); err != nil {
		return nil, err
	}
	return things, nil
}
