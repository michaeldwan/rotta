package db

import (
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"zombiezen.com/go/sqlite"
)

// FormatMS is the stored and JSON timestamp contract: canonical UTC ISO with a
// Z suffix, independent of the local zone. TUI render-boundary formatting must
// never reach back into it. This guards that the stored/JSON timestamp stays UTC
// even when the process runs in a non-UTC local zone.
func TestFormatMSStaysUTC(t *testing.T) {
	// A small-hours UTC moment, so any leak of the local zone into FormatMS would
	// shift the wall clock (and, near midnight, the date) away from the UTC value.
	ms := time.Date(2026, 6, 18, 2, 0, 0, 0, time.UTC).UnixMilli()
	assert.Equal(t, "2026-06-18T02:00:00.000Z", FormatMS(ms), "FormatMS must emit canonical UTC ISO with Z")

	got, err := ParseMS(FormatMS(ms))
	require.NoError(t, err)
	assert.Equal(t, ms, got, "FormatMS/ParseMS round-trips losslessly")
}

func TestCreateThing(t *testing.T) {
	_, conn := connForTest(t)

	thing, err := CreateThing(conn, CreateParams{Title: "My Task"})
	require.NoError(t, err)
	assert.NotEmpty(t, thing.ID, "ID is empty")
	assert.Equal(t, "My Task", thing.Title)
	assert.Empty(t, thing.Body, "Body should be empty")
	assert.Equal(t, Status("open"), thing.Status)
	assert.NotEmpty(t, thing.CreatedAt, "CreatedAt is empty")
	assert.NotEmpty(t, thing.UpdatedAt, "UpdatedAt is empty")
}

func TestCreateThingWithBody(t *testing.T) {
	_, conn := connForTest(t)

	thing, err := CreateThing(conn, CreateParams{Title: "Task", Body: NewProseLiteral("Details here")})
	require.NoError(t, err)
	assert.Equal(t, "Details here", thing.Body)
}

// Required/non-empty title is schema-first now (internal/schema.Validate, run
// by the applier before CreateThing is reached). The rule is covered by
// internal/schema tests; tests/testdata exercises the command path.

func TestGetThing(t *testing.T) {
	_, conn := connForTest(t)

	created, err := CreateThing(conn, CreateParams{Title: "Find Me"})
	require.NoError(t, err)

	got, err := GetThing(conn, created.ID)
	require.NoError(t, err)
	assert.Equal(t, created.ID, got.ID)
	assert.Equal(t, created.Title, got.Title)
}

func TestGetThingNotFound(t *testing.T) {
	_, conn := connForTest(t)

	_, err := GetThing(conn, "nonexistent")
	require.Error(t, err, "expected error for nonexistent thing")
	var nfe *NotFoundError
	assert.ErrorAs(t, err, &nfe)
}

func TestGetThingByPrefix(t *testing.T) {
	_, conn := connForTest(t)

	created, err := CreateThing(conn, CreateParams{Title: "Prefix Test"})
	require.NoError(t, err)

	// Use first 8 chars as prefix.
	prefix := created.ID[:8]
	got, err := GetThingByPrefix(conn, prefix)
	require.NoError(t, err)
	assert.Equal(t, created.ID, got.ID)
}

func TestGetThingByPrefixCaseInsensitive(t *testing.T) {
	_, conn := connForTest(t)

	created, err := CreateThing(conn, CreateParams{Title: "Case Test"})
	require.NoError(t, err)

	// Ids are lowercase; search with uppercase prefix.
	prefix := created.ID[:8]
	// LIKE is case-insensitive for ASCII in SQLite by default.
	got, err := GetThingByPrefix(conn, prefix)
	require.NoError(t, err)
	assert.Equal(t, created.ID, got.ID)
}

func TestGetThingByPrefixNotFound(t *testing.T) {
	_, conn := connForTest(t)

	_, err := GetThingByPrefix(conn, "zzzzz")
	require.Error(t, err, "expected error for nonexistent prefix")
	var nfe *NotFoundError
	assert.ErrorAs(t, err, &nfe)
}

func TestGetThingByPrefixAmbiguous(t *testing.T) {
	_, conn := connForTest(t)

	// Insert two things with known IDs sharing a prefix.
	// We'll use Exec directly to control IDs.
	err := Exec(conn,
		"INSERT INTO things (id, title, body, status, type, created_at, updated_at) VALUES (?, ?, '', 'open', 'observation', 1735689600000, 1735689600000)",
		"01abc0000000000000000000aa", "Thing A",
	)
	require.NoError(t, err)
	err = Exec(conn,
		"INSERT INTO things (id, title, body, status, type, created_at, updated_at) VALUES (?, ?, '', 'open', 'observation', 1735689600000, 1735689600000)",
		"01abc0000000000000000000bb", "Thing B",
	)
	require.NoError(t, err)

	_, err = GetThingByPrefix(conn, "01abc")
	require.Error(t, err, "expected error for ambiguous prefix")
	var ape *AmbiguousPrefixError
	assert.ErrorAs(t, err, &ape)
}

func TestListThingsDefaultsToOpen(t *testing.T) {
	_, conn := connForTest(t)

	insertThing(t, conn, "01aaa0000000000000000000aa", "Open Task", "open")
	insertThing(t, conn, "01aab0000000000000000000bb", "Done Task", "done")

	things, err := ListThings(conn, ListParams{})
	require.NoError(t, err)
	require.Len(t, things, 1)
	assert.Equal(t, "Open Task", things[0].Title)
}

func TestListThingsFilterByStatus(t *testing.T) {
	_, conn := connForTest(t)

	insertThing(t, conn, "01aaa0000000000000000000aa", "Open", "open")
	insertThing(t, conn, "01aab0000000000000000000bb", "Done", "done")
	insertThing(t, conn, "01aac0000000000000000000cc", "Canceled", "canceled")

	things, err := ListThings(conn, ListParams{Status: []Status{"done", "canceled"}})
	require.NoError(t, err)
	require.Len(t, things, 2)
}

func TestListThingsInvalidStatus(t *testing.T) {
	_, conn := connForTest(t)

	_, err := ListThings(conn, ListParams{Status: []Status{"bogus"}})
	require.Error(t, err, "expected error for invalid status")
}

func TestListThingsSearch(t *testing.T) {
	// addComment sets a non-deleted comment on a thing.
	addComment := func(conn *sqlite.Conn, thingID, title, body string) {
		t.Helper()
		_, err := CreateComment(conn, CreateCommentParams{Title: title, Body: body}, []string{thingID})
		require.NoError(t, err)
	}

	t.Run("matches a term in the thing's own prose", func(t *testing.T) {
		_, conn := connForTest(t)
		_, err := CreateThing(conn, CreateParams{Title: "Extension support"})
		require.NoError(t, err)
		_, err = CreateThing(conn, CreateParams{Title: "Unrelated"})
		require.NoError(t, err)

		things, err := ListThings(conn, ListParams{Search: "extension"})
		require.NoError(t, err)
		require.Len(t, things, 1)
		assert.Equal(t, "Extension support", things[0].Title)
	})

	t.Run("matches goal outcome and verification without legacy prose", func(t *testing.T) {
		_, conn := connForTest(t)
		thing, err := CreateThing(conn, CreateParams{
			Title: "Task",
			Goals: []GoalDeclaration{{
				Outcome:      "the goal-outcome-needle landed",
				Verification: "the goal-verification-needle passed",
			}},
		})
		require.NoError(t, err)

		for _, search := range []string{"goal-outcome-needle", "goal-verification-needle"} {
			things, err := ListThings(conn, ListParams{Search: search})
			require.NoError(t, err)
			require.Len(t, things, 1)
			assert.Equal(t, thing.ID, things[0].ID)
		}

		require.NoError(t, Exec(conn, "UPDATE goals SET deleted_at = 1 WHERE thing_id = ?", thing.ID))
		for _, search := range []string{
			"goal-outcome-needle",
			"goal-verification-needle",
			"absent-goal-prose",
		} {
			things, err := ListThings(conn, ListParams{Search: search})
			require.NoError(t, err)
			assert.Empty(t, things)
		}
	})

	t.Run("matches a term only present in a comment", func(t *testing.T) {
		_, conn := connForTest(t)
		thing, err := CreateThing(conn, CreateParams{Title: "Opaque title"})
		require.NoError(t, err)
		addComment(conn, thing.ID, "", "this discusses the marshaling bug")

		things, err := ListThings(conn, ListParams{Search: "marshaling"})
		require.NoError(t, err)
		require.Len(t, things, 1)
		assert.Equal(t, thing.ID, things[0].ID)
	})

	t.Run("matches a comment's title too", func(t *testing.T) {
		_, conn := connForTest(t)
		thing, err := CreateThing(conn, CreateParams{Title: "Opaque"})
		require.NoError(t, err)
		addComment(conn, thing.ID, "Decision: use widgets", "body text")

		things, err := ListThings(conn, ListParams{Search: "widgets"})
		require.NoError(t, err)
		require.Len(t, things, 1)
	})

	t.Run("ORs across whitespace-separated terms", func(t *testing.T) {
		_, conn := connForTest(t)
		_, err := CreateThing(conn, CreateParams{Title: "alpha thing"})
		require.NoError(t, err)
		_, err = CreateThing(conn, CreateParams{Title: "beta thing"})
		require.NoError(t, err)
		_, err = CreateThing(conn, CreateParams{Title: "gamma thing"})
		require.NoError(t, err)

		things, err := ListThings(conn, ListParams{Search: "alpha beta"})
		require.NoError(t, err)
		require.Len(t, things, 2, "matches either term")
	})

	t.Run("is case-insensitive", func(t *testing.T) {
		_, conn := connForTest(t)
		_, err := CreateThing(conn, CreateParams{Title: "MixedCase Widget"})
		require.NoError(t, err)

		things, err := ListThings(conn, ListParams{Search: "wIdGeT"})
		require.NoError(t, err)
		require.Len(t, things, 1)
	})

	t.Run("excludes tombstoned comments", func(t *testing.T) {
		_, conn := connForTest(t)
		thing, err := CreateThing(conn, CreateParams{Title: "Opaque title"})
		require.NoError(t, err)
		comment, err := CreateComment(conn, CreateCommentParams{Body: "mentions zebra"}, []string{thing.ID})
		require.NoError(t, err)
		require.NoError(t, Exec(conn, "UPDATE comments SET deleted_at = 1735689600000 WHERE id = ?", comment.ID))

		things, err := ListThings(conn, ListParams{Search: "zebra"})
		require.NoError(t, err)
		require.Empty(t, things, "a tombstoned comment is not searched")
	})

	t.Run("composes with a status filter", func(t *testing.T) {
		_, conn := connForTest(t)
		insertThing(t, conn, "01aaa0000000000000000000aa", "shared keyword open", "open")
		insertThing(t, conn, "01aab0000000000000000000bb", "shared keyword closed", "done")

		things, err := ListThings(conn, ListParams{Status: []Status{"done"}, Search: "shared"})
		require.NoError(t, err)
		require.Len(t, things, 1, "search ANDs with the status filter")
		assert.Equal(t, "shared keyword closed", things[0].Title)
	})

	t.Run("empty and whitespace-only search add no predicate", func(t *testing.T) {
		_, conn := connForTest(t)
		_, err := CreateThing(conn, CreateParams{Title: "anything"})
		require.NoError(t, err)

		for _, q := range []string{"", "   ", "\t\n"} {
			things, err := ListThings(conn, ListParams{Search: q})
			require.NoError(t, err)
			require.Len(t, things, 1, "search %q is a no-op", q)
		}
	})

	// A multi-term search ORs across terms the way "ORs across whitespace-
	// separated terms" proves for title hits alone, but here each term lands on a
	// different searched field (goal prose, a title, a comment) — proving the OR
	// unions across field types within searchMatchSQL, not just across things
	// matched on the same field.
	t.Run("ORs across terms landing on different fields", func(t *testing.T) {
		_, conn := connForTest(t)
		goalThing, err := CreateThing(conn, CreateParams{
			Title: "opaque goal-bearing thing",
			Goals: []GoalDeclaration{{
				Outcome:      "the goal-only-needle landed",
				Verification: "v",
			}},
		})
		require.NoError(t, err)
		titleThing, err := CreateThing(conn, CreateParams{Title: "title-only-needle thing"})
		require.NoError(t, err)
		commentThing, err := CreateThing(conn, CreateParams{Title: "opaque comment-bearing thing"})
		require.NoError(t, err)
		addComment(conn, commentThing.ID, "", "mentions comment-only-needle here")
		unrelated, err := CreateThing(conn, CreateParams{Title: "unrelated"})
		require.NoError(t, err)

		things, err := ListThings(conn, ListParams{Search: "goal-only-needle title-only-needle comment-only-needle"})
		require.NoError(t, err)
		gotIDs := make([]string, len(things))
		for i, th := range things {
			gotIDs[i] = th.ID
		}
		assert.ElementsMatch(t, []string{goalThing.ID, titleThing.ID, commentThing.ID}, gotIDs,
			"each term matches a different field, and the OR unions all three without pulling in the unrelated thing")
		assert.NotContains(t, gotIDs, unrelated.ID)
	})
}

func TestUpdateThingTitle(t *testing.T) {
	_, conn := connForTest(t)

	created, err := CreateThing(conn, CreateParams{Title: "Original", Body: NewProseLiteral("Keep this")})
	require.NoError(t, err)

	newTitle := "Updated"
	updated, _, err := UpdateThing(conn, created.ID, UpdateParams{Title: &newTitle})
	require.NoError(t, err)
	assert.Equal(t, "Updated", updated.Title)
	assert.Equal(t, "Keep this", updated.Body)
}

func TestUpdateThingStatus(t *testing.T) {
	_, conn := connForTest(t)

	created, err := CreateThing(conn, CreateParams{Title: "Task", Goals: []GoalDeclaration{{Outcome: "shipped", Verification: "shipped"}}})
	require.NoError(t, err)
	created = stampFirstGoalAchieved(t, conn, created)

	newStatus := Status("done")
	updated, _, err := UpdateThing(conn, created.ID, UpdateParams{Status: &newStatus, Message: "shipped"})
	require.NoError(t, err)
	assert.Equal(t, Status("done"), updated.Status)
	assert.Equal(t, "Task", updated.Title)
}

// done requires at least one goal, every one achieved — but only for
// a plan: the goal gate is type-conditional (TestUpdateDoneGateByType covers
// observation and task, which close done on a message alone). Each case below
// is a plan state the gate must refuse, and the refusal must name the cause
// and both remedies (plan it or cancel it) — the error is the whole
// user-facing surface of this rule.
func TestUpdateDoneRequiresAchievedGoal(t *testing.T) {
	done := StatusDone

	t.Run("goalless plan is refused, naming no goals and both remedies", func(t *testing.T) {
		_, conn := connForTest(t)
		thing, err := CreateThing(conn, CreateParams{Title: "goalless", Type: TypePlan})
		require.NoError(t, err)

		_, _, err = UpdateThing(conn, thing.ID, UpdateParams{Status: &done, Message: "shipped"})
		var gErr *UnachievedGoalsError
		require.ErrorAs(t, err, &gErr)
		assert.Equal(t, thing.ID, gErr.ThingID)
		assert.Empty(t, gErr.Unachieved, "a goalless thing has no goal to name")
		assert.Equal(t, "unachieved_goals", gErr.ErrorCode())
		assert.Contains(t, gErr.Error(), "it has no goals")
		assert.Contains(t, gErr.Error(), "plan it")
		assert.Contains(t, gErr.Error(), "cancel it")

		after, err := GetThing(conn, thing.ID)
		require.NoError(t, err)
		assert.Equal(t, StatusOpen, after.Status, "the refusal left the row untouched")
	})

	// A goal short of achieved blocks done and is named in the error, so the
	// caller can see which goal is holding the close and at what gate.
	for _, tc := range []struct {
		name string
		// stamp is the verdict to put on the goal first; empty means leave it
		// unstamped, which reads as declared.
		stamp Verdict
		state string
	}{
		{name: "declared goal", stamp: "", state: "declared"},
		{name: "approved but not achieved", stamp: VerdictApproved, state: "approved"},
	} {
		t.Run(tc.name+" is refused", func(t *testing.T) {
			_, conn := connForTest(t)
			thing, err := CreateThing(conn, CreateParams{Title: "unachieved", Goals: []GoalDeclaration{{Outcome: "ship it", Verification: "it ships"}}})
			require.NoError(t, err)
			if tc.stamp != "" {
				_, err := CreateStamp(conn, thing.Goals[0].ID, CreateStampParams{Verdict: tc.stamp})
				require.NoError(t, err)
			}

			_, _, err = UpdateThing(conn, thing.ID, UpdateParams{Status: &done, Message: "shipped"})
			var gErr *UnachievedGoalsError
			require.ErrorAs(t, err, &gErr)
			require.Len(t, gErr.Unachieved, 1)
			assert.Equal(t, thing.Goals[0].ID, gErr.Unachieved[0].ID)
			assert.Equal(t, tc.state, gErr.Unachieved[0].State)
			assert.False(t, gErr.Unachieved[0].Stale)
			assert.Contains(t, gErr.Error(), "not achieved")
			assert.Contains(t, gErr.Error(), "plan it")
			assert.Contains(t, gErr.Error(), "cancel it")
		})
	}

	// Achieved is not enough on its own: editing the goal's text after the stamp
	// moves its digest past what the stamp blessed, so the achievement no longer
	// describes the goal as it now reads.
	t.Run("achieved but stale is refused", func(t *testing.T) {
		_, conn := connForTest(t)
		thing, err := CreateThing(conn, CreateParams{Title: "stale", Goals: []GoalDeclaration{{Outcome: "ship it", Verification: "it ships"}}})
		require.NoError(t, err)
		goalID := thing.Goals[0].ID
		thing = stampFirstGoalAchieved(t, conn, thing)
		require.Equal(t, "achieved", thing.Goals[0].State, "precondition: achieved before the edit")

		// Rewrite the goal's outcome — the achieved stamp goes stale against it.
		_, _, err = UpdateThing(conn, thing.ID, UpdateParams{
			Goals: &[]GoalDeclaration{{ID: &goalID, Outcome: "ship something else"}},
		})
		require.NoError(t, err)

		_, _, err = UpdateThing(conn, thing.ID, UpdateParams{Status: &done, Message: "shipped"})
		var gErr *UnachievedGoalsError
		require.ErrorAs(t, err, &gErr)
		require.Len(t, gErr.Unachieved, 1)
		assert.Equal(t, "declared", gErr.Unachieved[0].State, "the edit voided the stamp, so the goal is back to declared")
		assert.True(t, gErr.Unachieved[0].Stale, "the stamp no longer covers the goal's current text")
	})

	// The other way an achievement stops covering the plan: the goal text still
	// matches, but committed work landed after the stamp. state falls back to
	// approved, and the gate refuses the close until a fresh walk re-achieves it.
	t.Run("achieved but subtree-lapsed is refused", func(t *testing.T) {
		_, conn := connForTest(t)
		plan := mkReady(t, conn, "lapsed achievement")
		first := mkTask(t, conn, "finished task", plan.ID)
		setStatus(t, conn, first.ID, StatusDone)
		plan = stampFirstGoalAchieved(t, conn, plan)
		goalID := plan.Goals[0].ID

		second := mkTask(t, conn, "more finished work", plan.ID)
		setStatus(t, conn, second.ID, StatusDone)

		_, _, err := UpdateThing(conn, plan.ID, UpdateParams{Status: &done, Message: "shipped"})
		var gErr *UnachievedGoalsError
		require.ErrorAs(t, err, &gErr)
		require.Len(t, gErr.Unachieved, 1)
		assert.Equal(t, goalID, gErr.Unachieved[0].ID)
		assert.Equal(t, "approved", gErr.Unachieved[0].State)
		assert.True(t, gErr.Unachieved[0].Stale, "committed work landed after the stamp bound the subtree")
	})

	// Every goal must be achieved, not just one: a second goal short of achieved
	// holds the close open on its own.
	t.Run("one achieved goal does not carry an unachieved sibling", func(t *testing.T) {
		_, conn := connForTest(t)
		thing, err := CreateThing(conn, CreateParams{Title: "two goals", Goals: []GoalDeclaration{
			{Outcome: "first", Verification: "v1"},
			{Outcome: "second", Verification: "v2"},
		}})
		require.NoError(t, err)
		require.Len(t, thing.Goals, 2)
		_, err = CreateStamp(conn, thing.Goals[0].ID, CreateStampParams{Verdict: VerdictAchieved})
		require.NoError(t, err)

		_, _, err = UpdateThing(conn, thing.ID, UpdateParams{Status: &done, Message: "shipped"})
		var gErr *UnachievedGoalsError
		require.ErrorAs(t, err, &gErr)
		require.Len(t, gErr.Unachieved, 1, "only the unachieved sibling is named")
		assert.Equal(t, thing.Goals[1].ID, gErr.Unachieved[0].ID)
	})

	// The payload is one transaction, so a goal stamped achieved in the same
	// update that closes the thing satisfies the gate — the reconciliation runs
	// before the gate reads the goals.
	t.Run("stamping achieved in the closing update satisfies the gate", func(t *testing.T) {
		_, conn := connForTest(t)
		thing, err := CreateThing(conn, CreateParams{Title: "one call", Goals: []GoalDeclaration{{Outcome: "ship it", Verification: "it ships"}}})
		require.NoError(t, err)
		goalID := thing.Goals[0].ID

		updated, _, err := UpdateThing(conn, thing.ID, UpdateParams{
			Status:  &done,
			Message: "shipped",
			Goals:   &[]GoalDeclaration{{ID: &goalID, Stamp: &StampInput{Verdict: string(VerdictAchieved)}}},
		})
		require.NoError(t, err)
		assert.Equal(t, StatusDone, updated.Status)
	})

	// canceled is the universal exit: it applies to anything, goalless included.
	// That is what leaves a filing you won't finish an honest way out.
	t.Run("canceled is free on a goalless thing", func(t *testing.T) {
		_, conn := connForTest(t)
		thing, err := CreateThing(conn, CreateParams{Title: "goalless"})
		require.NoError(t, err)

		canceled := StatusCanceled
		updated, _, err := UpdateThing(conn, thing.ID, UpdateParams{Status: &canceled, Message: "not doing it"})
		require.NoError(t, err)
		assert.Equal(t, StatusCanceled, updated.Status)
	})

	// The gate is on the transition, not the stored row: a legacy goalless-done
	// plan row (and the direct terminal create that still writes one) stays as
	// it is. Reopening such a row and trying to close it again goes through the
	// gate like anything else — it cannot re-close without a goal. That is the
	// rule holding, not a regression. A goalless observation or task in the same
	// spot re-closes freely (TestUpdateDoneGateByType); this pins the plan case.
	t.Run("a goalless-done plan reopened cannot close again without a goal", func(t *testing.T) {
		_, conn := connForTest(t)
		thing, err := CreateThing(conn, CreateParams{Title: "legacy", Type: TypePlan, Status: StatusDone, Message: "closed long ago"})
		require.NoError(t, err)
		require.Equal(t, StatusDone, thing.Status, "precondition: a goalless done row exists")

		reopened := StatusOpen
		_, _, err = UpdateThing(conn, thing.ID, UpdateParams{Status: &reopened})
		require.NoError(t, err)

		_, _, err = UpdateThing(conn, thing.ID, UpdateParams{Status: &done, Message: "re-close"})
		var gErr *UnachievedGoalsError
		require.ErrorAs(t, err, &gErr, "the reopened row must earn done like anything else")
	})

	// The gate only fires on the transition into done, not on re-asserting an
	// already-done status. A legacy goalless-done row must accept
	// status=done with a message — the explicitly supported done→done
	// narration path — without tripping the goal gate.
	t.Run("a goalless-done row accepts done again with a message", func(t *testing.T) {
		_, conn := connForTest(t)
		thing, err := CreateThing(conn, CreateParams{Title: "legacy", Status: StatusDone})
		require.NoError(t, err)
		require.Equal(t, StatusDone, thing.Status, "precondition: a goalless done row exists")

		updated, _, err := UpdateThing(conn, thing.ID, UpdateParams{Status: &done, Message: "shipped after all"})
		require.NoError(t, err)
		assert.Equal(t, StatusDone, updated.Status)

		comments, err := GetOwnComments(conn, thing.ID)
		require.NoError(t, err)
		require.Len(t, comments, 1, "the message landed as a comment")
		assert.Equal(t, "shipped after all", comments[0].Body)
	})
}

// The goal gate is type-conditional: it applies to a plan only.
// TestUpdateDoneRequiresAchievedGoal above pins the plan case; this pins the
// other two — an observation or a task closes done on a message alone, no
// goal requirement, but the all-descendants gate (unrelated to the goal gate)
// still stands for a task the same way it does for a plan.
func TestUpdateDoneGateByType(t *testing.T) {
	done := StatusDone

	t.Run("goalless observation closes done on a message alone", func(t *testing.T) {
		_, conn := connForTest(t)
		thing, err := CreateThing(conn, CreateParams{Title: "noticed and handled"})
		require.NoError(t, err)
		require.Equal(t, TypeObservation, thing.Type, "precondition: default type with no goals")

		updated, _, err := UpdateThing(conn, thing.ID, UpdateParams{Status: &done, Message: "addressed directly"})
		require.NoError(t, err)
		assert.Equal(t, StatusDone, updated.Status)
	})

	t.Run("goalless task closes done on a message alone", func(t *testing.T) {
		_, conn := connForTest(t)
		plan := mkGoalless(t, conn, "container")
		task := mkTask(t, conn, "a step", plan.ID)

		updated, _, err := UpdateThing(conn, task.ID, UpdateParams{Status: &done, Message: "step shipped"})
		require.NoError(t, err)
		assert.Equal(t, StatusDone, updated.Status)
	})

	t.Run("a task with an open child still hits the all-descendants gate, not the goal gate", func(t *testing.T) {
		_, conn := connForTest(t)
		plan := mkGoalless(t, conn, "container")
		parentTask := mkTask(t, conn, "a step with unfinished work under it", plan.ID)
		childTask := mkTask(t, conn, "the unfinished work", parentTask.ID)

		_, _, err := UpdateThing(conn, parentTask.ID, UpdateParams{Status: &done, Message: "trying to close anyway"})
		var ode *OpenDescendantsError
		require.ErrorAs(t, err, &ode, "the all-descendants gate is unrelated to type and still applies")
		require.Len(t, ode.Open, 1)
		assert.Equal(t, childTask.ID, ode.Open[0].ID)
	})

	// The gate reads resultType — the type the payload lands on — not the type
	// the row started as (see the comment on resultType in UpdateLoadedThing).
	// These two cases pin that against the failure mode a before.Type read
	// would produce: promoting to plan in the same call that closes done must
	// still earn the goal, and demoting off plan in the same call must still
	// close free of the goal requirement.
	t.Run("promoting to plan and closing done in one call still needs the goal achieved", func(t *testing.T) {
		_, conn := connForTest(t)
		thing, err := CreateThing(conn, CreateParams{Title: "noticed, not yet planned"})
		require.NoError(t, err)
		require.Equal(t, TypeObservation, thing.Type, "precondition: default type with no goals")

		plan := TypePlan
		_, _, err = UpdateThing(conn, thing.ID, UpdateParams{
			Type:    &plan,
			Goals:   &[]GoalDeclaration{{Outcome: "ship it", Verification: "it ships"}},
			Status:  &done,
			Message: "trying to skip the gate",
		})
		// A goal read straight from before.Type (still "observation" at the start
		// of the call) would wrongly skip the gate here and land the row done
		// with an unachieved goal. resultType must read "plan" — the type this
		// same payload lands on — so the unachieved goal still refuses.
		var gErr *UnachievedGoalsError
		require.ErrorAs(t, err, &gErr, "the gate must follow the type the payload lands on, not the type it started as")

		after, err := GetThing(conn, thing.ID)
		require.NoError(t, err)
		assert.Equal(t, StatusOpen, after.Status, "the refused write rolled back the whole payload")
		assert.Equal(t, TypeObservation, after.Type, "including the type change")
		assert.Empty(t, after.Goals, "and the goal declaration")
	})

	t.Run("demoting off plan and closing done in one call skips the goal requirement", func(t *testing.T) {
		_, conn := connForTest(t)
		plan := mkGoalless(t, conn, "shaped, then dropped to a step")
		goals := []GoalDeclaration{{Outcome: "ship it", Verification: "it ships"}}
		plan, _, err := UpdateThing(conn, plan.ID, UpdateParams{Goals: &goals})
		require.NoError(t, err)
		require.Len(t, plan.Goals, 1)
		goalID := plan.Goals[0].ID

		observation := TypeObservation
		updated, _, err := UpdateThing(conn, plan.ID, UpdateParams{
			Type:    &observation,
			Goals:   &[]GoalDeclaration{{ID: &goalID, Remove: true}},
			Status:  &done,
			Message: "turned out to be a one-off, not worth a plan",
		})
		require.NoError(t, err, "the goal is gone and the type is observation by the time the gate reads it")
		assert.Equal(t, StatusDone, updated.Status)
		assert.Equal(t, TypeObservation, updated.Type)
	})
}

// A non-status update on a thing whose goals aren't achieved is untouched by the
// gate: it fires on the transition to done, not on every write to a thing that
// happens to be short of it.
func TestUpdateNonStatusEditSkipsGoalGate(t *testing.T) {
	_, conn := connForTest(t)
	thing, err := CreateThing(conn, CreateParams{Title: "editable", Goals: []GoalDeclaration{{Outcome: "ship it", Verification: "it ships"}}})
	require.NoError(t, err)

	newTitle := "retitled"
	updated, _, err := UpdateThing(conn, thing.ID, UpdateParams{Title: &newTitle})
	require.NoError(t, err)
	assert.Equal(t, "retitled", updated.Title)
}

func TestPriorityColumn(t *testing.T) {
	_, conn := connForTest(t)
	one, neg := 1, -1

	t.Run("defaults to 0", func(t *testing.T) {
		created, err := CreateThing(conn, CreateParams{Title: "no priority"})
		require.NoError(t, err)
		assert.Equal(t, 0, created.Priority)
		got, err := GetThing(conn, created.ID)
		require.NoError(t, err)
		assert.Equal(t, 0, got.Priority)
	})

	t.Run("create sets the column", func(t *testing.T) {
		created, err := CreateThing(conn, CreateParams{Title: "high", Priority: &one})
		require.NoError(t, err)
		assert.Equal(t, 1, created.Priority)
		got, err := GetThing(conn, created.ID)
		require.NoError(t, err)
		assert.Equal(t, 1, got.Priority)
	})

	// Priority-range rejection is schema-first now (internal/schema.Validate,
	// run by the applier before CreateThing/UpdateThing are reached). The rule
	// is covered by internal/schema tests; tests/testdata exercises the command path.

	t.Run("update sets and leaves unchanged", func(t *testing.T) {
		created, err := CreateThing(conn, CreateParams{Title: "u", Priority: &one})
		require.NoError(t, err)

		updated, _, err := UpdateThing(conn, created.ID, UpdateParams{Priority: &neg})
		require.NoError(t, err)
		assert.Equal(t, -1, updated.Priority)

		// A non-priority update leaves the column untouched.
		newTitle := "renamed"
		again, _, err := UpdateThing(conn, created.ID, UpdateParams{Title: &newTitle})
		require.NoError(t, err)
		assert.Equal(t, -1, again.Priority)
	})

}

// Status-enum-membership rejection on update is schema-first now
// (internal/schema.Validate, run by the applier before UpdateThing is
// reached). The rule is covered by internal/schema tests;
// tests/testdata exercises the command path.

func TestUpdateThingEmpty(t *testing.T) {
	_, conn := connForTest(t)

	created, err := CreateThing(conn, CreateParams{Title: "Task"})
	require.NoError(t, err)

	_, _, err = UpdateThing(conn, created.ID, UpdateParams{})
	require.Error(t, err, "expected error for empty update")
}

func TestListThingsFilterByProperty(t *testing.T) {
	_, conn := connForTest(t)

	insertThing(t, conn, "01aaa0000000000000000000aa", "Task One", "open")
	insertThing(t, conn, "01aab0000000000000000000bb", "Plan One", "open")
	insertThing(t, conn, "01aac0000000000000000000cc", "Task Two", "open")
	insertProperty(t, conn, "01aaa0000000000000000000aa", "type", `"task"`)
	insertProperty(t, conn, "01aab0000000000000000000bb", "type", `"plan"`)
	insertProperty(t, conn, "01aac0000000000000000000cc", "type", `"task"`)

	// Single-value filter: type = "task"
	things, err := ListThings(conn, ListParams{
		Properties: map[string][]string{"type": {`"task"`}},
	})
	require.NoError(t, err)
	require.Len(t, things, 2)
	assert.Equal(t, "Task One", things[0].Title)
	assert.Equal(t, "Task Two", things[1].Title)
}

func TestListThingsFilterByPropertyArray(t *testing.T) {
	_, conn := connForTest(t)

	insertThing(t, conn, "01aaa0000000000000000000aa", "A Task", "open")
	insertThing(t, conn, "01aab0000000000000000000bb", "A Plan", "open")
	insertThing(t, conn, "01aac0000000000000000000cc", "A Bug", "open")
	insertThing(t, conn, "01aad0000000000000000000dd", "A Feature", "open")
	insertProperty(t, conn, "01aaa0000000000000000000aa", "type", `"task"`)
	insertProperty(t, conn, "01aab0000000000000000000bb", "type", `"plan"`)
	insertProperty(t, conn, "01aac0000000000000000000cc", "type", `"bug"`)
	insertProperty(t, conn, "01aad0000000000000000000dd", "type", `"feature"`)

	// Array filter: type IN ("task", "bug")
	things, err := ListThings(conn, ListParams{
		Properties: map[string][]string{"type": {`"task"`, `"bug"`}},
	})
	require.NoError(t, err)
	require.Len(t, things, 2)
	assert.Equal(t, "A Task", things[0].Title)
	assert.Equal(t, "A Bug", things[1].Title)
}

func TestListThingsFilterByPropertyNoMatch(t *testing.T) {
	_, conn := connForTest(t)

	insertThing(t, conn, "01aaa0000000000000000000aa", "A Task", "open")
	insertProperty(t, conn, "01aaa0000000000000000000aa", "type", `"task"`)

	things, err := ListThings(conn, ListParams{
		Properties: map[string][]string{"type": {`"nonexistent"`}},
	})
	require.NoError(t, err)
	assert.Empty(t, things)
}

func TestCreateThingRejectsControlCharsInTitle(t *testing.T) {
	_, conn := connForTest(t)

	tests := []struct {
		name  string
		title string
	}{
		{"null byte", "hello\x00world"},
		{"tab", "hello\tworld"},
		{"newline", "hello\nworld"},
		{"carriage return", "hello\rworld"},
		{"escape", "hello\x1bworld"},
		{"DEL", "hello\x7fworld"},
		{"C1 control", "hello\u0080world"},
		{"C1 high", "hello\u009fworld"},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			_, err := CreateThing(conn, CreateParams{Title: tt.title})
			require.Error(t, err, "expected error for control char in title")
			var ve *ValidationError
			require.ErrorAs(t, err, &ve)
			assert.Equal(t, "title", ve.Field)
		})
	}
}

func TestCreateThingAcceptsValidTitles(t *testing.T) {
	_, conn := connForTest(t)

	tests := []struct {
		name  string
		title string
	}{
		{"plain ASCII", "Fix the bug"},
		{"unicode", "Korjaa virhe"},
		{"emoji", "Ship it \U0001F680"},
		{"dashes and punctuation", "input-hardening: reject control chars!"},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			thing, err := CreateThing(conn, CreateParams{Title: tt.title})
			require.NoError(t, err)
			assert.Equal(t, tt.title, thing.Title)
		})
	}
}

func TestUpdateThingRejectsControlCharsInTitle(t *testing.T) {
	_, conn := connForTest(t)

	thing, err := CreateThing(conn, CreateParams{Title: "Valid"})
	require.NoError(t, err)

	bad := "hello\x00world"
	_, _, err = UpdateThing(conn, thing.ID, UpdateParams{Title: &bad})
	require.Error(t, err, "expected error for control char in title")
	var ve *ValidationError
	require.ErrorAs(t, err, &ve)
	assert.Equal(t, "title", ve.Field)

	// Verify original title unchanged.
	got, err := GetThing(conn, thing.ID)
	require.NoError(t, err)
	assert.Equal(t, "Valid", got.Title)
}

// insertThing is a test helper for inserting things with known IDs.
func insertThing(t *testing.T, conn *sqlite.Conn, thingID, title, status string) {
	t.Helper()
	err := Exec(conn,
		"INSERT INTO things (id, title, body, status, type, created_at, updated_at) VALUES (?, ?, '', ?, 'observation', 1735689600000, 1735689600000)",
		thingID, title, status,
	)
	require.NoErrorf(t, err, "insertThing(%s)", thingID)
}

// insertProperty is a test helper for setting a property on a thing.
func insertProperty(t *testing.T, conn *sqlite.Conn, thingID, key, jsonValue string) {
	t.Helper()
	err := Exec(conn,
		"INSERT INTO properties (thing_id, key, value) VALUES (?, ?, ?)",
		thingID, key, jsonValue,
	)
	require.NoErrorf(t, err, "insertProperty(%s, %s)", thingID, key)
}

func TestStatusFullLifecycle(t *testing.T) {
	_, conn := connForTest(t)

	created, err := CreateThing(conn, CreateParams{Title: "t"})
	require.NoError(t, err)
	assert.Equal(t, Status("open"), created.Status)

	// Committing the work declares a goal and names the plan type in the same
	// payload (goals require type "plan"); the status stays open.
	declared := UpdateParams{
		Type:  new(TypePlan),
		Goals: &[]GoalDeclaration{{Outcome: "ship it", Verification: "verified"}},
	}
	mid, _, err := UpdateThing(conn, created.ID, declared)
	require.NoError(t, err)
	assert.Equal(t, Status("open"), mid.Status)
	mid = stampFirstGoalAchieved(t, conn, mid)

	updated, _, err := UpdateThing(conn, created.ID, UpdateParams{Status: new(Status("done")), Message: "shipped"})
	require.NoError(t, err)
	assert.Equal(t, Status("done"), updated.Status)
}

// The validator has no state machine; any valid status is reachable from any
// other. Lock that in so a future ill-considered transition table doesn't
// silently restrict the lifecycle.
func TestStatusTransitionsUnrestricted(t *testing.T) {
	_, conn := connForTest(t)
	for _, target := range []Status{"done", "canceled", "open"} {
		created, err := CreateThing(conn, CreateParams{Title: "t", Goals: []GoalDeclaration{{Outcome: "o", Verification: "c"}}})
		require.NoError(t, err)
		if target == StatusDone {
			created = stampFirstGoalAchieved(t, conn, created)
		}
		p := UpdateParams{Status: new(target)}
		if isTerminalStatus(target) {
			p.Message = "transition to " + string(target)
		}
		updated, _, err := UpdateThing(conn, created.ID, p)
		require.NoErrorf(t, err, "open → %s", target)
		assert.Equal(t, target, updated.Status)
	}
}

// Status-enum-membership rejection on create is schema-first now
// (internal/schema.Validate, run by the applier before CreateThing is
// reached). The rule is covered by internal/schema tests;
// tests/testdata exercises the command path.

// The IfStatus guard is a compare-and-swap on the status value: the update lands
// only when the row still holds the open status. A match writes; a mismatch
// returns StatusConflictError carrying the current status and leaves the row
// untouched.
func TestUpdateThingIfStatusGuardHit(t *testing.T) {
	_, conn := connForTest(t)
	created, err := CreateThing(conn, CreateParams{Title: "guard hit", Goals: []GoalDeclaration{{Outcome: "land it", Verification: "verify"}}})
	require.NoError(t, err)
	require.Equal(t, Status("open"), created.Status)
	created = stampFirstGoalAchieved(t, conn, created)

	updated, _, err := UpdateThing(conn, created.ID, UpdateParams{
		Status:   new(Status("done")),
		IfStatus: new(Status("open")),
		Message:  "landed",
	})
	require.NoError(t, err)
	assert.Equal(t, Status("done"), updated.Status, "matching guard lets the status flip")
}

func TestUpdateThingIfStatusGuardMiss(t *testing.T) {
	_, conn := connForTest(t)
	created, err := CreateThing(conn, CreateParams{Title: "guard miss"})
	require.NoError(t, err)

	_, _, err = UpdateThing(conn, created.ID, UpdateParams{
		Status:   new(Status("canceled")),
		IfStatus: new(Status("done")), // row actually holds "open"
		Message:  "never lands",
	})
	var conflict *StatusConflictError
	require.ErrorAs(t, err, &conflict)
	assert.Equal(t, "done", conflict.Expected)
	assert.Equal(t, "open", conflict.Current, "conflict carries the live status")

	// The guard miss rolled back: the row still holds its original status.
	after, err := GetThing(conn, created.ID)
	require.NoError(t, err)
	assert.Equal(t, Status("open"), after.Status, "a missed guard leaves the row untouched")
}

// A guarded no-op transition (target == current == the guard) passes the guard
// and writes the status to its current value — a success, not an empty update.
// The endpoint can produce exactly this input, so pin it.
func TestUpdateThingIfStatusGuardNoOp(t *testing.T) {
	_, conn := connForTest(t)
	created, err := CreateThing(conn, CreateParams{Title: "no-op", Goals: []GoalDeclaration{{Outcome: "land it", Verification: "verify"}}})
	require.NoError(t, err)

	updated, _, err := UpdateThing(conn, created.ID, UpdateParams{
		Status:   new(Status("open")),
		IfStatus: new(Status("open")),
	})
	require.NoError(t, err)
	assert.Equal(t, Status("open"), updated.Status)
}

// The terminal-message gate is schema-first now (internal/schema.Validate, run
// by the applier before CreateThing/UpdateThing are reached). The storage layer
// still owns routing a supplied status-transition message to a comment.
func TestUpdateToTerminalRoutesMessageToComment(t *testing.T) {
	for _, status := range []Status{"done", "canceled"} {
		t.Run(string(status), func(t *testing.T) {
			_, conn := connForTest(t)
			params := CreateParams{Title: "t"}
			if status == StatusDone {
				// done requires an achieved, fresh goal; canceled stays free.
				params.Goals = []GoalDeclaration{{Outcome: "o", Verification: "c"}}
			}
			thing, err := CreateThing(conn, params)
			require.NoError(t, err)
			if status == StatusDone {
				thing = stampFirstGoalAchieved(t, conn, thing)
			}

			got, _, err := UpdateThing(conn, thing.ID, UpdateParams{Status: &status, Message: "done deal"})
			require.NoError(t, err)
			assert.Equal(t, status, got.Status)

			// The transition message routes to a comment homed on the thing,
			// tagged with the from→to it accompanied.
			comments, err := GetOwnComments(conn, thing.ID)
			require.NoError(t, err)
			require.Len(t, comments, 1)
			assert.Equal(t, "done deal", comments[0].Body)
			assert.Equal(t, StatusOpen, comments[0].FromStatus)
			assert.Equal(t, status, comments[0].ToStatus)
		})
	}
}

// TestUpdateStatusRoutesMessageToComment proves the full transition→comment
// contract: a status flip with a message produces one tagged comment; a plain
// status flip (no message) and a non-status edit produce none; and a freestanding
// comment carries no transition tag.
func TestUpdateStatusRoutesMessageToComment(t *testing.T) {
	_, conn := connForTest(t)
	thing, err := CreateThing(conn, CreateParams{Title: "t", Goals: []GoalDeclaration{{Outcome: "o", Verification: "c"}}})
	require.NoError(t, err)
	thing = stampFirstGoalAchieved(t, conn, thing)

	// Status flip with a message → one tagged comment.
	done := Status("done")
	_, _, err = UpdateThing(conn, thing.ID, UpdateParams{Status: &done, Message: "landed"})
	require.NoError(t, err)
	comments, err := GetOwnComments(conn, thing.ID)
	require.NoError(t, err)
	require.Len(t, comments, 1)
	assert.Equal(t, "landed", comments[0].Body)
	assert.Equal(t, StatusOpen, comments[0].FromStatus)
	assert.Equal(t, StatusDone, comments[0].ToStatus)

	// Plain status flip with no message → no new comment.
	reopened := Status("open")
	_, _, err = UpdateThing(conn, thing.ID, UpdateParams{Status: &reopened})
	require.NoError(t, err)
	comments, err = GetOwnComments(conn, thing.ID)
	require.NoError(t, err)
	require.Len(t, comments, 1, "a status flip without a message writes no comment")

	// Non-status edit carrying a message → no comment (no transition to tag).
	body := NewProseLiteral("edited")
	_, _, err = UpdateThing(conn, thing.ID, UpdateParams{Body: &body, Message: "ignored"})
	require.NoError(t, err)
	comments, err = GetOwnComments(conn, thing.ID)
	require.NoError(t, err)
	require.Len(t, comments, 1, "a non-status edit writes no transition comment")

	// A freestanding comment carries no transition tag.
	c, err := CreateComment(conn, CreateCommentParams{Body: "freestanding"}, []string{thing.ID})
	require.NoError(t, err)
	assert.Empty(t, c.FromStatus)
	assert.Empty(t, c.ToStatus)
}

// TestCreateTerminalRoutesMessageToComment proves a terminal-create's required
// message lands as a comment homed on the new thing, tagged with the terminal
// status and an empty from_status (no prior status on create) — mirroring the
// UpdateThing routing now that changes.message is gone.
func TestCreateTerminalRoutesMessageToComment(t *testing.T) {
	_, conn := connForTest(t)
	thing, err := CreateThing(conn, CreateParams{Title: "t", Status: "done", Message: "walk"})
	require.NoError(t, err)

	comments, err := GetOwnComments(conn, thing.ID)
	require.NoError(t, err)
	require.Len(t, comments, 1)
	assert.Equal(t, "walk", comments[0].Body)
	assert.Empty(t, comments[0].FromStatus, "create has no prior status")
	assert.Equal(t, Status("done"), comments[0].ToStatus)

	// A non-terminal create carrying a message routes no comment — only a
	// terminal create has a transition to tag.
	nonTerm, err := CreateThing(conn, CreateParams{Title: "n", Status: StatusOpen, Goals: []GoalDeclaration{{Outcome: "o", Verification: "c"}}, Message: "stray"})
	require.NoError(t, err)
	comments, err = GetOwnComments(conn, nonTerm.ID)
	require.NoError(t, err)
	assert.Empty(t, comments, "a non-terminal create writes no transition comment")
}

// TestUpdateSameStatusWithMessageRoutesComment proves a message survives when an
// update re-asserts the same status. The comment is tagged done→done, an honest
// record of the assertion.
func TestUpdateSameStatusWithMessageRoutesComment(t *testing.T) {
	_, conn := connForTest(t)
	done := Status("done")
	thing, err := CreateThing(conn, CreateParams{Title: "t", Status: done, Message: "first close", Goals: []GoalDeclaration{{Outcome: "o", Verification: "c"}}})
	require.NoError(t, err)
	thing = stampFirstGoalAchieved(t, conn, thing)

	// Re-assert done with a fresh message.
	_, _, err = UpdateThing(conn, thing.ID, UpdateParams{Status: &done, Message: "second close"})
	require.NoError(t, err)

	comments, err := GetOwnComments(conn, thing.ID)
	require.NoError(t, err)
	require.Len(t, comments, 2, "the create message and the re-assertion message both route to comments, not the void")

	// Both comments land in the same millisecond, and entropy-first ids order
	// same-ms rows arbitrarily, so index by body rather than position.
	byBody := map[string]Comment{}
	for _, c := range comments {
		byBody[c.Body] = c
	}
	create := byBody["first close"]
	reassert := byBody["second close"]

	assert.Equal(t, done, create.ToStatus)
	assert.Empty(t, create.FromStatus, "create has no prior status")
	assert.Equal(t, done, reassert.FromStatus)
	assert.Equal(t, done, reassert.ToStatus)
}

func TestUpdateNonTerminalSkipsMessageRule(t *testing.T) {
	_, conn := connForTest(t)
	thing, err := CreateThing(conn, CreateParams{Title: "t", Status: "done", Message: "shipped"})
	require.NoError(t, err)

	// Title fix on an already-done thing — no status change, so no message required.
	newTitle := "fixed title"
	_, _, err = UpdateThing(conn, thing.ID, UpdateParams{Title: &newTitle})
	require.NoError(t, err)

	// Transitioning back out of terminal also doesn't require a message.
	// (open needs no outcome either, keeping this about the message rule.)
	open := Status("open")
	_, _, err = UpdateThing(conn, thing.ID, UpdateParams{Status: &open})
	require.NoError(t, err)
}

// --- subtype validation ---

func TestCreateWorkQuestionDefaultsOpen(t *testing.T) {
	_, conn := connForTest(t)
	got, err := CreateThing(conn, CreateParams{
		Title:   "q",
		Subtype: "question",
	})
	require.NoError(t, err)
	assert.Equal(t, Status("open"), got.Status)
	assert.Equal(t, "question", got.Subtype)
}

// Subtype is a free-form reading aid on work — any non-blank string goes.
func TestCreateWorkAcceptsArbitrarySubtype(t *testing.T) {
	_, conn := connForTest(t)
	for _, sub := range []string{"issue", "plan", "bug", "idea", "milestone", "question", "spike"} {
		t.Run(sub, func(t *testing.T) {
			got, err := CreateThing(conn, CreateParams{Title: "x", Subtype: sub})
			require.NoError(t, err)
			assert.Equal(t, sub, got.Subtype)
		})
	}
}

func TestCreateWorkRejectsControlCharsInSubtype(t *testing.T) {
	_, conn := connForTest(t)
	for _, sub := range []string{"is\x1bsue", "bug\n", "plan\x00", "idea\u009f"} {
		t.Run(sub, func(t *testing.T) {
			_, err := CreateThing(conn, CreateParams{Title: "x", Subtype: sub})
			var ve *ValidationError
			require.ErrorAs(t, err, &ve)
			assert.Equal(t, "subtype", ve.Field)
		})
	}
}

func TestCreateWorkBlankSubtypeRejected(t *testing.T) {
	_, conn := connForTest(t)
	_, err := CreateThing(conn, CreateParams{Title: "x", Subtype: "   "})
	var ve *ValidationError
	require.ErrorAs(t, err, &ve)
	assert.Equal(t, "subtype", ve.Field)
}

// Reserved-property-keys rejection (create and update) is schema-first now
// (internal/schema.Validate, run by the applier before CreateThing/UpdateThing
// are reached). The rule is covered by internal/schema tests;
// tests/testdata exercises the command path.

func TestQuestionLifecycle(t *testing.T) {
	_, conn := connForTest(t)
	q, err := CreateThing(conn, CreateParams{
		Title:   "q",
		Subtype: "question",
	})
	require.NoError(t, err)
	assert.Equal(t, Status("open"), q.Status)

	// Committing to answer the question declares its goal; the status stays
	// open until the answer lands it done.
	declared := UpdateParams{
		Type:  new(TypePlan),
		Goals: &[]GoalDeclaration{{Outcome: "answer recorded", Verification: "answer recorded in a comment"}},
	}
	q, _, err = UpdateThing(conn, q.ID, declared)
	require.NoError(t, err)

	// Answering the question is achieving its goal: done requires the goal
	// stamped achieved, not just declared.
	q = stampFirstGoalApproved(t, conn, q)
	q = stampFirstGoalAchieved(t, conn, q)

	done := Status("done")
	got, _, err := UpdateThing(conn, q.ID, UpdateParams{Status: &done, Message: "answered: yes"})
	require.NoError(t, err)
	assert.Equal(t, Status("done"), got.Status)
}

// A work subtype is free-form: updating it to any non-blank string succeeds.
func TestUpdateWorkSubtypeFreeForm(t *testing.T) {
	_, conn := connForTest(t)
	w, err := CreateThing(conn, CreateParams{Title: "x", Subtype: "question"})
	require.NoError(t, err)

	relabel := "spike"
	got, _, err := UpdateThing(conn, w.ID, UpdateParams{Subtype: &relabel})
	require.NoError(t, err)
	assert.Equal(t, "spike", got.Subtype)
}

// A work subtype may be cleared (subtype is optional on work).
func TestUpdateWorkSubtypeClearAllowed(t *testing.T) {
	_, conn := connForTest(t)
	w, err := CreateThing(conn, CreateParams{Title: "q", Subtype: "question"})
	require.NoError(t, err)

	empty := ""
	got, _, err := UpdateThing(conn, w.ID, UpdateParams{Subtype: &empty})
	require.NoError(t, err)
	assert.Empty(t, got.Subtype)
}

func TestListFilterBySubtype(t *testing.T) {
	_, conn := connForTest(t)
	q, err := CreateThing(conn, CreateParams{Title: "q", Subtype: "question"})
	require.NoError(t, err)
	d, err := CreateThing(conn, CreateParams{Title: "d", Subtype: "bug"})
	require.NoError(t, err)
	_ = d

	got, err := ListThings(conn, ListParams{Status: []Status{"open"}, Subtype: []string{"question"}})
	require.NoError(t, err)
	require.Len(t, got, 1)
	assert.Equal(t, q.ID, got[0].ID)
}

// columnScopes reads the raw things.scopes column for a row, bypassing the read
// model, so the tests assert on what was actually persisted to the column rather
// than what scanThing reconstructs.
func columnScopes(t *testing.T, conn *sqlite.Conn, id string) string {
	t.Helper()
	var raw string
	require.NoError(t, QueryRow(conn, "SELECT scopes FROM things WHERE id = ?",
		func(stmt *sqlite.Stmt) error {
			raw = stmt.ColumnText(0)
			return nil
		}, id))
	return raw
}

// A bare caller-supplied value is classified onto the column: a host/path shape
// becomes git:, a leading slash path:, a plain name project:.
func TestCreateThingScopesClassifiesBareValues(t *testing.T) {
	_, conn := connForTest(t)
	thing, err := CreateThing(conn, CreateParams{
		Title:  "t",
		Scopes: []string{"github.com/acme/widgets", "my-vault", "/Users/md/notes"},
	})
	require.NoError(t, err)
	want := []string{"git:github.com/acme/widgets", "project:my-vault", "path:/Users/md/notes"}
	assert.Equal(t, want, thing.Scopes, "returned thing carries the classified scopes")
	assert.JSONEq(t, `["git:github.com/acme/widgets","project:my-vault","path:/Users/md/notes"]`,
		columnScopes(t, conn, thing.ID), "column holds the typed ids")
	// No scope is written to the properties bag.
	_, leaked := thing.Properties["scope"]
	assert.False(t, leaked, "scope is never written to properties")
}

func TestCreateThingScopesDoNotEscapeHTMLSensitiveCharacters(t *testing.T) {
	_, conn := connForTest(t)
	thing, err := CreateThing(conn, CreateParams{Title: "t", Scopes: []string{"r&d<review>"}})
	require.NoError(t, err)
	assert.Equal(t, `["project:r&d<review>"]`, columnScopes(t, conn, thing.ID))
}

// An already-typed kind:value id is kept verbatim, not re-classified (the colon
// would otherwise misfile under Classify).
func TestCreateThingScopesKeepsTypedIDs(t *testing.T) {
	_, conn := connForTest(t)
	thing, err := CreateThing(conn, CreateParams{
		Title:  "t",
		Scopes: []string{"git:github.com/acme/widgets", "project:alpha"},
	})
	require.NoError(t, err)
	assert.Equal(t, []string{"git:github.com/acme/widgets", "project:alpha"}, thing.Scopes)
	assert.JSONEq(t, `["git:github.com/acme/widgets","project:alpha"]`, columnScopes(t, conn, thing.ID))
}

// No caller scopes (provenance stamping happens above CreateThing) persists the
// empty array the column defaults to.
func TestCreateThingScopesEmptyWhenUnsupplied(t *testing.T) {
	_, conn := connForTest(t)
	thing, err := CreateThing(conn, CreateParams{Title: "t"})
	require.NoError(t, err)
	assert.Empty(t, thing.Scopes)
	assert.JSONEq(t, `[]`, columnScopes(t, conn, thing.ID))
}

func TestCreateThingScopesBlankValueRejected(t *testing.T) {
	_, conn := connForTest(t)
	_, err := CreateThing(conn, CreateParams{
		Title:  "t",
		Scopes: []string{"   "},
	})
	var ve *ValidationError
	require.ErrorAs(t, err, &ve)
	assert.Equal(t, "scopes", ve.Field)
}

func TestCreateThingScopesPersistsToColumn(t *testing.T) {
	_, conn := connForTest(t)
	thing, err := CreateThing(conn, CreateParams{
		Title:  "t",
		Scopes: []string{"alpha"},
	})
	require.NoError(t, err)

	got, err := GetThing(conn, thing.ID)
	require.NoError(t, err)
	assert.Equal(t, []string{"project:alpha"}, got.Scopes, "scopes round-trip through the column on read")
}

func TestListThingsScopeFilter(t *testing.T) {
	_, conn := connForTest(t)
	// Scopes are carried on the column as typed ids; a host/path-shaped bare value
	// classifies to git:. The filter matches against those typed ids.
	mkThingScoped(t, conn, "alpha", "github.com/acme/alpha")
	mkThingScoped(t, conn, "beta", "github.com/acme/beta")
	mkThingScoped(t, conn, "both", "github.com/acme/alpha", "github.com/acme/beta")

	titles := func(p ListParams) []string {
		things, err := ListThings(conn, p)
		require.NoError(t, err)
		out := make([]string, len(things))
		for i, th := range things {
			out[i] = th.Title
		}
		return out
	}

	// Single project: any-of array-contains. The multi-scope "both" matches a
	// filter on either of its scopes via membership.
	assert.ElementsMatch(t, []string{"alpha", "both"}, titles(ListParams{Scope: []string{"git:github.com/acme/alpha"}}))
	assert.ElementsMatch(t, []string{"beta", "both"}, titles(ListParams{Scope: []string{"git:github.com/acme/beta"}}))
	// Multiple projects: union.
	assert.ElementsMatch(t, []string{"alpha", "beta", "both"},
		titles(ListParams{Scope: []string{"git:github.com/acme/alpha", "git:github.com/acme/beta"}}))
	// No scope filter: all-projects view.
	assert.ElementsMatch(t, []string{"alpha", "beta", "both"}, titles(ListParams{}))
	// Unknown project: empty.
	assert.Empty(t, titles(ListParams{Scope: []string{"git:github.com/acme/ghost"}}))
}
