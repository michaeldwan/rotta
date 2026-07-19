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
	// FrontierReasonAncestorBlocker names a non-terminal `blocks` predecessor of
	// a live `child_of` ancestor — the blocker gates the ancestor's whole
	// subtree, this thing included (migration 037). ThingID is the blocker
	// itself, the thing to go land, not the blocked ancestor.
	FrontierReasonAncestorBlocker FrontierReasonType = "ancestor_blocker"
	// FrontierReasonOpenChild names a `child_of` child that is not terminal and
	// carries a goal in any state, declared included — somebody has decided what
	// the child is and it is still in flight. A goalless open child yields
	// FrontierReasonUnplannedChild instead.
	FrontierReasonOpenChild FrontierReasonType = "open_child"
	// FrontierReasonUnplannedChild names a `child_of` child that is not terminal
	// and has no goal — nobody has decided what it is. A goalless thing reads
	// `observed` and never appears in `things ready`, so the parent's reason is
	// the only place the tool surfaces that the child is waiting on a decision.
	FrontierReasonUnplannedChild FrontierReasonType = "unplanned_child"
	// FrontierReasonGoalUnapproved names a goal that is not yet approved (its
	// latest stamp is missing, declared, or rejected) or whose approval has
	// gone stale (the goal text moved past the version the stamp blessed).
	FrontierReasonGoalUnapproved FrontierReasonType = "goal_unapproved"
)

// FrontierReason explains one contributor to a derived Frontier value by
// naming the edge source responsible. ThingID is the id of that source thing
// (the open blocker, child, or unplanned child), never the target the reason is
// attached to. For FrontierReasonGoalUnapproved it holds the goal's own id
// instead — a goal is not a thing, but it's still the row responsible.
type FrontierReason struct {
	Type    FrontierReasonType `json:"type"`
	ThingID string             `json:"thing_id"`
}

// Frontier is the derived runtime status exposed on Thing. It mirrors
// Status when no derivation applies, so callers can rely on a single typed
// field. claimed is not a member — Thing.Claimed carries that signal
// separately, riding alongside whatever frontier value a thing reads rather
// than overriding it (migration 032).
type Frontier string

// Frontier enum. Mirrors Status when no derivation applies, so
// callers can rely on a single typed field.
const (
	FrontierReady      Frontier = "ready"
	FrontierBlocked    Frontier = "blocked"
	FrontierReviewable Frontier = "reviewable"
)

// The frontier predicate lives in one place: the things_frontier /
// frontier_reasons SQL views (introduced in migration 024, current shape in
// 037). Go reads the derived value rather
// than re-deriving it — the same shape goals_current uses for goal state. The
// views own the PER-THING frontier only, a derivation over direct incoming
// edges — plus one deliberate ancestor walk, ancestor_blockers (migration 037),
// which hands a live ancestor's unfinished blocks predecessor down its child_of
// subtree — goals_current, and the thing's own status. ready.go layers its own
// membership logic on top (the transitive blocks walk in global mode, the
// completion closure in targeted mode, and excluding a live claim); that is a
// different set and is NOT folded in here (see ready.go and migration 032).
//
// frontierReasonRank orders a blocked thing's reasons the way the view can't:
// blockers first (direct before ancestor-inherited), then children (open
// before unplanned), then unapproved goals,
// and by id within each type. The bulk join has no natural row order, so this
// makes the FrontierReasons list deterministic regardless of path.
var frontierReasonRank = map[FrontierReasonType]int{
	FrontierReasonOpenBlocker:     0,
	FrontierReasonAncestorBlocker: 1,
	FrontierReasonOpenChild:       2,
	FrontierReasonUnplannedChild:  3,
	FrontierReasonGoalUnapproved:  4,
}

func sortFrontierReasons(reasons []FrontierReason) {
	slices.SortFunc(reasons, func(a, b FrontierReason) int {
		return cmp.Or(
			cmp.Compare(frontierReasonRank[a.Type], frontierReasonRank[b.Type]),
			cmp.Compare(a.ThingID, b.ThingID),
		)
	})
}

// attachFrontierBulk populates Frontier, FrontierReasons, and Claimed on each
// thing by reading the things_frontier/frontier_reasons/claims_live views —
// one bulk pass over each. The views own the predicate; this only maps their
// rows onto the things. It derives from the DB directly, so callers need not
// have loaded goals or edges first.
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

	// Claimed signal: a live claim row, read independently of the frontier
	// derivation now that claimed no longer lives inside it.
	if err := Query(conn,
		`SELECT thing_id FROM claims_live WHERE thing_id IN (`+in+`)`,
		func(stmt *sqlite.Stmt) error {
			if t := byID[stmt.ColumnText(0)]; t != nil {
				t.Claimed = true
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

// frontierForThing reads one thing's derived frontier, reasons, and claimed
// signal from the views. The single-thing paths (GetThing/GetThingByPrefix,
// mutation results, the pre-deletion snapshot) use it so they read the same
// predicate the bulk paths do. The thing must still be live in things_live
// when this runs.
func frontierForThing(conn *sqlite.Conn, id string) (Frontier, []FrontierReason, bool, error) {
	things := []Thing{{ID: id}}
	if err := attachFrontierBulk(conn, things); err != nil {
		return "", nil, false, err
	}
	return things[0].Frontier, things[0].FrontierReasons, things[0].Claimed, nil
}
