package db

import (
	"fmt"

	"zombiezen.com/go/sqlite"
)

// noLiveParentSQL renders the "no live child_of parent" predicate against tbl —
// a things table, view, or alias, like scopeMatchSQL's first argument. It is
// what makes a thing a forest root, and what
// `list --filter '{"unparented":true}'` selects — one definition so the
// forest and the filter can't drift apart on what unparented means (a
// tombstoned child_of edge doesn't count; edges_live filters it out).
func noLiveParentSQL(tbl string) string {
	return "NOT EXISTS (SELECT 1 FROM edges_live e WHERE e.source_id = " + tbl +
		".id AND e.type = " + sqlEnum(EdgeTypeChildOf) + ")"
}

func forestClosureSQL(scopes []string) (string, []any) {
	scopePred := ""
	args := make([]any, 0, len(scopes))
	if len(scopes) > 0 {
		scopePred = " AND " + scopeMatchSQL("t", len(scopes))
		for _, scope := range scopes {
			args = append(args, scope)
		}
	}
	return `visible(id) AS (
		SELECT t.id
		FROM things_live t
		WHERE ` + noLiveParentSQL("t") + scopePred + `
		UNION
		SELECT edge.source_id
		FROM edges_live edge
		JOIN visible parent ON parent.id = edge.target_id
		WHERE edge.type = ` + sqlEnum(EdgeTypeChildOf) + `
	)`, args
}

// ListForestThingIDs returns every thing visible beneath roots matching scopes.
// A root's descendants remain visible even when they carry different scopes.
func ListForestThingIDs(conn *sqlite.Conn, scopes []string) ([]string, error) {
	closureSQL, args := forestClosureSQL(scopes)
	query := "WITH RECURSIVE " + closureSQL + " SELECT id FROM visible"

	ids := []string{}
	if err := Query(conn, query, func(stmt *sqlite.Stmt) error {
		ids = append(ids, stmt.ColumnText(0))
		return nil
	}, args...); err != nil {
		return nil, fmt.Errorf("list forest thing IDs: %w", err)
	}
	return ids, nil
}

// ListRootThings returns things with no `child_of` parent — the roots of the
// forest. Its database retrieval order is created_at ascending, then id;
// view.Forest applies the canonical display order after loading. Properties and
// edges are attached.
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
		WHERE ` + noLiveParentSQL("t") + scopePred + siblingOrderBy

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
