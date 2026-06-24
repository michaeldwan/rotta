package db

import (
	"fmt"
	"strings"

	"zombiezen.com/go/sqlite"
)

// sqlStatusList renders a slice of status literals as a SQL value list:
// {"done","canceled"} -> "'done', 'canceled'". Only for compile-time-known
// status enums (never user input) — values are wrapped in single quotes with no
// escaping. Lets the ready CTE share one source of truth with the Go derivation
// (actionableStatuses) instead of hardcoding the status literals in three places.
func sqlStatusList(statuses []Status) string {
	quoted := make([]string, len(statuses))
	for i, s := range statuses {
		quoted[i] = sqlEnum(s)
	}
	return strings.Join(quoted, ", ")
}

// sqlEnum renders a single compile-time enum constant as a quoted SQL literal
// ('child_of'), so `type = <...>` predicates stay in lockstep with the typed
// EdgeType/Status constants instead of hardcoding the string. Compile-time
// enums only (never user input) — values are quoted with no escaping.
func sqlEnum[T ~string](v T) string { return "'" + string(v) + "'" }

// Precomputed so the `status NOT IN (...)` filters that exclude closed things
// stay in lockstep with the terminalStatuses constant.
var terminalStatusSQL = sqlStatusList(terminalStatuses)

// Symmetry with terminalStatusSQL: render the actionable set once so the ready
// CTE's "pickable" predicate stays in lockstep with actionableStatuses.
var actionableStatusSQL = sqlStatusList(actionableStatuses)

// ReadyCandidate is a thing that is eligible to be picked up right now,
// annotated with `unblocks`: how many not-done things have an incoming
// `blocks` edge from this thing (direct fan-out).
type ReadyCandidate struct {
	Thing
	Unblocks int `json:"unblocks"`
}

// ListReadyParams holds the optional filter inputs for ListReady.
// ScopeID, when non-empty, restricts results to descendants of that thing.
// Projects, when non-empty, confines the frontier to things whose scope facet
// contains one of the listed values (the query-time project boundary).
type ListReadyParams struct {
	ScopeID  string   `json:"scope_id,omitempty"`
	Projects []string `json:"projects,omitempty"`
}

// ListReady returns the actionable frontier: every thing that is individually
// pickable right now.
//
// A thing is returned iff its own effective_status is `ready` — i.e. it is
// actionable (status planned), carries an outcome (evidence with no
// outcome is excluded structurally), and is held open by nothing:
//   - no not-done `blocks` predecessor (transitive), AND
//   - no open `child_of` child — unfinished decomposition is not pickable;
//     open questions are the motivating case, not a special case, AND
//   - it is not a done-eligible container (all `contributes_to` contributors
//     terminal — a human lands those, they aren't work to pick up).
//
// There is no ancestor roll-up. A plan with three ready children surfaces the
// three children, not the plan: the plan has open children, so it is not
// pickable. The plan joins the frontier only once its children land, at which
// point it has no open child. This is the inverse of the old roots-collapsing
// model, which surfaced the plan and hid the children.
//
// Comments and answered questions, both at status=done, never appear
// because done is not actionable. Unanswered questions appear once planned
// (they carry the "answer recorded" outcome).
//
// `--scope` restricts the result to descendants of scopeID (excluding scopeID
// itself). `project` is the orthogonal axis: a non-empty list confines the
// frontier to things whose scope facet contains one of the given projects (the
// query-time project boundary); empty means all-projects.
//
// Ordering: priority column descending (higher = more important), then siblings
// grouped by their primary_parent (lowest target_id among child_of edges), then
// by created_at, then by id. The trailing id makes the order total (created_at
// is wall-clock ms, so same-ms candidates would otherwise tie); it shares
// siblingOrderBy's priority-then-created_at intent but inlines its own ORDER BY
// for the primary_parent grouping.
func ListReady(conn *sqlite.Conn, p ListReadyParams) ([]ReadyCandidate, error) {
	var (
		scopeCTE    string
		scopeFilter string
		args        []any
	)

	projectPred := ""
	if len(p.Projects) > 0 {
		// Bound before the ScopeID arg: ready_things appears ahead of the
		// descendants CTE in the final query string, so its params come first.
		projectPred = " AND " + scopeMatchSQL("t.id", len(p.Projects))
		for _, proj := range p.Projects {
			args = append(args, proj)
		}
	}

	if p.ScopeID != "" {
		scopeCTE = `,
		descendants(id) AS (
		  SELECT source_id FROM edges_live WHERE target_id = ? AND type = ` + sqlEnum(EdgeTypeChildOf) + `
		  UNION
		  SELECT e.source_id FROM edges_live e
		    JOIN descendants d ON e.target_id = d.id
		    WHERE e.type = ` + sqlEnum(EdgeTypeChildOf) + `
		)`
		scopeFilter = `WHERE id IN (SELECT id FROM descendants)`
		args = append(args, p.ScopeID)
	}

	q := `
		WITH RECURSIVE
		  -- Transitive blockers: walk incoming blocks edges backwards.
		  -- UNION (not UNION ALL) bounds the walk; blocks graph is acyclic.
		  blockers(blocked, blocker) AS (
		    SELECT e.target_id, e.source_id FROM edges_live e WHERE e.type = ` + sqlEnum(EdgeTypeBlocks) + `
		    UNION
		    SELECT b.blocked, e.source_id FROM blockers b
		      JOIN edges_live e ON e.target_id = b.blocker AND e.type = ` + sqlEnum(EdgeTypeBlocks) + `
		  ),
		  blocked_things(id) AS (
		    SELECT DISTINCT b.blocked FROM blockers b
		    JOIN things_live bt ON bt.id = b.blocker
		    WHERE bt.status NOT IN (` + terminalStatusSQL + `)
		  ),
		  -- Parents with an open child_of child: unfinished decomposition is
		  -- not pickable (open questions are the motivating case). Mirrors
		  -- derivation.hasOpenChild.
		  open_children(id) AS (
		    SELECT DISTINCT e.target_id FROM edges_live e
		    JOIN things_live c ON c.id = e.source_id
		    WHERE e.type = ` + sqlEnum(EdgeTypeChildOf) + `
		      AND c.status NOT IN (` + terminalStatusSQL + `)
		  ),
		  -- Containers whose contributes_to contributors are all terminal:
		  -- done_eligible (a human lands them), not pickable work. GROUP BY
		  -- yields a row only for targets with ≥1 contributor, so the HAVING
		  -- requires all-terminal. Mirrors derivation.containerDone.
		  done_containers(id) AS (
		    SELECT e.target_id FROM edges_live e
		    JOIN things_live c ON c.id = e.source_id
		    WHERE e.type = ` + sqlEnum(EdgeTypeContributesTo) + `
		    GROUP BY e.target_id
		    HAVING SUM(CASE WHEN c.status NOT IN (` + terminalStatusSQL + `) THEN 1 ELSE 0 END) = 0
		  ),
		  -- Things whose own effective_status is 'ready'. Mirrors
		  -- deriveEffectiveStatus: actionable (planned), with an outcome
		  -- (evidence is excluded structurally), not blocked, no open child, not
		  -- a done-eligible container. observed/submitted aren't actionable, so
		  -- they never qualify.
		  ready_things(id) AS (
		    SELECT t.id FROM things_live t
		    WHERE t.status IN (` + actionableStatusSQL + `)
		      AND COALESCE(t.outcome, '') <> ''
		      AND t.id NOT IN (SELECT id FROM blocked_things)
		      AND t.id NOT IN (SELECT id FROM open_children)
		      AND t.id NOT IN (SELECT id FROM done_containers)` + projectPred + `
		  )` + scopeCTE + `,
		  -- ready_things IS the candidate set: every member is individually
		  -- pickable (actionable, outcome, no open blocker, no open child, not
		  -- a done container). No ancestor roll-up — a parent with an open child
		  -- is excluded by open_children, so the actionable frontier (the leaves)
		  -- surfaces directly. A parent becomes pickable only once its children
		  -- land, at which point it has no open child and joins ready_things.
		  scoped_candidates(id) AS (
		    SELECT id FROM ready_things ` + scopeFilter + `
		  ),
		  unblocks_count(id, n) AS (
		    SELECT e.source_id, COUNT(*) FROM edges_live e
		    JOIN things_live bt ON bt.id = e.target_id
		    WHERE e.type = ` + sqlEnum(EdgeTypeBlocks) + ` AND bt.status NOT IN (` + terminalStatusSQL + `)
		    GROUP BY e.source_id
		  ),
		  -- Multi-parent ties resolve deterministically via MIN(target_id).
		  primary_parent(id, parent) AS (
		    SELECT source_id, MIN(target_id) FROM edges_live
		    WHERE type = ` + sqlEnum(EdgeTypeChildOf) + ` GROUP BY source_id
		  )
		SELECT ` + thingColumnsT + `,
		       COALESCE(u.n, 0)
		FROM things_live t
		LEFT JOIN unblocks_count u ON u.id = t.id
		LEFT JOIN primary_parent pp ON pp.id = t.id
		WHERE t.id IN (SELECT id FROM scoped_candidates)
		ORDER BY
		  t.priority DESC,
		  CASE WHEN pp.parent IS NULL THEN 1 ELSE 0 END,
		  pp.parent,
		  t.created_at,
		  t.id`

	var candidates []ReadyCandidate
	err := Query(conn, q, func(stmt *sqlite.Stmt) error {
		candidates = append(candidates, ReadyCandidate{
			Thing: scanThing(stmt),
			// The unblocks COALESCE column is appended after the thing columns, so
			// its index is the thing-column count — derived from thingColumns so it
			// tracks any column added there rather than a literal that silently drifts.
			Unblocks: int(stmt.ColumnInt64(len(ColumnKeys()))),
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
