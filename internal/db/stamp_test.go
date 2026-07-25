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
// tombstones via raw Exec. Both staleness keys are bound to their current values,
// exactly as CreateStamp does, so a stamp inserted here blesses the goal text and
// committed subtree as they stand now.
func insertStamp(t *testing.T, conn *sqlite.Conn, goalID, verdict, note, actor string, createdAt int64) string {
	t.Helper()
	stampID := id.New()
	require.NoError(t, Exec(conn,
		`INSERT INTO stamps
		 (id, goal_id, verdict, note, actor, session, bound_digest, bound_subtree_version, created_at)
		 VALUES (?, ?, ?, ?, ?, ?,
		   (SELECT content_digest FROM goals WHERE id = ?),
		   COALESCE((
		     SELECT v.version
		     FROM goals g
		     JOIN committed_subtree_versions v ON v.thing_id = g.thing_id
		     WHERE g.id = ?
		   ), 0), ?)`,
		stampID,
		goalID,
		verdict,
		note,
		actor,
		"sess",
		goalID,
		goalID,
		createdAt,
	))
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
	assert.False(t, before[0].IsContentStale)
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
	assert.False(t, approved[0].IsContentStale)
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
	assert.True(t, stale[0].IsContentStale, "callers can distinguish changed goal text from changed work")
	assert.Equal(t, "declared", stale[0].State, "the edit voided the approval, and state says so on its own")

	// No new stamp was written by the edit — exactly one stamp on the goal.
	assert.Equal(t, int64(1), scanInt(t, conn,
		"SELECT COUNT(*) FROM stamps WHERE goal_id = ? AND deleted_at IS NULL", goal.ID),
		"the edit wrote no stamp")
}

// goals_current.state folds both staleness axes in, so a reader gets the live
// answer from state alone instead of consulting is_stale beside it: an edited
// approved goal reads declared (the approval is genuinely void), and an achieved
// goal whose committed subtree moved reads approved (the achievement lapsed, the
// approval stands).
func TestGoalStateFoldsStaleness(t *testing.T) {
	t.Run("edited approval reads declared", func(t *testing.T) {
		_, conn := connForTest(t)
		th := mkApprovedGoals(t, conn, "value delivered")
		goalID := th.Goals[0].ID
		require.Equal(t, "approved", goalByID(t, conn, th.ID, goalID).State, "precondition: approved and fresh")

		_, _, err := UpdateThing(conn, th.ID, UpdateParams{
			Goals: &[]GoalDeclaration{{ID: new(goalID), Outcome: "a materially different value"}}})
		require.NoError(t, err)

		g := goalByID(t, conn, th.ID, goalID)
		assert.Equal(t, "declared", g.State, "the edit voided the approval")
		assert.True(t, g.IsStale)
		assert.True(t, g.IsContentStale)
	})

	t.Run("achievement whose committed subtree moved reads approved", func(t *testing.T) {
		_, conn := connForTest(t)
		plan := mkReady(t, conn, "achieved plan")
		first := mkTask(t, conn, "finished task", plan.ID)
		setStatus(t, conn, first.ID, StatusDone)
		plan = stampFirstGoalAchieved(t, conn, plan)
		goalID := plan.Goals[0].ID
		require.Equal(t, "achieved", goalByID(t, conn, plan.ID, goalID).State, "precondition: achieved")

		second := mkTask(t, conn, "more finished work", plan.ID)
		setStatus(t, conn, second.ID, StatusDone)

		g := goalByID(t, conn, plan.ID, goalID)
		assert.Equal(t, "approved", g.State, "the achievement lapsed; the approval it was built on stands")
		assert.True(t, g.IsStale)
		assert.False(t, g.IsContentStale, "the goal's own text never moved")
	})

	// The content check sits above the whole verdict map, not just above
	// achieved: an unmet stamp reads approved while it still covers the goal,
	// and the same edit voids it.
	t.Run("edited text voids an unmet stamp too", func(t *testing.T) {
		_, conn := connForTest(t)
		th := mkApprovedGoals(t, conn, "value delivered")
		goalID := th.Goals[0].ID
		_, err := CreateStamp(conn, goalID, CreateStampParams{Verdict: VerdictUnmet, Note: "not there yet"})
		require.NoError(t, err)
		require.Equal(t, "approved", goalByID(t, conn, th.ID, goalID).State, "precondition: unmet reads approved")

		_, _, err = UpdateThing(conn, th.ID, UpdateParams{
			Goals: &[]GoalDeclaration{{ID: new(goalID), Outcome: "a materially different value"}}})
		require.NoError(t, err)

		assert.Equal(t, "declared", goalByID(t, conn, th.ID, goalID).State)
	})

	// Both axes at once. The content check has to win: the goal text moved, so
	// there is no approval left to fall back to. Reading approved here would
	// hand a void approval back to the frontier as if it still stood.
	t.Run("edited text wins over a moved subtree", func(t *testing.T) {
		_, conn := connForTest(t)
		plan := mkReady(t, conn, "achieved plan")
		first := mkTask(t, conn, "finished task", plan.ID)
		setStatus(t, conn, first.ID, StatusDone)
		plan = stampFirstGoalAchieved(t, conn, plan)
		goalID := plan.Goals[0].ID
		require.Equal(t, "achieved", goalByID(t, conn, plan.ID, goalID).State, "precondition: achieved")

		second := mkTask(t, conn, "more finished work", plan.ID)
		setStatus(t, conn, second.ID, StatusDone)
		_, _, err := UpdateThing(conn, plan.ID, UpdateParams{
			Goals: &[]GoalDeclaration{{ID: new(goalID), Outcome: "a materially different value"}}})
		require.NoError(t, err)

		g := goalByID(t, conn, plan.ID, goalID)
		assert.Equal(t, "declared", g.State)
		assert.True(t, g.IsStale)
		assert.True(t, g.IsContentStale)
	})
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
		Status: StatusOpen,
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

// A blank-half-gated verdict (approved/achieved/unmet) cannot land on a goal
// that says only half of it, or nothing: CreateStamp must refuse when outcome
// and/or verification is blank or whitespace-only, and name which half is
// missing. unmet is gated alongside approved/achieved even though its meaning
// is backward, because goals_current maps unmet to state approved
// unconditionally — a blank-half unmet would leak the approved state the
// guard refuses. rejected is the one true exemption: it drops the goal to
// declared, so it must still succeed on a one-sided goal.
func TestCreateStampRejectsBlankHalfOnForwardVerdict(t *testing.T) {
	_, conn := connForTest(t)
	thing := mkGoalless(t, conn, "goal owner")

	cases := []struct {
		name         string
		outcome      string
		verification string
		wantSubstr   string
	}{
		{"blank outcome", "", "how you check", "blank outcome"},
		{"blank verification", "value delivered", "", "blank verification"},
		{"both blank", "", "", "blank outcome and a blank verification"},
		{"whitespace-only outcome", "   ", "how you check", "blank outcome"},
		{"whitespace-only verification", "value delivered", "\t\n ", "blank verification"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			goal, err := CreateGoal(conn, thing.ID, CreateGoalParams{Outcome: tc.outcome, Verification: tc.verification})
			require.NoError(t, err)

			for _, verdict := range []Verdict{VerdictApproved, VerdictAchieved, VerdictUnmet} {
				_, err := CreateStamp(conn, goal.ID, CreateStampParams{Verdict: verdict})
				var ve *ValidationError
				require.ErrorAsf(t, err, &ve, "%s stamp on a %s goal must be rejected", verdict, tc.name)
				assert.Contains(t, ve.Message, tc.wantSubstr)
			}

			// rejected is the one backward verdict exempt from the guard — it
			// drops the goal to declared, so it must still succeed on the same
			// one-sided/blank goal.
			_, err = CreateStamp(conn, goal.ID, CreateStampParams{Verdict: VerdictRejected})
			assert.NoError(t, err, "rejected must still land on a one-sided goal")
		})
	}
}

// A single update payload can carry a goal stamp and a status change together
// (UpdateThing runs the whole thing in one transaction). If the stamp guard
// fires on a blank-half goal, the whole update must roll back — the status
// change must not land alongside the refused stamp.
func TestUpdateThingRollsBackStatusWhenBlankHalfStampRejected(t *testing.T) {
	_, conn := connForTest(t)
	thing := mkGoalless(t, conn, "combined payload")
	goal, err := CreateGoal(conn, thing.ID, CreateGoalParams{Outcome: "value delivered", Verification: ""})
	require.NoError(t, err)
	goalID := goal.ID

	status := StatusDone
	_, _, err = UpdateThing(conn, thing.ID, UpdateParams{
		Status:  &status,
		Goals:   &[]GoalDeclaration{{ID: new(goalID), Stamp: &StampInput{Verdict: "approved"}}},
		Message: "shipping it",
	})
	var ve *ValidationError
	require.ErrorAs(t, err, &ve, "the blank-half guard must fire and refuse the whole update")
	assert.Contains(t, ve.Message, "blank verification")

	got, err := GetThing(conn, thing.ID)
	require.NoError(t, err)
	assert.Equal(t, StatusOpen, got.Status, "the status change must not land alongside the refused stamp")
	assert.Equal(t, "declared", got.Goals[0].State, "the stamp must not have landed either")
}

// The pure-stamp merge path — a goals[] entry that carries only {id, stamp}
// and never touches outcome/verification — reaches reconcileMatched's
// CreateStamp call directly, skipping editGoalFields entirely (goal.go's
// reconcileMatched). This is the migration-018 shape: a one-sided goal
// approved without ever being edited. Prove the guard fires there too, not
// only on a direct CreateStamp call.
func TestReconcileGoalsPureStampRejectsBlankHalf(t *testing.T) {
	_, conn := connForTest(t)
	thing := mkGoalless(t, conn, "goal owner")
	goal, err := CreateGoal(conn, thing.ID, CreateGoalParams{Outcome: "value delivered", Verification: ""})
	require.NoError(t, err)

	// ReconcileGoals runs in the caller's transaction (it registers the goals
	// type invariant there), so drive it inside one the way UpdateThing does.
	err = WithTx(conn, func() error {
		return ReconcileGoals(conn, thing.ID, []GoalDeclaration{
			{ID: new(goal.ID), Stamp: &StampInput{Verdict: string(VerdictApproved)}},
		}, 1000, "reviewer")
	})
	var ve *ValidationError
	require.ErrorAs(t, err, &ve, "a pure-stamp merge entry must not approve a one-sided goal")
	assert.Contains(t, ve.Message, "blank verification")

	goals, err := GetGoals(conn, thing.ID)
	require.NoError(t, err)
	require.Len(t, goals, 1)
	assert.Equal(t, "declared", goals[0].State, "the rejected stamp must not have landed")
}
