package db

import (
	"sort"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"zombiezen.com/go/sqlite"
)

// typeModelFixture is the shape the type-model derivation has to get right, in
// one tree rather than one topology per test — the bug classes here (a task
// gated by the wrong ancestor, a nested plan escaping its outer plan's gate, a
// terminal row still counting) only show up when nesting, terminal rows, and
// all three types coexist:
//
//	plan (goals declared, NOT approved)
//	├── t1 (task) ── t1a (task under a task)
//	├── t2 (task, done)
//	├── capture (observation, open)
//	└── sub (nested plan, goals approved) ── t3 (task)
//	proto (plan, no goals) ── t4 (task)
type typeModelFixture struct {
	plan, t1, t1a, t2, capture, sub, t3, proto, t4 Thing
}

func newTypeModelFixture(t *testing.T, conn *sqlite.Conn) typeModelFixture {
	t.Helper()
	f := typeModelFixture{}

	f.plan = mkDeclared(t, conn, "plan")
	require.Len(t, f.plan.Goals, 1, "precondition: the plan has exactly one goal to stamp")

	f.t1 = mkTask(t, conn, "t1", f.plan.ID)
	f.t1a = mkTask(t, conn, "t1a", f.t1.ID)
	f.t2 = mkTask(t, conn, "t2", f.plan.ID)
	setStatus(t, conn, f.t2.ID, StatusDone)

	f.capture = mkObservation(t, conn, "capture")
	link(t, conn, f.capture.ID, f.plan.ID, EdgeTypeChildOf)

	f.sub = mkPlan(t, conn, "sub", "nested plan")
	link(t, conn, f.sub.ID, f.plan.ID, EdgeTypeChildOf)
	f.t3 = mkTask(t, conn, "t3", f.sub.ID)

	f.proto = mkGoalless(t, conn, "proto")
	f.t4 = mkTask(t, conn, "t4", f.proto.ID)
	return f
}

// TestFrontierTypeModel_UnapprovedPlanGatesSubtree walks the fixture before and
// after the outer plan is approved. Before: nothing under it is pickable, and
// every gated row names the plan. After: exactly the tasks with no open child
// of their own become ready — the plan, the nested plan, and the task with a
// child stay blocked, so nothing is listed beside its own children.
func TestFrontierTypeModel_UnapprovedPlanGatesSubtree(t *testing.T) {
	_, conn := connForTest(t)
	f := newTypeModelFixture(t, conn)

	gatedByPlan := FrontierReason{Type: FrontierReasonAncestorUnapproved, ThingID: f.plan.ID}
	for _, tc := range []struct {
		name string
		id   string
	}{
		{"direct task child", f.t1.ID},
		{"task nested under a task", f.t1a.ID},
		{"nested plan, approved in its own right", f.sub.ID},
		{"task under the nested plan", f.t3.ID},
	} {
		t.Run(tc.name, func(t *testing.T) {
			frontier, reasons := frontierOf(t, conn, tc.id)
			assert.Equal(t, FrontierBlocked, frontier, "gated by the unapproved plan")
			assert.Contains(t, reasons, gatedByPlan, "names the plan as the row to go get approved")
		})
	}

	// The plan itself reads blocked on its own unapproved goal, not on an
	// ancestor: nothing is above it.
	frontier, reasons := frontierOf(t, conn, f.plan.ID)
	assert.Equal(t, FrontierBlocked, frontier)
	assert.Contains(t, reasons, FrontierReason{Type: FrontierReasonGoalUnapproved, ThingID: f.plan.Goals[0].ID})
	assert.NotContains(t, reasons, gatedByPlan, "a plan does not gate itself")

	assert.Empty(t, readyIDs(t, conn, f.plan.ID), "nothing in an unapproved plan's closure is pickable")

	f.plan = stampFirstGoalApproved(t, conn, f.plan)

	assert.ElementsMatch(t, []string{f.t1a.ID, f.t3.ID}, readyIDs(t, conn),
		"approval flips exactly the tasks with no open child of their own to ready")

	for _, tc := range []struct {
		name   string
		id     string
		reason FrontierReason
	}{
		{"the plan, held by its open children", f.plan.ID, FrontierReason{Type: FrontierReasonOpenChild, ThingID: f.sub.ID}},
		{"the task with an open child", f.t1.ID, FrontierReason{Type: FrontierReasonOpenChild, ThingID: f.t1a.ID}},
		{"the nested plan, held by its open task", f.sub.ID, FrontierReason{Type: FrontierReasonOpenChild, ThingID: f.t3.ID}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			frontier, reasons := frontierOf(t, conn, tc.id)
			assert.Equal(t, FrontierBlocked, frontier, "stays blocked")
			assert.Contains(t, reasons, tc.reason, "names its open child")
			assert.NotContains(t, reasons, gatedByPlan, "no longer gated by the plan")
		})
	}
}

// TestFrontierTypeModel_GoallessPlanIsBlockedOnNoGoals pins the mid-shaping
// state: the plan itself is blocked naming itself, and its tasks are gated —
// a plan with no target settled yet can't hand out work against it.
func TestFrontierTypeModel_GoallessPlanIsBlockedOnNoGoals(t *testing.T) {
	_, conn := connForTest(t)
	f := newTypeModelFixture(t, conn)
	f.plan = stampFirstGoalApproved(t, conn, f.plan)

	frontier, reasons := frontierOf(t, conn, f.proto.ID)
	assert.Equal(t, FrontierBlocked, frontier, "a goalless plan is never ready")
	assert.Equal(t, []FrontierReason{
		{Type: FrontierReasonOpenChild, ThingID: f.t4.ID},
		{Type: FrontierReasonNoGoals, ThingID: f.proto.ID},
	}, reasons, "no_goals names the plan itself — it is the row to go edit")

	frontier, reasons = frontierOf(t, conn, f.t4.ID)
	assert.Equal(t, FrontierBlocked, frontier, "a task under a goalless plan is gated")
	assert.Equal(t, []FrontierReason{
		{Type: FrontierReasonAncestorUnapproved, ThingID: f.proto.ID},
	}, reasons, "the gate names the plan whose goals are missing")

	// Declaring a goal replaces no_goals with goal_unapproved — the plan is
	// shaped now, just not reviewed. The task stays gated either way.
	_, err := CreateGoal(conn, f.proto.ID, CreateGoalParams{Outcome: "o", Verification: "v"})
	require.NoError(t, err)
	_, reasons = frontierOf(t, conn, f.proto.ID)
	assert.NotContains(t, reasons, FrontierReason{Type: FrontierReasonNoGoals, ThingID: f.proto.ID})
	_, reasons = frontierOf(t, conn, f.t4.ID)
	assert.Equal(t, []FrontierReason{{Type: FrontierReasonAncestorUnapproved, ThingID: f.proto.ID}}, reasons)
}

// TestFrontierTypeModel_ObservationIsNeverActionable: type, not goallessness, is
// what keeps an observation off the frontier. It mirrors its status wherever it
// sits -- under a plan or under nothing -- and contributes no blocking reason
// to its parent.
func TestFrontierTypeModel_ObservationIsNeverActionable(t *testing.T) {
	_, conn := connForTest(t)
	f := newTypeModelFixture(t, conn)
	f.plan = stampFirstGoalApproved(t, conn, f.plan)

	frontier, _ := frontierOf(t, conn, f.capture.ID)
	assert.Equal(t, Frontier(StatusOpen), frontier, "an observation mirrors its status")
	assert.NotContains(t, readyIDs(t, conn), f.capture.ID)
	assert.NotContains(t, readyIDs(t, conn, f.plan.ID), f.capture.ID)

	_, reasons := frontierOf(t, conn, f.plan.ID)
	assert.NotContains(t, reasons, FrontierReason{Type: FrontierReasonUnplannedChild, ThingID: f.capture.ID},
		"an observation never surfaces as a blocking reason")
}

// TestFrontierTypeModel_ObservationBridgeCannotHideCommittedWork covers the
// transparent part of the observation exception. Observations never become
// reasons themselves, but the first task or plan below an observation-only path
// still blocks its parent. Two paths to the same nested plan prove the reason is
// emitted once. The target must not surface beside the nested plan in targeted
// ready, whether its own goal is approved or achieved.
func TestFrontierTypeModel_ObservationBridgeCannotHideCommittedWork(t *testing.T) {
	for _, tc := range []struct {
		name    string
		achieve bool
	}{
		{name: "approved target"},
		{name: "achieved target", achieve: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, conn := connForTest(t)
			target := mkReady(t, conn, "target")
			top := mkObservation(t, conn, "top note")
			deep := mkObservation(t, conn, "nested note")
			alternate := mkObservation(t, conn, "alternate note")
			nested := mkPlan(t, conn, "committed nested plan", "nested body")

			link(t, conn, nested.ID, deep.ID, EdgeTypeChildOf)
			link(t, conn, deep.ID, top.ID, EdgeTypeChildOf)
			link(t, conn, top.ID, target.ID, EdgeTypeChildOf)
			link(t, conn, nested.ID, alternate.ID, EdgeTypeChildOf)
			link(t, conn, alternate.ID, target.ID, EdgeTypeChildOf)
			if tc.achieve {
				target = stampFirstGoalAchieved(t, conn, target)
			}

			frontier, reasons := frontierOf(t, conn, target.ID)
			assert.Equal(t, FrontierBlocked, frontier)
			assert.Equal(t, []FrontierReason{{Type: FrontierReasonOpenChild, ThingID: nested.ID}}, reasons,
				"the committed row appears once and the observation bridges never appear")
			assert.False(t, goalByID(t, conn, target.ID, target.Goals[0].ID).IsStale,
				"the target was stamped after the branch reached its verified shape")

			ready := readyIDs(t, conn, target.ID)
			assert.Contains(t, ready, nested.ID, "targeted ready returns the committed work")
			assert.NotContains(t, ready, target.ID, "targeted ready cannot return the target prematurely")
			for _, observation := range []Thing{top, deep, alternate} {
				assert.NotContains(t, ready, observation.ID, "observations are never actionable")
			}

			if tc.achieve {
				_, _, err := UpdateThing(conn, target.ID, UpdateParams{Status: doneP(), Message: "too soon"})
				var openDescendants *OpenDescendantsError
				require.ErrorAs(t, err, &openDescendants, "the unchanged done gate still sees the full subtree")
			}
		})
	}
}

// TestFrontierTypeModel_ObservationBridgeLegacyCycleTerminates bypasses the
// write gate to model malformed historical data. The recursive view must bound
// an observation cycle, deduplicate the nested plan reached through it, and
// discard the path that loops back to the target itself.
func TestFrontierTypeModel_ObservationBridgeLegacyCycleTerminates(t *testing.T) {
	_, conn := connForTest(t)
	target := mkReady(t, conn, "target")
	first := mkObservation(t, conn, "first note")
	second := mkObservation(t, conn, "second note")
	nested := mkPlan(t, conn, "committed nested plan", "nested body")
	link(t, conn, first.ID, target.ID, EdgeTypeChildOf)
	link(t, conn, second.ID, first.ID, EdgeTypeChildOf)
	link(t, conn, nested.ID, second.ID, EdgeTypeChildOf)

	// These two edges would be rejected by CreateEdge. Insert them directly to
	// prove the read path remains finite and doesn't emit a self-blocking reason.
	require.NoError(t, Exec(conn, `INSERT INTO edges
		(source_id, target_id, type, created_at, updated_at, updated_by)
		VALUES
		(?, ?, 'child_of', 1, 1, 'legacy'),
		(?, ?, 'child_of', 1, 1, 'legacy')`,
		first.ID, second.ID,
		target.ID, second.ID,
	))

	frontier, reasons := frontierOf(t, conn, target.ID)
	assert.Equal(t, FrontierBlocked, frontier)
	assert.Equal(t, []FrontierReason{{Type: FrontierReasonOpenChild, ThingID: nested.ID}}, reasons)
	assert.Equal(t, []string{nested.ID}, readyIDs(t, conn, target.ID))
}

// The open_descendant counterpart of the cycle test above. That branch drops
// the self filter its sibling carries, on the reasoning that an
// observation-typed row never derives reviewable — so the cycle must still
// terminate, and the plan must not turn up on its own agenda.
func TestFrontierTypeModel_ObservationCycleUnderReviewablePlanTerminates(t *testing.T) {
	_, conn := connForTest(t)
	plan := mkReady(t, conn, "reviewed plan")
	first := mkObservation(t, conn, "first note")
	second := mkObservation(t, conn, "second note")
	link(t, conn, first.ID, plan.ID, EdgeTypeChildOf)
	link(t, conn, second.ID, first.ID, EdgeTypeChildOf)

	// Both edges would be rejected by CreateEdge — one closes a cycle, the other
	// files the plan under an observation. Insert them directly to model
	// malformed historical data, then stamp, so the plan starts out reviewable.
	require.NoError(t, Exec(conn, `INSERT INTO edges
		(source_id, target_id, type, created_at, updated_at, updated_by)
		VALUES
		(?, ?, 'child_of', 1, 1, 'legacy'),
		(?, ?, 'child_of', 1, 1, 'legacy')`,
		first.ID, second.ID,
		plan.ID, second.ID,
	))
	plan = stampFirstGoalAchieved(t, conn, plan)

	frontier, reasons := frontierOf(t, conn, plan.ID)
	require.Equal(t, FrontierReviewable, frontier, "precondition: the cycle leaves the plan reviewable")
	wantIDs := []string{first.ID, second.ID}
	sort.Strings(wantIDs)
	assert.Equal(t, []FrontierReason{
		{Type: FrontierReasonOpenDescendant, ThingID: wantIDs[0]},
		{Type: FrontierReasonOpenDescendant, ThingID: wantIDs[1]},
	}, reasons, "the walk terminates and names the two observations, never the plan reached through the cycle")
}

// TestFrontierTypeModel_PlanReachesReviewableWithOpenObservation walks the
// fixture's outer plan all the way home. Once its committed work lands and its
// own goal is achieved, the plan reads reviewable even though its captured note
// is still open.
func TestFrontierTypeModel_PlanReachesReviewableWithOpenObservation(t *testing.T) {
	_, conn := connForTest(t)
	f := newTypeModelFixture(t, conn)
	f.plan = stampFirstGoalApproved(t, conn, f.plan)

	for _, id := range []string{f.t1a.ID, f.t1.ID, f.t3.ID} {
		setStatus(t, conn, id, StatusDone)
	}

	// The nested plan's own work is done, so it becomes pickable itself — its
	// goal is approved but not yet achieved.
	frontier, _ := frontierOf(t, conn, f.sub.ID)
	assert.Equal(t, FrontierReady, frontier, "a plan whose children have landed is pickable")
	assert.Contains(t, readyIDs(t, conn), f.sub.ID)

	setStatus(t, conn, f.sub.ID, StatusDone)

	// All committed work under the outer plan is terminal. The observation is
	// still open, but it contributes no reason and doesn't keep the approved plan
	// out of ready.
	frontier, reasons := frontierOf(t, conn, f.plan.ID)
	assert.Equal(t, FrontierReady, frontier, "an open observation doesn't block ready")
	assert.Empty(t, reasons, "the terminal tasks and open observation contribute no reasons")
	assert.Contains(t, readyIDs(t, conn), f.plan.ID)

	f.plan = stampFirstGoalAchieved(t, conn, f.plan)
	frontier, reasons = frontierOf(t, conn, f.plan.ID)
	assert.Equal(t, FrontierReviewable, frontier, "own goal achieved and committed work terminal: reviewable")
	assert.Equal(t, []FrontierReason{{Type: FrontierReasonOpenDescendant, ThingID: f.capture.ID}}, reasons,
		"at reviewable the observation is named as review agenda, which is not a block")
}

// TestFrontierTypeModel_CommittedSubtreeChangesReopenAchievement proves an
// achieved plan can't return to reviewable on a verification of the artifact as
// it stood before committed work changed. Adding and closing a nested task
// branch stales the achievement. After re-achievement, reopening and reclosing
// the existing nested plan advances the root plan's version again, so restoring the
// same current shape doesn't make the old stamp fresh. An observation remains
// outside that signature.
func TestFrontierTypeModel_CommittedSubtreeChangesReopenAchievement(t *testing.T) {
	_, conn := connForTest(t)
	plan := stampFirstGoalAchieved(t, conn, mkReady(t, conn, "reviewed plan"))
	goalID := plan.Goals[0].ID

	frontier, _ := frontierOf(t, conn, plan.ID)
	require.Equal(t, FrontierReviewable, frontier, "precondition: the plan starts reviewable")
	require.False(t, goalByID(t, conn, plan.ID, goalID).IsStale)

	child := mkTask(t, conn, "committed child", plan.ID)
	frontier, reasons := frontierOf(t, conn, child.ID)
	assert.Equal(t, FrontierReady, frontier, "subtree staleness reopens verification without revoking approval")
	assert.Empty(t, reasons, "the changed path remains executable")

	nested := mkPlan(t, conn, "committed nested plan", "nested body")
	link(t, conn, nested.ID, child.ID, EdgeTypeChildOf)
	setStatus(t, conn, nested.ID, StatusDone)
	setStatus(t, conn, child.ID, StatusDone)

	frontier, reasons = frontierOf(t, conn, plan.ID)
	assert.Equal(t, FrontierBlocked, frontier, "closed new work still needs fresh verification")
	assert.Equal(t, []FrontierReason{{Type: FrontierReasonGoalUnapproved, ThingID: goalID}}, reasons)
	staleGoal := goalByID(t, conn, plan.ID, goalID)
	assert.True(t, staleGoal.IsStale)
	assert.False(t, staleGoal.IsContentStale, "committed-work staleness doesn't mean the target text moved")

	plan = stampFirstGoalAchieved(t, conn, plan)
	frontier, _ = frontierOf(t, conn, plan.ID)
	require.Equal(t, FrontierReviewable, frontier, "re-achievement binds the changed subtree")
	require.False(t, goalByID(t, conn, plan.ID, goalID).IsStale)

	setStatus(t, conn, nested.ID, StatusOpen)
	setStatus(t, conn, nested.ID, StatusDone)

	frontier, reasons = frontierOf(t, conn, plan.ID)
	assert.Equal(t, FrontierBlocked, frontier, "reclose doesn't revive the pre-reopen achievement")
	assert.Equal(t, []FrontierReason{{Type: FrontierReasonGoalUnapproved, ThingID: goalID}}, reasons)
	staleGoal = goalByID(t, conn, plan.ID, goalID)
	assert.True(t, staleGoal.IsStale)
	assert.False(t, staleGoal.IsContentStale)

	plan = stampFirstGoalAchieved(t, conn, plan)
	frontier, _ = frontierOf(t, conn, plan.ID)
	require.Equal(t, FrontierReviewable, frontier, "a second re-achievement restores reviewable")

	observation := mkObservation(t, conn, "review note")
	link(t, conn, observation.ID, plan.ID, EdgeTypeChildOf)

	frontier, reasons = frontierOf(t, conn, plan.ID)
	assert.Equal(t, FrontierReviewable, frontier, "an observation changes neither reviewability nor achievement freshness")
	assert.Equal(t, []FrontierReason{{Type: FrontierReasonOpenDescendant, ThingID: observation.ID}}, reasons,
		"it joins the review agenda, which is not a staleness or blocking signal")
	assert.False(t, goalByID(t, conn, plan.ID, goalID).IsStale)
}

// TestFrontierTypeModel_UnlinkAndResurrectionReopenAchievement exercises both
// liveness transitions through the edge mutation API. Removing a committed plan
// changes what the achievement covers, and restoring the same edge is another
// change -- neither transition can reuse the stamp from before it happened.
func TestFrontierTypeModel_UnlinkAndResurrectionReopenAchievement(t *testing.T) {
	_, conn := connForTest(t)
	plan := mkReady(t, conn, "reviewed plan")
	child := mkPlan(t, conn, "committed child", "child body")
	link(t, conn, child.ID, plan.ID, EdgeTypeChildOf)
	setStatus(t, conn, child.ID, StatusDone)
	plan = stampFirstGoalAchieved(t, conn, plan)
	goalID := plan.Goals[0].ID
	require.Equal(t, FrontierReviewable, plan.Frontier, "precondition: the linked subtree is achieved")

	_, err := DeleteEdge(conn, child.ID, plan.ID, DeleteEdgeParams{Type: EdgeTypeChildOf})
	require.NoError(t, err)
	plan, err = GetThing(conn, plan.ID)
	require.NoError(t, err)
	assert.Equal(t, FrontierBlocked, plan.Frontier, "unlink reopens verification")
	require.Len(t, plan.Goals, 1)
	assert.True(t, plan.Goals[0].IsStale)
	assert.Equal(t, []FrontierReason{{Type: FrontierReasonGoalUnapproved, ThingID: goalID}}, plan.FrontierReasons)

	plan = stampFirstGoalAchieved(t, conn, plan)
	require.Equal(t, FrontierReviewable, plan.Frontier, "re-achievement binds the detached subtree")

	_, err = CreateEdge(conn, child.ID, plan.ID, CreateEdgeParams{Type: EdgeTypeChildOf})
	require.NoError(t, err)
	plan, err = GetThing(conn, plan.ID)
	require.NoError(t, err)
	assert.Equal(t, FrontierBlocked, plan.Frontier, "edge resurrection reopens verification")
	require.Len(t, plan.Goals, 1)
	assert.True(t, plan.Goals[0].IsStale)
	assert.Equal(t, []FrontierReason{{Type: FrontierReasonGoalUnapproved, ThingID: goalID}}, plan.FrontierReasons)
}

// TestFrontierTypeModel_CommittedSubtreeChangesKeepApprovalFresh pins the
// achieve-only boundary. Approved goals authorize execution, so adding or
// completing their committed work must not stale them and gate the remaining
// subtree.
func TestFrontierTypeModel_CommittedSubtreeChangesKeepApprovalFresh(t *testing.T) {
	_, conn := connForTest(t)
	plan := mkReady(t, conn, "approved plan")
	goalID := plan.Goals[0].ID

	child := mkTask(t, conn, "approved work", plan.ID)
	assert.False(t, goalByID(t, conn, plan.ID, goalID).IsStale, "adding approved work doesn't stale approval")
	assert.Contains(t, readyIDs(t, conn, plan.ID), child.ID, "the approved plan still hands out its task")

	setStatus(t, conn, child.ID, StatusDone)
	frontier, reasons := frontierOf(t, conn, plan.ID)
	assert.Equal(t, FrontierReady, frontier, "completed work leaves the approved plan ready for verification")
	assert.Empty(t, reasons)
	assert.False(t, goalByID(t, conn, plan.ID, goalID).IsStale, "completing approved work doesn't stale approval")
}

// TestFrontierTypeModel_TaskIsNeverReviewable: reviewable is the plan rollup.
// A task carries no goals, so "every own goal achieved" is vacuously true for
// it — without the plan test in the view every unblocked task would read
// reviewable and `ready` would come back empty.
func TestFrontierTypeModel_TaskIsNeverReviewable(t *testing.T) {
	_, conn := connForTest(t)
	f := newTypeModelFixture(t, conn)
	f.plan = stampFirstGoalApproved(t, conn, f.plan)

	frontier, _ := frontierOf(t, conn, f.t3.ID)
	assert.Equal(t, FrontierReady, frontier, "a goalless task under an approved plan is ready, not reviewable")

	// And it stays ready rather than flipping to reviewable once its own child
	// lands, which is the shape a plan WOULD flip on.
	setStatus(t, conn, f.t1a.ID, StatusDone)
	frontier, _ = frontierOf(t, conn, f.t1.ID)
	assert.Equal(t, FrontierReady, frontier, "a task whose only child landed is ready, not reviewable")
}

// TestFrontierTypeModel_ReadyLayersApplyToTasks: ready.go's own membership
// layers (the transitive blocks walk in global mode, the closure-local check in
// targeted mode, and the claim exclusion) key on nothing type-specific, so they
// have to behave for tasks the way they always have for plans. Nothing in
// ready.go forks by type — this is what says so.
func TestFrontierTypeModel_ReadyLayersApplyToTasks(t *testing.T) {
	_, conn := connForTest(t)
	f := newTypeModelFixture(t, conn)
	f.plan = stampFirstGoalApproved(t, conn, f.plan)
	require.ElementsMatch(t, []string{f.t1a.ID, f.t3.ID}, readyIDs(t, conn), "precondition")

	// Transitive blocks, global mode: far blocks near(done) blocks t3. t3 reads
	// frontier ready (its only direct blocker is terminal) but ready.go's
	// transitive walk still excludes it.
	near := mkThing(t, conn, "near")
	far := mkThing(t, conn, "far")
	link(t, conn, near.ID, f.t3.ID, EdgeTypeBlocks)
	link(t, conn, far.ID, near.ID, EdgeTypeBlocks)
	setStatus(t, conn, near.ID, StatusDone)

	frontier, _ := frontierOf(t, conn, f.t3.ID)
	assert.Equal(t, FrontierReady, frontier, "the view sees direct blockers only")
	assert.NotContains(t, readyIDs(t, conn), f.t3.ID, "the transitive walk excludes the task in global mode")

	// Targeted mode severs the chain at the done blocker, so the same task is
	// pickable toward its own plan.
	assert.Contains(t, readyIDs(t, conn, f.sub.ID), f.t3.ID, "targeted mode stops at the terminal blocker")

	// The targeted closure also reaches a task's live blocker outside the target
	// subtree, and hands that blocker out first.
	upstream := mkThing(t, conn, "upstream")
	link(t, conn, upstream.ID, f.t1a.ID, EdgeTypeBlocks)
	targeted := readyIDs(t, conn, f.plan.ID)
	assert.Contains(t, targeted, upstream.ID, "the closure pulls in the task's live blocker")
	assert.NotContains(t, targeted, f.t1a.ID, "the blocked task itself is not handed out")

	// A live claim takes the remaining task off the frontier without changing
	// its frontier value.
	_, err := SetClaim(conn, f.t3.ID)
	require.NoError(t, err)
	frontier, _ = frontierOf(t, conn, f.t3.ID)
	assert.Equal(t, FrontierReady, frontier, "a claim is a signal, not a frontier value")
	assert.NotContains(t, readyIDs(t, conn, f.sub.ID), f.t3.ID, "a claimed task is not handed out")
}

// TestFrontierTypeModel_UnapprovedAncestorGatesThroughTerminalIntermediate is
// the unapproved_ancestors analog of
// TestReadyAncestorBlockerGatesThroughDoneIntermediate: the gate descends
// through a done container, because that container's still-open decomposition
// is real work against the unsettled plan. A status filter creeping into the
// recursive step would silently stop gating here and nothing else would fail.
//
// The live descendant is a nested PLAN, not a task: invariant 2 requires a live
// plan-or-task parent, so a task can't be filed under a done container at all.
// A plan can — nothing constrains a plan's parentage — which makes it the only
// shape this case has.
func TestFrontierTypeModel_UnapprovedAncestorGatesThroughTerminalIntermediate(t *testing.T) {
	_, conn := connForTest(t)
	plan := mkDeclared(t, conn, "unapproved plan")
	mid := mkTask(t, conn, "mid", plan.ID)
	// Land mid before filing grand under it — the done gate rejects closing a
	// parent over an open child, but new work can land under a done container.
	setStatus(t, conn, mid.ID, StatusDone)
	grand := mkPlan(t, conn, "grand", "still-open decomposition")
	link(t, conn, grand.ID, mid.ID, EdgeTypeChildOf)

	frontier, reasons := frontierOf(t, conn, grand.ID)
	assert.Equal(t, FrontierBlocked, frontier, "a done intermediate does not release the subtree")
	assert.Equal(t, []FrontierReason{{Type: FrontierReasonAncestorUnapproved, ThingID: plan.ID}}, reasons)
	assert.NotContains(t, readyIDs(t, conn), grand.ID)

	stampFirstGoalApproved(t, conn, plan)
	frontier, reasons = frontierOf(t, conn, grand.ID)
	assert.Equal(t, FrontierReady, frontier, "approval reaches through the done intermediate too")
	assert.Empty(t, reasons)
	assert.Contains(t, readyIDs(t, conn), grand.ID)
}

// TestFrontierTypeModel_UnapprovedAncestorMultiParentGatesShared is the
// unapproved_ancestors analog of TestReadyAncestorBlockerMultiParentGatesShared:
// a task parented under both an approved and an unapproved plan is gated. Any
// unapproved ancestor gates, even when another parent path is clear — `ready`
// must not hand out work whose target is unsettled on some path.
func TestFrontierTypeModel_UnapprovedAncestorMultiParentGatesShared(t *testing.T) {
	_, conn := connForTest(t)
	approved := mkPlan(t, conn, "approved plan", "settled")
	unapproved := mkDeclared(t, conn, "unapproved plan")
	shared := mkTask(t, conn, "shared", approved.ID)
	link(t, conn, shared.ID, unapproved.ID, EdgeTypeChildOf)

	frontier, reasons := frontierOf(t, conn, shared.ID)
	assert.Equal(t, FrontierBlocked, frontier, "the unapproved parent gates the shared child")
	assert.Equal(t, []FrontierReason{{Type: FrontierReasonAncestorUnapproved, ThingID: unapproved.ID}}, reasons,
		"only the unapproved parent contributes a reason")
	assert.NotContains(t, readyIDs(t, conn), shared.ID)

	stampFirstGoalApproved(t, conn, unapproved)
	frontier, _ = frontierOf(t, conn, shared.ID)
	assert.Equal(t, FrontierReady, frontier, "both parents settled: the child is pickable")
}
