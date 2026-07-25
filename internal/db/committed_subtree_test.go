package db

import (
	"fmt"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// TestCommittedSubtreeIgnoresCosmeticEditsButTracksStructuralChanges proves the
// thing trigger fires on structural change to a committed child — status,
// type, deleted_at — and ignores everything else, including same-status
// narration and a title or body rewrite. A committed child's title/body is
// neither the plan's goals nor its delivered code, so editing it can't move
// the outcome an achievement covers; reopening and reclosing it can.
func TestCommittedSubtreeIgnoresCosmeticEditsButTracksStructuralChanges(t *testing.T) {
	_, conn := connForTest(t)

	plan := mkReady(t, conn, "achieved plan")
	task := mkTask(t, conn, "finished task", plan.ID)
	setStatus(t, conn, task.ID, StatusDone)
	plan = stampFirstGoalAchieved(t, conn, plan)
	require.Equal(t, FrontierReviewable, plan.Frontier)

	version := func() int64 {
		return scanInt(t, conn, `SELECT COALESCE(
			(SELECT version FROM committed_subtree_versions WHERE thing_id = ?), 0)`, plan.ID)
	}
	assertPlanFresh := func() {
		t.Helper()
		got, err := GetThing(conn, plan.ID)
		require.NoError(t, err)
		require.Len(t, got.Goals, 1)
		assert.Equal(t, FrontierReviewable, got.Frontier)
		assert.False(t, got.Goals[0].IsStale)
	}

	baseline := version()

	_, _, err := UpdateThing(conn, task.ID, UpdateParams{Status: new(StatusDone), Message: "more close narration"})
	require.NoError(t, err)
	assert.Equal(t, baseline, version(), "same-status narration doesn't change the committed subtree")
	assertPlanFresh()

	newTitle := "corrected finished task"
	_, _, err = UpdateThing(conn, task.ID, UpdateParams{Title: &newTitle})
	require.NoError(t, err)
	assert.Equal(t, baseline, version(), "a title edit doesn't change the committed subtree")
	assertPlanFresh()

	_, _, err = UpdateThing(conn, task.ID, UpdateParams{Body: new(NewProseLiteral("corrected notes"))})
	require.NoError(t, err)
	assert.Equal(t, baseline, version(), "a body edit doesn't change the committed subtree")
	assertPlanFresh()

	_, _, err = UpdateThing(conn, task.ID, UpdateParams{Status: new(StatusOpen)})
	require.NoError(t, err)
	_, _, err = UpdateThing(conn, task.ID, UpdateParams{Status: new(StatusDone)})
	require.NoError(t, err)
	assert.Equal(t, baseline+2, version(), "reopening and reclosing a committed child changes the committed subtree")
	afterReclose, err := GetThing(conn, plan.ID)
	require.NoError(t, err)
	require.Len(t, afterReclose.Goals, 1)
	assert.Equal(t, FrontierBlocked, afterReclose.Frontier)
	assert.True(t, afterReclose.Goals[0].IsStale)
	assert.Equal(t, TargetSchemaVersion(), int(scanInt(t, conn, "PRAGMA user_version")))
}

// TestCommittedSubtreeTracksChildDeletion proves the thing trigger's deleted_at
// branch fires: soft-deleting a committed child is itself a structural change —
// the row the achievement covered no longer exists — so it advances the
// ancestor's committed-subtree version and stales the achievement.
func TestCommittedSubtreeTracksChildDeletion(t *testing.T) {
	_, conn := connForTest(t)

	plan := mkReady(t, conn, "achieved plan")
	task := mkTask(t, conn, "finished task", plan.ID)
	setStatus(t, conn, task.ID, StatusDone)
	plan = stampFirstGoalAchieved(t, conn, plan)
	require.Equal(t, FrontierReviewable, plan.Frontier)

	baseline := scanInt(t, conn, `SELECT COALESCE(
		(SELECT version FROM committed_subtree_versions WHERE thing_id = ?), 0)`, plan.ID)

	_, _, err := DeleteThing(conn, task.ID)
	require.NoError(t, err)

	assert.Equal(t, baseline+1, scanInt(t, conn,
		"SELECT version FROM committed_subtree_versions WHERE thing_id = ?", plan.ID),
		"deleting a committed child changes the committed subtree")
	got, err := GetThing(conn, plan.ID)
	require.NoError(t, err)
	require.Len(t, got.Goals, 1)
	assert.Equal(t, FrontierBlocked, got.Frontier)
	assert.True(t, got.Goals[0].IsStale)
	assert.Equal(t, TargetSchemaVersion(), int(scanInt(t, conn, "PRAGMA user_version")))
}

// TestCommittedSubtreeTracksNestedPlanGoalAuthorship proves that goal authorship
// in a nested plan advances the ancestor's committed-subtree version, while
// review stamps don't.
func TestCommittedSubtreeTracksNestedPlanGoalAuthorship(t *testing.T) {
	_, conn := connForTest(t)

	outer := mkReady(t, conn, "outer plan")
	nested := mkPlan(t, conn, "nested plan", "nested body")
	link(t, conn, nested.ID, outer.ID, EdgeTypeChildOf)
	nested = stampFirstGoalApproved(t, conn, nested)
	nested = stampFirstGoalAchieved(t, conn, nested)
	setStatus(t, conn, nested.ID, StatusDone)
	outer = stampFirstGoalAchieved(t, conn, outer)
	require.Equal(t, FrontierReviewable, outer.Frontier)

	version := func() int64 {
		return scanInt(t, conn, `SELECT COALESCE(
			(SELECT version FROM committed_subtree_versions WHERE thing_id = ?), 0)`, outer.ID)
	}
	assertOuterStale := func(wantVersion int64) {
		t.Helper()
		assert.Equal(t, wantVersion, version())
		got, err := GetThing(conn, outer.ID)
		require.NoError(t, err)
		require.Len(t, got.Goals, 1)
		assert.Equal(t, FrontierBlocked, got.Frontier)
		assert.True(t, got.Goals[0].IsStale)
		outer = stampFirstGoalAchieved(t, conn, got)
		require.Equal(t, FrontierReviewable, outer.Frontier)
	}

	wantVersion := version() + 1
	_, _, err := UpdateThing(conn, nested.ID, UpdateParams{Goals: &[]GoalDeclaration{{
		Outcome: "additional nested outcome", Verification: "additional nested check",
	}}})
	require.NoError(t, err)
	assertOuterStale(wantVersion)

	nested, err = GetThing(conn, nested.ID)
	require.NoError(t, err)
	require.Len(t, nested.Goals, 2)
	addedGoalID := nested.Goals[1].ID
	wantVersion++
	_, _, err = UpdateThing(conn, nested.ID, UpdateParams{Goals: &[]GoalDeclaration{{
		ID: new(addedGoalID), Outcome: "rewritten nested outcome",
	}}})
	require.NoError(t, err)
	assertOuterStale(wantVersion)

	beforeStamp := version()
	_, err = CreateStamp(conn, addedGoalID, CreateStampParams{Verdict: VerdictApproved})
	require.NoError(t, err)
	assert.Equal(t, beforeStamp, version(), "review stamps don't change committed work")

	wantVersion++
	_, _, err = UpdateThing(conn, nested.ID, UpdateParams{Goals: &[]GoalDeclaration{{
		ID: new(addedGoalID), Remove: true,
	}}})
	require.NoError(t, err)
	assertOuterStale(wantVersion)
}

// TestCommittedSubtreeTracksTypeConversion proves a type flip across the
// observation/task boundary is itself a committed-subtree change, in both
// directions: the thing trigger's predicate matches on either the old or the
// new type being task/plan, so promoting an observation to a task and later
// demoting it back both advance the ancestor's version and stale its
// achievement — a note becoming committed work, or committed work becoming a
// note, both change what the achievement covers.
func TestCommittedSubtreeTracksTypeConversion(t *testing.T) {
	_, conn := connForTest(t)

	plan := mkReady(t, conn, "achieved plan")
	obs := mkObservation(t, conn, "a note")
	link(t, conn, obs.ID, plan.ID, EdgeTypeChildOf)
	setStatus(t, conn, obs.ID, StatusDone)
	plan = stampFirstGoalAchieved(t, conn, plan)
	require.Equal(t, FrontierReviewable, plan.Frontier)

	version := func() int64 {
		return scanInt(t, conn, `SELECT COALESCE(
			(SELECT version FROM committed_subtree_versions WHERE thing_id = ?), 0)`, plan.ID)
	}
	assertPlanStale := func(wantVersion int64) {
		t.Helper()
		assert.Equal(t, wantVersion, version())
		got, err := GetThing(conn, plan.ID)
		require.NoError(t, err)
		require.Len(t, got.Goals, 1)
		assert.Equal(t, FrontierBlocked, got.Frontier)
		assert.True(t, got.Goals[0].IsStale)
		plan = stampFirstGoalAchieved(t, conn, got)
		require.Equal(t, FrontierReviewable, plan.Frontier)
	}

	wantVersion := version() + 1
	_, _, err := UpdateThing(conn, obs.ID, UpdateParams{Type: new(TypeTask)})
	require.NoError(t, err)
	assertPlanStale(wantVersion)

	wantVersion++
	_, _, err = UpdateThing(conn, obs.ID, UpdateParams{Type: new(TypeObservation)})
	require.NoError(t, err)
	assertPlanStale(wantVersion)
}

// TestFrontierScopesLongObservationWalkToRequestedParent proves the observation
// bridge is derived from the requested parent. The query-plan assertion prevents
// the committed-child walk from returning as a graph-wide recursive view.
func TestFrontierScopesLongObservationWalkToRequestedParent(t *testing.T) {
	_, conn := connForTest(t)

	target := mkReady(t, conn, "target")
	parentID := target.ID
	const depth = 128
	for i := range depth {
		observation := mkObservation(t, conn, fmt.Sprintf("observation %03d", i))
		link(t, conn, observation.ID, parentID, EdgeTypeChildOf)
		parentID = observation.ID
	}
	endpoint := mkPlan(t, conn, "committed endpoint", "endpoint body")
	link(t, conn, endpoint.ID, parentID, EdgeTypeChildOf)

	got, err := GetThing(conn, target.ID)
	require.NoError(t, err)
	assert.Equal(t, FrontierBlocked, got.Frontier)
	assert.Contains(t, got.FrontierReasons,
		FrontierReason{Type: FrontierReasonOpenChild, ThingID: endpoint.ID})

	unrelated := mkReady(t, conn, "unrelated lookup")
	unrelated, err = GetThing(conn, unrelated.ID)
	require.NoError(t, err)
	assert.Equal(t, FrontierReady, unrelated.Frontier)

	plan := strings.Join(explainQueryPlan(t, conn,
		"SELECT thing_id, type, source_id FROM frontier_reasons WHERE thing_id = '"+unrelated.ID+"'"), "\n")
	correlated := strings.Index(plan, "CORRELATED")
	walk := strings.Index(plan, "MATERIALIZE candidates")
	assert.GreaterOrEqual(t, correlated, 0, "the observation walk must be correlated")
	assert.Greater(t, walk, correlated,
		"the recursive candidates must be materialized inside the requested thing's subquery")
	assert.NotContains(t, plan, "SEARCH edges USING AUTOMATIC PARTIAL COVERING INDEX",
		"the recursive reason walk must probe child edges by target_id")
	assert.Equal(t, TargetSchemaVersion(), int(scanInt(t, conn, "PRAGMA user_version")))
}

// TestCommittedSubtreeMovingObservationBranchAdvancesBothPlans exercises the two
// write triggers used by the executing procedure's observation move. A branch
// with committed descendants leaves one plan and enters another in one
// transaction, so both plans' standing achievements must become stale.
func TestCommittedSubtreeMovingObservationBranchAdvancesBothPlans(t *testing.T) {
	_, conn := connForTest(t)
	oldPlan := mkReady(t, conn, "old plan")
	newPlan := mkReady(t, conn, "new plan")
	observation := mkObservation(t, conn, "review branch")
	committed := mkPlan(t, conn, "finished committed descendant", "child body")
	link(t, conn, committed.ID, observation.ID, EdgeTypeChildOf)
	setStatus(t, conn, committed.ID, StatusDone)
	link(t, conn, observation.ID, oldPlan.ID, EdgeTypeChildOf)

	oldPlan = stampFirstGoalAchieved(t, conn, oldPlan)
	newPlan = stampFirstGoalAchieved(t, conn, newPlan)
	require.Equal(t, FrontierReviewable, oldPlan.Frontier)
	require.Equal(t, FrontierReviewable, newPlan.Frontier)

	version := func(planID string) int64 {
		return scanInt(t, conn, `SELECT COALESCE(
			(SELECT version FROM committed_subtree_versions WHERE thing_id = ?), 0)`, planID)
	}
	oldVersion := version(oldPlan.ID)
	newVersion := version(newPlan.ID)

	require.NoError(t, WithTx(conn, func() error {
		if _, err := CreateEdge(conn, observation.ID, newPlan.ID, CreateEdgeParams{Type: EdgeTypeChildOf}); err != nil {
			return err
		}
		_, err := DeleteEdge(conn, observation.ID, oldPlan.ID, DeleteEdgeParams{Type: EdgeTypeChildOf})
		return err
	}))

	assert.Equal(t, oldVersion+1, version(oldPlan.ID), "removing the committed branch advances the old plan")
	assert.Equal(t, newVersion+1, version(newPlan.ID), "adding the committed branch advances the new plan")
	for _, plan := range []Thing{oldPlan, newPlan} {
		got, err := GetThing(conn, plan.ID)
		require.NoError(t, err)
		require.Len(t, got.Goals, 1)
		assert.Equal(t, FrontierBlocked, got.Frontier)
		assert.True(t, got.Goals[0].IsStale)
		assert.False(t, got.Goals[0].IsContentStale)
		assert.Equal(t, []FrontierReason{{Type: FrontierReasonGoalUnapproved, ThingID: got.Goals[0].ID}},
			got.FrontierReasons, "the terminal committed descendant adds no open-child reason")
	}
}
