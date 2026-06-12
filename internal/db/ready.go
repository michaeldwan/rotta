package db

import (
	"fmt"
	"strings"

	"zombiezen.com/go/sqlite"
)

// sqlStatusList renders a slice of status literals as a SQL value list:
// {"planned","active"} -> "'planned', 'active'". Only for compile-time-known
// status enums (never user input) — values are wrapped in single quotes with no
// escaping. Lets the ready CTE share one source of truth with the Go derivation
// (actionableStatuses) instead of hardcoding 'planned','active' in three places.
func sqlStatusList(statuses []string) string {
	quoted := make([]string, len(statuses))
	for i, s := range statuses {
		quoted[i] = "'" + s + "'"
	}
	return strings.Join(quoted, ", ")
}

// ReadyCandidate is a thing that is eligible to be picked up right now,
// annotated with `unblocks`: how many not-done things have an incoming
// `blocks` edge from this thing (direct fan-out).
type ReadyCandidate struct {
	Thing
	Unblocks int `json:"unblocks"`
}

// ListReady returns the roots of subtrees that contain actionable work.
//
// A thing is a "candidate" iff:
//   - its own effective_status is `ready` (status in {planned,active}, not
//     blocked by a not-done `blocks` predecessor), OR
//   - its status is actionable AND it has a descendant (via child_of)
//     whose effective_status is `ready`. The actionable gate on the
//     ancestor branch keeps done/canceled/observed parents from collapsing
//     their still-actionable children.
//
// Among candidates, only roots are returned — a root is a candidate with
// no candidate ancestor. This collapses big subtrees to the topmost
// actionable entry (a plan with three ready children appears once as the
// plan, not three times as the children).
//
// Each returned row's `effective_status` is the row's own value (not the
// subtree's). Decision notes and answered questions, both at status=done,
// never appear because done is not actionable. Unanswered questions appear
// once planned/active (they carry the "answer recorded" outcome).
//
// `--scope` restricts the candidate set to descendants of scopeID
// (excluding scopeID itself); the "no candidate ancestor" check then runs
// against the scoped set, so the topmost in-scope candidate is a root
// even when an out-of-scope ancestor would also be a candidate globally.
//
// Ordering (preserved from the prior implementation): siblings grouped by
// their primary_parent (lowest target_id among child_of edges), then by
// properties.seq, then by created_at.
func ListReady(conn *sqlite.Conn, scopeID string) ([]ReadyCandidate, error) {
	var (
		scopeCTE    string
		scopeFilter string
		args        []any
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
		scopeFilter = `WHERE id IN (SELECT id FROM descendants)`
		args = append(args, scopeID)
	}

	// Built from actionableStatuses so the CTE's "pickable" predicate stays in
	// lockstep with deriveEffectiveStatus (effective_status.go).
	actSQL := sqlStatusList(actionableStatuses)

	q := `
		WITH RECURSIVE
		  -- Transitive blockers: walk incoming blocks edges backwards.
		  -- UNION (not UNION ALL) bounds the walk; blocks graph is acyclic.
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
		  -- Things whose own effective_status is 'ready'. Mirrors
		  -- deriveEffectiveStatus: status in (planned,active), not blocked.
		  -- observed/submitted are not actionable, so they never qualify.
		  ready_things(id) AS (
		    SELECT t.id FROM things t
		    WHERE t.status IN (` + actSQL + `)
		      AND t.id NOT IN (SELECT id FROM blocked_things)
		  ),
		  -- Ancestors via child_of (any depth). (id, ancestor) means
		  -- ancestor is reachable from id via child_of edges.
		  ancestors(id, ancestor) AS (
		    SELECT source_id, target_id FROM edges WHERE type = 'child_of' AND deleted_at IS NULL
		    UNION
		    SELECT a.id, e.target_id FROM ancestors a
		      JOIN edges e ON e.source_id = a.ancestor AND e.type = 'child_of' AND e.deleted_at IS NULL
		  ),
		  -- Candidate set: own effective_status is ready, OR (status is
		  -- actionable AND has a descendant whose status is ready). The
		  -- actionable gate on the second branch keeps done/canceled/observed
		  -- parents from collapsing their still-actionable children —
		  -- a done plan with ready stragglers surfaces the stragglers,
		  -- not the plan. "X has descendant Y" iff (Y, X) in ancestors.
		  candidates(id) AS (
		    SELECT id FROM ready_things
		    UNION
		    SELECT DISTINCT a.ancestor FROM ancestors a
		    JOIN things at ON at.id = a.ancestor
		    WHERE a.id IN (SELECT id FROM ready_things)
		      AND at.status IN (` + actSQL + `)
		  )` + scopeCTE + `,
		  scoped_candidates(id) AS (
		    SELECT id FROM candidates ` + scopeFilter + `
		  ),
		  -- Non-roots: scoped candidates that have an ancestor also in
		  -- scoped_candidates. The check runs against the scoped set so
		  -- the topmost in-scope candidate becomes a root even when an
		  -- out-of-scope ancestor would also be a candidate globally.
		  non_roots(id) AS (
		    SELECT DISTINCT a.id FROM ancestors a
		    WHERE a.id IN (SELECT id FROM scoped_candidates)
		      AND a.ancestor IN (SELECT id FROM scoped_candidates)
		  ),
		  unblocks_count(id, n) AS (
		    SELECT e.source_id, COUNT(*) FROM edges e
		    JOIN things bt ON bt.id = e.target_id
		    WHERE e.type = 'blocks' AND e.deleted_at IS NULL AND bt.status NOT IN ('done', 'canceled')
		    GROUP BY e.source_id
		  ),
		  -- Multi-parent ties resolve deterministically via MIN(target_id).
		  primary_parent(id, parent) AS (
		    SELECT source_id, MIN(target_id) FROM edges
		    WHERE type = 'child_of' AND deleted_at IS NULL GROUP BY source_id
		  )
		SELECT ` + thingColumnsT + `,
		       COALESCE(u.n, 0)
		FROM things t
		LEFT JOIN properties p ON p.thing_id = t.id AND p.key = 'seq'
		LEFT JOIN unblocks_count u ON u.id = t.id
		LEFT JOIN primary_parent pp ON pp.id = t.id
		WHERE t.id IN (SELECT id FROM scoped_candidates)
		  AND t.id NOT IN (SELECT id FROM non_roots)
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
			Unblocks: int(stmt.ColumnInt64(11)),
		})
		return nil
	}, args...)
	if err != nil {
		return nil, fmt.Errorf("list ready: %w", err)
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
