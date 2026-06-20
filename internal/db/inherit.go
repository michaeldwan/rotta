package db

import (
	"fmt"

	"zombiezen.com/go/sqlite"
)

// ancestorsCTE is the recursive child_of walk shared by every
// inheritance/ancestor query: it binds one parameter (the start thing id) and
// yields (id, depth) for each strict ancestor, nearest at depth 1. Callers
// append their own SELECT that joins `ancestors`. Keeping it in one place stops
// the walk from drifting between WalkPlanAncestors and GetAncestorComments.
var ancestorsCTE = `
	WITH RECURSIVE ancestors(id, depth) AS (
	  SELECT target_id, 1 FROM edges_live WHERE source_id = ? AND type = ` + sqlEnum(EdgeTypeChildOf) + `
	  UNION ALL
	  SELECT e.target_id, a.depth + 1 FROM edges_live e
	    JOIN ancestors a ON e.source_id = a.id
	    WHERE e.type = ` + sqlEnum(EdgeTypeChildOf) + `
	)`

// WalkPlanAncestors returns every ancestor reachable via child_of edges,
// nearest-first. Post type-collapse a "plan" is just work with children: the
// container relationship is the child_of edge, not a type, so every ancestor's
// body inherits to its descendants (the sink-toilet fix, generalized).
// Multi-parent diamonds are deduped via GROUP BY using the minimum depth.
func WalkPlanAncestors(conn *sqlite.Conn, thingID string) ([]Thing, error) {
	var plans []Thing
	err := Query(conn,
		ancestorsCTE+`
		SELECT `+thingColumnsT+`
		FROM ancestors a
		JOIN things_live t ON t.id = a.id
		GROUP BY t.id
		ORDER BY MIN(a.depth), t.created_at`,
		func(stmt *sqlite.Stmt) error {
			plans = append(plans, scanThing(stmt))
			return nil
		},
		thingID,
	)
	if err != nil {
		return nil, fmt.Errorf("walk plan ancestors: %w", err)
	}
	return plans, nil
}

// GetSiblings returns other things sharing any child_of parent with thingID.
// Excludes thingID itself. Ordered by seq property ascending (missing seq
// sorts last), then created_at.
func GetSiblings(conn *sqlite.Conn, thingID string) ([]Thing, error) {
	var siblings []Thing
	err := Query(conn, `
		SELECT `+thingColumnsT+`
		FROM things_live t
		LEFT JOIN properties p ON p.thing_id = t.id AND p.key = 'seq'
		WHERE t.id IN (
		  SELECT DISTINCT e.source_id FROM edges_live e
		  WHERE e.type = ` + sqlEnum(EdgeTypeChildOf) + `
		    AND e.source_id != ?
		    AND e.target_id IN (
		      SELECT target_id FROM edges_live WHERE source_id = ? AND type = ` + sqlEnum(EdgeTypeChildOf) + `
		    )
		)`+seqOrderBy,
		func(stmt *sqlite.Stmt) error {
			siblings = append(siblings, scanThing(stmt))
			return nil
		},
		thingID, thingID,
	)
	if err != nil {
		return nil, fmt.Errorf("get siblings: %w", err)
	}
	return siblings, nil
}
