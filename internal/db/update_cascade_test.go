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
	require.Len(t, ode.Open, 1)
	assert.Equal(t, child.ID, ode.Open[0].ID)
	assert.Empty(t, outcome.CascadedDescendants)

	// Nothing mutated.
	assert.Equal(t, StatusOpen, statusOf(t, conn, parent.ID))
	assert.Equal(t, StatusOpen, statusOf(t, conn, child.ID))
}

// Canceling a parent cascades by default, canceling the parent and its eligible
// open descendants, each with a generated provenance comment naming the ancestor.
func TestUpdateCancelCascade(t *testing.T) {
	_, conn := connForTest(t)
	parent := mkThing(t, conn, "parent")
	child := mkThing(t, conn, "child")
	grandchild := mkThing(t, conn, "grandchild")
	link(t, conn, child.ID, parent.ID, EdgeTypeChildOf)
	link(t, conn, grandchild.ID, child.ID, EdgeTypeChildOf)

	thing, outcome, err := UpdateThing(conn, parent.ID, UpdateParams{
		Status: canceledP(), Message: "dropping the whole subtree",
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
	assert.Contains(t, comments[0].Body, "ancestor "+parent.ID+" was canceled")
	assert.Equal(t, StatusCanceled, comments[0].ToStatus)
}

// The cancel-open-only asymmetry: a cancel cascade touches only open
// descendants, leaving already-terminal ones as they are — unlike delete, which
// sweeps terminal descendants too. The done child stays done and is not reported.
func TestUpdateCancelSkipsTerminalDescendants(t *testing.T) {
	_, conn := connForTest(t)
	parent := mkThing(t, conn, "parent")
	open := mkThing(t, conn, "open-child")
	closed := mkThing(t, conn, "closed-child")
	closed = stampFirstGoalAchieved(t, conn, closed)
	setStatus(t, conn, closed.ID, StatusDone)
	link(t, conn, open.ID, parent.ID, EdgeTypeChildOf)
	link(t, conn, closed.ID, parent.ID, EdgeTypeChildOf)

	_, outcome, err := UpdateThing(conn, parent.ID, UpdateParams{Status: canceledP(), Message: "drop the open work"})
	require.NoError(t, err)
	assert.Equal(t, []string{open.ID}, ids(outcome.CascadedDescendants), "only the open descendant is canceled")
	assert.Equal(t, StatusCanceled, statusOf(t, conn, open.ID))
	assert.Equal(t, StatusDone, statusOf(t, conn, closed.ID), "terminal descendant left untouched by the cancel cascade")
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
		Status: canceledP(), Message: "cancel parent, spare the shared child",
	})
	require.NoError(t, err)

	assert.Equal(t, []string{shared.ID}, ids(outcome.PreservedBoundaryDescendants))
	assert.Empty(t, outcome.CascadedDescendants, "the shared child is the only descendant and it is preserved")
	assert.Equal(t, StatusOpen, statusOf(t, conn, shared.ID), "shared child survives under its outside parent")
	assert.Equal(t, StatusOpen, statusOf(t, conn, under.ID), "cascade does not reach through the boundary")
}

// An open observation that is a boundary descendant — child_of the closing
// plan and also child_of a live plan outside it — still blocks done. It is
// held out of the closing subtree (a live parent survives it), so a cascade
// would preserve rather than close it, but done is a completion gate, not a
// cascade: the observation is open work reachable from the closing plan
// either way, and sharing a parent does not excuse it.
func TestUpdateDoneGuardsSharedBoundaryDescendant(t *testing.T) {
	_, conn := connForTest(t)
	closing := mkThing(t, conn, "closing-plan")
	outside := mkThing(t, conn, "outside-plan")
	shared := mkThing(t, conn, "shared-observation")
	link(t, conn, shared.ID, closing.ID, EdgeTypeChildOf)
	link(t, conn, shared.ID, outside.ID, EdgeTypeChildOf)

	closing = stampFirstGoalAchieved(t, conn, closing)
	_, outcome, err := UpdateThing(conn, closing.ID, UpdateParams{Status: doneP(), Message: "shipped"})

	var ode *OpenDescendantsError
	require.ErrorAs(t, err, &ode)
	require.Len(t, ode.Open, 1)
	assert.Equal(t, shared.ID, ode.Open[0].ID)
	assert.Empty(t, outcome.CascadedDescendants)

	// Nothing mutated: the closing plan stays open and the shared observation
	// is untouched.
	assert.Equal(t, StatusOpen, statusOf(t, conn, closing.ID))
	assert.Equal(t, StatusOpen, statusOf(t, conn, shared.ID))
}

// A terminal transition over a subtree whose descendants are already terminal
// succeeds without cascade — closed descendants are not open work.
func TestUpdateDoneAllowsTerminalDescendants(t *testing.T) {
	_, conn := connForTest(t)
	parent := mkThing(t, conn, "parent")
	child := mkThing(t, conn, "child")
	// Close the child before linking so the parent's later done transition sees no
	// open descendant.
	child = stampFirstGoalAchieved(t, conn, child)
	setStatus(t, conn, child.ID, StatusDone)
	link(t, conn, child.ID, parent.ID, EdgeTypeChildOf)

	parent = stampFirstGoalAchieved(t, conn, parent)
	_, _, err := UpdateThing(conn, parent.ID, UpdateParams{Status: doneP(), Message: "shipped"})
	require.NoError(t, err)
	assert.Equal(t, StatusDone, statusOf(t, conn, parent.ID))
}
