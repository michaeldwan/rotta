package db

import (
	"cmp"
	"slices"
	"strings"
	"time"

	"zombiezen.com/go/sqlite"
)

// FrontierReasonType enumerates the FrontierReason.Type values. Every type but
// one explains a blocked frontier; FrontierReasonOpenDescendant explains a
// reviewable one. So reasons being present does NOT mean the thing is blocked —
// read Frontier for that. The strings match the `type` column the
// frontier_reasons view emits (introduced in migration 024; the views' current
// definitions are in internal/db/views/).
type FrontierReasonType string

const (
	// FrontierReasonOpenBlocker names a `blocks` predecessor that is not terminal.
	FrontierReasonOpenBlocker FrontierReasonType = "open_blocker"
	// FrontierReasonAncestorBlocker names a non-terminal `blocks` predecessor of
	// a live `child_of` ancestor — the blocker gates the ancestor's whole
	// subtree, this thing included (migration 037). ThingID is the blocker
	// itself, the thing to go land, not the blocked ancestor.
	FrontierReasonAncestorBlocker FrontierReasonType = "ancestor_blocker"
	// FrontierReasonAncestorUnapproved names a live `child_of` ancestor plan whose
	// goals are unsettled — none declared, one not yet approved, or an approval
	// gone stale (migration 040). That plan has not settled what its subtree is
	// for, so its whole subtree is gated. ThingID is the ancestor plan itself,
	// the thing to go get approved.
	//
	// One name covers all three states on purpose, where a plan's own reasons
	// split them into no_goals and goal_unapproved. From a descendant the
	// remedy is identical — go settle that plan's goals — and "unapproved"
	// reads true of zero approved goals. Settled when the goal was approved,
	// not fallen out of the implementation.
	FrontierReasonAncestorUnapproved FrontierReasonType = "ancestor_unapproved"
	// FrontierReasonOpenChild names a non-terminal task or a plan carrying a goal
	// in any state, declared included. It is either a direct child_of child or the
	// first committed row reached through an observation-only path. Observations
	// never contribute a blocking reason (landed in migration 041; now in
	// views/things_frontier.sql).
	FrontierReasonOpenChild FrontierReasonType = "open_child"
	// FrontierReasonUnplannedChild names a non-terminal goalless plan child — a
	// direct child or the first committed row reached through an observation-only
	// path that nobody has scoped yet.
	FrontierReasonUnplannedChild FrontierReasonType = "unplanned_child"
	// FrontierReasonGoalUnapproved names a goal that is not yet approved (its
	// latest stamp is missing, declared, or rejected) or whose stamp is stale
	// because the goal text or achieved plan's committed subtree changed.
	FrontierReasonGoalUnapproved FrontierReasonType = "goal_unapproved"
	// FrontierReasonNoGoals marks a plan with no live goals — the legal
	// mid-shaping state, decomposed but not yet given a target (migration 040).
	// Nothing can verify it, so it is never ready. ThingID is the plan itself:
	// unlike every other reason, the row to go act on is the blocked row.
	FrontierReasonNoGoals FrontierReasonType = "no_goals"
	// FrontierReasonOpenDescendant names an open thing under a reviewable plan —
	// an item on the review agenda, not something holding the plan open. It is
	// the only reason that appears on a frontier other than blocked, and it
	// implies nothing about blocking: nothing it names gates review.
	// It exists because a reviewable plan explained nothing, so an agent reading
	// reviewable plus achieved goals called a branch clean and missed an open
	// observation under it. ThingID is the open descendant. Every open descendant
	// gets its own row, whatever type it is and whatever it hangs from, so the
	// agenda holds exactly what the done gate would refuse the plan's close over.
	FrontierReasonOpenDescendant FrontierReasonType = "open_descendant"
)

// frontierReasonTypes is the declaration list consumers of the reason vocabulary
// read instead of re-typing the constants — frontierReasonRank below, and the
// test pinning prime/header.md's enumeration to what the derivation emits. It
// does NOT make one edit enough for a new reason type: the rank map is a second
// hand-maintained list, and TestFrontierReasonRankCoversEveryType fails on the
// length mismatch when only one of the two is updated. Order is the rank map's,
// which is also how a blocked thing's reasons sort.
var frontierReasonTypes = []FrontierReasonType{
	FrontierReasonOpenBlocker,
	FrontierReasonAncestorBlocker,
	FrontierReasonAncestorUnapproved,
	FrontierReasonOpenChild,
	FrontierReasonUnplannedChild,
	FrontierReasonGoalUnapproved,
	FrontierReasonNoGoals,
	FrontierReasonOpenDescendant,
}

// FrontierReason explains one contributor to a derived Frontier value by
// naming the row responsible. ThingID is usually another thing — the open
// blocker, the child, the gating ancestor, the waiting observation. Two reasons
// name something else:
// FrontierReasonGoalUnapproved holds the goal's own id (a goal is not a thing,
// but it's still the row responsible), and FrontierReasonNoGoals holds the
// blocked thing itself, because a missing goal has no row of its own to name.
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
// frontier_reasons SQL views (introduced in migration 024; defined in
// views/). Go reads the derived value rather than re-deriving it — the
// same shape goals_current uses for goal state. The views own the PER-THING
// frontier only, a derivation over the thing's own type, status and goals plus
// its incoming edges. The committed-child check uses a recursive subquery
// correlated to each requested thing. It looks through observation-only
// child_of prefixes and stops at the first task or plan, so an unrelated
// observation chain stays out of a targeted lookup. Two other deliberate
// ancestor walks remain: ancestor_blockers (migration 037), which hands a live
// ancestor's unfinished blocks predecessor down its child_of subtree, and
// unapproved_ancestors (migration 040, refined in 041, now in
// views/unapproved_ancestors.sql), which does the
// same for an ancestor plan whose goals aren't approved at their current
// content. Subtree-only achievement staleness doesn't revoke that approval.
// ready.go layers its own membership logic on top: the transitive blocks walk in
// global mode, the completion closure in targeted mode, and excluding a live
// claim. That's a different set and is NOT folded in here (see ready.go and
// migration 032).
//
// frontierReasonRank orders a thing's reasons the way the view can't: things
// above it first (direct blockers, then inherited blockers, then the unapproved
// ancestor), then children (open before unplanned), then its own goals
// (unapproved, then none at all), and by id within each type. open_descendant
// sorts last because it explains a reviewable thing rather than a blocked one —
// nothing else can appear beside it today, and if that ever changes the agenda
// item belongs below whatever is actually holding the thing open. The bulk join
// has no natural row order, so this makes the FrontierReasons list deterministic
// regardless of path.
var frontierReasonRank = map[FrontierReasonType]int{
	FrontierReasonOpenBlocker:        0,
	FrontierReasonAncestorBlocker:    1,
	FrontierReasonAncestorUnapproved: 2,
	FrontierReasonOpenChild:          3,
	FrontierReasonUnplannedChild:     4,
	FrontierReasonGoalUnapproved:     5,
	FrontierReasonNoGoals:            6,
	FrontierReasonOpenDescendant:     7,
}

func sortFrontierReasons(reasons []FrontierReason) {
	slices.SortFunc(reasons, func(a, b FrontierReason) int {
		return cmp.Or(
			cmp.Compare(frontierReasonRank[a.Type], frontierReasonRank[b.Type]),
			cmp.Compare(a.ThingID, b.ThingID),
		)
	})
}

// staleAfter is the period without an update after which live work reads stale.
const staleAfter = 14 * 24 * time.Hour

// attachFrontierBulk populates Frontier, FrontierReasons, Claimed, and Stale on
// each thing by reading the things_frontier/frontier_reasons/claims_live views
// and the row timestamps — one bulk pass over each. The views own the frontier
// predicate; this only maps derived fields onto the things. It derives from the
// DB directly, so callers need not have loaded goals or edges first.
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

	// Stale signal: live work untouched for more than staleAfter. Unlike a
	// claim, it has no backing table; updated_at makes it query-time-relative.
	if err := Query(conn,
		`SELECT id FROM things_live WHERE id IN (`+in+`) AND status = ? AND updated_at < ?`,
		func(stmt *sqlite.Stmt) error {
			if t := byID[stmt.ColumnText(0)]; t != nil {
				t.Stale = true
			}
			return nil
		}, append(args, StatusOpen, time.Now().Add(-staleAfter).UnixMilli())...); err != nil {
		return err
	}

	// Frontier reasons, one row per (thing, type, source) — why a thing reads
	// blocked, or which observations a reviewable plan still has waiting.
	// Collected then sorted so the list is deterministic regardless of the join's
	// row order.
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

// frontierForThing reads one thing's derived frontier, reasons, and signals.
// The single-thing paths (GetThing/GetThingByPrefix, mutation results, the
// pre-deletion snapshot) use it so they read the same predicate the bulk paths
// do. The thing must still be live in things_live when this runs.
func frontierForThing(conn *sqlite.Conn, id string) (Frontier, []FrontierReason, bool, bool, error) {
	things := []Thing{{ID: id}}
	if err := attachFrontierBulk(conn, things); err != nil {
		return "", nil, false, false, err
	}
	return things[0].Frontier, things[0].FrontierReasons, things[0].Claimed, things[0].Stale, nil
}
