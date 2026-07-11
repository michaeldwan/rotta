package db

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"zombiezen.com/go/sqlite"
)

// CreateGoal appends: the first goal on a thing is position 1, the next is 2,
// and the position is computed over live goals only — a tombstoned predecessor
// does not inflate the next position.
// Goals authored in a create payload land in payload order at contiguous
// positions 1..N when no explicit position is given.
func TestCreateGoalsAuthorInPayloadOrder(t *testing.T) {
	_, conn := connForTest(t)
	th, err := CreateThing(conn, CreateParams{Title: "t", Status: StatusPlanned,
		Goals: []GoalDeclaration{{Outcome: "first", Verification: "fv"}, {Outcome: "second", Verification: "sv"}}})
	require.NoError(t, err)
	require.Len(t, th.Goals, 2)
	assert.Equal(t, []string{"first", "second"}, []string{th.Goals[0].Outcome, th.Goals[1].Outcome})
	assert.Equal(t, []int{1, 2}, []int{th.Goals[0].Position, th.Goals[1].Position})
}

// Explicit positions reorder the authored set and renumber it to a contiguous
// 1..N — the sparse/out-of-order input values are not persisted.
func TestCreateGoalsExplicitPositionReorders(t *testing.T) {
	_, conn := connForTest(t)
	two, one := 2, 1
	th, err := CreateThing(conn, CreateParams{Title: "t", Status: StatusPlanned,
		Goals: []GoalDeclaration{
			{Outcome: "late", Verification: "v", Position: &two},
			{Outcome: "early", Verification: "v", Position: &one},
		}})
	require.NoError(t, err)
	require.Len(t, th.Goals, 2)
	assert.Equal(t, []string{"early", "late"}, []string{th.Goals[0].Outcome, th.Goals[1].Outcome})
	assert.Equal(t, []int{1, 2}, []int{th.Goals[0].Position, th.Goals[1].Position})
}

// mkApprovedGoals creates a planned thing with the given outcomes, each authored
// as a goal and stamped approved — the "all goals reviewed" starting point the
// merge tests edit from. Returns the thing (goals in position order) so callers
// can read the goal ids.
func mkApprovedGoals(t *testing.T, conn *sqlite.Conn, outcomes ...string) Thing {
	t.Helper()
	decls := make([]GoalDeclaration, len(outcomes))
	for i, o := range outcomes {
		decls[i] = GoalDeclaration{Outcome: o, Verification: o + " check"}
	}
	th, err := CreateThing(conn, CreateParams{Title: "t", Status: StatusPlanned, Goals: decls})
	require.NoError(t, err)
	for _, g := range th.Goals {
		_, err := CreateStamp(conn, g.ID, CreateStampParams{Verdict: VerdictApproved})
		require.NoError(t, err)
	}
	return th
}

// goalByID returns the live goal (with derived state) matching id, failing the
// test if it is not among the thing's live goals.
func goalByID(t *testing.T, conn *sqlite.Conn, thingID, goalID string) Goal {
	t.Helper()
	goals, err := GetGoals(conn, thingID)
	require.NoError(t, err)
	for _, g := range goals {
		if g.ID == goalID {
			return g
		}
	}
	require.Failf(t, "goal not found", "goal %s not live on thing %s", goalID, thingID)
	return Goal{}
}

// An id-matched prose edit re-opens ONLY that goal: its content_digest moves past
// the approval's bound_digest so it reads stale, while the siblings it doesn't
// name keep their identity, approval, and freshness. (Condition 1.)
func TestReconcileEditByIDReopensOnlyThatGoal(t *testing.T) {
	_, conn := connForTest(t)
	th := mkApprovedGoals(t, conn, "g1", "g2", "g3")
	g1, g2, g3 := th.Goals[0].ID, th.Goals[1].ID, th.Goals[2].ID

	_, _, err := UpdateThing(conn, th.ID, UpdateParams{
		Goals: &[]GoalDeclaration{{ID: new(g1), Outcome: "g1 rewritten"}}})
	require.NoError(t, err)

	edited := goalByID(t, conn, th.ID, g1)
	assert.Equal(t, "g1 rewritten", edited.Outcome)
	assert.True(t, edited.IsStale, "the edited goal re-opens for re-review")

	for _, id := range []string{g2, g3} {
		sib := goalByID(t, conn, th.ID, id)
		assert.Equal(t, "approved", sib.State, "an unnamed sibling keeps its approval")
		assert.False(t, sib.IsStale, "an unnamed sibling stays fresh")
	}
}

// A no-id entry appends a fresh declared goal at the end; the existing goals are
// untouched. (Condition 2.)
func TestReconcileAppendNoID(t *testing.T) {
	_, conn := connForTest(t)
	th := mkApprovedGoals(t, conn, "g1", "g2")

	_, _, err := UpdateThing(conn, th.ID, UpdateParams{
		Goals: &[]GoalDeclaration{{Outcome: "g3", Verification: "g3 check"}}})
	require.NoError(t, err)

	goals, err := GetGoals(conn, th.ID)
	require.NoError(t, err)
	require.Len(t, goals, 3)
	assert.Equal(t, "g3", goals[2].Outcome, "the append lands at the end")
	assert.Equal(t, []int{1, 2, 3}, []int{goals[0].Position, goals[1].Position, goals[2].Position})
	assert.Equal(t, "declared", goals[2].State, "an appended goal is declared")
	for _, g := range goals[:2] {
		assert.Equal(t, "approved", g.State, "existing goals keep their approval")
	}
}

// {id, remove:true} tombstones only the named goal, closes the stored-order
// gap, and leaves omitted goals alone. (Condition 3.)
func TestReconcileRemoveByID(t *testing.T) {
	_, conn := connForTest(t)
	th := mkApprovedGoals(t, conn, "g1", "g2", "g3")
	g2 := th.Goals[1].ID

	// The payload names only g2 (remove) — g1 and g3 are omitted entirely.
	_, _, err := UpdateThing(conn, th.ID, UpdateParams{
		Goals: &[]GoalDeclaration{{ID: new(g2), Remove: true}}})
	require.NoError(t, err)

	goals, err := GetGoals(conn, th.ID)
	require.NoError(t, err)
	require.Len(t, goals, 2, "only g2 is gone; the omitted g1/g3 survive")
	assert.Equal(t, []string{"g1", "g3"}, []string{goals[0].Outcome, goals[1].Outcome})
	assert.Equal(t, []int{1, 2}, []int{goals[0].Position, goals[1].Position})
}

// A bare {id} entry mutates nothing and is an error, not a silent no-op.
// (Condition 5.)
func TestReconcileBareIDErrors(t *testing.T) {
	_, conn := connForTest(t)
	th := mkApprovedGoals(t, conn, "g1")
	_, _, err := UpdateThing(conn, th.ID, UpdateParams{
		Goals: &[]GoalDeclaration{{ID: new(th.Goals[0].ID)}}})
	require.Error(t, err)
	var ve *ValidationError
	require.ErrorAs(t, err, &ve)
	assert.Contains(t, ve.Message, "mutates nothing")
}

// An id that names no live goal on the thing errors.
func TestReconcileUnknownIDErrors(t *testing.T) {
	_, conn := connForTest(t)
	th := mkApprovedGoals(t, conn, "g1")
	_, _, err := UpdateThing(conn, th.ID, UpdateParams{
		Goals: &[]GoalDeclaration{{ID: new("nosuchgoalid00000"), Outcome: "x"}}})
	require.Error(t, err)
	var ve *ValidationError
	require.ErrorAs(t, err, &ve)
	assert.Contains(t, ve.Message, "unknown goal id")
}

// A stamp entry records an append-only verdict on the named goal, moving its
// derived state. The goal starts unstamped (declared). (Condition 4, first half.)
func TestReconcileStampByID(t *testing.T) {
	_, conn := connForTest(t)
	th, err := CreateThing(conn, CreateParams{Title: "t", Status: StatusPlanned,
		Goals: []GoalDeclaration{{Outcome: "g1", Verification: "g1 check"}}})
	require.NoError(t, err)
	require.Equal(t, "declared", goalByID(t, conn, th.ID, th.Goals[0].ID).State)

	_, _, err = UpdateThing(conn, th.ID, UpdateParams{
		Goals: &[]GoalDeclaration{{ID: new(th.Goals[0].ID), Stamp: &StampInput{Verdict: "approved"}}}})
	require.NoError(t, err)
	assert.Equal(t, "approved", goalByID(t, conn, th.ID, th.Goals[0].ID).State)
}

// A combined edit+stamp applies the edit first (recomputing content_digest), then
// binds the stamp to the post-edit digest — so the goal reads approved and NOT
// stale afterward. (Condition 4, second half: "revise and approve the revision".)
// The goal starts unstamped, so the merge's stamp is the only one and this
// isolates the bind-after-edit ordering.
func TestReconcileEditThenStampBindsBumpedVersion(t *testing.T) {
	_, conn := connForTest(t)
	th, err := CreateThing(conn, CreateParams{Title: "t", Status: StatusPlanned,
		Goals: []GoalDeclaration{{Outcome: "g1", Verification: "g1 check"}}})
	require.NoError(t, err)

	_, _, err = UpdateThing(conn, th.ID, UpdateParams{
		Goals: &[]GoalDeclaration{{ID: new(th.Goals[0].ID), Outcome: "g1 revised", Stamp: &StampInput{Verdict: "approved"}}}})
	require.NoError(t, err)

	g := goalByID(t, conn, th.ID, th.Goals[0].ID)
	assert.Equal(t, "g1 revised", g.Outcome)
	assert.False(t, g.IsStale, "approving the revision leaves it fresh, not stale")
	assert.Equal(t, "approved", g.State)
}

// A position-only edit inserts the moved goal into an occupied position,
// shifting its siblings while leaving the goal's approval fresh.
func TestReconcilePositionOnlyEditInsertsAndShifts(t *testing.T) {
	tests := []struct {
		name      string
		goalIndex int
		position  int
		want      []string
	}{
		{
			name:      "move backward into occupied position",
			goalIndex: 2,
			position:  2,
			want:      []string{"g1", "g3", "g2"},
		},
		{
			name:      "move forward to last position",
			goalIndex: 0,
			position:  3,
			want:      []string{"g2", "g3", "g1"},
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			_, conn := connForTest(t)
			th := mkApprovedGoals(t, conn, "g1", "g2", "g3")
			_, _, err := UpdateThing(conn, th.ID, UpdateParams{
				Goals: &[]GoalDeclaration{{ID: new(th.Goals[tt.goalIndex].ID), Position: &tt.position}}})
			require.NoError(t, err)

			goals, err := GetGoals(conn, th.ID)
			require.NoError(t, err)
			assert.Equal(t, tt.want, []string{goals[0].Outcome, goals[1].Outcome, goals[2].Outcome})
			assert.Equal(t, []int{1, 2, 3}, []int{goals[0].Position, goals[1].Position, goals[2].Position})
			g := goalByID(t, conn, th.ID, th.Goals[tt.goalIndex].ID)
			assert.False(t, g.IsStale, "a position-only edit leaves content_digest intact, so the approval survives")
			assert.Equal(t, "approved", g.State)
		})
	}
}

// Removing a goal closes its stored-order gap, so the fresh read exposes the
// same contiguous positions without a derived rank. (Condition 6.)
func TestReconcilePositionsStayContiguousAfterRemove(t *testing.T) {
	_, conn := connForTest(t)
	th := mkApprovedGoals(t, conn, "g1", "g2", "g3")

	// Remove the middle goal; application code closes its position-2 gap.
	_, _, err := UpdateThing(conn, th.ID, UpdateParams{
		Goals: &[]GoalDeclaration{{ID: new(th.Goals[1].ID), Remove: true}}})
	require.NoError(t, err)

	goals, err := GetGoals(conn, th.ID)
	require.NoError(t, err)
	require.Len(t, goals, 2)
	assert.Equal(t, []int{1, 2}, []int{goals[0].Position, goals[1].Position}, "stored positions stay contiguous")
	assert.Equal(t, []string{"g1", "g3"}, []string{goals[0].Outcome, goals[1].Outcome})
}

// A reorder request names a DISPLAY position, but sync can leave two live goals
// sharing the same stored `position` — each device computed nextGoalPosition
// (MAX+1) offline, and the merge keeps both rows. The reorder must move the goal
// by its ranked slot, not the raw stored column: moving the second-displayed goal
// to slot 1 must actually move it, even though its raw stored position already
// reads 1 (which would no-op a raw compare). Regression for that.
func TestReconcileReorderUnderDuplicateStoredPositions(t *testing.T) {
	_, conn := connForTest(t)
	th := mkApprovedGoals(t, conn, "g1", "g2")

	// Simulate the post-sync collision: force both live goals to stored position 1.
	require.NoError(t, Exec(conn,
		"UPDATE goals SET position = 1 WHERE thing_id = ? AND deleted_at IS NULL", th.ID))

	// GetGoals ranks by (position, id) via ROW_NUMBER, so display order is
	// deterministic even with both rows stored at position 1.
	before, err := GetGoals(conn, th.ID)
	require.NoError(t, err)
	require.Len(t, before, 2)
	second := before[1]

	// Move the second-displayed goal to display position 1.
	pos := 1
	_, _, err = UpdateThing(conn, th.ID, UpdateParams{
		Goals: &[]GoalDeclaration{{ID: new(second.ID), Position: &pos}}})
	require.NoError(t, err)

	after, err := GetGoals(conn, th.ID)
	require.NoError(t, err)
	require.Len(t, after, 2)
	assert.Equal(t, second.ID, after[0].ID, "the reorder actually moved the goal to the front")

	// The collision is repaired: stored positions are contiguous 1..N again.
	var rawPos []int
	require.NoError(t, Query(conn,
		"SELECT position FROM goals WHERE thing_id = ? AND deleted_at IS NULL ORDER BY position, id",
		func(s *sqlite.Stmt) error { rawPos = append(rawPos, int(s.ColumnInt64(0))); return nil }, th.ID))
	assert.Equal(t, []int{1, 2}, rawPos, "stored positions renumbered contiguous")
}

// A reorder bumps updated_at only on the goals it actually moves, not every live
// goal — so it doesn't widen the whole-row-LWW window onto unmoved goals (their
// prose stays theirs to lose to a concurrent edit, not the reorder's).
func TestReconcileReorderWritesOnlyMovedGoals(t *testing.T) {
	_, conn := connForTest(t)
	th := mkApprovedGoals(t, conn, "g1", "g2", "g3", "g4")

	// Stamp every goal's updated_at to a known sentinel so a later bump is visible.
	require.NoError(t, Exec(conn,
		"UPDATE goals SET updated_at = 1 WHERE thing_id = ? AND deleted_at IS NULL", th.ID))

	// Move g3 (rank 3) to rank 2: only g2 and g3 change slots.
	pos := 2
	_, _, err := UpdateThing(conn, th.ID, UpdateParams{
		Goals: &[]GoalDeclaration{{ID: new(th.Goals[2].ID), Position: &pos}}})
	require.NoError(t, err)

	ua := map[string]int64{}
	require.NoError(t, Query(conn,
		"SELECT outcome, updated_at FROM goals WHERE thing_id = ? AND deleted_at IS NULL",
		func(s *sqlite.Stmt) error { ua[s.ColumnText(0)] = s.ColumnInt64(1); return nil }, th.ID))
	assert.Equal(t, int64(1), ua["g1"], "g1 didn't move; updated_at untouched")
	assert.Equal(t, int64(1), ua["g4"], "g4 didn't move; updated_at untouched")
	assert.NotEqual(t, int64(1), ua["g2"], "g2 shifted a slot; updated_at bumped")
	assert.NotEqual(t, int64(1), ua["g3"], "g3 moved; updated_at bumped")
}

// The create paths reject the merge-only fields: a fresh thing has no goal to
// match, so id/stamp/remove on a create is a payload error, not silently ignored.
func TestAuthorGoalsRejectsMergeFields(t *testing.T) {
	_, conn := connForTest(t)
	for name, decl := range map[string]GoalDeclaration{
		"id":     {ID: new("whatever"), Outcome: "o", Verification: "v"},
		"stamp":  {Outcome: "o", Verification: "v", Stamp: &StampInput{Verdict: "approved"}},
		"remove": {Outcome: "o", Verification: "v", Remove: true},
	} {
		t.Run(name, func(t *testing.T) {
			_, err := CreateThing(conn, CreateParams{Title: "t", Status: StatusPlanned,
				Goals: []GoalDeclaration{decl}})
			require.Error(t, err)
			var ve *ValidationError
			require.ErrorAs(t, err, &ve)
			assert.Contains(t, ve.Field, "goals."+name)
		})
	}
}

// AuthorGoals rejects a blank or whitespace-only outcome/verification on
// create — the CLI schema's NonBlankPattern already catches this, but
// AuthorGoals is a db-layer entry any caller reaches, so it enforces the same
// invariant itself rather than trusting the schema ran first.
func TestAuthorGoalsRejectsBlankFields(t *testing.T) {
	_, conn := connForTest(t)
	for name, decl := range map[string]GoalDeclaration{
		"outcome":      {Outcome: "   ", Verification: "v"},
		"verification": {Outcome: "o", Verification: "   "},
	} {
		t.Run(name, func(t *testing.T) {
			_, err := CreateThing(conn, CreateParams{Title: "t", Status: StatusPlanned,
				Goals: []GoalDeclaration{decl}})
			require.Error(t, err)
			var ve *ValidationError
			require.ErrorAs(t, err, &ve)
			assert.Contains(t, ve.Field, "goals.0."+name)
		})
	}
}

// A payload that names the same goal id twice is contradictory and rejected
// whole — otherwise a remove ahead of an edit would leave the edit silently
// writing a tombstoned row (the live-goal snapshot is taken once, up front).
func TestReconcileDuplicateIDErrors(t *testing.T) {
	_, conn := connForTest(t)
	th := mkApprovedGoals(t, conn, "g1", "g2")
	g1 := th.Goals[0].ID
	_, _, err := UpdateThing(conn, th.ID, UpdateParams{
		Goals: &[]GoalDeclaration{{ID: new(g1), Remove: true}, {ID: new(g1), Outcome: "x"}}})
	require.Error(t, err)
	var ve *ValidationError
	require.ErrorAs(t, err, &ve)
	assert.Contains(t, ve.Message, "more than once")

	// The whole update rolled back: g1 is still live and unedited.
	goals, err := GetGoals(conn, th.ID)
	require.NoError(t, err)
	assert.Len(t, goals, 2, "the contradictory payload mutated nothing")
	assert.Equal(t, "g1", goalByID(t, conn, th.ID, g1).Outcome)
}

// Remove is exclusive: combining it with an edit (or stamp, or position) on the
// same entry is a contradictory request and errors.
func TestReconcileRemoveWithEditErrors(t *testing.T) {
	_, conn := connForTest(t)
	th := mkApprovedGoals(t, conn, "g1", "g2")
	_, _, err := UpdateThing(conn, th.ID, UpdateParams{
		Goals: &[]GoalDeclaration{{ID: new(th.Goals[0].ID), Outcome: "x", Remove: true}}})
	require.Error(t, err)
	var ve *ValidationError
	require.ErrorAs(t, err, &ve)
	assert.Contains(t, ve.Message, "exclusive")
}

// An append may carry an explicit position. It inserts before the goal already
// there and shifts that goal and every later sibling.
func TestReconcileAppendWithExplicitPosition(t *testing.T) {
	_, conn := connForTest(t)
	th := mkApprovedGoals(t, conn, "g1", "g2")
	one := 1
	_, _, err := UpdateThing(conn, th.ID, UpdateParams{
		Goals: &[]GoalDeclaration{{Outcome: "g0", Verification: "g0 check", Position: &one}}})
	require.NoError(t, err)

	goals, err := GetGoals(conn, th.ID)
	require.NoError(t, err)
	require.Len(t, goals, 3)
	assert.Equal(t, []string{"g0", "g1", "g2"}, []string{goals[0].Outcome, goals[1].Outcome, goals[2].Outcome})
	assert.Equal(t, []int{1, 2, 3}, []int{goals[0].Position, goals[1].Position, goals[2].Position})
}

// An append with a blank outcome or verification is rejected at the storage
// layer (the schema catches it on the CLI path; ReconcileGoals is reachable by
// any db caller).
func TestReconcileAppendRequiresNonBlank(t *testing.T) {
	_, conn := connForTest(t)
	th := mkApprovedGoals(t, conn, "g1")
	_, _, err := UpdateThing(conn, th.ID, UpdateParams{
		Goals: &[]GoalDeclaration{{Outcome: "only outcome"}}})
	require.Error(t, err)
	var ve *ValidationError
	require.ErrorAs(t, err, &ve)
	assert.Contains(t, ve.Message, "non-blank")
}

// An id-matched edit rejects a whitespace-only outcome or verification — the
// same non-blank invariant reconcileAppend and AuthorGoals enforce, applied to
// editGoalFields (the in-place edit path).
func TestReconcileEditRejectsBlankField(t *testing.T) {
	for name, decl := range map[string]func(id string) GoalDeclaration{
		"outcome":      func(id string) GoalDeclaration { return GoalDeclaration{ID: new(id), Outcome: "   "} },
		"verification": func(id string) GoalDeclaration { return GoalDeclaration{ID: new(id), Verification: "   "} },
	} {
		t.Run(name, func(t *testing.T) {
			_, conn := connForTest(t)
			th := mkApprovedGoals(t, conn, "g1")
			g1 := th.Goals[0].ID
			_, _, err := UpdateThing(conn, th.ID, UpdateParams{Goals: &[]GoalDeclaration{decl(g1)}})
			require.Error(t, err)
			var ve *ValidationError
			require.ErrorAs(t, err, &ve)
			assert.Contains(t, ve.Field, "goals.0."+name)

			// The rejected edit left the goal untouched.
			g := goalByID(t, conn, th.ID, g1)
			assert.Equal(t, "g1", g.Outcome)
			assert.Equal(t, "g1 check", g.Verification)
		})
	}
}

// A legitimate single-field edit — set only outcome, omit verification — still
// succeeds and leaves verification unchanged. This is the companion to
// TestReconcileEditRejectsBlankField: the omit-one-field path must keep
// working after the whitespace guard was added.
func TestReconcileEditSingleFieldLeavesOtherUnchanged(t *testing.T) {
	_, conn := connForTest(t)
	th := mkApprovedGoals(t, conn, "g1")
	g1 := th.Goals[0].ID

	_, _, err := UpdateThing(conn, th.ID, UpdateParams{
		Goals: &[]GoalDeclaration{{ID: new(g1), Outcome: "g1 rewritten"}}})
	require.NoError(t, err)

	g := goalByID(t, conn, th.ID, g1)
	assert.Equal(t, "g1 rewritten", g.Outcome)
	assert.Equal(t, "g1 check", g.Verification, "omitted verification stays as it was")
}

// mkGoalless creates a bare observed thing with no goals, for the goal/stamp
// tests that author goals themselves — mkThing now seeds one declared goal
// (the declaration gate), which would shift the positions and counts these
// tests assert.
func mkGoalless(t *testing.T, conn *sqlite.Conn, title string) Thing {
	t.Helper()
	thing, err := CreateThing(conn, CreateParams{Title: title, Body: NewProseLiteral(title + " body")})
	require.NoError(t, err, "create goalless thing")
	return thing
}

func TestCreateGoalAppendsPosition(t *testing.T) {
	_, conn := connForTest(t)
	thing := mkGoalless(t, conn, "with goals")

	first, err := CreateGoal(conn, thing.ID, CreateGoalParams{Outcome: "first value", Verification: "first check"})
	require.NoError(t, err)
	assert.Equal(t, 1, first.Position, "first goal appends at position 1")

	second, err := CreateGoal(conn, thing.ID, CreateGoalParams{Outcome: "second value", Verification: "second check"})
	require.NoError(t, err)
	assert.Equal(t, 2, second.Position, "second goal appends at max+1 = 2")

	// Tombstone the second goal; the next append computes max+1 over LIVE goals
	// only, so it reuses position 2 rather than climbing to 3.
	require.NoError(t, Exec(conn,
		"UPDATE goals SET deleted_at = ?, updated_at = ?, updated_by = ? WHERE id = ?",
		int64(1), int64(1), "tester", second.ID))

	third, err := CreateGoal(conn, thing.ID, CreateGoalParams{Outcome: "third value", Verification: "third check"})
	require.NoError(t, err)
	assert.Equal(t, 2, third.Position, "a tombstoned goal is excluded from the max, so the next live position is 2")

	// GetGoals returns the two live goals ordered by position; the tombstoned one
	// is excluded.
	goals, err := GetGoals(conn, thing.ID)
	require.NoError(t, err)
	require.Len(t, goals, 2)
	assert.Equal(t, []string{first.ID, third.ID}, []string{goals[0].ID, goals[1].ID}, "live goals returned in position order")
}

// TestReconcileAppendPositionOutOfRangeRejected exercises validateGoalPosition's
// boundary rejection on the append path (reconcileAppend): an explicit position
// of 0 or greater than count+1 (the append slot) is rejected as a
// ValidationError, and no goal is created.
func TestReconcileAppendPositionOutOfRangeRejected(t *testing.T) {
	tests := []struct {
		name     string
		position int
	}{
		{"zero", 0},
		{"past the append slot", 4}, // two existing goals -> valid range is 1..3
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			_, conn := connForTest(t)
			th := mkApprovedGoals(t, conn, "g1", "g2")
			position := tt.position
			_, _, err := UpdateThing(conn, th.ID, UpdateParams{
				Goals: &[]GoalDeclaration{{Outcome: "new", Verification: "check", Position: &position}}})
			require.Error(t, err)
			var ve *ValidationError
			require.ErrorAs(t, err, &ve)
			assert.Contains(t, ve.Message, "must be between 1 and")

			goals, err := GetGoals(conn, th.ID)
			require.NoError(t, err)
			assert.Len(t, goals, 2, "the rejected append created no goal")
		})
	}
}

// TestReconcileReorderPositionOutOfRangeRejected exercises validateGoalPosition's
// boundary rejection on the reorder path (reorderGoal): moving an existing goal
// to position 0 or past the live count is rejected, and the goal's stored
// position is unchanged.
func TestReconcileReorderPositionOutOfRangeRejected(t *testing.T) {
	tests := []struct {
		name     string
		position int
	}{
		{"zero", 0},
		{"past the live count", 3}, // two live goals -> valid range is 1..2
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			_, conn := connForTest(t)
			th := mkApprovedGoals(t, conn, "g1", "g2")
			position := tt.position
			_, _, err := UpdateThing(conn, th.ID, UpdateParams{
				Goals: &[]GoalDeclaration{{ID: new(th.Goals[0].ID), Position: &position}}})
			require.Error(t, err)
			var ve *ValidationError
			require.ErrorAs(t, err, &ve)
			assert.Contains(t, ve.Message, "must be between 1 and")

			goals, err := GetGoals(conn, th.ID)
			require.NoError(t, err)
			require.Len(t, goals, 2)
			assert.Equal(t, 1, goalByID(t, conn, th.ID, th.Goals[0].ID).Position, "the rejected reorder left the stored position unchanged")
		})
	}
}
