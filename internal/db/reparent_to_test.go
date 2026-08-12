package db

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"zombiezen.com/go/sqlite"
)

// reparentToDirect runs reparentTo the way UpdateLoadedThing does — inside a
// transaction — so the type invariants a call might put in play are checked
// at the same boundary they are in production.
func reparentToDirect(t *testing.T, conn *sqlite.Conn, thingID string, destID *string) ([]ClosureDescendant, error) {
	t.Helper()
	var removed []ClosureDescendant
	err := WithTx(conn, func() error {
		var err error
		removed, err = reparentTo(conn, thingID, destID)
		return err
	})
	return removed, err
}

// reparent_to replaces every one of the row's live child_of parents with the
// named one in a single call. Both old parents are unlinked and reported
// removed; the row ends up parented to the new one alone.
func TestReparentToReplacesMultipleParents(t *testing.T) {
	_, conn := connForTest(t)
	parentA := mkThing(t, conn, "parent a")
	parentB := mkThing(t, conn, "parent b")
	dest := mkThing(t, conn, "new parent")
	note := mkNote(t, conn, "an observation")
	link(t, conn, note.ID, parentA.ID, EdgeTypeChildOf)
	link(t, conn, note.ID, parentB.ID, EdgeTypeChildOf)

	removed, err := reparentToDirect(t, conn, note.ID, &dest.ID)
	require.NoError(t, err)

	require.Len(t, removed, 2)
	gotIDs := []string{removed[0].ID, removed[1].ID}
	assert.ElementsMatch(t, []string{parentA.ID, parentB.ID}, gotIDs)
	assert.Equal(t, []string{dest.ID}, parentsOf(t, conn, note.ID))
}

// A null destination (the empty-string sentinel NormalizeUpdateNulls writes
// for an explicit top-level null) removes every parent, leaving the row
// unparented — unlike reparent_notes_to, which refuses null outright.
func TestReparentToNullUnparentsRow(t *testing.T) {
	_, conn := connForTest(t)
	parent := mkThing(t, conn, "a parent")
	note := mkNote(t, conn, "an observation")
	link(t, conn, note.ID, parent.ID, EdgeTypeChildOf)

	empty := ""
	removed, err := reparentToDirect(t, conn, note.ID, &empty)
	require.NoError(t, err)

	require.Len(t, removed, 1)
	assert.Equal(t, parent.ID, removed[0].ID)
	assert.Empty(t, parentsOf(t, conn, note.ID))
}

// A parent reparent_to already names is left untouched rather than unlinked
// and relinked: nothing to remove, nothing reported.
func TestReparentToLeavesAlreadyNamedParentUntouched(t *testing.T) {
	_, conn := connForTest(t)
	dest := mkThing(t, conn, "the only parent")
	note := mkNote(t, conn, "an observation")
	link(t, conn, note.ID, dest.ID, EdgeTypeChildOf)

	removed, err := reparentToDirect(t, conn, note.ID, &dest.ID)
	require.NoError(t, err)
	assert.Empty(t, removed)
	assert.Equal(t, []string{dest.ID}, parentsOf(t, conn, note.ID))
}

// The destination may already be one of SEVERAL live parents. Only the other
// parents are removed; the one matching destID is left alone and not
// reported as removed alongside them.
func TestReparentToAlreadyParentedAmongSeveral(t *testing.T) {
	_, conn := connForTest(t)
	parentA := mkThing(t, conn, "parent a")
	dest := mkThing(t, conn, "already a parent")
	note := mkNote(t, conn, "an observation")
	link(t, conn, note.ID, parentA.ID, EdgeTypeChildOf)
	link(t, conn, note.ID, dest.ID, EdgeTypeChildOf)

	removed, err := reparentToDirect(t, conn, note.ID, &dest.ID)
	require.NoError(t, err)

	require.Len(t, removed, 1)
	assert.Equal(t, parentA.ID, removed[0].ID)
	assert.Equal(t, []string{dest.ID}, parentsOf(t, conn, note.ID))
}

// A destination that doesn't resolve surfaces GetThingByPrefix's own
// not-found error, same as reparent_notes_to's destination.
func TestReparentToRefusesUnknownDestination(t *testing.T) {
	_, conn := connForTest(t)
	note := mkNote(t, conn, "an observation")

	missing := "nosuchthing"
	_, err := reparentToDirect(t, conn, note.ID, &missing)
	var nfe *NotFoundError
	require.ErrorAs(t, err, &nfe)
}

// Retype-plus-reparent in one payload: a task under a note fails invariant 2
// (a live task needs a live plan-or-task parent) on its own, but landing both
// edits through UpdateThing in the same call is judged on the FINAL state —
// type task, parent a plan — not the invalid intermediate.
func TestUpdateReparentToWithRetypeValidatesFinalState(t *testing.T) {
	_, conn := connForTest(t)
	plan := mkThing(t, conn, "a plan")
	container := mkNote(t, conn, "a container note")
	child := mkNote(t, conn, "a nested note")
	link(t, conn, child.ID, container.ID, EdgeTypeChildOf)

	taskType := TypeTask
	thing, outcome, err := UpdateThing(conn, child.ID, UpdateParams{
		Type:       &taskType,
		ReparentTo: &plan.ID,
	})
	require.NoError(t, err)
	assert.Equal(t, TypeTask, thing.Type)
	require.Len(t, outcome.RemovedParents, 1)
	assert.Equal(t, container.ID, outcome.RemovedParents[0].ID)
	assert.Equal(t, []string{plan.ID}, parentsOf(t, conn, child.ID))

	// The retype alone — with no reparent — would strand it: proves the
	// scenario above actually needed the invariant, not that a bare retype
	// under a note happens to be legal.
	other := mkNote(t, conn, "another container note")
	stray := mkNote(t, conn, "a stray note")
	link(t, conn, stray.ID, other.ID, EdgeTypeChildOf)
	_, _, err = UpdateThing(conn, stray.ID, UpdateParams{Type: &taskType})
	var tpe *TaskParentError
	require.ErrorAs(t, err, &tpe, "a task left under only a note has no qualifying parent")
}

// The result's effects name each removed parent under relation
// removed_parent, so a caller that overreached can see it and re-link.
func TestUpdateReparentToSurfacesRemovedParentsInEffects(t *testing.T) {
	_, conn := connForTest(t)
	parentA := mkThing(t, conn, "parent a")
	parentB := mkThing(t, conn, "parent b")
	dest := mkThing(t, conn, "new parent")
	note := mkNote(t, conn, "an observation")
	link(t, conn, note.ID, parentA.ID, EdgeTypeChildOf)
	link(t, conn, note.ID, parentB.ID, EdgeTypeChildOf)

	_, outcome, err := UpdateThing(conn, note.ID, UpdateParams{ReparentTo: &dest.ID})
	require.NoError(t, err)

	effects := EffectsFromClosure(outcome)
	require.Len(t, effects, 2)
	for _, e := range effects {
		assert.Equal(t, "removed_parent", e.Relation)
	}
}

// A bare reparent_to (no status change) is still a legal update on its own —
// the field doesn't need a status transition to ride along with.
func TestUpdateReparentToWithoutStatusChange(t *testing.T) {
	_, conn := connForTest(t)
	parent := mkThing(t, conn, "old parent")
	dest := mkThing(t, conn, "new parent")
	note := mkNote(t, conn, "an observation")
	link(t, conn, note.ID, parent.ID, EdgeTypeChildOf)

	thing, outcome, err := UpdateThing(conn, note.ID, UpdateParams{ReparentTo: &dest.ID})
	require.NoError(t, err)
	assert.Equal(t, StatusOpen, thing.Status)
	require.Len(t, outcome.RemovedParents, 1)
	assert.Equal(t, parent.ID, outcome.RemovedParents[0].ID)
	assert.Equal(t, []string{dest.ID}, parentsOf(t, conn, note.ID))
}
