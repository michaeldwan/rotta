package db

import (
	"fmt"
	"maps"
	"slices"
	"sync"

	"zombiezen.com/go/sqlite"
)

// The two type invariants:
//
//  1. Live goals ⇒ type "plan". Declaring a goal is planning starting, so the
//     row carrying goals is the row carrying the plan type.
//  2. A live task's live child_of parent must be a plan or a task. A task is a
//     step inside a plan, verified by the plan containing it; a root task or a
//     task under an observation has nothing to verify it. Tasks may nest under
//     tasks — child_of is acyclic, so the chain roots in a plan.
//
// Everything else stays legal and goes quiet through frontier reasons. Invalid
// means a type's defining fact is ABSENT; gated means it exists but isn't
// satisfied yet.
//
// Both are validated against the FINAL state of the write transaction, not
// op by op, so a compound one-call flow lands even when an intermediate step
// would not stand on its own: `new` a task and `link` it under a plan in one
// apply is legal, and no ordering of those two ops parents the task at the
// instant it is created. Retype-plus-remove-goals and retype-plus-unlink work
// the same way.
//
// The tool never writes type on its own, so every violation is reported with
// the authored fix, never repaired silently.
//
// Stored history is never revalidated. A write registers only the rows whose
// invariant standing it could have changed — a body fix registers nothing, so
// it lands on a row that already violates an invariant instead of bricking on
// it.
//
// Registering is cheap and always safe to over-do: the checks re-read final
// state and skip rows that are gone, so a registration made inside a savepoint
// that later rolled back costs a point lookup and nothing else.
//
// Two transactions can't each pass their own check and jointly break an
// invariant — one unlinking a task's parent while the other retypes that parent
// — because WithTx opens the top level with BEGIN IMMEDIATE. SQLite takes the
// write lock there and serializes writers outright, so the second transaction
// begins only after the first commits and sees its state. Moving the top level
// to a deferred transaction would silently make both invariants racy.

// invariantChecks is the set of rows a write transaction owes a final-state
// check on, split by which invariant the write put in play. A row lands in
// goalType when the write touched its type or its goals, and in taskParent when
// it touched the row's type, status, or child_of parentage.
type invariantChecks struct {
	goalType   map[string]struct{}
	taskParent map[string]struct{}
}

// pending holds the in-flight check set for each connection inside an open
// write transaction. The connection is the transaction handle: every mutation
// runs inside WithTx on the conn it was handed, so keying here is what makes
// "the end of the transaction" the validation boundary — the same boundary for
// an apply batch, a singular CLI command, and the web status write, with no
// per-caller wiring to keep in sync. The pool is 10 wide and `things web`
// serves concurrent requests, so several entries can be live at once; each
// caller holds its conn exclusively, and pendingMu guards the map itself.
//
// A map keyed by connection is a stand-in for state on a transaction value.
// The cleaner shape is WithTx handing fn a *Tx carrying the check set, which
// would make "this write path skipped WithTx" a compile error instead of the
// runtime one pendingChecks raises. That is a refactor across the whole db
// package, against its standing convention that functions take a *sqlite.Conn
// — so the map stays, with the tradeoff named rather than hidden.
var (
	pendingMu sync.Mutex
	pending   = map[*sqlite.Conn]*invariantChecks{}
)

// beginInvariantChecks installs an empty check set for conn's outermost
// transaction. endInvariantChecks is deferred immediately after, and runs even
// on a panic, so there is never a set left over to inherit.
func beginInvariantChecks(conn *sqlite.Conn) {
	pendingMu.Lock()
	defer pendingMu.Unlock()
	pending[conn] = &invariantChecks{
		goalType:   map[string]struct{}{},
		taskParent: map[string]struct{}{},
	}
}

// endInvariantChecks removes conn's check set, whether the transaction is
// committing or rolling back.
func endInvariantChecks(conn *sqlite.Conn) {
	pendingMu.Lock()
	defer pendingMu.Unlock()
	delete(pending, conn)
}

// registerGoalTypeCheck records that this write may have changed whether
// thingID holds live goals at a type other than "plan" — it touched the row's
// type or its goals.
func registerGoalTypeCheck(conn *sqlite.Conn, thingID string) error {
	c, err := pendingChecks(conn, thingID)
	if err != nil {
		return err
	}
	c.goalType[thingID] = struct{}{}
	return nil
}

// registerTaskParentCheck records that this write may have changed whether
// thingID is a live task with a live plan-or-task parent — it touched the row's
// type, its status, or its child_of parentage.
func registerTaskParentCheck(conn *sqlite.Conn, thingID string) error {
	c, err := pendingChecks(conn, thingID)
	if err != nil {
		return err
	}
	c.taskParent[thingID] = struct{}{}
	return nil
}

// pendingChecks returns conn's in-flight check set. It errors when no
// transaction is open: every mutation opens one, so a missing set means a write
// path skipped WithTx and its checks would otherwise be dropped in silence.
func pendingChecks(conn *sqlite.Conn, thingID string) (*invariantChecks, error) {
	pendingMu.Lock()
	defer pendingMu.Unlock()
	c := pending[conn]
	if c == nil {
		return nil, &InternalError{Err: fmt.Errorf("type invariant check for %s registered outside a write transaction", thingID)}
	}
	return c, nil
}

// registerChildTaskParentChecks queues invariant 2 for the live task children
// of parentID. Retyping a row changes whether it still qualifies as a task's
// parent, so what the write put in play is the children's standing, not the
// parent's. Only live tasks can violate the invariant, so only they register.
func registerChildTaskParentChecks(conn *sqlite.Conn, parentID string) error {
	var ids []string
	if err := Query(conn,
		`SELECT c.id FROM edges_live e
		 JOIN things_live c ON c.id = e.source_id
		 WHERE e.target_id = ? AND e.type = `+sqlEnum(EdgeTypeChildOf)+`
		   AND c.type = `+sqlEnum(TypeTask)+`
		   AND c.status NOT IN (`+terminalStatusSQL+`)`,
		func(stmt *sqlite.Stmt) error {
			ids = append(ids, stmt.ColumnText(0))
			return nil
		}, parentID); err != nil {
		return fmt.Errorf("register child task parent checks: %w", err)
	}
	for _, id := range ids {
		if err := registerTaskParentCheck(conn, id); err != nil {
			return err
		}
	}
	return nil
}

// registerBoundaryChecks queues invariant 2 for the boundary descendants a
// closing or deleting parent preserves. They stay live while losing that
// parent, so they are exactly the rows a cascade could strand; the eligible
// descendants close or vanish with the parent and stop being live tasks.
func registerBoundaryChecks(conn *sqlite.Conn, ds []ClosureDescendant) error {
	for _, d := range ds {
		if err := registerTaskParentCheck(conn, d.ID); err != nil {
			return err
		}
	}
	return nil
}

// checkInvariants runs every registered check against the committed-to-be state.
// Ids are walked in sorted order so a batch reports the same violation every
// time. Invariant 1 goes first and reports the first offending row: its fix is
// one row's payload, so a second row's goals are a separate edit anyway.
// Invariant 2 collects, because one retype strands every task child at once.
func checkInvariants(conn *sqlite.Conn) error {
	pendingMu.Lock()
	c := pending[conn]
	pendingMu.Unlock()
	if c == nil {
		return nil
	}

	for _, id := range slices.Sorted(maps.Keys(c.goalType)) {
		if err := checkGoalsRequirePlan(conn, id); err != nil {
			return err
		}
	}

	var stranded []TaskRef
	for _, id := range slices.Sorted(maps.Keys(c.taskParent)) {
		ref, err := unparentedTask(conn, id)
		if err != nil {
			return err
		}
		if ref != nil {
			stranded = append(stranded, *ref)
		}
	}
	if len(stranded) > 0 {
		return &TaskParentError{Tasks: stranded}
	}
	return nil
}

// invariantRow is the final-state snapshot both checks read: the columns that
// decide whether a row is in scope for an invariant at all.
type invariantRow struct {
	Title  string
	Type   Type
	Status Status
}

// loadInvariantRow reads thingID's final state. found is false for a row the
// write deleted — it has no final state to hold, so both checks skip it.
func loadInvariantRow(conn *sqlite.Conn, thingID string) (row invariantRow, found bool, err error) {
	err = QueryRow(conn,
		"SELECT title, type, status FROM things_live WHERE id = ?",
		func(stmt *sqlite.Stmt) error {
			row = invariantRow{
				Title:  stmt.ColumnText(0),
				Type:   Type(stmt.ColumnText(1)),
				Status: Status(stmt.ColumnText(2)),
			}
			found = true
			return nil
		}, thingID)
	if err != nil {
		return invariantRow{}, false, fmt.Errorf("load invariant row: %w", err)
	}
	return row, found, nil
}

// checkGoalsRequirePlan enforces invariant 1 against thingID's final state.
func checkGoalsRequirePlan(conn *sqlite.Conn, thingID string) error {
	row, found, err := loadInvariantRow(conn, thingID)
	if err != nil {
		return err
	}
	if !found || row.Type == TypePlan {
		return nil
	}
	// liveGoalsRanked is the shared display order, so the ids the error names
	// read in the same order `things show` lists them.
	ranked, err := liveGoalsRanked(conn, thingID)
	if err != nil {
		return err
	}
	if len(ranked) == 0 {
		return nil
	}
	goalIDs := make([]string, len(ranked))
	for i, g := range ranked {
		goalIDs[i] = g.ID
	}
	return &GoalsRequirePlanError{ThingID: thingID, Type: string(row.Type), GoalIDs: goalIDs}
}

// unparentedTask enforces invariant 2 against thingID's final state, returning
// the task's reference when it is left with no live plan-or-task parent and nil
// when the row is fine (or is not a live task at all, in which case the
// invariant says nothing about it).
func unparentedTask(conn *sqlite.Conn, thingID string) (*TaskRef, error) {
	row, found, err := loadInvariantRow(conn, thingID)
	if err != nil {
		return nil, err
	}
	if !found || row.Type != TypeTask || isTerminalStatus(row.Status) {
		return nil, nil
	}
	var qualifying int
	if err = QueryRow(conn,
		`SELECT COUNT(*) FROM edges_live e
		 JOIN things_live p ON p.id = e.target_id
		 WHERE e.source_id = ? AND e.type = `+sqlEnum(EdgeTypeChildOf)+`
		   AND p.status NOT IN (`+terminalStatusSQL+`)
		   AND p.type IN (`+qualifyingParentSQL+`)`,
		func(stmt *sqlite.Stmt) error {
			qualifying = int(stmt.ColumnInt64(0))
			return nil
		}, thingID); err != nil {
		return nil, fmt.Errorf("check task parent: %w", err)
	}
	if qualifying > 0 {
		return nil, nil
	}
	return &TaskRef{ID: thingID, Title: row.Title}, nil
}
