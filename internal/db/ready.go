package db

import (
	"fmt"
	"strings"

	"zombiezen.com/go/sqlite"
)

// sqlEnumList renders a slice of enum literals as a SQL value list:
// {"done","canceled"} -> "'done', 'canceled'". Only for compile-time-known
// enums (never user input) — values are wrapped in single quotes with no
// escaping. Lets terminalStatusSQL and qualifyingParentSQL render their
// constant once so the predicates built on them stay in lockstep.
func sqlEnumList[T ~string](vs []T) string {
	quoted := make([]string, len(vs))
	for i, v := range vs {
		quoted[i] = sqlEnum(v)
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
var terminalStatusSQL = sqlEnumList(terminalStatuses)

// qualifyingParentSQL is the set of types a live task's child_of parent may
// hold under the second type invariant: a plan (which carries the ask) or another
// task (whose own chain roots in a plan).
var qualifyingParentSQL = sqlEnumList([]Type{TypePlan, TypeTask})

// ReadyCandidate is a thing on the actionable frontier, annotated with
// `unblocks`: how many not-done things have an incoming `blocks` edge from it.
// When claimed work is included, Session and ClaimedAt identify its claim.
type ReadyCandidate struct {
	Thing
	Unblocks  int     `json:"unblocks"`
	Session   *string `json:"session,omitempty"`
	ClaimedAt string  `json:"claimed_at,omitempty"`
}

// ListReadyParams holds the optional filter inputs for ListReady.
// Targets, when non-empty, restricts results to the completion closure of the
// named target roots (their combined actionable frontier). Projects, when
// non-empty, confines the frontier to things whose scopes column contains one of
// the listed values (the query-time project boundary). IncludeClaimed adds
// claimed rows only if they otherwise pass the ready membership checks.
type ListReadyParams struct {
	Targets        []string `json:"targets,omitempty"`
	Projects       []string `json:"projects,omitempty"`
	IncludeClaimed bool     `json:"include_claimed,omitempty"`
}

// ListReady returns the actionable frontier: every thing that is individually
// pickable right now.
//
// A thing is returned iff its own `frontier` field is `ready` — i.e. it is
// actionable (live, and typed task or plan — a note is not work and
// never appears), has every declared goal of its own reviewed (none reading
// declared — a reviewer must stamp a plan's goals approved before it reaches
// the frontier, and editing a stamped goal drops it back to declared; a plan
// with no goals at all is blocked, not ready), and is held open by nothing:
//   - no not-done `blocks` predecessor (transitive), and no not-done `blocks`
//     predecessor on a live `child_of` ancestor — a blocked plan gates its
//     whole subtree (ancestor_blockers, migration 037), AND
//   - no live `child_of` ancestor plan whose goals are unapproved or absent —
//     a moved target reads unapproved and gates its whole subtree. The test
//     there is approved-or-achieved, so an approved plan's descendants stay
//     executable: building them is what earns the goal
//     (unapproved_ancestors, views/unapproved_ancestors.sql), AND
//   - no open task or plan at the first committed row on a `child_of` path --
//     direct children behave as before, while a note-only prefix is
//     transparent so it can't hide committed work (the correlated child walk in
//     views/things_frontier.sql). A note-only branch doesn't block ready or
//     reviewable, though the done gate still rejects a close over any open
//     descendant, AND
//   - it is not reviewable (a plan whose own goals all read achieved is
//     awaiting a landing decision, not work to pick up), AND
//   - by default, no live claim (`things claim`) — someone is already working
//     it. IncludeClaimed retains claimed rows that pass every other check;
//     blocked and reviewable claims still don't appear.
//
// There is no ancestor roll-up. A plan with three ready task children surfaces
// the three children, not the plan: the plan has open committed work, so it is
// not pickable. The plan joins the frontier once those children land. This is
// the inverse of the old roots-collapsing model, which surfaced the plan and hid
// the children.
//
// Comments never appear (they aren't things rows). Done work never appears
// because done is not actionable — this holds uniformly across every subtype,
// since subtype carries no behavior of its own.
//
// `Targets`, when non-empty, restricts the result to the completion closure of
// the named target roots — the actionable frontier needed to complete them.
// `project` is the orthogonal axis: a non-empty list confines the frontier to
// things whose scopes column contains one of the given projects (the query-time
// project boundary); empty means all-projects.
//
// Ordering: siblings are grouped by their primary_parent (lowest target_id among
// child_of edges), then by created_at, then by id. The trailing id makes the
// order total (created_at is wall-clock ms, so same-ms candidates would otherwise
// tie); it shares siblingOrderBy's created_at-then-id intent but inlines its own
// ORDER BY for the primary_parent grouping.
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
		// Edges walked are child_of and blocks only. Multiple targets yield the
		// union of their closures (UNION dedups shared members).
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

	claimFilter := " AND NOT EXISTS (SELECT 1 FROM claims_live cl WHERE cl.thing_id = tf.id)"
	if p.IncludeClaimed {
		claimFilter = ""
	}

	q := `
		WITH RECURSIVE` + blockersCTE + scopeCTE + blockedCTE + `,
		  -- Individually pickable things: the per-thing frontier value (the
		  -- things_frontier view, views/things_frontier.sql) reads 'ready', held open by no
		  -- blocker, and (unless requested) held by no live claim. The view already encodes
		  -- actionable-by-type + goals reviewed + not blocked-by-a-direct-edge +
		  -- not gated by an ancestor's blocker (ancestor_blockers) or by an
		  -- unapproved ancestor plan (unapproved_ancestors) — so a blocked or
		  -- unsettled plan's subtree is out in both global and targeted mode —
		  -- + no open committed child, direct or behind only notes,
		  -- + not reviewable, so this only
		  -- adds ready.go's own membership layer: exclude anything blocked_things
		  -- holds, and by default anything with a live claim. blocked_things is the
		  -- transitive blocks walk in global mode and the closure-local check in
		  -- targeted mode; it is a superset of the view's direct-blocker
		  -- exclusion, so ANDing it in reproduces the pre-view predicate exactly,
		  -- including the known direct-vs-transitive asymmetry (a thing blocked
		  -- only through a done node reads frontier 'ready' but is excluded here
		  -- in global mode). The claim exclusion replaces the old claimed_flag
		  -- CASE branch (migration 032): claimed no longer changes the frontier
		  -- value itself, so ready.go filters it out directly here by default.
		  ready_things(id) AS (
		    SELECT tf.id FROM things_frontier tf
		    JOIN things_live t ON t.id = tf.id
		    WHERE tf.frontier = 'ready'
		      AND tf.id NOT IN (SELECT id FROM blocked_things)
		      ` + claimFilter + projectPred + `
		  ),
		  -- ready_things IS the candidate set: every member is individually
		  -- pickable (a live task or plan, goals approved, no open blocker, no open
		  -- committed child, not a done container). This isn't a general descendant
		  -- roll-up: each child_of path stops at its first task or plan, looking
		  -- through notes only. A parent with open committed work reads
		  -- frontier 'blocked' in things_frontier, so it fails the frontier='ready'
		  -- test above and the actionable frontier (the leaves) surfaces directly. A
		  -- parent becomes pickable once those children land.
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
		       COALESCE(u.n, 0), cl.session, cl.claimed_at
		FROM things_live t
		LEFT JOIN claims_live cl ON cl.thing_id = t.id
		LEFT JOIN unblocks_count u ON u.id = t.id
		LEFT JOIN primary_parent pp ON pp.id = t.id
		WHERE t.id IN (SELECT id FROM scoped_candidates)
		ORDER BY
		  CASE WHEN pp.parent IS NULL THEN 1 ELSE 0 END,
		  pp.parent,
		  t.created_at,
		  t.id`

	var candidates []ReadyCandidate
	err := Query(conn, q, func(stmt *sqlite.Stmt) error {
		// The extra columns follow the thing columns; derive their offsets so
		// adding a thing column doesn't silently move them.
		extra := len(ColumnKeys())
		candidate := ReadyCandidate{Thing: scanThing(stmt), Unblocks: int(stmt.ColumnInt64(extra))}
		if p.IncludeClaimed && stmt.ColumnType(extra+2) != sqlite.TypeNull {
			session := stmt.ColumnText(extra + 1)
			candidate.Session = &session // even an empty session is meaningful claim data
			candidate.ClaimedAt = FormatMS(stmt.ColumnInt64(extra + 2))
		}
		candidates = append(candidates, candidate)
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
	if err := attachGoalsBulk(conn, things); err != nil {
		return nil, err
	}
	if err := attachFrontierBulk(conn, things); err != nil {
		return nil, err
	}
	for i := range candidates {
		candidates[i].Thing = things[i]
	}
	return candidates, nil
}
