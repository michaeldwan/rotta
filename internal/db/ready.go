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
// Targets, when non-empty, restricts results to the completion closure of the
// named target roots (their combined actionable frontier). Projects, when
// non-empty, confines the frontier to things whose scopes column contains one of
// the listed values (the query-time project boundary).
type ListReadyParams struct {
	Targets  []string `json:"targets,omitempty"`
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
//   - no open `addresses` addresser — other work is already tackling it, so
//     picking it up invites duplicate work, AND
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
// `Targets`, when non-empty, restricts the result to the completion closure of
// the named target roots — the actionable frontier needed to complete them.
// `project` is the orthogonal axis: a non-empty list confines the frontier to
// things whose scopes column contains one of the given projects (the query-time
// project boundary); empty means all-projects.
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

	// Global mode: a thing is blocked if any transitive blocker is non-terminal.
	// This walk propagates blockedness THROUGH a done node (c blocks b(done)
	// blocks a → a stays blocked by c). Targeted mode overrides this below with a
	// closure-local check that severs the chain at terminal nodes, and drops the
	// blockers walk (only blocked_things consumes it, so targeted mode leaves it
	// out rather than emitting an unreferenced CTE).
	blockersCTE := `
		  -- Transitive blockers: walk incoming blocks edges backwards.
		  -- UNION (not UNION ALL) bounds the walk; blocks graph is acyclic.
		  blockers(blocked, blocker) AS (
		    SELECT e.target_id, e.source_id FROM edges_live e WHERE e.type = ` + sqlEnum(EdgeTypeBlocks) + `
		    UNION
		    SELECT b.blocked, e.source_id FROM blockers b
		      JOIN edges_live e ON e.target_id = b.blocker AND e.type = ` + sqlEnum(EdgeTypeBlocks) + `
		  ),`
	blockedCTE := `
		  blocked_things(id) AS (
		    SELECT DISTINCT b.blocked FROM blockers b
		    JOIN things_live bt ON bt.id = b.blocker
		    WHERE bt.status NOT IN (` + terminalStatusSQL + `)
		  )`

	projectPred := ""
	if len(p.Projects) > 0 {
		// Bound before the target args: ready_things appears ahead of the
		// descendants CTE in the final query string, so its params come first.
		projectPred = " AND " + scopeMatchSQL("t", len(p.Projects))
		for _, proj := range p.Projects {
			args = append(args, proj)
		}
	}

	if len(p.Targets) > 0 {
		// Completion closure of the targets (plan rnh1cycbdtcd1yqq). The closure
		// answers "what can I do now to get these targets done" and decides
		// MEMBERSHIP only — the ready eligibility predicate below still selects
		// the frontier from these members.
		//
		// The closure is the fixpoint starting from the named targets, repeatedly
		// adding, until nothing new appears:
		//   - transitive child_of descendants of anything in the set, AND
		//   - transitive UNFINISHED blocks predecessors of NON-TERMINAL members,
		//     plus those predecessors' own child_of decomposition.
		// This is a JOINT fixpoint: one recursive CTE whose step expands via BOTH
		// edge types at once, so an alternating path — a blocker's child's blocker
		// (blocks → child_of → blocks) — is reached. A single child_of-then-blocks
		// pass would miss it.
		//
		// Terminal (done/canceled) handling differs by direction, because the two
		// edges mean different things to completion:
		//   - child_of descent continues THROUGH a terminal node. A done container
		//     can still have open decomposition (an unfinished child), and that
		//     child is real work toward the target — so we descend into it.
		//   - blocks ascent stops AT a terminal node: a terminal member's blockers
		//     are not pulled in (only non-terminal members expand blocks), and a
		//     terminal blocker is never added. A done blocker no longer holds
		//     anything open, so its own prerequisites are irrelevant. This is why a
		//     target whose only blocker is done comes back ready, not blocked.
		//
		// Edges walked are child_of and blocks only; contributes_to (the
		// non-transitive milestone rollup) is deliberately excluded. Multiple
		// targets yield the union of their closures (UNION dedups shared members).
		seedClause, seedArgs := inClause("id", p.Targets)
		scopeCTE = `
		  closure(id, status) AS (
		    -- Seed: the named targets are always members (even if terminal).
		    SELECT id, status FROM things_live WHERE ` + seedClause + `
		    UNION
		    -- child_of children of any member (descend through terminal nodes to
		    -- reach a done container's still-open decomposition).
		    SELECT c.id, c.status FROM closure m
		      JOIN edges_live e ON e.target_id = m.id AND e.type = ` + sqlEnum(EdgeTypeChildOf) + `
		      JOIN things_live c ON c.id = e.source_id
		    UNION
		    -- Unfinished blocks predecessors of NON-TERMINAL members: a terminal
		    -- member's blockers are irrelevant, and a terminal blocker is dropped,
		    -- so traversal never passes through a done/canceled node via blocks.
		    SELECT b.id, b.status FROM closure m
		      JOIN edges_live e ON e.target_id = m.id AND e.type = ` + sqlEnum(EdgeTypeBlocks) + `
		      JOIN things_live b ON b.id = e.source_id
		      WHERE m.status NOT IN (` + terminalStatusSQL + `)
		        AND b.status NOT IN (` + terminalStatusSQL + `)
		  ),`
		scopeFilter = `WHERE id IN (SELECT id FROM closure)`

		// Targeted mode overrides the global blocked check. A closure member is
		// blocked only by a live blocker that is itself a closure member. The
		// closure walk added every live blocker of every member, so this is the
		// same severing the walk performed: a target whose only blocker is done is
		// unblocked, because the done blocker (and anything behind it) is not a
		// member. This is why the same topology (direct blocker done, its blocker
		// open) is BLOCKED globally but READY when targeted.
		blockedCTE = `
		  blocked_things(id) AS (
		    SELECT DISTINCT e.target_id FROM edges_live e
		    JOIN things_live b ON b.id = e.source_id
		    WHERE e.type = ` + sqlEnum(EdgeTypeBlocks) + `
		      AND b.status NOT IN (` + terminalStatusSQL + `)
		      AND b.id IN (SELECT id FROM closure)
		  )`

		// Targeted mode drops the global blockers walk (nothing references it once
		// blocked_things reads from the closure).
		blockersCTE = ""

		// Seed args feed the closure CTE, which the query places ahead of the
		// project-scoped ready_things, so order them accordingly.
		args = append(seedArgs, args...)
	}

	q := `
		WITH RECURSIVE` + blockersCTE + scopeCTE + blockedCTE + `,
		  -- Parents with an open child_of child: unfinished decomposition is
		  -- not pickable (open questions are the motivating case). Mirrors
		  -- derivation.hasOpenChild.
		  open_children(id) AS (
		    SELECT DISTINCT e.target_id FROM edges_live e
		    JOIN things_live c ON c.id = e.source_id
		    WHERE e.type = ` + sqlEnum(EdgeTypeChildOf) + `
		      AND c.status NOT IN (` + terminalStatusSQL + `)
		  ),
		  -- Targets with an open (non-terminal) incoming addresses edge: other
		  -- work is already tackling them, so picking them up invites duplicate
		  -- work. Canceled addressers are terminal, so they don't suppress.
		  -- Mirrors derivation.hasOpenAddresser.
		  open_addressers(id) AS (
		    SELECT DISTINCT e.target_id FROM edges_live e
		    JOIN things_live a ON a.id = e.source_id
		    WHERE e.type = ` + sqlEnum(EdgeTypeAddresses) + `
		      AND a.status NOT IN (` + terminalStatusSQL + `)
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
		  -- (evidence is excluded structurally), not blocked, no open child, no
		  -- open addresser, not a done-eligible container. observed/submitted
		  -- aren't actionable, so they never qualify.
		  ready_things(id) AS (
		    SELECT t.id FROM things_live t
		    WHERE t.status IN (` + actionableStatusSQL + `)
		      AND COALESCE(t.outcome, '') <> ''
		      AND t.id NOT IN (SELECT id FROM blocked_things)
		      AND t.id NOT IN (SELECT id FROM open_children)
		      AND t.id NOT IN (SELECT id FROM open_addressers)
		      AND t.id NOT IN (SELECT id FROM done_containers)` + projectPred + `
		  ),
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
