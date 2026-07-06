package db

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"zombiezen.com/go/sqlite"
)

// statusOf reads a thing's canonical status column directly.
func statusOf(t *testing.T, conn *sqlite.Conn, id string) Status {
	t.Helper()
	got, err := GetThing(conn, id)
	require.NoError(t, err)
	return got.Status
}

// doneP / canceledP build the pointer payloads the update path expects.
func doneP() *Status     { s := StatusDone; return &s }
func canceledP() *Status { s := StatusCanceled; return &s }

// A terminal transition to done over an open child_of descendant fails before
// mutating anything: the parent stays live and the child is untouched.
func TestUpdateDoneGuardsOpenDescendant(t *testing.T) {
	_, conn := connForTest(t)
	parent := mkThing(t, conn, "parent")
	child := mkThing(t, conn, "child")
	link(t, conn, child.ID, parent.ID, EdgeTypeChildOf)

	_, outcome, err := UpdateThing(conn, parent.ID, UpdateParams{Status: doneP(), Message: "shipped"})
	var ode *OpenDescendantsError
	require.ErrorAs(t, err, &ode)
	assert.False(t, ode.Cascade, "done has no cascade escape")
	require.Len(t, ode.Open, 1)
	assert.Equal(t, child.ID, ode.Open[0].ID)
	assert.Empty(t, outcome.CascadedDescendants)

	// Nothing mutated.
	assert.Equal(t, StatusPlanned, statusOf(t, conn, parent.ID))
	assert.Equal(t, StatusPlanned, statusOf(t, conn, child.ID))
}

// A transition to canceled without cascade fails the same way, but the error
// points at cascade as the resolution.
func TestUpdateCancelGuardsWithoutCascade(t *testing.T) {
	_, conn := connForTest(t)
	parent := mkThing(t, conn, "parent")
	child := mkThing(t, conn, "child")
	link(t, conn, child.ID, parent.ID, EdgeTypeChildOf)

	_, _, err := UpdateThing(conn, parent.ID, UpdateParams{Status: canceledP(), Message: "dropped"})
	var ode *OpenDescendantsError
	require.ErrorAs(t, err, &ode)
	assert.True(t, ode.Cascade, "cancel offers a cascade escape")
	assert.Equal(t, StatusPlanned, statusOf(t, conn, parent.ID))
	assert.Equal(t, StatusPlanned, statusOf(t, conn, child.ID))
}

// cascade:true cancels the parent and its eligible open descendants, each with a
// generated provenance comment naming the canceling ancestor.
func TestUpdateCancelCascade(t *testing.T) {
	_, conn := connForTest(t)
	parent := mkThing(t, conn, "parent")
	child := mkThing(t, conn, "child")
	grandchild := mkThing(t, conn, "grandchild")
	link(t, conn, child.ID, parent.ID, EdgeTypeChildOf)
	link(t, conn, grandchild.ID, child.ID, EdgeTypeChildOf)

	thing, outcome, err := UpdateThing(conn, parent.ID, UpdateParams{
		Status: canceledP(), Cascade: true, Message: "dropping the whole subtree",
	})
	require.NoError(t, err)
	assert.Equal(t, StatusCanceled, thing.Status)
	assert.Equal(t, StatusCanceled, statusOf(t, conn, child.ID))
	assert.Equal(t, StatusCanceled, statusOf(t, conn, grandchild.ID))

	assert.ElementsMatch(t, []string{child.ID, grandchild.ID}, ids(outcome.CascadedDescendants))
	assert.Empty(t, outcome.PreservedBoundaryDescendants)

	// Each canceled descendant carries a generated provenance comment tagged with
	// its transition to canceled, naming the parent as the canceling ancestor.
	comments, err := GetOwnComments(conn, child.ID)
	require.NoError(t, err)
	require.Len(t, comments, 1)
	assert.Contains(t, comments[0].Body, "ancestor "+parent.ID+" was canceled with cascade")
	assert.Equal(t, StatusCanceled, comments[0].ToStatus)
}

// A shared descendant with a live parent outside the closing subtree is preserved
// under that outside parent and reported, not canceled. The cascade does not walk
// through the boundary to the shared child's own descendants.
func TestUpdateCancelCascadePreservesBoundary(t *testing.T) {
	_, conn := connForTest(t)
	parent := mkThing(t, conn, "parent")
	outside := mkThing(t, conn, "outside")
	shared := mkThing(t, conn, "shared")
	under := mkThing(t, conn, "under-shared")
	// shared is a child of both parent (closing) and outside (surviving).
	link(t, conn, shared.ID, parent.ID, EdgeTypeChildOf)
	link(t, conn, shared.ID, outside.ID, EdgeTypeChildOf)
	link(t, conn, under.ID, shared.ID, EdgeTypeChildOf)

	_, outcome, err := UpdateThing(conn, parent.ID, UpdateParams{
		Status: canceledP(), Cascade: true, Message: "cancel parent, spare the shared child",
	})
	require.NoError(t, err)

	assert.Equal(t, []string{shared.ID}, ids(outcome.PreservedBoundaryDescendants))
	assert.Empty(t, outcome.CascadedDescendants, "the shared child is the only descendant and it is preserved")
	assert.Equal(t, StatusPlanned, statusOf(t, conn, shared.ID), "shared child survives under its outside parent")
	assert.Equal(t, StatusPlanned, statusOf(t, conn, under.ID), "cascade does not reach through the boundary")
}

// cascade:true is rejected for a done transition and for a non-terminal update,
// leaving every row unchanged.
func TestUpdateCascadeRejectedOutsideCancel(t *testing.T) {
	_, conn := connForTest(t)
	thing := mkThing(t, conn, "thing")

	done := StatusDone
	_, _, err := UpdateThing(conn, thing.ID, UpdateParams{Status: &done, Cascade: true, Message: "m"})
	var ve *ValidationError
	require.ErrorAs(t, err, &ve)
	assert.Equal(t, "cascade", ve.Field)

	active := StatusActive
	_, _, err = UpdateThing(conn, thing.ID, UpdateParams{Status: &active, Cascade: true})
	require.ErrorAs(t, err, &ve)

	// A cascade with no status field at all is also rejected.
	title := "new title"
	_, _, err = UpdateThing(conn, thing.ID, UpdateParams{Title: &title, Cascade: true})
	require.ErrorAs(t, err, &ve)

	assert.Equal(t, StatusPlanned, statusOf(t, conn, thing.ID), "no row mutated by a rejected cascade")
}

// A terminal transition over a subtree whose descendants are already terminal
// succeeds without cascade — closed descendants are not open work.
func TestUpdateDoneAllowsTerminalDescendants(t *testing.T) {
	_, conn := connForTest(t)
	parent := mkThing(t, conn, "parent")
	child := mkThing(t, conn, "child")
	// Close the child before linking so the parent's later done transition sees no
	// open descendant.
	setStatus(t, conn, child.ID, StatusDone)
	link(t, conn, child.ID, parent.ID, EdgeTypeChildOf)

	_, _, err := UpdateThing(conn, parent.ID, UpdateParams{Status: doneP(), Message: "shipped"})
	require.NoError(t, err)
	assert.Equal(t, StatusDone, statusOf(t, conn, parent.ID))
}
