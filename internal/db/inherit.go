package db

import (
	"fmt"

	"zombiezen.com/go/sqlite"
)

// WalkPlanAncestors returns every ancestor reachable via child_of edges,
// nearest-first. Post type-collapse a "plan" is just work with children: the
// container relationship is the child_of edge, not a type, so every ancestor's
// body inherits to its descendants (the sink-toilet fix, generalized).
// Multi-parent diamonds are deduped via GROUP BY using the minimum depth.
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

// GetInheritedComments returns the comment records (decision or commentary)
// attached via relates_to to thingID or any of its child_of ancestors. This is
// the comment-inheritance path: a note pinned to a plan travels down to every
// descendant, so an agent picking up a leaf sees the guidance pinned to the
// whole workstream in the same show call as the ancestor bodies — no log
// traversal. relates_to is the edge `things comment` writes; it inherits here
// (and only here, for record sources) precisely because that is how a comment
// reaches the work it annotates. Nearest-first: the thing's own comments, then
// each ancestor's, then by creation time. Diamonds dedup via GROUP BY.
func GetInheritedComments(conn *sqlite.Conn, thingID string) ([]Thing, error) {
	var comments []Thing
	err := Query(conn, `
		WITH RECURSIVE chain(id, depth) AS (
		  SELECT ?, 0
		  UNION ALL
		  SELECT e.target_id, c.depth + 1 FROM edges e
		    JOIN chain c ON e.source_id = c.id
		    WHERE e.type = 'child_of' AND e.deleted_at IS NULL
		)
		SELECT `+thingColumnsT+`
		FROM chain ch
		JOIN edges e ON e.target_id = ch.id AND e.type = 'relates_to' AND e.deleted_at IS NULL
		JOIN things t ON t.id = e.source_id
		WHERE t.type IN (?, ?)
		GROUP BY t.id
		ORDER BY MIN(ch.depth), t.created_at, t.id`,
		func(stmt *sqlite.Stmt) error {
			comments = append(comments, scanThing(stmt))
			return nil
		},
		thingID, ThingTypeDecision, ThingTypeCommentary,
	)
	if err != nil {
		return nil, fmt.Errorf("get inherited comments: %w", err)
	}
	return comments, nil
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
