package db

import (
	"fmt"

	"zombiezen.com/go/sqlite"
)

// WalkPlanAncestors returns ancestors reachable via child_of edges whose
// type is "plan". Order is nearest-plan-first. Multi-parent diamonds are
// deduped via GROUP BY using the minimum depth.
func WalkPlanAncestors(conn *sqlite.Conn, thingID string) ([]Thing, error) {
	var plans []Thing
	err := Query(conn, `
		WITH RECURSIVE ancestors(id, depth) AS (
		  SELECT target_id, 1 FROM edges WHERE source_id = ? AND type = 'child_of' AND deleted_at IS NULL
		  UNION ALL
		  SELECT e.target_id, a.depth + 1 FROM edges e
		    JOIN ancestors a ON e.source_id = a.id
		    WHERE e.type = 'child_of' AND e.deleted_at IS NULL
		)
		SELECT `+thingColumnsT+`
		FROM ancestors a
		JOIN things t ON t.id = a.id
		LEFT JOIN properties tp ON tp.thing_id = t.id AND tp.key = 'type' AND tp.deleted_at IS NULL
		-- Transitional: existing pre-column rows record type as properties.type.
		-- Remove the tp join once existing rows are backfilled with non-default type values.
		WHERE t.type = 'plan' OR tp.value = '"plan"'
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
		FROM things t
		LEFT JOIN properties p ON p.thing_id = t.id AND p.key = 'seq'
		WHERE t.id IN (
		  SELECT DISTINCT e.source_id FROM edges e
		  WHERE e.type = 'child_of'
		    AND e.deleted_at IS NULL
		    AND e.source_id != ?
		    AND e.target_id IN (
		      SELECT target_id FROM edges WHERE source_id = ? AND type = 'child_of' AND deleted_at IS NULL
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
