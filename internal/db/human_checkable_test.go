package db

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"zombiezen.com/go/sqlite"
)

// mkHumanCheckable creates a plan carrying one human_checkable goal, stamped
// approved — the state every case below starts from, since the flag only
// changes what an APPROVED goal does to its plan's frontier.
func mkHumanCheckable(t *testing.T, conn *sqlite.Conn, title string) Thing {
	t.Helper()
	yes := true
	th, err := CreateThing(conn, CreateParams{Title: title, Goals: []GoalDeclaration{
		{Outcome: "the dashboard looks right", Verification: "a human looks at it", HumanCheckable: &yes},
	}})
	require.NoError(t, err)
	require.True(t, th.Goals[0].HumanCheckable, "the flag round-trips through the create payload")
	return stampFirstGoalApproved(t, conn, th)
}

// human_checkable is a separate axis from state: it says who may stamp the goal,
// not how far along it is. So every gate reads exactly what it would without the
// flag, and no state value is reserved for it.
func TestHumanCheckableDoesNotChangeGoalState(t *testing.T) {
	t.Run("approved and fresh reads approved", func(t *testing.T) {
		_, conn := connForTest(t)
		th := mkHumanCheckable(t, conn, "visual work")
		g := goalByID(t, conn, th.ID, th.Goals[0].ID)
		assert.Equal(t, "approved", g.State)
		assert.True(t, g.HumanCheckable, "who may stamp it is carried on its own column, not folded into state")
	})

	t.Run("an agent-checkable goal is unaffected", func(t *testing.T) {
		_, conn := connForTest(t)
		th := mkReady(t, conn, "ordinary work")
		assert.Equal(t, "approved", goalByID(t, conn, th.ID, th.Goals[0].ID).State)
	})

	t.Run("unstamped still reads declared", func(t *testing.T) {
		_, conn := connForTest(t)
		yes := true
		th, err := CreateThing(conn, CreateParams{Title: "visual work", Goals: []GoalDeclaration{
			{Outcome: "o", Verification: "v", HumanCheckable: &yes}}})
		require.NoError(t, err)
		assert.Equal(t, "declared", goalByID(t, conn, th.ID, th.Goals[0].ID).State,
			"the flag says who judges the goal, not that the goal skips approval")
	})

	t.Run("rejected still reads declared", func(t *testing.T) {
		_, conn := connForTest(t)
		th := mkHumanCheckable(t, conn, "visual work")
		_, err := CreateStamp(conn, th.Goals[0].ID, CreateStampParams{Verdict: VerdictRejected, Note: "restate it"})
		require.NoError(t, err)
		assert.Equal(t, "declared", goalByID(t, conn, th.ID, th.Goals[0].ID).State)
	})

	t.Run("achieved reads achieved", func(t *testing.T) {
		_, conn := connForTest(t)
		th := stampFirstGoalAchieved(t, conn, mkHumanCheckable(t, conn, "visual work"))
		assert.Equal(t, "achieved", goalByID(t, conn, th.ID, th.Goals[0].ID).State,
			"the human's verdict, recorded as the achieved stamp, closes the goal like any other")
	})

	t.Run("unmet drops back to approved", func(t *testing.T) {
		_, conn := connForTest(t)
		th := stampFirstGoalAchieved(t, conn, mkHumanCheckable(t, conn, "visual work"))
		_, err := CreateStamp(conn, th.Goals[0].ID, CreateStampParams{Verdict: VerdictUnmet, Note: "the human said no"})
		require.NoError(t, err)
		assert.Equal(t, "approved", goalByID(t, conn, th.ID, th.Goals[0].ID).State,
			"a rejection at review drops the goal back to the approved gate, waiting to be re-stamped")
	})

	t.Run("edited text still reads declared", func(t *testing.T) {
		_, conn := connForTest(t)
		th := mkHumanCheckable(t, conn, "visual work")
		goalID := th.Goals[0].ID
		_, _, err := UpdateThing(conn, th.ID, UpdateParams{
			Goals: &[]GoalDeclaration{{ID: &goalID, Outcome: "a materially different value"}}})
		require.NoError(t, err)

		g := goalByID(t, conn, th.ID, goalID)
		assert.Equal(t, "declared", g.State, "the approval the human's review would build on is void")
		assert.True(t, g.IsContentStale)
	})

	t.Run("lapsed achievement still reads approved", func(t *testing.T) {
		_, conn := connForTest(t)
		plan := stampFirstGoalAchieved(t, conn, mkHumanCheckable(t, conn, "visual work"))
		goalID := plan.Goals[0].ID
		require.Equal(t, "achieved", goalByID(t, conn, plan.ID, goalID).State)

		later := mkTask(t, conn, "more finished work", plan.ID)
		setStatus(t, conn, later.ID, StatusDone)

		g := goalByID(t, conn, plan.ID, goalID)
		assert.Equal(t, "approved", g.State,
			"the artifact moved, so the goal goes back through verification like any other lapsed achievement")
		assert.True(t, g.IsStale)
	})
}

// The flag is outside content_digest: marking an existing goal human_checkable
// says who judges it, not what it demands, so a standing approval survives. It
// is also a real mutation on its own — an entry carrying only the flag is not
// the bare id ReconcileGoals rejects as a typo.
func TestHumanCheckableEditLeavesStampFresh(t *testing.T) {
	_, conn := connForTest(t)
	th := mkReady(t, conn, "ordinary work")
	goalID := th.Goals[0].ID
	yes := true

	_, _, err := UpdateThing(conn, th.ID, UpdateParams{
		Goals: &[]GoalDeclaration{{ID: &goalID, HumanCheckable: &yes}}})
	require.NoError(t, err)

	g := goalByID(t, conn, th.ID, goalID)
	assert.True(t, g.HumanCheckable)
	assert.False(t, g.IsStale, "the goal's text never moved, so the approval still covers it")
	assert.Equal(t, "approved", g.State)
}

// A plan whose only unachieved goals are human_checkable reaches reviewable: an
// agent can do nothing more about them, and reviewable is how the human finds
// the plan to stamp them.
func TestHumanCheckableGoalReachesReviewable(t *testing.T) {
	_, conn := connForTest(t)
	plan := mkHumanCheckable(t, conn, "plan with a visual goal")
	machine, err := CreateGoal(conn, plan.ID, CreateGoalParams{Outcome: "the tests pass", Verification: "run them"})
	require.NoError(t, err)
	child := mkTask(t, conn, "the work", plan.ID)
	setStatus(t, conn, child.ID, StatusDone)
	// Stamped after the child closes, so the achievement covers the committed
	// subtree as it now stands and nothing here is blocked on staleness.
	for _, verdict := range []Verdict{VerdictApproved, VerdictAchieved} {
		_, err = CreateStamp(conn, machine.ID, CreateStampParams{Verdict: verdict})
		require.NoError(t, err)
	}

	frontier, reasons := frontierOf(t, conn, plan.ID)
	assert.Equal(t, FrontierReviewable, frontier)
	assert.Empty(t, reasons)
}

// A plan blocked by a genuinely unapproved goal names that goal and only that
// goal: an approved human_checkable sibling is settled as far as an agent is
// concerned, so pointing one at it would send it to fix a goal it must not touch.
func TestHumanCheckableGoalIsNotABlockingReason(t *testing.T) {
	_, conn := connForTest(t)
	plan := mkHumanCheckable(t, conn, "plan with a visual goal")
	declared, err := CreateGoal(conn, plan.ID, CreateGoalParams{Outcome: "the tests pass", Verification: "run them"})
	require.NoError(t, err)

	frontier, reasons := frontierOf(t, conn, plan.ID)
	assert.Equal(t, FrontierBlocked, frontier, "the unstamped goal still blocks")
	assert.Equal(t, []FrontierReason{{ThingID: declared.ID, Type: FrontierReasonGoalUnapproved}}, reasons)
}

// The done gate needs no case for the flag: unstamped is not achieved, so a
// human_checkable goal keeps its plan open like any other until the verdict is
// recorded as the achieved stamp. Staying open is also what keeps the plan's
// parent blocked — together that is the whole mechanism by which authoring a
// human_checkable goal decides where a run halts.
func TestHumanCheckableGoalBlocksDone(t *testing.T) {
	_, conn := connForTest(t)
	plan := mkHumanCheckable(t, conn, "plan with a visual goal")
	done := StatusDone

	_, _, err := UpdateThing(conn, plan.ID, UpdateParams{Status: &done, Message: "shipped"})
	var unachieved *UnachievedGoalsError
	require.ErrorAs(t, err, &unachieved, "an unreviewed human_checkable goal keeps the plan open")
	require.Len(t, unachieved.Unachieved, 1)
	assert.Equal(t, "approved", unachieved.Unachieved[0].State)
	assert.True(t, unachieved.Unachieved[0].HumanCheckable)
	assert.Contains(t, err.Error(), "only the human may stamp these",
		"the message must not send an agent off to achieve a goal it must not touch")

	plan = stampFirstGoalAchieved(t, conn, plan)
	_, _, err = UpdateThing(conn, plan.ID, UpdateParams{Status: &done, Message: "the human approved it at review"})
	require.NoError(t, err, "the recorded human verdict is what makes the close legal")
}

// A run halts where a human_checkable goal is authored, and nowhere else: the
// plan carrying one reaches reviewable and stays open, and staying open holds
// its parent blocked, so execution stops there rather than at the parent.
func TestHumanCheckableGoalHaltsAtThePlanCarryingIt(t *testing.T) {
	_, conn := connForTest(t)
	parent := mkPlan(t, conn, "the target", "")
	nested := mkHumanCheckable(t, conn, "the nested plan")
	link(t, conn, nested.ID, parent.ID, EdgeTypeChildOf)

	frontier, _ := frontierOf(t, conn, nested.ID)
	assert.Equal(t, FrontierReviewable, frontier, "the human is wanted here")

	frontier, reasons := frontierOf(t, conn, parent.ID)
	assert.Equal(t, FrontierBlocked, frontier, "and the parent waits on it, because it is still open")
	assert.Contains(t, reasons, FrontierReason{ThingID: nested.ID, Type: FrontierReasonOpenChild})
}

// The incident this flag exists to fix: a plan's eventual human check must not
// read as a gate on the work below it. An approved human_checkable goal is past
// approval, so descendants stay pickable.
func TestHumanCheckableAncestorDoesNotGateDescendants(t *testing.T) {
	_, conn := connForTest(t)
	plan := mkHumanCheckable(t, conn, "ship the UI")
	child := mkTask(t, conn, "build the UI", plan.ID)

	frontier, reasons := frontierOf(t, conn, child.ID)
	assert.Equal(t, FrontierReady, frontier)
	assert.Empty(t, reasons)

	// Control: the same child under a plan whose goal is merely declared is
	// blocked, so the assertion above is about the approved human_checkable goal,
	// not about the ancestor walk being inert.
	unapproved, err := CreateThing(conn, CreateParams{Title: "unshaped plan",
		Goals: []GoalDeclaration{{Outcome: "o", Verification: "v"}}})
	require.NoError(t, err)
	blocked := mkTask(t, conn, "work under it", unapproved.ID)
	frontier, reasons = frontierOf(t, conn, blocked.ID)
	assert.Equal(t, FrontierBlocked, frontier)
	assert.Equal(t, []FrontierReason{{ThingID: unapproved.ID, Type: FrontierReasonAncestorUnapproved}}, reasons)
}

// The flag has to survive every write and read path, not just the create/show
// pair. Two are easy to miss: appending a goal with no id (a separate branch
// from the id-matched edit), and the bulk projection list/tree hydrate from,
// which is its own column list from the single-thing one.
func TestHumanCheckableSurvivesEveryPath(t *testing.T) {
	t.Run("appended with no id", func(t *testing.T) {
		_, conn := connForTest(t)
		th := mkReady(t, conn, "ordinary work")
		yes := true

		// Goals merge by id, so an entry with no id is the append branch and the
		// existing goal stays put untouched.
		updated, _, err := UpdateThing(conn, th.ID, UpdateParams{Goals: &[]GoalDeclaration{
			{Outcome: "the dashboard looks right", Verification: "a human looks at it", HumanCheckable: &yes},
		}})
		require.NoError(t, err)
		require.Len(t, updated.Goals, 2)
		assert.False(t, updated.Goals[0].HumanCheckable)
		assert.True(t, updated.Goals[1].HumanCheckable, "the append path carries the flag, not just the id-matched edit")
	})

	t.Run("explicit false on a matched goal clears it", func(t *testing.T) {
		_, conn := connForTest(t)
		th := mkHumanCheckable(t, conn, "visual work")
		goalID := th.Goals[0].ID
		no := false

		_, _, err := UpdateThing(conn, th.ID, UpdateParams{
			Goals: &[]GoalDeclaration{{ID: &goalID, HumanCheckable: &no}}})
		require.NoError(t, err)
		assert.False(t, goalByID(t, conn, th.ID, goalID).HumanCheckable,
			"an explicit false is a real edit, not an omitted field")
	})

	t.Run("bulk list hydration agrees with the single-thing read", func(t *testing.T) {
		_, conn := connForTest(t)
		human := mkHumanCheckable(t, conn, "visual work")
		agent := mkReady(t, conn, "ordinary work")

		things, err := ListThings(conn, ListParams{})
		require.NoError(t, err)
		byID := map[string]Thing{}
		for _, th := range things {
			byID[th.ID] = th
		}
		require.Len(t, byID[human.ID].Goals, 1)
		require.Len(t, byID[agent.ID].Goals, 1)
		assert.True(t, byID[human.ID].Goals[0].HumanCheckable,
			"the bulk projection is its own column list and can drift from the single-thing one")
		assert.False(t, byID[agent.ID].Goals[0].HumanCheckable)
		assert.Equal(t, "approved", byID[human.ID].Goals[0].State)
	})
}
