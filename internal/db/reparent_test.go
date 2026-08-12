package db

import (
	"slices"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"zombiezen.com/go/sqlite"
)

// sweepNotes runs the sweep the way UpdateLoadedThing does — inside a
// transaction — so a refusal rolls back exactly as it does in production, and a
// test asserting "nothing moved" is asserting the real mechanism.
func sweepNotes(t *testing.T, conn *sqlite.Conn, rootID, destID string) ([]ReparentedNote, error) {
	t.Helper()
	var moved []ReparentedNote
	err := WithTx(conn, func() error {
		var err error
		moved, err = reparentNotes(conn, rootID, destID)
		return err
	})
	return moved, err
}

// parentsOf reads a thing's live child_of parent ids, sorted so an assertion
// doesn't depend on edge insertion order.
func parentsOf(t *testing.T, conn *sqlite.Conn, id string) []string {
	t.Helper()
	edges, err := GetEdges(conn, id)
	require.NoErrorf(t, err, "GetEdges(%s)", id)
	if edges == nil {
		// GetEdges returns nil for a thing with no edges at all (see its doc
		// comment) — a fully unparented row hits exactly that, not an empty
		// Outgoing map.
		return nil
	}
	var out []string
	for _, ref := range edges.Outgoing[string(EdgeTypeChildOf)] {
		out = append(out, ref.ID)
	}
	slices.Sort(out)
	return out
}

// A note whose only parents are under the closing row is unlinked from every
// one of them and linked to the destination — the plain sweep. Both removed
// parents are reported, so the caller narrates the move without re-querying.
func TestReparentNotesMovesNoteUnderTwoClosingMembers(t *testing.T) {
	_, conn := connForTest(t)
	target := mkThing(t, conn, "target plan")
	closing := mkThing(t, conn, "closing member")
	link(t, conn, closing.ID, target.ID, EdgeTypeChildOf)
	stepA := mkTask(t, conn, "step a", closing.ID)
	stepB := mkTask(t, conn, "step b", closing.ID)
	note := mkNote(t, conn, "an observation")
	link(t, conn, note.ID, stepA.ID, EdgeTypeChildOf)
	link(t, conn, note.ID, stepB.ID, EdgeTypeChildOf)

	moved, err := sweepNotes(t, conn, closing.ID, target.ID)
	require.NoError(t, err)

	require.Len(t, moved, 1)
	assert.Equal(t, note.ID, moved[0].ID)
	assert.Equal(t, TypeNote, moved[0].Type)
	assert.ElementsMatch(t, []string{stepA.ID, stepB.ID}, moved[0].RemovedParents)
	assert.Equal(t, target.ID, moved[0].LinkedTo)
	assert.Equal(t, []string{target.ID}, parentsOf(t, conn, note.ID))
}

// The case today's hand-run prose halts on: a note also parented to a SIBLING
// member under the same target. The sibling is outside the closing row's reach
// but under the destination, so the note keeps that parent, loses the closing
// one, and is not linked to the destination — the delivery review sees it
// through the sibling either way. It moves; it does not stop the run.
func TestReparentNotesKeepsSiblingMemberParent(t *testing.T) {
	_, conn := connForTest(t)
	target := mkThing(t, conn, "target plan")
	closing := mkThing(t, conn, "closing member")
	sibling := mkThing(t, conn, "sibling member")
	link(t, conn, closing.ID, target.ID, EdgeTypeChildOf)
	link(t, conn, sibling.ID, target.ID, EdgeTypeChildOf)
	note := mkNote(t, conn, "an observation")
	link(t, conn, note.ID, closing.ID, EdgeTypeChildOf)
	link(t, conn, note.ID, sibling.ID, EdgeTypeChildOf)

	moved, err := sweepNotes(t, conn, closing.ID, target.ID)
	require.NoError(t, err)

	require.Len(t, moved, 1)
	assert.Equal(t, []string{closing.ID}, moved[0].RemovedParents)
	assert.Empty(t, moved[0].LinkedTo, "the sibling already carries it under the destination")
	assert.Equal(t, []string{sibling.ID}, parentsOf(t, conn, note.ID))
}

// A parent outside the destination's subtree refuses the whole sweep, naming
// the note and that parent. Nothing moves: a second note that would otherwise
// have swept cleanly is left where it was.
func TestReparentNotesRefusesForeignParent(t *testing.T) {
	_, conn := connForTest(t)
	target := mkThing(t, conn, "target plan")
	closing := mkThing(t, conn, "closing member")
	link(t, conn, closing.ID, target.ID, EdgeTypeChildOf)
	elsewhere := mkThing(t, conn, "an unrelated plan")
	shared := mkNote(t, conn, "a shared observation")
	link(t, conn, shared.ID, closing.ID, EdgeTypeChildOf)
	link(t, conn, shared.ID, elsewhere.ID, EdgeTypeChildOf)
	plain := mkNote(t, conn, "a plain observation")
	link(t, conn, plain.ID, closing.ID, EdgeTypeChildOf)

	moved, err := sweepNotes(t, conn, closing.ID, target.ID)
	var fpe *ForeignNoteParentError
	require.ErrorAs(t, err, &fpe)
	assert.Equal(t, shared.ID, fpe.NoteID)
	assert.Equal(t, elsewhere.ID, fpe.ParentID)
	assert.Equal(t, target.ID, fpe.DestinationID)
	assert.Empty(t, moved)

	assert.Equal(t, []string{closing.ID}, parentsOf(t, conn, plain.ID),
		"the refusal is all-or-nothing: no note moved")
}

// A note parented to another note rides along with its parent and needs no rule
// of its own: the outer note moves to the destination, the inner one keeps the
// outer as its parent and is not reported as moved.
func TestReparentNotesNestedNoteRidesAlong(t *testing.T) {
	_, conn := connForTest(t)
	target := mkThing(t, conn, "target plan")
	closing := mkThing(t, conn, "closing member")
	link(t, conn, closing.ID, target.ID, EdgeTypeChildOf)
	outer := mkNote(t, conn, "outer observation")
	inner := mkNote(t, conn, "inner observation")
	link(t, conn, outer.ID, closing.ID, EdgeTypeChildOf)
	link(t, conn, inner.ID, outer.ID, EdgeTypeChildOf)

	moved, err := sweepNotes(t, conn, closing.ID, target.ID)
	require.NoError(t, err)

	require.Len(t, moved, 1, "only the outer note changed parents")
	assert.Equal(t, outer.ID, moved[0].ID)
	assert.Equal(t, target.ID, moved[0].LinkedTo)
	assert.Equal(t, []string{target.ID}, parentsOf(t, conn, outer.ID))
	assert.Equal(t, []string{outer.ID}, parentsOf(t, conn, inner.ID), "the nested note rides along")
}

// The two "leave it alone" cases compose on one note: a nested note that is
// ALSO parented straight to the closing row loses that direct edge but keeps
// its note parent, and is not linked to the destination — it already gets there
// through the note that moved. Linking it too would lay a second path to the
// same place.
func TestReparentNotesNestedNoteAlsoUnderTheClosingRow(t *testing.T) {
	_, conn := connForTest(t)
	target := mkThing(t, conn, "target plan")
	closing := mkThing(t, conn, "closing member")
	link(t, conn, closing.ID, target.ID, EdgeTypeChildOf)
	outer := mkNote(t, conn, "outer observation")
	inner := mkNote(t, conn, "inner observation")
	link(t, conn, outer.ID, closing.ID, EdgeTypeChildOf)
	link(t, conn, inner.ID, outer.ID, EdgeTypeChildOf)
	link(t, conn, inner.ID, closing.ID, EdgeTypeChildOf)

	moved, err := sweepNotes(t, conn, closing.ID, target.ID)
	require.NoError(t, err)

	require.Len(t, moved, 2)
	byID := map[string]ReparentedNote{moved[0].ID: moved[0], moved[1].ID: moved[1]}
	assert.Equal(t, target.ID, byID[outer.ID].LinkedTo)
	assert.Equal(t, []string{closing.ID}, byID[inner.ID].RemovedParents)
	assert.Empty(t, byID[inner.ID].LinkedTo, "the inner note already reaches the target through the outer one")
	assert.Equal(t, []string{target.ID}, parentsOf(t, conn, outer.ID))
	assert.Equal(t, []string{outer.ID}, parentsOf(t, conn, inner.ID))
}

// A note held by a parent that's ALSO being swept in the same sweep, and by a
// SECOND parent that's foreign (outside both the closing subtree and the
// destination's subtree), still refuses the whole sweep: the sweeping-class
// parent alone would leave the note held (no refusal), but the foreign
// parent is visited in the same classification loop and its own case
// (default) refuses regardless of what the note's other parents resolved to.
func TestReparentNotesRefusesForeignParentEvenWithASweepingParent(t *testing.T) {
	_, conn := connForTest(t)
	target := mkThing(t, conn, "target plan")
	closing := mkThing(t, conn, "closing member")
	link(t, conn, closing.ID, target.ID, EdgeTypeChildOf)
	outer := mkNote(t, conn, "outer observation")
	link(t, conn, outer.ID, closing.ID, EdgeTypeChildOf)
	elsewhere := mkThing(t, conn, "an unrelated plan")
	shared := mkNote(t, conn, "a note with a sweeping parent and a foreign one")
	link(t, conn, shared.ID, outer.ID, EdgeTypeChildOf)
	link(t, conn, shared.ID, elsewhere.ID, EdgeTypeChildOf)

	moved, err := sweepNotes(t, conn, closing.ID, target.ID)
	var fpe *ForeignNoteParentError
	require.ErrorAs(t, err, &fpe)
	assert.Equal(t, shared.ID, fpe.NoteID)
	assert.Equal(t, elsewhere.ID, fpe.ParentID)
	assert.Equal(t, target.ID, fpe.DestinationID)
	assert.Empty(t, moved, "the refusal is all-or-nothing: not even the outer note moved")

	assert.Equal(t, []string{closing.ID}, parentsOf(t, conn, outer.ID))
	assert.ElementsMatch(t, []string{elsewhere.ID, outer.ID}, parentsOf(t, conn, shared.ID))
}

// A note carries its subtree with it, so a note with OPEN non-note work under
// it refuses rather than moves. Otherwise that work would leave the closing
// row's reach and the close would land over open decomposition the gate had
// just refused it for — the gate reads reachability, and the sweep would have
// quietly rewritten it.
func TestReparentNotesRefusesNoteCarryingOpenWork(t *testing.T) {
	_, conn := connForTest(t)
	target := mkThing(t, conn, "target plan")
	closing := mkThing(t, conn, "closing member")
	link(t, conn, closing.ID, target.ID, EdgeTypeChildOf)
	note := mkNote(t, conn, "an observation")
	link(t, conn, note.ID, closing.ID, EdgeTypeChildOf)
	// A plan, not a task: invariant 2 forbids a task directly under a note, so a
	// nested plan is the shape that reaches this.
	sub := mkThing(t, conn, "open work under the note")
	link(t, conn, sub.ID, note.ID, EdgeTypeChildOf)

	_, err := sweepNotes(t, conn, closing.ID, target.ID)
	var ve *ValidationError
	require.ErrorAs(t, err, &ve)
	assert.Equal(t, "reparent_notes_to", ve.Field)
	assert.Contains(t, ve.Message, note.ID)
	assert.Contains(t, ve.Message, sub.ID)
	assert.Equal(t, []string{closing.ID}, parentsOf(t, conn, note.ID), "nothing moved")

	// And the close it would have unblocked is still refused, naming both rows —
	// the gate's own answer, not a sweep that quietly satisfied it.
	closing = stampFirstGoalAchieved(t, conn, closing)
	_, _, err = UpdateThing(conn, closing.ID, UpdateParams{
		Status:          doneP(),
		Message:         "trying to close over relocated work",
		ReparentNotesTo: new(target.ID),
	})
	require.ErrorAs(t, err, &ve)
	assert.Equal(t, StatusOpen, statusOf(t, conn, closing.ID))
	assert.Equal(t, StatusOpen, statusOf(t, conn, sub.ID))
}

// The refusal reaches through nested notes. A ride-along note is never checked
// on its own — it has no removed parents — so the open work under it is caught
// only because the check walks the whole subtree of the note that IS moving.
// Narrowing that walk to direct children would let this shape through.
func TestReparentNotesRefusesOpenWorkUnderANestedNote(t *testing.T) {
	_, conn := connForTest(t)
	target := mkThing(t, conn, "target plan")
	closing := mkThing(t, conn, "closing member")
	link(t, conn, closing.ID, target.ID, EdgeTypeChildOf)
	outer := mkNote(t, conn, "outer observation")
	inner := mkNote(t, conn, "inner observation")
	link(t, conn, outer.ID, closing.ID, EdgeTypeChildOf)
	link(t, conn, inner.ID, outer.ID, EdgeTypeChildOf)
	sub := mkThing(t, conn, "open work under the inner note")
	link(t, conn, sub.ID, inner.ID, EdgeTypeChildOf)

	_, err := sweepNotes(t, conn, closing.ID, target.ID)
	var ve *ValidationError
	require.ErrorAs(t, err, &ve)
	assert.Contains(t, ve.Message, outer.ID, "named against the note that would have moved")
	assert.Contains(t, ve.Message, sub.ID)
	assert.Equal(t, []string{closing.ID}, parentsOf(t, conn, outer.ID), "nothing moved")
}

// Terminal work under a note is not open decomposition, so it doesn't refuse:
// the note moves and the closed row rides along with it.
func TestReparentNotesMovesNoteCarryingOnlyClosedWork(t *testing.T) {
	_, conn := connForTest(t)
	target := mkThing(t, conn, "target plan")
	closing := mkThing(t, conn, "closing member")
	link(t, conn, closing.ID, target.ID, EdgeTypeChildOf)
	note := mkNote(t, conn, "an observation")
	link(t, conn, note.ID, closing.ID, EdgeTypeChildOf)
	sub := mkThing(t, conn, "work under the note that already landed")
	link(t, conn, sub.ID, note.ID, EdgeTypeChildOf)
	sub = stampFirstGoalAchieved(t, conn, sub)
	setStatus(t, conn, sub.ID, StatusDone)

	moved, err := sweepNotes(t, conn, closing.ID, target.ID)
	require.NoError(t, err)
	require.Len(t, moved, 1)
	assert.Equal(t, target.ID, moved[0].LinkedTo)
	assert.Equal(t, []string{note.ID}, parentsOf(t, conn, sub.ID), "the closed row rides along under the note")
}

// The sweep covers open notes only. A note already disposed of stays where it
// was captured — it holds nothing open, so there is nothing to relocate.
func TestReparentNotesSkipsTerminalNotes(t *testing.T) {
	_, conn := connForTest(t)
	target := mkThing(t, conn, "target plan")
	closing := mkThing(t, conn, "closing member")
	link(t, conn, closing.ID, target.ID, EdgeTypeChildOf)
	closed := mkNote(t, conn, "an addressed observation")
	link(t, conn, closed.ID, closing.ID, EdgeTypeChildOf)
	_, _, err := UpdateThing(conn, closed.ID, UpdateParams{Status: doneP(), Message: "addressed"})
	require.NoError(t, err)

	moved, err := sweepNotes(t, conn, closing.ID, target.ID)
	require.NoError(t, err)
	assert.Empty(t, moved)
	assert.Equal(t, []string{closing.ID}, parentsOf(t, conn, closed.ID))
}

// Non-note descendants are never swept: the sweep relocates captured
// observations, not the decomposed work the close is accounting for.
func TestReparentNotesLeavesNonNoteDescendants(t *testing.T) {
	_, conn := connForTest(t)
	target := mkThing(t, conn, "target plan")
	closing := mkThing(t, conn, "closing member")
	link(t, conn, closing.ID, target.ID, EdgeTypeChildOf)
	step := mkTask(t, conn, "an open step", closing.ID)

	moved, err := sweepNotes(t, conn, closing.ID, target.ID)
	require.NoError(t, err)
	assert.Empty(t, moved)
	assert.Equal(t, []string{closing.ID}, parentsOf(t, conn, step.ID))
}

// A parent that SURVIVES the close is still unlinked when it lies on a path
// from the closing row to the note. Here the note's parent is held out of the
// closing subtree by a parent outside the destination — so it lives on — but
// the closing row still reaches the note through it, and that reachability is
// exactly what the done gate counts. Leaving the edge alone would leave the
// close refused by the note the sweep was called to relocate.
func TestReparentNotesUnlinksSurvivingParentOnThePath(t *testing.T) {
	_, conn := connForTest(t)
	target := mkThing(t, conn, "target plan")
	closing := mkThing(t, conn, "closing member")
	link(t, conn, closing.ID, target.ID, EdgeTypeChildOf)
	outside := mkThing(t, conn, "a plan outside the target")
	// shared is a child of the closing member and of the outside plan, so the
	// close preserves it rather than cascading over it. It is already closed, so
	// it is not itself open work holding the gate.
	shared := mkThing(t, conn, "shared work")
	link(t, conn, shared.ID, closing.ID, EdgeTypeChildOf)
	link(t, conn, shared.ID, outside.ID, EdgeTypeChildOf)
	shared = stampFirstGoalAchieved(t, conn, shared)
	setStatus(t, conn, shared.ID, StatusDone)
	note := mkNote(t, conn, "an observation under the shared work")
	link(t, conn, note.ID, shared.ID, EdgeTypeChildOf)

	closing = stampFirstGoalAchieved(t, conn, closing)
	_, outcome, err := UpdateThing(conn, closing.ID, UpdateParams{
		Status:          doneP(),
		Message:         "member accepted",
		ReparentNotesTo: new(target.ID),
	})
	require.NoError(t, err, "the sweep has to break the path or the gate still refuses")
	assert.Equal(t, StatusDone, statusOf(t, conn, closing.ID))
	require.Len(t, outcome.ReparentedNotes, 1)
	assert.Equal(t, []string{shared.ID}, outcome.ReparentedNotes[0].RemovedParents)
	assert.Equal(t, []string{target.ID}, parentsOf(t, conn, note.ID))
	assert.ElementsMatch(t, []string{closing.ID, outside.ID}, parentsOf(t, conn, shared.ID),
		"the sweep only ever edits a note's parents, never the surviving row's own")
}

// The destination's three requirements are three separate refusals.
func TestReparentNotesDestinationRefusals(t *testing.T) {
	t.Run("must exist", func(t *testing.T) {
		_, conn := connForTest(t)
		closing := mkThing(t, conn, "closing member")
		_, err := sweepNotes(t, conn, closing.ID, "nosuchthing")
		var nfe *NotFoundError
		require.ErrorAs(t, err, &nfe)
	})

	t.Run("must be live", func(t *testing.T) {
		_, conn := connForTest(t)
		target := mkThing(t, conn, "target plan")
		closing := mkThing(t, conn, "closing member")
		link(t, conn, closing.ID, target.ID, EdgeTypeChildOf)
		_, _, err := UpdateThing(conn, target.ID, UpdateParams{Status: canceledP(), Message: "dropped"})
		require.NoError(t, err)

		_, err = sweepNotes(t, conn, closing.ID, target.ID)
		var ve *ValidationError
		require.ErrorAs(t, err, &ve)
		assert.Equal(t, "reparent_notes_to", ve.Field)
		assert.Contains(t, ve.Message, "still open")
	})

	t.Run("must be a plan", func(t *testing.T) {
		_, conn := connForTest(t)
		container := mkNote(t, conn, "a note holding work")
		closing := mkNote(t, conn, "a nested note")
		link(t, conn, closing.ID, container.ID, EdgeTypeChildOf)

		_, err := sweepNotes(t, conn, closing.ID, container.ID)
		var ve *ValidationError
		require.ErrorAs(t, err, &ve)
		assert.Equal(t, "reparent_notes_to", ve.Field)
		assert.Contains(t, ve.Message, "only a plan")
	})

	t.Run("must be an ancestor", func(t *testing.T) {
		_, conn := connForTest(t)
		elsewhere := mkThing(t, conn, "an unrelated plan")
		closing := mkThing(t, conn, "closing member")

		_, err := sweepNotes(t, conn, closing.ID, elsewhere.ID)
		var ve *ValidationError
		require.ErrorAs(t, err, &ve)
		assert.Equal(t, "reparent_notes_to", ve.Field)
		assert.Contains(t, ve.Message, "not a child_of ancestor")
	})

	t.Run("the closing row is not its own ancestor", func(t *testing.T) {
		_, conn := connForTest(t)
		closing := mkThing(t, conn, "closing member")
		_, err := sweepNotes(t, conn, closing.ID, closing.ID)
		var ve *ValidationError
		require.ErrorAs(t, err, &ve)
		assert.Contains(t, ve.Message, "not a child_of ancestor")
	})
}

// The field on `update`, end to end: an open note refuses a closing plan's done,
// and the same call that names a destination sweeps the note there and lands the
// close. The result's outcome names what moved.
func TestUpdateReparentNotesUnblocksPlanClose(t *testing.T) {
	_, conn := connForTest(t)
	target := mkThing(t, conn, "target plan")
	closing := mkThing(t, conn, "nested plan")
	link(t, conn, closing.ID, target.ID, EdgeTypeChildOf)
	note := mkNote(t, conn, "an observation")
	link(t, conn, note.ID, closing.ID, EdgeTypeChildOf)
	closing = stampFirstGoalAchieved(t, conn, closing)

	_, _, err := UpdateThing(conn, closing.ID, UpdateParams{Status: doneP(), Message: "checkpoint accepted"})
	var ode *OpenDescendantsError
	require.ErrorAs(t, err, &ode, "the plan's done gate still counts the open note")

	_, outcome, err := UpdateThing(conn, closing.ID, UpdateParams{
		Status:          doneP(),
		Message:         "checkpoint accepted",
		ReparentNotesTo: new(target.ID),
	})
	require.NoError(t, err)
	assert.Equal(t, StatusDone, statusOf(t, conn, closing.ID))
	require.Len(t, outcome.ReparentedNotes, 1)
	assert.Equal(t, note.ID, outcome.ReparentedNotes[0].ID)
	assert.Equal(t, []string{closing.ID}, outcome.ReparentedNotes[0].RemovedParents)
	assert.Equal(t, target.ID, outcome.ReparentedNotes[0].LinkedTo)
	assert.Equal(t, []string{target.ID}, parentsOf(t, conn, note.ID))
	assert.Equal(t, StatusOpen, statusOf(t, conn, note.ID), "the note stays open for delivery review")
}

// One transaction: reparent, then the gate decides. A close the gate still
// refuses rolls the moves back, so the sweep can't leave the graph rearranged
// around a row that never closed.
func TestUpdateReparentNotesRollsBackWhenCloseRefused(t *testing.T) {
	_, conn := connForTest(t)
	target := mkThing(t, conn, "target plan")
	closing := mkThing(t, conn, "nested plan")
	link(t, conn, closing.ID, target.ID, EdgeTypeChildOf)
	note := mkNote(t, conn, "an observation")
	link(t, conn, note.ID, closing.ID, EdgeTypeChildOf)
	step := mkTask(t, conn, "an unfinished step", closing.ID)
	closing = stampFirstGoalAchieved(t, conn, closing)

	_, _, err := UpdateThing(conn, closing.ID, UpdateParams{
		Status:          doneP(),
		Message:         "trying to close early",
		ReparentNotesTo: new(target.ID),
	})
	var ode *OpenDescendantsError
	require.ErrorAs(t, err, &ode, "the open step still refuses done")
	require.Len(t, ode.Open, 1)
	assert.Equal(t, step.ID, ode.Open[0].ID)

	assert.Equal(t, StatusOpen, statusOf(t, conn, closing.ID))
	assert.Equal(t, []string{closing.ID}, parentsOf(t, conn, note.ID), "the sweep rolled back with the refused close")
}

// The sweep is not tied to a status transition: named on its own it relocates
// the notes and nothing else.
func TestUpdateReparentNotesWithoutStatusChange(t *testing.T) {
	_, conn := connForTest(t)
	target := mkThing(t, conn, "target plan")
	closing := mkThing(t, conn, "nested plan")
	link(t, conn, closing.ID, target.ID, EdgeTypeChildOf)
	note := mkNote(t, conn, "an observation")
	link(t, conn, note.ID, closing.ID, EdgeTypeChildOf)

	thing, outcome, err := UpdateThing(conn, closing.ID, UpdateParams{ReparentNotesTo: new(target.ID)})
	require.NoError(t, err)
	assert.Equal(t, StatusOpen, thing.Status)
	require.Len(t, outcome.ReparentedNotes, 1)
	assert.Equal(t, []string{target.ID}, parentsOf(t, conn, note.ID))
}

// A sweep that moves nothing is still a legal update — a run naming a
// destination shouldn't have to first work out whether any note is there.
func TestUpdateReparentNotesWithNoNotesSucceeds(t *testing.T) {
	_, conn := connForTest(t)
	target := mkThing(t, conn, "target plan")
	closing := mkThing(t, conn, "nested plan")
	link(t, conn, closing.ID, target.ID, EdgeTypeChildOf)
	closing = stampFirstGoalAchieved(t, conn, closing)

	_, outcome, err := UpdateThing(conn, closing.ID, UpdateParams{
		Status:          doneP(),
		Message:         "nothing to sweep",
		ReparentNotesTo: new(target.ID),
	})
	require.NoError(t, err)
	assert.Empty(t, outcome.ReparentedNotes)
	assert.Equal(t, StatusDone, statusOf(t, conn, closing.ID))
}

// ReparentNotesTo and ReparentTo set together in the same update: thing.go
// runs reparentNotes then reparentTo, sequentially, inside one transaction.
// Here the task's own note is swept to one destination while the task itself
// moves to a DIFFERENT new parent — two edges rewritten by one call, and both
// have to land coherently.
func TestUpdateReparentNotesToAndReparentToTogether(t *testing.T) {
	_, conn := connForTest(t)
	notesDest := mkThing(t, conn, "notes destination")
	oldParent := mkThing(t, conn, "task's old parent")
	link(t, conn, oldParent.ID, notesDest.ID, EdgeTypeChildOf)
	newParent := mkThing(t, conn, "task's new parent")
	task := mkTask(t, conn, "a task with its own note", oldParent.ID)
	note := mkNote(t, conn, "an observation on the task")
	link(t, conn, note.ID, task.ID, EdgeTypeChildOf)

	thing, outcome, err := UpdateThing(conn, task.ID, UpdateParams{
		ReparentNotesTo: &notesDest.ID,
		ReparentTo:      &newParent.ID,
	})
	require.NoError(t, err)
	assert.Equal(t, TypeTask, thing.Type)

	require.Len(t, outcome.ReparentedNotes, 1)
	assert.Equal(t, note.ID, outcome.ReparentedNotes[0].ID)
	assert.Equal(t, []string{task.ID}, outcome.ReparentedNotes[0].RemovedParents)
	assert.Equal(t, notesDest.ID, outcome.ReparentedNotes[0].LinkedTo)
	assert.Equal(t, []string{notesDest.ID}, parentsOf(t, conn, note.ID), "the note swept to its own destination")

	require.Len(t, outcome.RemovedParents, 1)
	assert.Equal(t, oldParent.ID, outcome.RemovedParents[0].ID)
	assert.Equal(t, []string{newParent.ID}, parentsOf(t, conn, task.ID), "the task itself moved to a different new parent")
}
