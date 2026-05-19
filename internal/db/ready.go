package db

import (
	"fmt"

	"zombiezen.com/go/sqlite"
)

// ReadyCandidate is a thing that is eligible to be picked up right now,
// annotated with `unblocks`: how many not-done things have an incoming
// `blocks` edge from this thing (direct fan-out).
type ReadyCandidate struct {
	Thing
	Unblocks int `json:"unblocks"`
}

// ListReady returns things eligible to be picked up, ordered for the LLM to
// scan and choose from. Eligibility (a thing is ready iff):
//   - status in (open, active)
//   - properties.type != "plan"
//   - no transitive incoming `blocks` edge from a non-done thing
//   - no ancestor via child_of is active
//
// Ordering groups siblings together by parent, then `seq`, then created_at.
// If scopeID is non-empty, only descendants of scopeID via child_of are
// considered; scopeID itself is excluded.
func ListReady(conn *sqlite.Conn, scopeID string) ([]ReadyCandidate, error) {
	var (
		scopeCTE  string
		scopeJoin string
		args      []any
	)
	if scopeID != "" {
		scopeCTE = `,
		descendants(id) AS (
		  SELECT source_id FROM edges WHERE target_id = ? AND type = 'child_of' AND deleted_at IS NULL
		  UNION
		  SELECT e.source_id FROM edges e
		    JOIN descendants d ON e.target_id = d.id
		    WHERE e.type = 'child_of' AND e.deleted_at IS NULL
		)`
		scopeJoin = `JOIN descendants ON descendants.id = t.id`
		args = append(args, scopeID)
	}

	q := `
		WITH RECURSIVE
		  -- Transitive blockers: walk incoming blocks edges backwards.
		  -- (blocked, blocker) means blocker (directly or transitively)
		  -- blocks blocked. UNION (not UNION ALL) bounds the walk; blocks
		  -- graph is acyclic by construction.
		  blockers(blocked, blocker) AS (
		    SELECT e.target_id, e.source_id FROM edges e WHERE e.type = 'blocks' AND e.deleted_at IS NULL
		    UNION
		    SELECT b.blocked, e.source_id FROM blockers b
		      JOIN edges e ON e.target_id = b.blocker AND e.type = 'blocks' AND e.deleted_at IS NULL
		  ),
		  blocked_things(id) AS (
		    SELECT DISTINCT b.blocked FROM blockers b
		    JOIN things bt ON bt.id = b.blocker
		    WHERE bt.status NOT IN ('done', 'canceled')
		  ),
		  -- Ancestors via child_of (any depth).
		  ancestors(id, ancestor) AS (
		    SELECT source_id, target_id FROM edges WHERE type = 'child_of' AND deleted_at IS NULL
		    UNION
		    SELECT a.id, e.target_id FROM ancestors a
		      JOIN edges e ON e.source_id = a.ancestor AND e.type = 'child_of' AND e.deleted_at IS NULL
		  ),
		  has_active_ancestor(id) AS (
		    SELECT DISTINCT a.id FROM ancestors a
		    JOIN things at ON at.id = a.ancestor
		    WHERE at.status = 'active'
		  ),
		  unblocks_count(id, n) AS (
		    SELECT e.source_id, COUNT(*) FROM edges e
		    JOIN things bt ON bt.id = e.target_id
		    WHERE e.type = 'blocks' AND e.deleted_at IS NULL AND bt.status NOT IN ('done', 'canceled')
		    GROUP BY e.source_id
		  ),
		  -- Primary parent for grouping: lowest target_id among a thing's
		  -- child_of edges. Multi-parent ties resolve deterministically.
		  primary_parent(id, parent) AS (
		    SELECT source_id, MIN(target_id) FROM edges
		    WHERE type = 'child_of' AND deleted_at IS NULL GROUP BY source_id
		  )` + scopeCTE + `
		SELECT ` + thingColumnsT + `,
		       COALESCE(u.n, 0)
		FROM things t
		` + scopeJoin + `
		LEFT JOIN properties tp ON tp.thing_id = t.id AND tp.key = 'type'
		LEFT JOIN properties p  ON p.thing_id = t.id AND p.key = 'seq'
		LEFT JOIN unblocks_count u ON u.id = t.id
		LEFT JOIN primary_parent pp ON pp.id = t.id
		WHERE t.status IN ('open', 'active')
		  AND t.type != 'plan'
		  -- Transitional: existing pre-column rows record type as properties.type.
		  -- Remove the tp join once existing rows are backfilled with non-default type values.
		  AND (tp.value IS NULL OR tp.value != '"plan"')
		  AND t.id NOT IN (SELECT id FROM blocked_things)
		  AND t.id NOT IN (SELECT id FROM has_active_ancestor)
		ORDER BY
		  CASE WHEN pp.parent IS NULL THEN 1 ELSE 0 END,
		  pp.parent,
		  CASE WHEN p.value IS NULL THEN 1 ELSE 0 END,
		  CAST(p.value AS INTEGER),
		  t.created_at`

	var candidates []ReadyCandidate
	err := Query(conn, q, func(stmt *sqlite.Stmt) error {
		candidates = append(candidates, ReadyCandidate{
			Thing:    scanThing(stmt),
			Unblocks: int(stmt.ColumnInt64(8)),
		})
		return nil
	}, args...)
	if err != nil {
		return nil, fmt.Errorf("list ready: %w", err)
	}
	if len(candidates) == 0 {
		return nil, nil
	}

	things := make([]Thing, len(candidates))
	for i := range candidates {
		things[i] = candidates[i].Thing
	}
	if err := attachPropertiesBulk(conn, things); err != nil {
		return nil, err
	}
	if err := attachEdgesBulk(conn, things); err != nil {
		return nil, err
	}
	if err := attachEffectiveStatusBulk(conn, things); err != nil {
		return nil, err
	}
	for i := range candidates {
		candidates[i].Thing = things[i]
	}
	return candidates, nil
}
