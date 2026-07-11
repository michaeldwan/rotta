package db

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"zombiezen.com/go/sqlite"

	"github.com/michaeldwan/things/internal/id"
)

// insertStamp appends a stamp on goalID via a raw INSERT — the stamp verb is a
// later leaf, so tests exercise the table directly, the same way goal_test
// tombstones via raw Exec. bound_digest is bound to the goal's current
// content_digest, exactly as CreateStamp does, so a stamp inserted here blesses
// the goal's text-as-of-now and reads fresh until the text moves.
func insertStamp(t *testing.T, conn *sqlite.Conn, goalID, verdict, note, actor string, createdAt int64) string {
	t.Helper()
	stampID := id.New()
	require.NoError(t, Exec(conn,
		"INSERT INTO stamps (id, goal_id, verdict, note, actor, session, host, bound_digest, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, (SELECT content_digest FROM goals WHERE id = ?), ?)",
		stampID, goalID, verdict, note, actor, "sess", "host", goalID, createdAt))
	return stampID
}

// A stamp records who vouched and against which text digest; the moment the goal
// text changes, the approval reads stale with no new stamp written. This is the
// leaf's headline condition end to end.
func TestStampBindsVersionAndStalenessDerives(t *testing.T) {
	_, conn := connForTest(t)
	thing := mkGoalless(t, conn, "goal owner")

	goal, err := CreateGoal(conn, thing.ID, CreateGoalParams{Outcome: "value delivered", Verification: "how you check"})
	require.NoError(t, err)

	// A fresh goal with no stamp reads declared and not stale.
	before, err := GetGoals(conn, thing.ID)
	require.NoError(t, err)
	require.Len(t, before, 1)
	assert.Equal(t, "declared", before[0].State, "no stamp -> declared")
	assert.False(t, before[0].IsStale, "no stamp -> nothing to go stale")
	assert.Empty(t, before[0].Verdict)
	assert.Empty(t, before[0].StampActor)

	// Approve it. The stamp binds bound_digest to the goal's current content_digest.
	insertStamp(t, conn, goal.ID, "approved", "", "reviewer", 1000)

	approved, err := GetGoals(conn, thing.ID)
	require.NoError(t, err)
	require.Len(t, approved, 1)
	assert.Equal(t, "approved", approved[0].State, "approved stamp -> approved state")
	assert.Equal(t, "approved", approved[0].Verdict)
	assert.False(t, approved[0].IsStale, "fresh approval is not stale")
	assert.Equal(t, "reviewer", approved[0].StampActor, "goals_current surfaces the stamping actor")

	// Edit the goal's outcome through the author path so content_digest recomputes;
	// the approval goes stale with no new stamp written.
	_, _, err = UpdateThing(conn, thing.ID, UpdateParams{
		Goals: &[]GoalDeclaration{{ID: new(goal.ID), Outcome: "a materially different value"}}})
	require.NoError(t, err)

	stale, err := GetGoals(conn, thing.ID)
	require.NoError(t, err)
	require.Len(t, stale, 1)
	assert.True(t, stale[0].IsStale, "editing the outcome makes the prior approval stale")
	assert.Equal(t, "approved", stale[0].State, "state is still approved — staleness is orthogonal to the gate")

	// No new stamp was written by the edit — exactly one stamp on the goal.
	assert.Equal(t, int64(1), scanInt(t, conn,
		"SELECT COUNT(*) FROM stamps WHERE goal_id = ? AND deleted_at IS NULL", goal.ID),
		"the edit wrote no stamp")
}

// Staleness tracks the reviewed text: a real outcome/verification edit re-opens
// an approval, a position-only edit does not, and reverting to exactly the
// approved text reads fresh again (the one revert case that does — the current
// approval still stands).
func TestGoalContentDigestStalenessSemantics(t *testing.T) {
	_, conn := connForTest(t)
	th := mkApprovedGoals(t, conn, "o")
	goalID := th.Goals[0].ID
	require.False(t, goalByID(t, conn, th.ID, goalID).IsStale, "fresh approval")

	// Position-only edit: digest untouched, approval survives.
	pos := 1
	_, _, err := UpdateThing(conn, th.ID, UpdateParams{
		Goals: &[]GoalDeclaration{{ID: new(goalID), Position: &pos}}})
	require.NoError(t, err)
	assert.False(t, goalByID(t, conn, th.ID, goalID).IsStale, "position-only edit does not re-open")

	// Verification edit: digest moves, approval goes stale.
	_, _, err = UpdateThing(conn, th.ID, UpdateParams{
		Goals: &[]GoalDeclaration{{ID: new(goalID), Verification: "v2"}}})
	require.NoError(t, err)
	assert.True(t, goalByID(t, conn, th.ID, goalID).IsStale, "editing verification re-opens the approval")

	// Revert to exactly the approved text: digest returns to the bound value, fresh.
	_, _, err = UpdateThing(conn, th.ID, UpdateParams{
		Goals: &[]GoalDeclaration{{ID: new(goalID), Verification: "o check"}}})
	require.NoError(t, err)
	assert.False(t, goalByID(t, conn, th.ID, goalID).IsStale, "reverting to the approved text reads fresh")
}

// A reject/unmet stamp carries a free-text note and drops the derived state back
// a gate: rejected -> declared, unmet -> approved. The latest live stamp wins.
func TestStampVerdictDerivesStateAndNote(t *testing.T) {
	_, conn := connForTest(t)
	thing := mkGoalless(t, conn, "goal owner")
	goal, err := CreateGoal(conn, thing.ID, CreateGoalParams{Outcome: "o", Verification: "v"})
	require.NoError(t, err)

	// Achieve, then unmet: the latest verdict drops the gate back to approved.
	insertStamp(t, conn, goal.ID, "achieved", "", "doer", 1000)
	insertStamp(t, conn, goal.ID, "unmet", "the check did not actually pass", "verifier", 2000)

	unmet, err := GetGoals(conn, thing.ID)
	require.NoError(t, err)
	require.Len(t, unmet, 1)
	assert.Equal(t, "unmet", unmet[0].Verdict, "latest live stamp wins")
	assert.Equal(t, "approved", unmet[0].State, "unmet drops achieved back to approved")
	assert.Equal(t, "the check did not actually pass", unmet[0].Note, "a reject/unmet stamp carries its note")

	// A later rejected stamp drops the gate to declared.
	insertStamp(t, conn, goal.ID, "rejected", "not the right outcome framing", "reviewer", 3000)
	rejected, err := GetGoals(conn, thing.ID)
	require.NoError(t, err)
	require.Len(t, rejected, 1)
	assert.Equal(t, "declared", rejected[0].State, "rejected drops the state to declared")
	assert.Equal(t, "not the right outcome framing", rejected[0].Note)
}

// Sequential update operations inside apply share one transaction. They can also
// share a wall-clock millisecond, so the second stamp must win by write order,
// not whichever random id happens to compare larger.
func TestStampWriteOrderPreservesLastVerdictInOneTransaction(t *testing.T) {
	_, conn := connForTest(t)
	thing, err := CreateThing(conn, CreateParams{
		Title:  "stamp order",
		Status: StatusPlanned,
		Goals:  []GoalDeclaration{{Outcome: "o", Verification: "v"}},
	})
	require.NoError(t, err)
	goalID := thing.Goals[0].ID

	err = WithTx(conn, func() error {
		if _, _, err := UpdateThing(conn, thing.ID, UpdateParams{
			Goals: &[]GoalDeclaration{{ID: new(goalID), Stamp: &StampInput{Verdict: "approved"}}},
		}); err != nil {
			return err
		}
		_, _, err := UpdateThing(conn, thing.ID, UpdateParams{
			Goals: &[]GoalDeclaration{{ID: new(goalID), Stamp: &StampInput{Verdict: "rejected"}}},
		})
		return err
	})
	require.NoError(t, err)

	// Equal timestamps reproduce the clock-resolution tie without a timing test.
	require.NoError(t, Exec(conn, "UPDATE stamps SET created_at = ? WHERE goal_id = ?", int64(1000), goalID))

	var writeOrders []int64
	require.NoError(t, Query(conn,
		"SELECT write_order FROM stamps WHERE goal_id = ? ORDER BY write_order", func(stmt *sqlite.Stmt) error {
			writeOrders = append(writeOrders, stmt.ColumnInt64(0))
			return nil
		}, goalID))
	assert.Equal(t, []int64{1, 2}, writeOrders)

	goals, err := GetGoals(conn, thing.ID)
	require.NoError(t, err)
	require.Len(t, goals, 1)
	assert.Equal(t, "rejected", goals[0].Verdict)
	assert.Equal(t, "declared", goals[0].State)
}

// CreateStamp is the one place every caller lands a stamp — the retired
// standalone `stamp` verb went through it, and so does the goals-payload
// reconcile in UpdateThing/goal.go. Its own guards (closed verdict enum,
// live-goal check) are the authority regardless of caller, so they're
// covered here rather than only at whichever CLI boundary happens to call in.
func TestCreateStampRejectsBadVerdictAndDeadGoal(t *testing.T) {
	_, conn := connForTest(t)
	thing := mkGoalless(t, conn, "goal owner")
	goal, err := CreateGoal(conn, thing.ID, CreateGoalParams{Outcome: "o", Verification: "v"})
	require.NoError(t, err)

	_, err = CreateStamp(conn, goal.ID, CreateStampParams{Verdict: Verdict("maybe")})
	var ve *ValidationError
	require.ErrorAs(t, err, &ve, "an unrecognized verdict is a validation error, not a landed row")
	assert.Equal(t, "verdict", ve.Field)

	_, err = CreateStamp(conn, "zzzznope0000000", CreateStampParams{Verdict: VerdictApproved})
	var nfe *NotFoundError
	require.ErrorAs(t, err, &nfe, "a nonexistent goal id is not-found, not a landed row")

	require.NoError(t, Exec(conn,
		"UPDATE goals SET deleted_at = ?, updated_at = ?, updated_by = ? WHERE id = ?",
		int64(1000), int64(1000), "editor", goal.ID))
	_, err = CreateStamp(conn, goal.ID, CreateStampParams{Verdict: VerdictApproved})
	require.ErrorAs(t, err, &nfe, "a tombstoned goal reads the same as a nonexistent one")
}
