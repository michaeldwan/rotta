package db

import (
	"sort"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"zombiezen.com/go/sqlite"
)

// mkReady creates a thing with an approved goal — the canonical "ready"
// shape: a reviewed declaration and no unfinished blockers.
// Also serves as a generic non-terminal blocker.
func mkReady(t *testing.T, conn *sqlite.Conn, title string) Thing {
	t.Helper()
	th, err := CreateThing(conn, CreateParams{Title: title, Body: NewProseLiteral("x"), Goals: []GoalDeclaration{{Outcome: "o", Verification: "c"}}})
	require.NoError(t, err)
	return stampFirstGoalApproved(t, conn, th)
}

func TestFrontier_ApprovedGoalIsReady(t *testing.T) {
	_, conn := connForTest(t)

	thing := mkReady(t, conn, "committed task")
	got, err := GetThing(conn, thing.ID)
	require.NoError(t, err)
	assert.Equal(t, FrontierReady, got.Frontier)
}

func TestFrontier_OpenMirrors(t *testing.T) {
	// open is the pure-lifecycle status: a captured thing with no outcome. It
	// mirrors through (not actionable), regardless of body content — emptiness
	// no longer drives a derived state.
	_, conn := connForTest(t)

	noBody, err := CreateThing(conn, CreateParams{Title: "no body"})
	require.NoError(t, err)
	withBody, err := CreateThing(conn, CreateParams{Title: "with body", Body: NewProseLiteral("real body")})
	require.NoError(t, err)

	for _, id := range []string{noBody.ID, withBody.ID} {
		got, err := GetThing(conn, id)
		require.NoError(t, err)
		assert.Equal(t, Frontier("open"), got.Frontier)
	}
}

func TestFrontier_BlockedByOpenBlocker(t *testing.T) {
	_, conn := connForTest(t)

	blocker := mkReady(t, conn, "blocker")
	blocked := mkReady(t, conn, "blocked")

	_, err := CreateEdge(conn, blocker.ID, blocked.ID, CreateEdgeParams{Type: "blocks"})
	require.NoError(t, err)

	got, err := GetThing(conn, blocked.ID)
	require.NoError(t, err)
	assert.Equal(t, FrontierBlocked, got.Frontier)
}

func TestFrontier_NotBlockedByDoneBlocker(t *testing.T) {
	_, conn := connForTest(t)

	blocker := mkReady(t, conn, "blocker")
	blocked := mkReady(t, conn, "blocked")

	_, err := CreateEdge(conn, blocker.ID, blocked.ID, CreateEdgeParams{Type: "blocks"})
	require.NoError(t, err)

	blocker = stampFirstGoalAchieved(t, conn, blocker)
	doneStatus := Status("done")
	_, _, err = UpdateThing(conn, blocker.ID, UpdateParams{Status: &doneStatus, Message: "shipped"})
	require.NoError(t, err)

	got, err := GetThing(conn, blocked.ID)
	require.NoError(t, err)
	assert.Equal(t, FrontierReady, got.Frontier)
	assert.Empty(t, got.FrontierReasons, "a done blocker is terminal, so it names no reason")
}

// A tangential `relates_to` edge must not suppress readiness. (blocks and
// child_of do gate; see their own tests.) This matters more since migration
// 036: every former `addresses` edge is now a relates_to, so a thing carrying
// one must still read ready.
func TestFrontier_RelatesToDoesNotBlock(t *testing.T) {
	_, conn := connForTest(t)

	motivation := mkReady(t, conn, "motivation")
	other := mkReady(t, conn, "other")
	_, err := CreateEdge(conn, other.ID, motivation.ID, CreateEdgeParams{Type: "relates_to"})
	require.NoError(t, err)

	got, err := GetThing(conn, motivation.ID)
	require.NoError(t, err)
	assert.Equal(t, FrontierReady, got.Frontier)
}

func TestFrontier_MirrorsTerminalStatus(t *testing.T) {
	_, conn := connForTest(t)

	thing, err := CreateThing(conn, CreateParams{Title: "done thing", Body: NewProseLiteral("x"), Status: "done", Message: "shipped"})
	require.NoError(t, err)

	got, err := GetThing(conn, thing.ID)
	require.NoError(t, err)
	assert.Equal(t, Frontier("done"), got.Frontier)
}

func TestFrontier_StaleSignal(t *testing.T) {
	_, conn := connForTest(t)

	stale := mkReady(t, conn, "stale")
	fresh, err := CreateThing(conn, CreateParams{Title: "fresh"})
	require.NoError(t, err)
	terminal, err := CreateThing(conn, CreateParams{Title: "terminal", Status: StatusDone, Message: "shipped"})
	require.NoError(t, err)

	now := time.Now()
	require.NoError(t, Exec(conn, "UPDATE things SET updated_at = ? WHERE id = ?", now.Add(-staleAfter-time.Second).UnixMilli(), stale.ID))
	require.NoError(t, Exec(conn, "UPDATE things SET updated_at = ? WHERE id = ?", now.Add(-staleAfter+time.Second).UnixMilli(), fresh.ID))
	require.NoError(t, Exec(conn, "UPDATE things SET updated_at = ? WHERE id = ?", now.Add(-staleAfter-time.Second).UnixMilli(), terminal.ID))

	gotStale, err := GetThing(conn, stale.ID)
	require.NoError(t, err)
	assert.True(t, gotStale.Stale)
	assert.Equal(t, FrontierReady, gotStale.Frontier, "stale does not change the frontier")

	gotFresh, err := GetThing(conn, fresh.ID)
	require.NoError(t, err)
	assert.False(t, gotFresh.Stale)

	gotTerminal, err := GetThing(conn, terminal.ID)
	require.NoError(t, err)
	assert.False(t, gotTerminal.Stale)

	things, err := ListThings(conn, ListParams{Status: []Status{StatusOpen, StatusDone}})
	require.NoError(t, err)
	staleIDs := []string{}
	for _, thing := range things {
		if thing.Stale {
			staleIDs = append(staleIDs, thing.ID)
		}
	}
	assert.Equal(t, []string{stale.ID}, staleIDs, "list surfaces only live stale things")

	onlyStale, err := ListThings(conn, ListParams{Stale: true})
	require.NoError(t, err)
	require.Len(t, onlyStale, 1)
	assert.Equal(t, stale.ID, onlyStale[0].ID, "the stale filter keeps only neglected work")
	assert.Contains(t, readyIDs(t, conn), stale.ID, "stale does not suppress readiness")

	unconstrained, err := ListThings(conn, ListParams{Status: []Status{StatusOpen, StatusDone}, Stale: false})
	require.NoError(t, err)
	unconstrainedIDs := make([]string, len(unconstrained))
	for i, thing := range unconstrained {
		unconstrainedIDs[i] = thing.ID
	}
	assert.ElementsMatch(t, []string{stale.ID, fresh.ID, terminal.ID}, unconstrainedIDs,
		"explicit stale:false constrains nothing, unlike stale:true")
}

func TestFrontier_ListPopulates(t *testing.T) {
	_, conn := connForTest(t)

	blocker := mkReady(t, conn, "blocker")
	blocked := mkReady(t, conn, "blocked")
	_, err := CreateEdge(conn, blocker.ID, blocked.ID, CreateEdgeParams{Type: "blocks"})
	require.NoError(t, err)

	openThing, err := CreateThing(conn, CreateParams{Title: "no outcome"})
	require.NoError(t, err)

	things, err := ListThings(conn, ListParams{})
	require.NoError(t, err)

	byID := map[string]Frontier{}
	for _, th := range things {
		byID[th.ID] = th.Frontier
	}
	assert.Equal(t, FrontierReady, byID[blocker.ID])
	assert.Equal(t, FrontierBlocked, byID[blocked.ID])
	assert.Equal(t, Frontier("open"), byID[openThing.ID])
}

// mkEvidence creates a goalless observation. It never derives an actionable
// value — since migration 040 that is its TYPE, not its goallessness — so it
// mirrors its status until somebody plans it or closes it by hand.
func mkEvidence(t *testing.T, conn *sqlite.Conn, title string) Thing {
	t.Helper()
	th, err := CreateThing(conn, CreateParams{Title: title, Body: NewProseLiteral("x")})
	require.NoError(t, err)
	return th
}

// mkDeclared creates a thing with a goal nobody has stamped yet — decided, but
// not yet approved.
func mkDeclared(t *testing.T, conn *sqlite.Conn, title string) Thing {
	t.Helper()
	th, err := CreateThing(conn, CreateParams{Title: title, Body: NewProseLiteral("x"), Goals: []GoalDeclaration{{Outcome: "o", Verification: "c"}}})
	require.NoError(t, err)
	return th
}

func TestFrontier_OpenChildBlocksParent(t *testing.T) {
	_, conn := connForTest(t)

	parent := mkReady(t, conn, "parent")
	child := mkReady(t, conn, "child")
	_, err := CreateEdge(conn, child.ID, parent.ID, CreateEdgeParams{Type: "child_of"})
	require.NoError(t, err)

	got, err := GetThing(conn, parent.ID)
	require.NoError(t, err)
	assert.Equal(t, FrontierBlocked, got.Frontier, "parent with an open child is not pickable")
}

// A task carries no goals by invariant, but it is committed work. A plan whose
// only open child is a task is blocked on open_child.
func TestFrontier_OpenTaskIsOpenChild(t *testing.T) {
	_, conn := connForTest(t)

	parent := mkReady(t, conn, "parent")
	child := mkTask(t, conn, "committed step", parent.ID)

	got, err := GetThing(conn, parent.ID)
	require.NoError(t, err)
	assert.Equal(t, FrontierBlocked, got.Frontier)
	assert.Equal(t, []FrontierReason{{Type: FrontierReasonOpenChild, ThingID: child.ID}}, got.FrontierReasons)
}

// A plan whose only open child is a goalless plan is blocked on
// unplanned_child: the nested plan has not been scoped yet.
func TestFrontier_GoallessPlanIsUnplannedChild(t *testing.T) {
	_, conn := connForTest(t)

	parent := mkReady(t, conn, "parent")
	child := mkGoalless(t, conn, "unscoped child")
	link(t, conn, child.ID, parent.ID, EdgeTypeChildOf)

	got, err := GetThing(conn, parent.ID)
	require.NoError(t, err)
	assert.Equal(t, FrontierBlocked, got.Frontier)
	assert.Equal(t, []FrontierReason{{Type: FrontierReasonUnplannedChild, ThingID: child.ID}}, got.FrontierReasons)
}

// A terminal observation contributes no blocking reason either. Cover both
// terminal dispositions so the child filter can't accidentally become a
// status-specific exception.
func TestFrontier_TerminalObservationDoesNotBlock(t *testing.T) {
	for _, status := range []Status{"done", "canceled"} {
		t.Run(string(status), func(t *testing.T) {
			_, conn := connForTest(t)

			parent := mkReady(t, conn, "parent")
			child, err := CreateThing(conn, CreateParams{
				Title: "filed, then closed", Body: NewProseLiteral("x"),
				Status: status, Message: "closed",
			})
			require.NoError(t, err)
			require.Empty(t, child.Goals, "precondition: the child is goalless")
			_, err = CreateEdge(conn, child.ID, parent.ID, CreateEdgeParams{Type: "child_of"})
			require.NoError(t, err)

			got, err := GetThing(conn, parent.ID)
			require.NoError(t, err)
			assert.Equal(t, FrontierReady, got.Frontier, "a terminal goalless child releases its parent")
			assert.Empty(t, got.FrontierReasons, "a terminal goalless child names no reason")
		})
	}
}

// An open child whose goal is already approved or achieved is still open_child —
// the child arm keys on goal existence, not goal state. Pairs with the declared
// case below to cover the state axis end to end.
func TestFrontier_ApprovedAndAchievedGoalChildrenAreOpenChild(t *testing.T) {
	for _, tc := range []struct {
		name  string
		child func(*testing.T, *sqlite.Conn, string) Thing
	}{
		{"approved goal", mkReady},
		{"achieved goal", func(t *testing.T, conn *sqlite.Conn, title string) Thing {
			return stampFirstGoalAchieved(t, conn, mkReady(t, conn, title))
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, conn := connForTest(t)

			parent := mkReady(t, conn, "parent")
			child := tc.child(t, conn, "open child")
			_, err := CreateEdge(conn, child.ID, parent.ID, CreateEdgeParams{Type: "child_of"})
			require.NoError(t, err)

			got, err := GetThing(conn, parent.ID)
			require.NoError(t, err)
			assert.Equal(t, FrontierBlocked, got.Frontier)
			assert.Equal(t, []FrontierReason{{Type: FrontierReasonOpenChild, ThingID: child.ID}}, got.FrontierReasons,
				"a goal in any state makes the child open_child, never unplanned_child")
		})
	}
}

// A declared-goal child folds into open_child, not unplanned_child: somebody has
// already decided what it is. It is awaiting approval and says so itself, with
// its own goal_unapproved reason.
func TestFrontier_DeclaredGoalChildIsOpenChildNotUnplanned(t *testing.T) {
	_, conn := connForTest(t)

	parent := mkReady(t, conn, "parent")
	child := mkDeclared(t, conn, "decided, not yet approved")
	_, err := CreateEdge(conn, child.ID, parent.ID, CreateEdgeParams{Type: "child_of"})
	require.NoError(t, err)

	got, err := GetThing(conn, parent.ID)
	require.NoError(t, err)
	assert.Equal(t, FrontierBlocked, got.Frontier)
	assert.Equal(t, []FrontierReason{{Type: FrontierReasonOpenChild, ThingID: child.ID}}, got.FrontierReasons)
}

// The two child reasons partition open children by type and goals, so a parent
// with one of each reports both.
func TestFrontier_ReportsBothChildReasons(t *testing.T) {
	_, conn := connForTest(t)

	parent := mkReady(t, conn, "parent")
	planned := mkReady(t, conn, "real work in flight")
	unplanned := mkGoalless(t, conn, "unscoped plan")
	_, err := CreateEdge(conn, planned.ID, parent.ID, CreateEdgeParams{Type: "child_of"})
	require.NoError(t, err)
	_, err = CreateEdge(conn, unplanned.ID, parent.ID, CreateEdgeParams{Type: "child_of"})
	require.NoError(t, err)

	got, err := GetThing(conn, parent.ID)
	require.NoError(t, err)
	assert.Equal(t, FrontierBlocked, got.Frontier)
	assert.Equal(t, []FrontierReason{
		{Type: FrontierReasonOpenChild, ThingID: planned.ID},
		{Type: FrontierReasonUnplannedChild, ThingID: unplanned.ID},
	}, got.FrontierReasons)
}

// blocked_flag stays inside the actionable branch: an observation parent with
// open children still mirrors its status. An observation derives nothing, and
// it can't be landed on a goal anyway, so there is nothing for a block to
// protect.
func TestFrontier_GoallessParentWithOpenChildrenStaysOpen(t *testing.T) {
	_, conn := connForTest(t)

	parent := mkEvidence(t, conn, "goalless parent")
	// One child of each kind: the actionable branch keys on the PARENT's own
	// type, so neither shape of child can drag an observation onto it.
	goalless := mkEvidence(t, conn, "goalless child")
	planned := mkReady(t, conn, "child with a goal")
	_, err := CreateEdge(conn, goalless.ID, parent.ID, CreateEdgeParams{Type: "child_of"})
	require.NoError(t, err)
	_, err = CreateEdge(conn, planned.ID, parent.ID, CreateEdgeParams{Type: "child_of"})
	require.NoError(t, err)

	got, err := GetThing(conn, parent.ID)
	require.NoError(t, err)
	assert.Equal(t, Frontier("open"), got.Frontier, "goallessness derives nothing — not even blocked")
	assert.Empty(t, got.FrontierReasons, "reasons explain a blocked value only")
}

// The committed-child walk stops at the first task or plan on each path. A
// terminal direct plan therefore releases its parent even when that plan later
// gains open committed decomposition. AnalyzeChildClosure still walks through
// the terminal row and sees the grandchild, preserving the stricter done gate.
func TestFrontier_GrandchildDoesNotBlockThroughCommittedChild(t *testing.T) {
	_, conn := connForTest(t)

	grandparent := mkReady(t, conn, "grandparent")
	child := mkReady(t, conn, "child")
	_, err := CreateEdge(conn, child.ID, grandparent.ID, CreateEdgeParams{Type: "child_of"})
	require.NoError(t, err)

	// Land the child first — its own done gate would reject it with the
	// grandchild already hanging off it — then hang the open grandchild
	// underneath, leaving only it open under the grandparent.
	child = stampFirstGoalAchieved(t, conn, child)
	done := Status("done")
	_, _, err = UpdateThing(conn, child.ID, UpdateParams{Status: &done, Message: "shipped"})
	require.NoError(t, err)

	grandchild := mkReady(t, conn, "grandchild")
	_, err = CreateEdge(conn, grandchild.ID, child.ID, CreateEdgeParams{Type: "child_of"})
	require.NoError(t, err)

	got, err := GetThing(conn, grandparent.ID)
	require.NoError(t, err)
	assert.Equal(t, FrontierReady, got.Frontier, "the terminal committed child stops the walk")
	assert.Empty(t, got.FrontierReasons)
}

func TestFrontier_ClosedChildUnblocksParent(t *testing.T) {
	_, conn := connForTest(t)

	parent := mkReady(t, conn, "parent")
	child := mkReady(t, conn, "child")
	_, err := CreateEdge(conn, child.ID, parent.ID, CreateEdgeParams{Type: "child_of"})
	require.NoError(t, err)

	child = stampFirstGoalAchieved(t, conn, child)
	done := Status("done")
	_, _, err = UpdateThing(conn, child.ID, UpdateParams{Status: &done, Message: "shipped"})
	require.NoError(t, err)

	got, err := GetThing(conn, parent.ID)
	require.NoError(t, err)
	assert.Equal(t, FrontierReady, got.Frontier, "parent becomes pickable once its child lands")
	assert.Empty(t, got.FrontierReasons, "a done child names no reason")
}

// TestFrontier_ReviewableRollsUpChildOf covers the reviewable rollup: own
// goals achieved, with every direct task/plan child terminal. A
// committed child with an approved goal still open blocks the parent outright.
func TestFrontier_ReviewableRollsUpChildOf(t *testing.T) {
	_, conn := connForTest(t)

	parent := mkReady(t, conn, "parent")
	c1 := mkReady(t, conn, "c1")
	c2 := mkReady(t, conn, "c2")
	for _, c := range []Thing{c1, c2} {
		_, err := CreateEdge(conn, c.ID, parent.ID, CreateEdgeParams{Type: "child_of"})
		require.NoError(t, err)
	}

	// One committed child still open → the parent is blocked outright.
	c1 = stampFirstGoalAchieved(t, conn, c1)
	done := Status("done")
	_, _, err := UpdateThing(conn, c1.ID, UpdateParams{Status: &done, Message: "shipped"})
	require.NoError(t, err)
	got, err := GetThing(conn, parent.ID)
	require.NoError(t, err)
	assert.Equal(t, FrontierBlocked, got.Frontier, "one committed child still open blocks the parent")

	// All children terminal (one done, one canceled), but the parent's own goal
	// is only approved, not achieved yet → ready, not reviewable.
	canceled := Status("canceled")
	_, _, err = UpdateThing(conn, c2.ID, UpdateParams{Status: &canceled, Message: "dropped"})
	require.NoError(t, err)
	got, err = GetThing(conn, parent.ID)
	require.NoError(t, err)
	assert.Equal(t, FrontierReady, got.Frontier, "children terminal but own goal not yet achieved -> ready")

	// The parent's own goal stamped achieved → reviewable.
	parent = stampFirstGoalAchieved(t, conn, parent)
	got, err = GetThing(conn, parent.ID)
	require.NoError(t, err)
	assert.Equal(t, FrontierReviewable, got.Frontier, "own goal achieved & fresh, children terminal -> reviewable")
}

// An observation is a note, not committed work. It doesn't hold a plan out of
// reviewable, but the unchanged completion gate still refuses to close the plan
// while any child_of descendant is open. It names the observation as review
// agenda (open_descendant), never as a blocking reason.
func TestFrontier_OpenDescendantDoesNotSuppressReviewable(t *testing.T) {
	_, conn := connForTest(t)

	parent := stampFirstGoalAchieved(t, conn, mkReady(t, conn, "parent"))
	observation := mkEvidence(t, conn, "raw evidence")
	_, err := CreateEdge(conn, observation.ID, parent.ID, CreateEdgeParams{Type: "child_of"})
	require.NoError(t, err)

	got, err := GetThing(conn, parent.ID)
	require.NoError(t, err)
	assert.Equal(t, FrontierReviewable, got.Frontier, "an open observation doesn't block reviewable")
	assert.Equal(t, []FrontierReason{{Type: FrontierReasonOpenDescendant, ThingID: observation.ID}},
		got.FrontierReasons, "the observation is named as agenda, and the plan stays reviewable")

	_, _, err = UpdateThing(conn, parent.ID, UpdateParams{Status: doneP(), Message: "shipped"})
	var openDescendants *OpenDescendantsError
	require.ErrorAs(t, err, &openDescendants, "done still accounts for observations")
	require.Len(t, openDescendants.Open, 1)
	assert.Equal(t, observation.ID, openDescendants.Open[0].ID)
	assert.Equal(t, StatusOpen, statusOf(t, conn, parent.ID), "the refused close mutates nothing")

	// If committed work later blocks the plan, the observation must not leak
	// back into the reason set. The task also stales the achievement that predates
	// it.
	task := mkTask(t, conn, "committed step", parent.ID)
	got, err = GetThing(conn, parent.ID)
	require.NoError(t, err)
	assert.Equal(t, FrontierBlocked, got.Frontier)
	assert.Equal(t, []FrontierReason{
		{Type: FrontierReasonOpenChild, ThingID: task.ID},
		{Type: FrontierReasonGoalUnapproved, ThingID: parent.Goals[0].ID},
	}, got.FrontierReasons)
	assert.NotContains(t, got.FrontierReasons,
		FrontierReason{Type: FrontierReasonUnplannedChild, ThingID: observation.ID})
	assert.NotContains(t, got.FrontierReasons,
		FrontierReason{Type: FrontierReasonOpenDescendant, ThingID: observation.ID},
		"open_descendant is the reviewable agenda; a blocked plan names its blockers instead")
}

// The open_descendant reason tracks what review still has to look at. It names
// nested observations on their own rows, it clears as each one is dispositioned,
// and it walks THROUGH a terminal observation — an observation filed under an
// already-closed one is still waiting, and reading only the branch roots would
// miss it.
func TestFrontier_OpenDescendantReasonTracksTheAgenda(t *testing.T) {
	_, conn := connForTest(t)

	plan := stampFirstGoalAchieved(t, conn, mkReady(t, conn, "plan"))
	outer := mkEvidence(t, conn, "outer observation")
	_, err := CreateEdge(conn, outer.ID, plan.ID, CreateEdgeParams{Type: "child_of"})
	require.NoError(t, err)
	inner := mkEvidence(t, conn, "nested observation")
	_, err = CreateEdge(conn, inner.ID, outer.ID, CreateEdgeParams{Type: "child_of"})
	require.NoError(t, err)

	frontier, reasons := frontierOf(t, conn, plan.ID)
	assert.Equal(t, FrontierReviewable, frontier, "observations at any depth leave the plan reviewable")
	// Two reasons of one type: sortFrontierReasons ties-break on id, so sort the
	// expected ids rather than matching as a set — that pins the tie-break the
	// way TestFrontier_BlockedReasonsCollectAll pins it for two open blockers.
	wantIDs := []string{outer.ID, inner.ID}
	sort.Strings(wantIDs)
	assert.Equal(t, []FrontierReason{
		{Type: FrontierReasonOpenDescendant, ThingID: wantIDs[0]},
		{Type: FrontierReasonOpenDescendant, ThingID: wantIDs[1]},
	}, reasons, "a nested observation is its own agenda item, not folded into its parent's")

	// Disposition the nested one (canceled — "nothing was actually wrong"), then
	// the outer one (done). Each drops off the agenda as it closes.
	canceled := Status("canceled")
	_, _, err = UpdateThing(conn, inner.ID, UpdateParams{Status: &canceled, Message: "nothing was wrong"})
	require.NoError(t, err)
	frontier, reasons = frontierOf(t, conn, plan.ID)
	assert.Equal(t, FrontierReviewable, frontier)
	assert.Equal(t, []FrontierReason{{Type: FrontierReasonOpenDescendant, ThingID: outer.ID}}, reasons)

	_, _, err = UpdateThing(conn, outer.ID, UpdateParams{Status: doneP(), Message: "fixed on the spot"})
	require.NoError(t, err)
	frontier, reasons = frontierOf(t, conn, plan.ID)
	assert.Equal(t, FrontierReviewable, frontier)
	assert.Empty(t, reasons, "every observation dispositioned: nothing waiting")

	// A new observation filed under the closed one is still under this plan and
	// still waiting. The walk bridges the terminal observation to reach it.
	late := mkEvidence(t, conn, "filed after the outer one closed")
	_, err = CreateEdge(conn, late.ID, outer.ID, CreateEdgeParams{Type: "child_of"})
	require.NoError(t, err)
	frontier, reasons = frontierOf(t, conn, plan.ID)
	assert.Equal(t, FrontierReviewable, frontier)
	assert.Equal(t, []FrontierReason{{Type: FrontierReasonOpenDescendant, ThingID: late.ID}}, reasons,
		"a closed observation must not hide an open one under it")
}

// An observation under a reviewable plan belongs on the review agenda no matter
// what it hangs from. The `done` gate walks every live child_of descendant with
// no type test (AnalyzeChildClosure), so it counts one filed under a task that
// has already closed, and one further down under work still open beneath that
// closed task. The agenda walks the same descent, so for OPEN OBSERVATIONS the
// two sets are equal: what the reviewer is shown is what the close is refused
// over.
//
// Open COMMITTED work has no such parity, and the last block records what the
// reviewer actually gets: `things_frontier`'s open_child walk stops at the first
// committed row on a path, so the plan can disposition its entire agenda, still
// read reviewable with no reasons, and still be refused the close — over the
// open sub-plan and open task below the closed child. That is a separate,
// pre-existing gap, tracked on its own; asserting it here keeps this test from
// claiming a parity that does not exist.
func TestFrontier_ReviewAgendaMatchesTheDoneGate(t *testing.T) {
	_, conn := connForTest(t)

	plan := mkReady(t, conn, "plan")
	task := mkTask(t, conn, "committed step", plan.ID)
	_, _, err := UpdateThing(conn, task.ID, UpdateParams{Status: doneP(), Message: "shipped"})
	require.NoError(t, err)
	// Achieved after the task closed, so the achievement covers the subtree as
	// it now stands and the plan reads reviewable rather than subtree-stale.
	plan = stampFirstGoalAchieved(t, conn, plan)

	nested := mkEvidence(t, conn, "noticed while closing the task")
	_, err = CreateEdge(conn, nested.ID, task.ID, CreateEdgeParams{Type: "child_of"})
	require.NoError(t, err)

	// The agenda, in the order sortFrontierReasons puts it: one type, so ties
	// break on id.
	agenda := func(ids ...string) []FrontierReason {
		sort.Strings(ids)
		want := make([]FrontierReason, len(ids))
		for i, id := range ids {
			want[i] = FrontierReason{Type: FrontierReasonOpenDescendant, ThingID: id}
		}
		return want
	}

	frontier, reasons := frontierOf(t, conn, plan.ID)
	assert.Equal(t, FrontierReviewable, frontier, "an observation under a closed task doesn't block the plan")
	assert.Equal(t, agenda(nested.ID), reasons,
		"a terminal committed child must not hide the observation under it from the agenda")

	// The same row the agenda names is the row the close is refused over.
	_, _, err = UpdateThing(conn, plan.ID, UpdateParams{Status: doneP(), Message: "land it"})
	var openDescendants *OpenDescendantsError
	require.ErrorAs(t, err, &openDescendants, "the done gate counts the observation")
	require.Len(t, openDescendants.Open, 1)
	assert.Equal(t, nested.ID, openDescendants.Open[0].ID)

	// Mixed: one observation directly under the plan, one under the closed task.
	// Naming only the direct one is the worse failure — the reviewer dispositions
	// what the agenda listed and is still refused.
	direct := mkEvidence(t, conn, "noticed at review")
	_, err = CreateEdge(conn, direct.ID, plan.ID, CreateEdgeParams{Type: "child_of"})
	require.NoError(t, err)
	frontier, reasons = frontierOf(t, conn, plan.ID)
	assert.Equal(t, FrontierReviewable, frontier)
	assert.Equal(t, agenda(nested.ID, direct.ID), reasons,
		"both observations are on the agenda, not just the direct one")

	// One chain crossing both kinds of terminal row: an observation under the
	// still-open `nested`, which is itself under the closed task.
	deep := mkEvidence(t, conn, "noticed while reading the first note")
	_, err = CreateEdge(conn, deep.ID, nested.ID, CreateEdgeParams{Type: "child_of"})
	require.NoError(t, err)
	frontier, reasons = frontierOf(t, conn, plan.ID)
	assert.Equal(t, FrontierReviewable, frontier)
	assert.Equal(t, agenda(nested.ID, direct.ID, deep.ID), reasons,
		"an observation under an observation under a closed task is on the agenda too")

	// Terminal, not done-only: a canceled child hides an observation the same way
	// a done one does.
	dropped := mkTask(t, conn, "abandoned step", plan.ID)
	canceled := Status("canceled")
	_, _, err = UpdateThing(conn, dropped.ID, UpdateParams{Status: &canceled, Message: "not pursuing"})
	require.NoError(t, err)
	underCanceled := mkEvidence(t, conn, "noticed while dropping the step")
	_, err = CreateEdge(conn, underCanceled.ID, dropped.ID, CreateEdgeParams{Type: "child_of"})
	require.NoError(t, err)
	// The new task moved the committed subtree, so re-achieve to get the plan
	// back to reviewable — the only value this branch fires on.
	plan = stampFirstGoalAchieved(t, conn, plan)
	frontier, reasons = frontierOf(t, conn, plan.ID)
	require.Equal(t, FrontierReviewable, frontier)
	assert.Equal(t, agenda(nested.ID, direct.ID, deep.ID, underCanceled.ID), reasons,
		"a canceled child hides nothing from the agenda either")

	// Two hops past the closed task, through work that is still open. The
	// intermediate row is neither an observation nor terminal, so any walk that
	// tests the rows it crosses stops here and never reaches the observation —
	// while the done gate, which tests nothing, counts it.
	sub, err := CreateThing(conn, CreateParams{Title: "sub-plan under the closed task",
		Body: NewProseLiteral("x"), Goals: []GoalDeclaration{{Outcome: "o", Verification: "c"}}})
	require.NoError(t, err)
	_, err = CreateEdge(conn, sub.ID, task.ID, CreateEdgeParams{Type: "child_of"})
	require.NoError(t, err)
	underSub := mkEvidence(t, conn, "noticed while scoping the sub-plan")
	_, err = CreateEdge(conn, underSub.ID, sub.ID, CreateEdgeParams{Type: "child_of"})
	require.NoError(t, err)

	// The same shape with an open task in the middle. A task needs one live
	// plan-or-task parent (internal/db/type_invariants.go's unparentedTask) and
	// only one, so a task owned by a plan elsewhere may also hang under the
	// closed task here.
	elsewhere := mkReady(t, conn, "a plan somewhere else")
	live := mkTask(t, conn, "open task under the closed task", elsewhere.ID)
	_, err = CreateEdge(conn, live.ID, task.ID, CreateEdgeParams{Type: "child_of"})
	require.NoError(t, err)
	underLive := mkEvidence(t, conn, "noticed while working the open task")
	_, err = CreateEdge(conn, underLive.ID, live.ID, CreateEdgeParams{Type: "child_of"})
	require.NoError(t, err)

	plan = stampFirstGoalAchieved(t, conn, plan)
	frontier, reasons = frontierOf(t, conn, plan.ID)
	require.Equal(t, FrontierReviewable, frontier)
	assert.Equal(t, agenda(nested.ID, direct.ID, deep.ID, underCanceled.ID, sub.ID, underSub.ID, live.ID, underLive.ID), reasons,
		"every open descendant is on the agenda at any depth, committed work included")

	// The claim the branch exists to make, stated as the equality it is: what the
	// reviewer is shown and what the close is refused over are the same set. Any
	// narrowing of the walk — a bridge predicate, a type filter — breaks this.
	_, _, err = UpdateThing(conn, plan.ID, UpdateParams{Status: doneP(), Message: "land it"})
	require.ErrorAs(t, err, &openDescendants)
	assert.ElementsMatch(t, idsOf(openDescendants.Open), agendaIDs(reasons),
		"the agenda names exactly what the done gate refuses over")

	// And so working the agenda is sufficient: disposition everything it lists
	// and the close goes through. Before this branch the reviewer could clear
	// every named row and still be refused by one nothing had shown them.
	for _, id := range []string{deep.ID, nested.ID, direct.ID, underCanceled.ID, underSub.ID, underLive.ID, live.ID} {
		_, _, err = UpdateThing(conn, id, UpdateParams{Status: doneP(), Message: "handled at review"})
		require.NoError(t, err)
	}
	// The sub-plan's own goal was never achieved, so done is refused on it and
	// canceled is the disposition available — which is the point: the reviewer
	// can act on every row the agenda names.
	_, _, err = UpdateThing(conn, sub.ID, UpdateParams{Status: canceledP(), Message: "not pursuing it"})
	require.NoError(t, err)
	plan = stampFirstGoalAchieved(t, conn, plan)
	frontier, reasons = frontierOf(t, conn, plan.ID)
	require.Equal(t, FrontierReviewable, frontier)
	assert.Empty(t, reasons, "the agenda clears as each item is dispositioned")

	_, _, err = UpdateThing(conn, plan.ID, UpdateParams{Status: doneP(), Message: "land it"})
	assert.NoError(t, err, "an empty agenda means the close goes through")
}

// agendaIDs pulls the named rows out of a reason set, for asserting the agenda
// and the done gate act on the same rows.
func agendaIDs(reasons []FrontierReason) []string {
	ids := make([]string, len(reasons))
	for i, r := range reasons {
		ids[i] = r.ThingID
	}
	return ids
}

// idsOf pulls the ids out of a closure's descendant refs, for asserting which
// rows a gate acted on without matching titles and statuses too.
func idsOf(refs []ClosureRef) []string {
	ids := make([]string, len(refs))
	for i, r := range refs {
		ids[i] = r.ID
	}
	return ids
}

// Two reviewable plans, each with its own observation. The branch's walk is
// correlated to the row being derived, and only a bulk read with more than one
// reviewable plan in the IN-list can show that holding: a decorrelated walk
// would hand both plans both observations, which a single-thing read can't
// distinguish.
func TestFrontier_ReviewAgendaStaysPerPlanInBulk(t *testing.T) {
	_, conn := connForTest(t)

	planA := stampFirstGoalAchieved(t, conn, mkReady(t, conn, "plan a"))
	planB := stampFirstGoalAchieved(t, conn, mkReady(t, conn, "plan b"))
	obsA := mkEvidence(t, conn, "note under a")
	obsB := mkEvidence(t, conn, "note under b")
	_, err := CreateEdge(conn, obsA.ID, planA.ID, CreateEdgeParams{Type: "child_of"})
	require.NoError(t, err)
	_, err = CreateEdge(conn, obsB.ID, planB.ID, CreateEdgeParams{Type: "child_of"})
	require.NoError(t, err)

	things, err := ListThings(conn, ListParams{})
	require.NoError(t, err)
	byID := map[string]Thing{}
	for _, th := range things {
		byID[th.ID] = th
	}
	for _, tc := range []struct{ plan, observation Thing }{{planA, obsA}, {planB, obsB}} {
		want := []FrontierReason{{Type: FrontierReasonOpenDescendant, ThingID: tc.observation.ID}}
		assert.Equal(t, FrontierReviewable, byID[tc.plan.ID].Frontier)
		assert.Equal(t, want, byID[tc.plan.ID].FrontierReasons,
			"the bulk read names this plan's own observation and not the other plan's")
		_, single := frontierOf(t, conn, tc.plan.ID)
		assert.Equal(t, want, single, "single-thing path agrees with bulk")
	}
}

func TestFrontier_ReviewableAndBulkAgree(t *testing.T) {
	// The bulk (list) path must derive the same states as the single-thing path.
	_, conn := connForTest(t)

	milestone := mkReady(t, conn, "milestone")
	milestone = stampFirstGoalAchieved(t, conn, milestone)
	evidence := mkEvidence(t, conn, "evidence")
	fix := mkReady(t, conn, "fix")
	fix = stampFirstGoalAchieved(t, conn, fix)
	d := Status("done")
	_, _, err := UpdateThing(conn, fix.ID, UpdateParams{Status: &d, Message: "shipped"})
	require.NoError(t, err)

	things, err := ListThings(conn, ListParams{Status: []Status{"open", "done"}})
	require.NoError(t, err)
	byID := map[string]Frontier{}
	for _, th := range things {
		byID[th.ID] = th.Frontier
	}
	assert.Equal(t, FrontierReviewable, byID[milestone.ID])
	assert.Equal(t, Frontier(StatusDone), byID[fix.ID])
	assert.Equal(t, Frontier(StatusOpen), byID[evidence.ID], "goalless evidence mirrors its status")

	// Landing the fix left the evidence alone: nothing derives a close, and
	// nothing stores one either.
	single, err := GetThing(conn, evidence.ID)
	require.NoError(t, err)
	assert.Equal(t, StatusOpen, single.Status, "landing other work never writes this thing's status")
	assert.Equal(t, byID[evidence.ID], single.Frontier, "bulk and single-thing paths agree")
}

func TestFrontier_MirrorsCanceled(t *testing.T) {
	_, conn := connForTest(t)

	thing, err := CreateThing(conn, CreateParams{Title: "abandoned", Body: NewProseLiteral("x"), Status: "canceled", Message: "no longer needed"})
	require.NoError(t, err)

	got, err := GetThing(conn, thing.ID)
	require.NoError(t, err)
	assert.Equal(t, Frontier("canceled"), got.Frontier)
}

func TestFrontier_NotBlockedByCanceledBlocker(t *testing.T) {
	_, conn := connForTest(t)

	blocker := mkReady(t, conn, "blocker")
	blocked := mkReady(t, conn, "blocked")
	_, err := CreateEdge(conn, blocker.ID, blocked.ID, CreateEdgeParams{Type: "blocks"})
	require.NoError(t, err)

	canceled := Status("canceled")
	_, _, err = UpdateThing(conn, blocker.ID, UpdateParams{Status: &canceled, Message: "dropped"})
	require.NoError(t, err)

	got, err := GetThing(conn, blocked.ID)
	require.NoError(t, err)
	assert.Equal(t, FrontierReady, got.Frontier)
	assert.Empty(t, got.FrontierReasons, "a canceled blocker names no reason")
}

func TestFrontier_GetThingByPrefix(t *testing.T) {
	_, conn := connForTest(t)

	thing := mkReady(t, conn, "p")
	got, err := GetThingByPrefix(conn, thing.ID[:8])
	require.NoError(t, err)
	assert.Equal(t, FrontierReady, got.Frontier)
}

func TestFrontier_BlockedReasonsNameOpenSource(t *testing.T) {
	cases := []struct {
		name       string
		edgeType   EdgeType
		reasonType FrontierReasonType
	}{
		{"open blocker", "blocks", FrontierReasonOpenBlocker},
		{"open child", "child_of", FrontierReasonOpenChild},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, conn := connForTest(t)

			source := mkReady(t, conn, "source")
			target := mkReady(t, conn, "target")
			_, err := CreateEdge(conn, source.ID, target.ID, CreateEdgeParams{Type: tc.edgeType})
			require.NoError(t, err)

			want := []FrontierReason{{Type: tc.reasonType, ThingID: source.ID}}

			got, err := GetThing(conn, target.ID)
			require.NoError(t, err)
			assert.Equal(t, FrontierBlocked, got.Frontier)
			assert.Equal(t, want, got.FrontierReasons)

			// The bulk (list) path must agree.
			things, err := ListThings(conn, ListParams{})
			require.NoError(t, err)
			byID := map[string]Thing{}
			for _, th := range things {
				byID[th.ID] = th
			}
			assert.Equal(t, want, byID[target.ID].FrontierReasons)
		})
	}
}

func TestFrontier_AncestorBlockerGatesChild(t *testing.T) {
	// A live blocker on a child's plan gates the child (migration 037): the
	// child reads blocked, and the reason names the blocker itself — the thing
	// to go land — not the blocked plan. The grandchild is gated by the same
	// blocker through two child_of hops.
	_, conn := connForTest(t)
	plan := mkReady(t, conn, "plan")
	child := mkReady(t, conn, "child")
	grand := mkReady(t, conn, "grand")
	blocker := mkReady(t, conn, "blocker")
	link(t, conn, child.ID, plan.ID, "child_of")
	link(t, conn, grand.ID, child.ID, "child_of")
	link(t, conn, blocker.ID, plan.ID, "blocks")

	want := FrontierReason{Type: FrontierReasonAncestorBlocker, ThingID: blocker.ID}

	got, err := GetThing(conn, child.ID)
	require.NoError(t, err)
	assert.Equal(t, FrontierBlocked, got.Frontier)
	// The child also has its own open child (grand), so it reports both: its
	// direct open_child reason and the inherited blocker.
	assert.Contains(t, got.FrontierReasons, want)

	got, err = GetThing(conn, grand.ID)
	require.NoError(t, err)
	assert.Equal(t, FrontierBlocked, got.Frontier)
	assert.Equal(t, []FrontierReason{want}, got.FrontierReasons,
		"the grandchild's only reason is the inherited blocker")

	// A landed blocker gates nothing.
	setStatus(t, conn, blocker.ID, "done")
	got, err = GetThing(conn, grand.ID)
	require.NoError(t, err)
	assert.Equal(t, FrontierReady, got.Frontier)
	assert.Empty(t, got.FrontierReasons)
}

// Multiple offending edges of the same and different types all surface, sorted
// by type then by thing_id — deterministic regardless of derivation path (the
// bulk SQL path has no natural row order). One target carrying every reason type
// at once pins the whole frontierReasonRank ladder, so a transposed rank fails
// here rather than silently reordering somebody's output.
func TestFrontier_BlockedReasonsCollectAll(t *testing.T) {
	_, conn := connForTest(t)

	// A declared goal on the target so goal_unapproved fires alongside the rest.
	target := mkDeclared(t, conn, "target")
	blockerA := mkReady(t, conn, "blockerA")
	blockerB := mkReady(t, conn, "blockerB")
	child := mkReady(t, conn, "child")
	unplanned := mkGoalless(t, conn, "unscoped child")
	// A blocked parent above the target so ancestor_blocker fires too
	// (migration 037): ancBlocker blocks parent, target is parent's child.
	parent := mkReady(t, conn, "parent")
	ancBlocker := mkReady(t, conn, "ancBlocker")

	_, err := CreateEdge(conn, blockerA.ID, target.ID, CreateEdgeParams{Type: "blocks"})
	require.NoError(t, err)
	_, err = CreateEdge(conn, blockerB.ID, target.ID, CreateEdgeParams{Type: "blocks"})
	require.NoError(t, err)
	_, err = CreateEdge(conn, child.ID, target.ID, CreateEdgeParams{Type: "child_of"})
	require.NoError(t, err)
	_, err = CreateEdge(conn, unplanned.ID, target.ID, CreateEdgeParams{Type: "child_of"})
	require.NoError(t, err)
	_, err = CreateEdge(conn, target.ID, parent.ID, CreateEdgeParams{Type: "child_of"})
	require.NoError(t, err)
	_, err = CreateEdge(conn, ancBlocker.ID, parent.ID, CreateEdgeParams{Type: "blocks"})
	require.NoError(t, err)

	got, err := GetThing(conn, target.ID)
	require.NoError(t, err)
	assert.Equal(t, FrontierBlocked, got.Frontier)

	require.Len(t, target.Goals, 1, "precondition: the target has exactly one goal to name")
	wantBlockers := []string{blockerA.ID, blockerB.ID}
	sort.Strings(wantBlockers)
	want := []FrontierReason{
		{Type: FrontierReasonOpenBlocker, ThingID: wantBlockers[0]},
		{Type: FrontierReasonOpenBlocker, ThingID: wantBlockers[1]},
		{Type: FrontierReasonAncestorBlocker, ThingID: ancBlocker.ID},
		{Type: FrontierReasonOpenChild, ThingID: child.ID},
		{Type: FrontierReasonUnplannedChild, ThingID: unplanned.ID},
		{Type: FrontierReasonGoalUnapproved, ThingID: target.Goals[0].ID},
	}
	assert.Equal(t, want, got.FrontierReasons)

	things, err := ListThings(conn, ListParams{})
	require.NoError(t, err)
	byID := map[string]Thing{}
	for _, th := range things {
		byID[th.ID] = th
	}
	assert.Equal(t, want, byID[target.ID].FrontierReasons, "bulk path agrees with single-thing path")
}

// An unapproved goal coexists with an edge-derived blocked reason (both surface
// together, goals last per the reason ordering), and the single-thing path
// (GetThing, reading t.Goals) agrees with the bulk path (ListThings, reading
// attachGoalsBulk's output) — the same convergence TestFrontier_
// BlockedReasonsCollectAll proves for the edge-derived reason types.
func TestFrontier_GoalUnapprovedReasonBulkAndSingleAgree(t *testing.T) {
	_, conn := connForTest(t)

	target := mkReady(t, conn, "target")
	blocker := mkReady(t, conn, "blocker")
	_, err := CreateEdge(conn, blocker.ID, target.ID, CreateEdgeParams{Type: "blocks"})
	require.NoError(t, err)

	// A second, still-unstamped goal alongside the first (already approved via
	// mkReady): CreateGoal appends rather than redeclaring the whole set (unlike
	// UpdateThing's Goals field, which tombstones and replaces), so this is the
	// only way to reach "one goal approved, one not" on the same thing. Exercises
	// "every live goal must clear the gate, not just one" through the
	// single-thing path, not only ListReady's bulk SQL.
	_, err = CreateGoal(conn, target.ID, CreateGoalParams{Outcome: "o2", Verification: "v2"})
	require.NoError(t, err)

	updated, err := GetThing(conn, target.ID)
	require.NoError(t, err)
	require.Len(t, updated.Goals, 2)
	var secondGoalID string
	for _, g := range updated.Goals {
		if g.State == "declared" {
			secondGoalID = g.ID
		}
	}
	require.NotEmpty(t, secondGoalID, "expected the freshly-authored second goal to read declared")

	want := []FrontierReason{
		{Type: FrontierReasonOpenBlocker, ThingID: blocker.ID},
		{Type: FrontierReasonGoalUnapproved, ThingID: secondGoalID},
	}
	assert.Equal(t, FrontierBlocked, updated.Frontier)
	assert.Equal(t, want, updated.FrontierReasons)

	things, err := ListThings(conn, ListParams{})
	require.NoError(t, err)
	byID := map[string]Thing{}
	for _, th := range things {
		byID[th.ID] = th
	}
	assert.Equal(t, want, byID[target.ID].FrontierReasons, "bulk path agrees with single-thing path")
}

// Every declared FrontierReasonType needs a distinct frontierReasonRank entry.
// A missing one silently reads 0 and sorts ahead of open_blocker, which would
// reorder somebody's output without failing anything — the exact drift the rank
// map exists to prevent.
func TestFrontierReasonRankCoversEveryType(t *testing.T) {
	all := FrontierReasonTypes()
	require.Len(t, frontierReasonRank, len(all),
		"frontierReasonRank and the declared reason types have drifted apart")
	seen := map[int]FrontierReasonType{}
	for _, rt := range all {
		rank, ok := frontierReasonRank[rt]
		require.Truef(t, ok, "%s has no frontierReasonRank entry", rt)
		assert.NotContainsf(t, seen, rank, "%s shares rank %d with %s", rt, rank, seen[rank])
		seen[rank] = rt
	}
}

func TestFrontier_ReadyHasNoReasons(t *testing.T) {
	_, conn := connForTest(t)

	thing := mkReady(t, conn, "ready thing")
	got, err := GetThing(conn, thing.ID)
	require.NoError(t, err)
	assert.Equal(t, FrontierReady, got.Frontier)
	assert.Empty(t, got.FrontierReasons)

	things, err := ListThings(conn, ListParams{})
	require.NoError(t, err)
	require.Len(t, things, 1)
	assert.Empty(t, things[0].FrontierReasons)
}

// A reviewable plan with nothing waiting carries no reasons. The only reason a
// reviewable thing can carry is open_descendant, and there is no observation
// here — so an empty list still means "nothing left to look at".
func TestFrontier_ReviewableHasNoReasons(t *testing.T) {
	_, conn := connForTest(t)

	milestone := mkReady(t, conn, "milestone")
	milestone = stampFirstGoalAchieved(t, conn, milestone)
	c1 := mkReady(t, conn, "c1")
	_, err := CreateEdge(conn, c1.ID, milestone.ID, CreateEdgeParams{Type: "child_of"})
	require.NoError(t, err)
	c1 = stampFirstGoalAchieved(t, conn, c1)
	done := Status("done")
	_, _, err = UpdateThing(conn, c1.ID, UpdateParams{Status: &done, Message: "shipped"})
	require.NoError(t, err)
	milestone = stampFirstGoalAchieved(t, conn, milestone)

	got, err := GetThing(conn, milestone.ID)
	require.NoError(t, err)
	assert.Equal(t, FrontierReviewable, got.Frontier)
	assert.Empty(t, got.FrontierReasons)
}

// TestFrontier_StaleApprovalReadsBlockedThroughGetThingAndListThings covers the
// same staleness rule TestReadyGoalApprovalGates proves through ready.go's
// transitive CTE walk, but here through attachFrontierBulk/GetThing/ListThings —
// the things_frontier/frontier_reasons views' blocked branch (migration 024),
// which frontier_test.go otherwise never drives with a stale goal. Swapping
// is_stale=1 to 0 in that branch would go unnoticed without this.
func TestFrontier_StaleApprovalReadsBlockedThroughGetThingAndListThings(t *testing.T) {
	_, conn := connForTest(t)

	thing := mkReady(t, conn, "leaf")
	got, err := GetThing(conn, thing.ID)
	require.NoError(t, err)
	assert.Equal(t, FrontierReady, got.Frontier, "approved and fresh: ready")

	goalID := thing.Goals[0].ID
	_, _, err = UpdateThing(conn, thing.ID, UpdateParams{
		Goals: &[]GoalDeclaration{{ID: new(goalID), Outcome: "a materially different value"}}})
	require.NoError(t, err)

	got, err = GetThing(conn, thing.ID)
	require.NoError(t, err)
	assert.Equal(t, FrontierBlocked, got.Frontier, "editing the approved goal's text stales it: blocked, via GetThing")
	assert.Equal(t, []FrontierReason{{Type: FrontierReasonGoalUnapproved, ThingID: goalID}}, got.FrontierReasons)

	things, err := ListThings(conn, ListParams{})
	require.NoError(t, err)
	byID := map[string]Thing{}
	for _, th := range things {
		byID[th.ID] = th
	}
	assert.Equal(t, FrontierBlocked, byID[thing.ID].Frontier, "bulk path (ListThings) agrees: blocked, via attachFrontierBulk")
	assert.Equal(t, []FrontierReason{{Type: FrontierReasonGoalUnapproved, ThingID: goalID}}, byID[thing.ID].FrontierReasons)
}

// TestFrontier_ObservationRowNeverActionable pins the actionable-branch key of
// things_frontier at the row level: the branch fires on TYPE (migration 040),
// so an observation never derives ready/blocked/reviewable — it mirrors its raw
// status, goals or no goals. It writes the row with raw SQL rather than
// CreateThing so the assertion holds even for a shape the write path would
// refuse.
func TestFrontier_ObservationRowNeverActionable(t *testing.T) {
	_, conn := connForTest(t)

	nowMs := time.Now().UnixMilli()
	const thingID = "goalless-open-row"
	require.NoError(t, Exec(conn,
		"INSERT INTO things (id, title, body, status, type, created_at, updated_at) VALUES (?, ?, ?, ?, 'observation', ?, ?)",
		thingID, "goalless open row", "x", "open", nowMs, nowMs))

	got, err := GetThing(conn, thingID)
	require.NoError(t, err)
	require.Empty(t, got.Goals, "no goal rows exist for this thing")
	assert.Equal(t, Frontier("open"), got.Frontier, "zero live goals: not actionable, mirrors open")
	assert.Empty(t, got.FrontierReasons)

	things, err := ListThings(conn, ListParams{})
	require.NoError(t, err)
	byID := map[string]Thing{}
	for _, th := range things {
		byID[th.ID] = th
	}
	assert.Equal(t, Frontier("open"), byID[thingID].Frontier, "bulk path agrees")
}

func TestFrontier_ListBulkManyRows(t *testing.T) {
	// Behavior smoke at scale: 100 things sharing one blocker all resolve
	// to blocked. The bulk path reads the things_frontier view in one IN-list
	// pass (attachFrontierBulk); this exercises that code path.
	_, conn := connForTest(t)

	blocker := mkReady(t, conn, "blocker")

	for range 100 {
		thing := mkReady(t, conn, "blocked")
		_, err := CreateEdge(conn, blocker.ID, thing.ID, CreateEdgeParams{Type: "blocks"})
		require.NoError(t, err)
	}

	things, err := ListThings(conn, ListParams{})
	require.NoError(t, err)
	require.Len(t, things, 101)

	blockedCount := 0
	for _, th := range things {
		if th.Frontier == FrontierBlocked {
			blockedCount++
		}
	}
	assert.Equal(t, 100, blockedCount)
}
