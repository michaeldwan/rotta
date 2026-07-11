package db

import (
	"cmp"
	"slices"
	"strings"

	"zombiezen.com/go/sqlite"
)

// FrontierReasonType enumerates the FrontierReason.Type values, populated for a
// blocked frontier only. The strings match the `type` column the frontier_reasons
// view emits (migration 024).
type FrontierReasonType string

const (
	// FrontierReasonOpenBlocker names a `blocks` predecessor that is not terminal.
	FrontierReasonOpenBlocker FrontierReasonType = "open_blocker"
	// FrontierReasonOpenChild names a `child_of` child that is not terminal AND
	// carries an approved (or achieved) goal — committed work, not raw evidence.
	// A non-terminal child with no approved goal never contributes this reason.
	FrontierReasonOpenChild FrontierReasonType = "open_child"
	// FrontierReasonOpenAddresser names an `addresses` addresser that is not
	// terminal — the thing is already being worked.
	FrontierReasonOpenAddresser FrontierReasonType = "open_addresser"
	// FrontierReasonGoalUnapproved names a goal that is not yet approved (its
	// latest stamp is missing, declared, or rejected) or whose approval has
	// gone stale (the goal text moved past the version the stamp blessed).
	FrontierReasonGoalUnapproved FrontierReasonType = "goal_unapproved"
)

// FrontierReason explains one contributor to a derived Frontier value by
// naming the edge source responsible. ThingID is the id of that source thing
// (the open blocker, child, or addresser), never the target the reason is
// attached to. For FrontierReasonGoalUnapproved it holds the goal's own id
// instead — a goal is not a thing, but it's still the row responsible.
type FrontierReason struct {
	Type    FrontierReasonType `json:"type"`
	ThingID string             `json:"thing_id"`
}

// Frontier is the derived runtime status exposed on Thing. It mirrors
// Status when no derivation applies, so callers can rely on a single typed
// field.
type Frontier string

// Frontier enum. Mirrors Status when no derivation applies, so
// callers can rely on a single typed field.
const (
	FrontierReady      Frontier = "ready"
	FrontierActive     Frontier = "active"
	FrontierBlocked    Frontier = "blocked"
	FrontierAddressed  Frontier = "addressed"
	FrontierReviewable Frontier = "reviewable"
)

// The frontier predicate lives in one place: the things_frontier /
// frontier_reasons SQL views (migration 024). Go reads the derived value rather
// than re-deriving it — the same shape goals_current uses for goal state. The
// views own the PER-THING frontier only, a derivation over direct incoming
// edges, goals_current, and the thing's own status. ready.go layers its own
// membership logic on top (the transitive blocks walk in global mode, the
// completion closure in targeted mode); that is a different set and is NOT
// folded in here (see ready.go and migration 024).
//
// frontierReasonRank orders a blocked thing's reasons the way the view can't:
// blockers first, then children, then addressers, then unapproved goals, and by
// id within each type. The bulk join has no natural row order, so this makes the
// FrontierReasons list deterministic regardless of path.
var frontierReasonRank = map[FrontierReasonType]int{
	FrontierReasonOpenBlocker:    0,
	FrontierReasonOpenChild:      1,
	FrontierReasonOpenAddresser:  2,
	FrontierReasonGoalUnapproved: 3,
}

func sortFrontierReasons(reasons []FrontierReason) {
	slices.SortFunc(reasons, func(a, b FrontierReason) int {
		return cmp.Or(
			cmp.Compare(frontierReasonRank[a.Type], frontierReasonRank[b.Type]),
			cmp.Compare(a.ThingID, b.ThingID),
		)
	})
}

// attachFrontierBulk populates Frontier and FrontierReasons on each thing by
// reading the things_frontier and frontier_reasons views — one bulk pass over
// each. The views own the predicate; this only maps their rows onto the things.
// It derives from the DB directly, so callers need not have loaded goals or
// edges first.
func attachFrontierBulk(conn *sqlite.Conn, things []Thing) error {
	if len(things) == 0 {
		return nil
	}
	byID, placeholders, args := bulkKeys(things, 1)
	in := strings.Join(placeholders, ", ")

	// Frontier value per thing.
	if err := Query(conn,
		`SELECT id, frontier FROM things_frontier WHERE id IN (`+in+`)`,
		func(stmt *sqlite.Stmt) error {
			if t := byID[stmt.ColumnText(0)]; t != nil {
				t.Frontier = Frontier(stmt.ColumnText(1))
			}
			return nil
		}, args...); err != nil {
		return err
	}

	// Blocked reasons, one row per (thing, type, source). Collected then sorted so
	// the list is deterministic regardless of the join's row order.
	reasons := make(map[string][]FrontierReason, len(things))
	if err := Query(conn,
		`SELECT thing_id, type, source_id FROM frontier_reasons WHERE thing_id IN (`+in+`)`,
		func(stmt *sqlite.Stmt) error {
			tid := stmt.ColumnText(0)
			reasons[tid] = append(reasons[tid], FrontierReason{
				Type:    FrontierReasonType(stmt.ColumnText(1)),
				ThingID: stmt.ColumnText(2),
			})
			return nil
		}, args...); err != nil {
		return err
	}
	for id, rs := range reasons {
		sortFrontierReasons(rs)
		if t := byID[id]; t != nil {
			t.FrontierReasons = rs
		}
	}
	return nil
}

// frontierForThing reads one thing's derived frontier and reasons from the
// views. The single-thing paths (GetThing/GetThingByPrefix, mutation results,
// the pre-deletion snapshot) use it so they read the same predicate the bulk
// paths do. The thing must still be live in things_live when this runs.
func frontierForThing(conn *sqlite.Conn, id string) (Frontier, []FrontierReason, error) {
	things := []Thing{{ID: id}}
	if err := attachFrontierBulk(conn, things); err != nil {
		return "", nil, err
	}
	return things[0].Frontier, things[0].FrontierReasons, nil
}

// evidenceClosedForThing reports the things_frontier view's evidence_closed
// signal: goalless work with at least one non-canceled addresser, all done.
// resolveAddressedEvidence reads it to decide an auto-close, so the stored
// close can't diverge from the derived closure rule.
func evidenceClosedForThing(conn *sqlite.Conn, id string) (bool, error) {
	var closed bool
	err := QueryRow(conn,
		`SELECT evidence_closed FROM things_frontier WHERE id = ?`,
		func(stmt *sqlite.Stmt) error {
			closed = stmt.ColumnInt64(0) != 0
			return nil
		}, id)
	if err != nil {
		return false, err
	}
	return closed, nil
}
