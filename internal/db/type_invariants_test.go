package db

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"zombiezen.com/go/sqlite"
)

func mkObservation(t *testing.T, conn *sqlite.Conn, title string) Thing {
	t.Helper()
	th, err := CreateThing(conn, CreateParams{Title: title})
	require.NoErrorf(t, err, "mkObservation(%s)", title)
	return th
}

// goalDecl is the one-goal payload the invariant-1 tests reuse.
func goalDecl() []GoalDeclaration {
	return []GoalDeclaration{{Outcome: "value delivered", Verification: "how you check"}}
}

// --- invariant 1: live goals require type "plan" ---------------------------

func TestGoalsOnObservationRefused(t *testing.T) {
	_, conn := connForTest(t)
	obs := mkObservation(t, conn, "noticed something")

	goals := goalDecl()
	_, _, err := UpdateThing(conn, obs.ID, UpdateParams{Goals: &goals})

	var goalsErr *GoalsRequirePlanError
	require.ErrorAs(t, err, &goalsErr)
	assert.Equal(t, "goals_require_plan", goalsErr.ErrorCode())
	assert.Equal(t, obs.ID, goalsErr.ThingID)
	assert.Equal(t, string(TypeObservation), goalsErr.Type)
	assert.Contains(t, goalsErr.Error(), `goals require type "plan" — set type in the same payload`)

	after, err := GetThing(conn, obs.ID)
	require.NoError(t, err)
	assert.Empty(t, after.Goals, "the refused write rolled the goal back")
}

func TestGoalsOnTaskRefused(t *testing.T) {
	_, conn := connForTest(t)
	plan := mkGoalless(t, conn, "the plan")
	task := mkTask(t, conn, "a step", plan.ID)

	goals := goalDecl()
	_, _, err := UpdateThing(conn, task.ID, UpdateParams{Goals: &goals})

	var goalsErr *GoalsRequirePlanError
	require.ErrorAs(t, err, &goalsErr)
	assert.Equal(t, string(TypeTask), goalsErr.Type)
	assert.Contains(t, goalsErr.Error(), `goals require type "plan" — set type in the same payload`)
}

// TestDemotingPlanWithLiveGoalsRefused covers the other direction of the same
// final state: the goals stay put and the type moves out from under them. The
// error names the live goals so the author knows exactly what to tombstone.
func TestDemotingPlanWithLiveGoalsRefused(t *testing.T) {
	_, conn := connForTest(t)
	plan, err := CreateThing(conn, CreateParams{Title: "shaped work", Goals: goalDecl()})
	require.NoError(t, err)
	require.Len(t, plan.Goals, 1)

	_, _, err = UpdateThing(conn, plan.ID, UpdateParams{Type: new(TypeObservation)})

	var goalsErr *GoalsRequirePlanError
	require.ErrorAs(t, err, &goalsErr)
	assert.Equal(t, []string{plan.Goals[0].ID}, goalsErr.GoalIDs, "the error names the live goals")

	after, err := GetThing(conn, plan.ID)
	require.NoError(t, err)
	assert.Equal(t, TypePlan, after.Type, "a refused demote writes nothing")
}

// TestPromoteAndDeclareGoalsInOnePayload is the authored fix the refusal names:
// type and goals land together, and the row keeps its id.
func TestPromoteAndDeclareGoalsInOnePayload(t *testing.T) {
	_, conn := connForTest(t)
	obs := mkObservation(t, conn, "noticed something")

	goals := goalDecl()
	updated, _, err := UpdateThing(conn, obs.ID, UpdateParams{Type: new(TypePlan), Goals: &goals})
	require.NoError(t, err)
	assert.Equal(t, obs.ID, updated.ID, "promotion is in place")
	assert.Equal(t, TypePlan, updated.Type)
	assert.Len(t, updated.Goals, 1)
}

// TestDemoteAndRemoveGoalsInOnePayload is the compound flow the plan requires:
// retype plus goal removal in one call, where neither half is legal alone.
func TestDemoteAndRemoveGoalsInOnePayload(t *testing.T) {
	_, conn := connForTest(t)
	plan, err := CreateThing(conn, CreateParams{Title: "shaped work", Goals: goalDecl()})
	require.NoError(t, err)
	require.Len(t, plan.Goals, 1)

	removal := []GoalDeclaration{{ID: new(plan.Goals[0].ID), Remove: true}}
	updated, _, err := UpdateThing(conn, plan.ID, UpdateParams{
		Type:  new(TypeObservation),
		Goals: &removal,
	})
	require.NoError(t, err)
	assert.Equal(t, TypeObservation, updated.Type)
	assert.Empty(t, updated.Goals)
}

// --- invariant 2: a live task needs a live plan-or-task parent -------------

func TestRootTaskRefused(t *testing.T) {
	_, conn := connForTest(t)

	_, err := CreateThing(conn, CreateParams{Title: "a step", Type: TypeTask})

	var parentErr *TaskParentError
	require.ErrorAs(t, err, &parentErr)
	assert.Equal(t, "task_parent_required", parentErr.ErrorCode())
	require.Len(t, parentErr.Tasks, 1)
	assert.Equal(t, "a step", parentErr.Tasks[0].Title)
	assert.Contains(t, parentErr.Error(), `give each one a live plan or task parent`)

	things, err := ListThings(conn, ListParams{})
	require.NoError(t, err)
	assert.Empty(t, things, "the refused create rolled back")
}

func TestTaskUnderObservationRefused(t *testing.T) {
	_, conn := connForTest(t)
	obs := mkObservation(t, conn, "noticed something")

	err := WithTx(conn, func() error {
		task, err := CreateThing(conn, CreateParams{Title: "a step", Type: TypeTask})
		if err != nil {
			return err
		}
		_, err = CreateEdge(conn, task.ID, obs.ID, CreateEdgeParams{Type: EdgeTypeChildOf})
		return err
	})

	var parentErr *TaskParentError
	require.ErrorAs(t, err, &parentErr)
	require.Len(t, parentErr.Tasks, 1)
	assert.Equal(t, "a step", parentErr.Tasks[0].Title)
}

// TestNewTaskAndLinkInOneTransaction is the flow no ordering can satisfy op by
// op: the link needs the id the create hands back, so the task is unparented
// the instant it is created and only the final state is legal.
func TestNewTaskAndLinkInOneTransaction(t *testing.T) {
	_, conn := connForTest(t)
	plan := mkGoalless(t, conn, "the plan")

	task := mkTask(t, conn, "a step", plan.ID)
	read, err := GetThing(conn, task.ID)
	require.NoError(t, err)
	assert.Equal(t, TypeTask, read.Type)
}

// TestTaskUnderTaskAllowed pins the settled nesting rule: tasks may nest under
// tasks, and child_of acyclicity roots the chain in a plan.
func TestTaskUnderTaskAllowed(t *testing.T) {
	_, conn := connForTest(t)
	plan := mkGoalless(t, conn, "the plan")
	outer := mkTask(t, conn, "outer step", plan.ID)
	inner := mkTask(t, conn, "inner step", outer.ID)

	read, err := GetThing(conn, inner.ID)
	require.NoError(t, err)
	assert.Equal(t, TypeTask, read.Type)
}

func TestUnlinkingLastQualifyingParentRefused(t *testing.T) {
	_, conn := connForTest(t)
	plan := mkGoalless(t, conn, "the plan")
	task := mkTask(t, conn, "a step", plan.ID)

	_, err := DeleteEdge(conn, task.ID, plan.ID, DeleteEdgeParams{Type: EdgeTypeChildOf})

	var parentErr *TaskParentError
	require.ErrorAs(t, err, &parentErr)
	require.Len(t, parentErr.Tasks, 1)
	assert.Equal(t, task.ID, parentErr.Tasks[0].ID)

	children, err := GetChildren(conn, plan.ID)
	require.NoError(t, err)
	assert.Len(t, children, 1, "the refused unlink left the edge in place")
}

// TestUnlinkingOneOfTwoQualifyingParentsAllowed: the invariant asks for a
// qualifying parent, not for this one.
func TestUnlinkingOneOfTwoQualifyingParentsAllowed(t *testing.T) {
	_, conn := connForTest(t)
	first := mkGoalless(t, conn, "first plan")
	second := mkGoalless(t, conn, "second plan")
	task := mkTask(t, conn, "a step", first.ID)
	_, err := CreateEdge(conn, task.ID, second.ID, CreateEdgeParams{Type: EdgeTypeChildOf})
	require.NoError(t, err)

	_, err = DeleteEdge(conn, task.ID, first.ID, DeleteEdgeParams{Type: EdgeTypeChildOf})
	require.NoError(t, err)
}

// TestRetypeAndUnlinkInOneTransaction is the guidance the unlink refusal gives,
// exercised: retype in the same call and the unlink lands.
func TestRetypeAndUnlinkInOneTransaction(t *testing.T) {
	_, conn := connForTest(t)
	plan := mkGoalless(t, conn, "the plan")
	task := mkTask(t, conn, "a step", plan.ID)

	err := WithTx(conn, func() error {
		if _, _, err := UpdateThing(conn, task.ID, UpdateParams{Type: new(TypeObservation)}); err != nil {
			return err
		}
		_, err := DeleteEdge(conn, task.ID, plan.ID, DeleteEdgeParams{Type: EdgeTypeChildOf})
		return err
	})
	require.NoError(t, err)

	after, err := GetThing(conn, task.ID)
	require.NoError(t, err)
	assert.Equal(t, TypeObservation, after.Type)
}

// TestRetypingPlanWithTaskChildrenRefused: the parent stops qualifying, so
// every task under it is stranded at once and the error names them together.
func TestRetypingPlanWithTaskChildrenRefused(t *testing.T) {
	_, conn := connForTest(t)
	plan := mkGoalless(t, conn, "the plan")
	first := mkTask(t, conn, "first step", plan.ID)
	second := mkTask(t, conn, "second step", plan.ID)

	_, _, err := UpdateThing(conn, plan.ID, UpdateParams{Type: new(TypeObservation)})

	var parentErr *TaskParentError
	require.ErrorAs(t, err, &parentErr)
	ids := make([]string, len(parentErr.Tasks))
	for i, task := range parentErr.Tasks {
		ids[i] = task.ID
	}
	assert.ElementsMatch(t, []string{first.ID, second.ID}, ids, "one error names every stranded child")
}

// TestRetypingPlanToTaskKeepsChildrenValid: tasks may nest under tasks, so
// demoting a plan to a task strands nothing — as long as the plan itself gets a
// parent in the same call.
func TestRetypingPlanToTaskKeepsChildrenValid(t *testing.T) {
	_, conn := connForTest(t)
	outerPlan := mkGoalless(t, conn, "outer plan")
	inner := mkGoalless(t, conn, "inner plan")
	step := mkTask(t, conn, "a step", inner.ID)

	err := WithTx(conn, func() error {
		if _, err := CreateEdge(conn, inner.ID, outerPlan.ID, CreateEdgeParams{Type: EdgeTypeChildOf}); err != nil {
			return err
		}
		_, _, err := UpdateThing(conn, inner.ID, UpdateParams{Type: new(TypeTask)})
		return err
	})
	require.NoError(t, err)

	after, err := GetThing(conn, step.ID)
	require.NoError(t, err)
	assert.Equal(t, TypeTask, after.Type, "the child is still a task, now under a task")
}

// --- cascades cannot orphan tasks ------------------------------------------

// TestCancelCascadePreservesBoundaryTaskUnderPlan: the boundary task survives
// the cancel under its other parent, which still qualifies.
func TestCancelCascadePreservesBoundaryTaskUnderPlan(t *testing.T) {
	_, conn := connForTest(t)
	closing := mkGoalless(t, conn, "closing plan")
	outside := mkGoalless(t, conn, "outside plan")
	task := mkTask(t, conn, "shared step", closing.ID)
	_, err := CreateEdge(conn, task.ID, outside.ID, CreateEdgeParams{Type: EdgeTypeChildOf})
	require.NoError(t, err)

	_, outcome, err := UpdateThing(conn, closing.ID, UpdateParams{
		Status:  new(StatusCanceled),
		Message: "not doing it",
	})
	require.NoError(t, err)
	require.Len(t, outcome.PreservedBoundaryDescendants, 1)

	after, err := GetThing(conn, task.ID)
	require.NoError(t, err)
	assert.Equal(t, StatusOpen, after.Status, "the boundary task survives")
}

// TestCancelCascadeRefusedWhenItWouldStrandBoundaryTask: the other parent is an
// observation, so canceling this one leaves the task with no plan whose ask it serves.
func TestCancelCascadeRefusedWhenItWouldStrandBoundaryTask(t *testing.T) {
	_, conn := connForTest(t)
	closing := mkGoalless(t, conn, "closing plan")
	outside := mkObservation(t, conn, "outside observation")
	task := mkTask(t, conn, "shared step", closing.ID)
	_, err := CreateEdge(conn, task.ID, outside.ID, CreateEdgeParams{Type: EdgeTypeChildOf})
	require.NoError(t, err)

	_, _, err = UpdateThing(conn, closing.ID, UpdateParams{
		Status:  new(StatusCanceled),
		Message: "not doing it",
	})

	var parentErr *TaskParentError
	require.ErrorAs(t, err, &parentErr)
	require.Len(t, parentErr.Tasks, 1)
	assert.Equal(t, task.ID, parentErr.Tasks[0].ID)

	after, err := GetThing(conn, closing.ID)
	require.NoError(t, err)
	assert.Equal(t, StatusOpen, after.Status, "the refused cancel wrote nothing")
}

// TestDeleteCascadeRefusedWhenItWouldStrandBoundaryTask: delete severs the
// boundary descendant's edge to the deleted root, which can strand it the same
// way a cancel can.
func TestDeleteCascadeRefusedWhenItWouldStrandBoundaryTask(t *testing.T) {
	_, conn := connForTest(t)
	deleting := mkGoalless(t, conn, "deleting plan")
	outside := mkObservation(t, conn, "outside observation")
	task := mkTask(t, conn, "shared step", deleting.ID)
	_, err := CreateEdge(conn, task.ID, outside.ID, CreateEdgeParams{Type: EdgeTypeChildOf})
	require.NoError(t, err)

	_, _, err = DeleteThing(conn, deleting.ID)

	var parentErr *TaskParentError
	require.ErrorAs(t, err, &parentErr)
	require.Len(t, parentErr.Tasks, 1)
	assert.Equal(t, task.ID, parentErr.Tasks[0].ID)

	_, err = GetThing(conn, deleting.ID)
	assert.NoError(t, err, "the refused delete wrote nothing")
}

// TestCancelCascadeClosesTasksInsideTheSubtree: an eligible task closes with
// its parent, so it stops being a live task and the invariant says nothing
// about it. The cascade is not blocked by its own work.
func TestCancelCascadeClosesTasksInsideTheSubtree(t *testing.T) {
	_, conn := connForTest(t)
	plan := mkGoalless(t, conn, "the plan")
	task := mkTask(t, conn, "a step", plan.ID)

	_, outcome, err := UpdateThing(conn, plan.ID, UpdateParams{
		Status:  new(StatusCanceled),
		Message: "not doing it",
	})
	require.NoError(t, err)
	require.Len(t, outcome.CascadedDescendants, 1)

	after, err := GetThing(conn, task.ID)
	require.NoError(t, err)
	assert.Equal(t, StatusCanceled, after.Status)
}

// TestReopeningTaskUnderTerminalParentRefused: the cancel cascade closed both,
// so reopening the task alone puts it back under a parent that is no longer
// live. The fix the error names — leave its parent open — means reopening both
// in one call, covered below.
func TestReopeningTaskUnderTerminalParentRefused(t *testing.T) {
	_, conn := connForTest(t)
	plan := mkGoalless(t, conn, "the plan")
	task := mkTask(t, conn, "a step", plan.ID)
	_, _, err := UpdateThing(conn, plan.ID, UpdateParams{Status: new(StatusCanceled), Message: "not doing it"})
	require.NoError(t, err)

	_, _, err = UpdateThing(conn, task.ID, UpdateParams{Status: new(StatusOpen)})

	var parentErr *TaskParentError
	require.ErrorAs(t, err, &parentErr)
	require.Len(t, parentErr.Tasks, 1)
	assert.Equal(t, task.ID, parentErr.Tasks[0].ID)
}

func TestReopeningTaskAndParentInOneTransaction(t *testing.T) {
	_, conn := connForTest(t)
	plan := mkGoalless(t, conn, "the plan")
	task := mkTask(t, conn, "a step", plan.ID)
	_, _, err := UpdateThing(conn, plan.ID, UpdateParams{Status: new(StatusCanceled), Message: "not doing it"})
	require.NoError(t, err)

	err = WithTx(conn, func() error {
		if _, _, err := UpdateThing(conn, task.ID, UpdateParams{Status: new(StatusOpen)}); err != nil {
			return err
		}
		_, _, err := UpdateThing(conn, plan.ID, UpdateParams{Status: new(StatusOpen)})
		return err
	})
	require.NoError(t, err, "the child may be reopened before the parent — only the end state is checked")
}

// TestLinkingIntoANonQualifyingParentRefused pins CreateEdge's own registration:
// the task already exists from an earlier transaction, so nothing else in this
// write would queue a check for it.
func TestLinkingIntoANonQualifyingParentRefused(t *testing.T) {
	_, conn := connForTest(t)
	taskID, _ := seedStrandedTask(t, conn)
	other := mkObservation(t, conn, "another observation")

	_, err := CreateEdge(conn, taskID, other.ID, CreateEdgeParams{Type: EdgeTypeChildOf})

	var parentErr *TaskParentError
	require.ErrorAs(t, err, &parentErr)
	require.Len(t, parentErr.Tasks, 1)
	assert.Equal(t, taskID, parentErr.Tasks[0].ID)
}

// TestBothInvariantsViolatedReportsGoalsFirst pins the reported precedence, so a
// reorder of the two checks does not silently change which error an author sees.
func TestBothInvariantsViolatedReportsGoalsFirst(t *testing.T) {
	_, conn := connForTest(t)
	plan, err := CreateThing(conn, CreateParams{Title: "shaped work", Goals: goalDecl()})
	require.NoError(t, err)
	mkTask(t, conn, "a step", plan.ID)

	// Demoting to observation breaks both at once: the goals are still live, and
	// the task child loses its qualifying parent.
	_, _, err = UpdateThing(conn, plan.ID, UpdateParams{Type: new(TypeObservation)})

	var goalsErr *GoalsRequirePlanError
	require.ErrorAs(t, err, &goalsErr, "invariant 1 is checked first")
	var parentErr *TaskParentError
	require.NotErrorAs(t, err, &parentErr)
}

// TestTwoGoalViolationsReportTheLowestID pins the sorted walk in
// checkGoalsRequirePlan. One `apply` batch runs in a single transaction, so two
// ops can each land goals on a non-plan and both register before the commit-time
// check. Only the first offending id is reported, and without the sort that id
// comes out of Go's randomized map iteration — an agent retrying an unchanged
// payload would see the named row move between runs.
func TestTwoGoalViolationsReportTheLowestID(t *testing.T) {
	_, conn := connForTest(t)
	first := mkObservation(t, conn, "one noticing")
	second := mkObservation(t, conn, "another noticing")

	lowest := min(first.ID, second.ID)

	// Ids are random, so run it repeatedly: an unsorted walk would have to lose
	// the coin flip every iteration to pass.
	for range 16 {
		err := WithTx(conn, func() error {
			goals := goalDecl()
			if _, _, err := UpdateThing(conn, first.ID, UpdateParams{Goals: &goals}); err != nil {
				return err
			}
			more := goalDecl()
			_, _, err := UpdateThing(conn, second.ID, UpdateParams{Goals: &more})
			return err
		})

		var goalsErr *GoalsRequirePlanError
		require.ErrorAs(t, err, &goalsErr)
		assert.Equal(t, lowest, goalsErr.ThingID, "the reported offender must not depend on map iteration order")
	}
}

// TestCreateGoalOnObservationRefused covers the exported CreateGoal directly.
// AuthorGoals and ReconcileGoals are the authoring entries callers normally
// reach, but CreateGoal is exported too, and a goal landing on a non-plan is a
// violation no matter which door it came through.
func TestCreateGoalOnObservationRefused(t *testing.T) {
	_, conn := connForTest(t)
	obs := mkObservation(t, conn, "noticed something")

	err := WithTx(conn, func() error {
		_, err := CreateGoal(conn, obs.ID, CreateGoalParams{Outcome: "value", Verification: "how"})
		return err
	})

	var goalsErr *GoalsRequirePlanError
	require.ErrorAs(t, err, &goalsErr)
	assert.Equal(t, obs.ID, goalsErr.ThingID)
}

// --- stored history is never revalidated -----------------------------------

// seedStrandedTask writes a task under an observation with raw SQL, bypassing
// every gate — the shape of a row that predates the invariants (or that a
// migration left behind). The gates must tolerate it on writes that do not
// touch what it violates.
func seedStrandedTask(t *testing.T, conn *sqlite.Conn) (taskID, parentID string) {
	t.Helper()
	obs := mkObservation(t, conn, "an observation")
	plan := mkGoalless(t, conn, "the plan")
	task := mkTask(t, conn, "a step", plan.ID)
	// Re-point the task at the observation without going through DeleteEdge or
	// CreateEdge, so no check is ever registered for it.
	require.NoError(t, Exec(conn,
		"UPDATE edges SET target_id = ? WHERE source_id = ? AND target_id = ? AND type = "+sqlEnum(EdgeTypeChildOf),
		obs.ID, task.ID, plan.ID))
	return task.ID, obs.ID
}

// seedGoalsOnNonPlan writes the invariant-1 counterpart: a row carrying live
// goals that is not a plan, demoted with raw SQL so no check was ever
// registered for it.
func seedGoalsOnNonPlan(t *testing.T, conn *sqlite.Conn) string {
	t.Helper()
	plan, err := CreateThing(conn, CreateParams{Title: "was shaped", Goals: goalDecl()})
	require.NoError(t, err)
	require.NoError(t, Exec(conn,
		"UPDATE things SET type = "+sqlEnum(TypeObservation)+" WHERE id = ?", plan.ID))
	return plan.ID
}

// TestEmptyGoalsPayloadAcceptedOnInconsistentRow pins the no-op class. An empty
// goals array is documented as changing nothing — omission never deletes — so
// it must behave like a title edit and leave a stored violation alone. Before
// this, the reconcile registered invariant 1 before noticing the payload was
// empty, so a no-op bricked on history it never touched.
func TestEmptyGoalsPayloadAcceptedOnInconsistentRow(t *testing.T) {
	_, conn := connForTest(t)
	thingID := seedGoalsOnNonPlan(t, conn)

	empty := []GoalDeclaration{}
	_, _, err := UpdateThing(conn, thingID, UpdateParams{Goals: &empty})
	assert.NoError(t, err)

	// The row is untouched: still non-plan, still carrying its goal.
	goals, err := GetGoals(conn, thingID)
	require.NoError(t, err)
	assert.Len(t, goals, 1, "an empty payload deletes nothing")
}

// TestNonEmptyGoalsPayloadStillChecksInconsistentRow is the other half: once a
// payload actually touches goals, the row is in play and the invariant applies.
func TestNonEmptyGoalsPayloadStillChecksInconsistentRow(t *testing.T) {
	_, conn := connForTest(t)
	thingID := seedGoalsOnNonPlan(t, conn)

	more := goalDecl()
	_, _, err := UpdateThing(conn, thingID, UpdateParams{Goals: &more})

	var goalsErr *GoalsRequirePlanError
	require.ErrorAs(t, err, &goalsErr)
}

func TestStoredInconsistentTaskAcceptsUnrelatedEdit(t *testing.T) {
	_, conn := connForTest(t)
	taskID, _ := seedStrandedTask(t, conn)

	updated, _, err := UpdateThing(conn, taskID, UpdateParams{Body: new(NewProseLiteral("fresh notes"))})
	require.NoError(t, err, "an unrelated edit must not brick on a pre-existing violation")
	assert.Equal(t, "fresh notes", updated.Body)
}

// TestStoredInconsistentTaskStillGatedOnItsOwnFields: tolerance is scoped to
// what the write touches. A write that moves the same row across the invariant
// is checked against final state like any other.
func TestStoredInconsistentTaskStillGatedOnItsOwnFields(t *testing.T) {
	_, conn := connForTest(t)
	taskID, parentID := seedStrandedTask(t, conn)

	_, err := DeleteEdge(conn, taskID, parentID, DeleteEdgeParams{Type: EdgeTypeChildOf})
	var parentErr *TaskParentError
	require.ErrorAs(t, err, &parentErr)
}

// TestCascadeClosedTaskStaysNarratable: the cascade closed the task and its
// plan together, so the task is terminal and out of invariant 2's reach. A
// re-asserted close carrying fresh narration must still land.
func TestCascadeClosedTaskStaysNarratable(t *testing.T) {
	_, conn := connForTest(t)
	plan := mkGoalless(t, conn, "the plan")
	task := mkTask(t, conn, "a step", plan.ID)
	_, _, err := UpdateThing(conn, plan.ID, UpdateParams{Status: new(StatusCanceled), Message: "not doing it"})
	require.NoError(t, err)

	_, _, err = UpdateThing(conn, task.ID, UpdateParams{
		Status:  new(StatusCanceled),
		Message: "for the record: superseded by the rewrite",
	})
	require.NoError(t, err, "a terminal task is out of the invariant, narration included")
}

// TestStoredStrandedTaskSurvivesParentEdit: the parent's title edit registers
// nothing, so its already-stranded task child is not dragged into a check the
// write never touched.
func TestStoredStrandedTaskSurvivesParentEdit(t *testing.T) {
	_, conn := connForTest(t)
	_, parentID := seedStrandedTask(t, conn)

	updated, _, err := UpdateThing(conn, parentID, UpdateParams{Title: new("renamed parent")})
	require.NoError(t, err, "an edit that cannot move a child across the invariant must not check it")
	assert.Equal(t, "renamed parent", updated.Title)
}

func TestStoredGoalsOnObservationAcceptsUnrelatedEdit(t *testing.T) {
	_, conn := connForTest(t)
	plan, err := CreateThing(conn, CreateParams{Title: "shaped work", Goals: goalDecl()})
	require.NoError(t, err)
	// Demote the row behind the gates' back, leaving goals on an observation.
	require.NoError(t, Exec(conn, "UPDATE things SET type = "+sqlEnum(TypeObservation)+" WHERE id = ?", plan.ID))

	updated, _, err := UpdateThing(conn, plan.ID, UpdateParams{Title: new("renamed")})
	require.NoError(t, err, "an unrelated edit must not brick on a pre-existing violation")
	assert.Equal(t, "renamed", updated.Title)

	// Closing it is a status write, which does not register invariant 1 either:
	// stored history stays closable.
	_, _, err = UpdateThing(conn, plan.ID, UpdateParams{Status: new(StatusCanceled), Message: "dropping it"})
	require.NoError(t, err)
}
