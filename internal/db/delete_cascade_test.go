package db

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// Deleting a parent with an open child_of descendant fails before mutating
// anything: the parent and child stay live, and the error lists the open
// descendant and points at cascade as the resolution.
func TestDeleteGuardsOpenDescendant(t *testing.T) {
	_, conn := connForTest(t)
	parent := mkThing(t, conn, "parent")
	child := mkThing(t, conn, "child")
	link(t, conn, child.ID, parent.ID, EdgeTypeChildOf)

	_, outcome, err := DeleteThing(conn, parent.ID, false)
	var ode *OpenDescendantsError
	require.ErrorAs(t, err, &ode)
	assert.True(t, ode.Cascade, "delete offers a cascade escape")
	require.Len(t, ode.Open, 1)
	assert.Equal(t, child.ID, ode.Open[0].ID)
	assert.Empty(t, outcome.CascadedDescendants)

	// Nothing mutated: both rows are still live.
	assert.False(t, tombstoned(t, conn, "SELECT deleted_at FROM things WHERE id = ?", parent.ID), "parent untouched")
	assert.False(t, tombstoned(t, conn, "SELECT deleted_at FROM things WHERE id = ?", child.ID), "child untouched")
}

// cascade tombstones the parent and every eligible descendant — their rows and
// owned edges — and reports them. A grandchild proves the cascade walks the full
// closing subtree, not just direct children.
func TestDeleteCascade(t *testing.T) {
	_, conn := connForTest(t)
	parent := mkThing(t, conn, "parent")
	child := mkThing(t, conn, "child")
	grandchild := mkThing(t, conn, "grandchild")
	link(t, conn, child.ID, parent.ID, EdgeTypeChildOf)
	link(t, conn, grandchild.ID, child.ID, EdgeTypeChildOf)

	thing, outcome, err := DeleteThing(conn, parent.ID, true)
	require.NoError(t, err)
	assert.Equal(t, parent.ID, thing.ID, "returns the pre-deletion snapshot of the root")

	assert.ElementsMatch(t, []string{child.ID, grandchild.ID}, ids(outcome.CascadedDescendants))
	assert.Empty(t, outcome.PreservedBoundaryDescendants)

	// The whole subtree is tombstoned, along with the child_of edges between them.
	for _, id := range []string{parent.ID, child.ID, grandchild.ID} {
		assert.True(t, tombstoned(t, conn, "SELECT deleted_at FROM things WHERE id = ?", id), "thing %s tombstoned", id)
	}
	assert.True(t, tombstoned(t, conn, "SELECT deleted_at FROM edges WHERE source_id = ? AND target_id = ?", child.ID, parent.ID), "child_of edge tombstoned")
	assert.True(t, tombstoned(t, conn, "SELECT deleted_at FROM edges WHERE source_id = ? AND target_id = ?", grandchild.ID, child.ID), "grandchild_of edge tombstoned")
}

// A descendant with a live parent outside the closing subtree is preserved under
// that outside parent and reported, not tombstoned. Only the deleted parent's
// incident edge to it is removed, and the cascade does not walk through the
// boundary to the shared child's own descendants.
func TestDeleteCascadePreservesBoundary(t *testing.T) {
	_, conn := connForTest(t)
	parent := mkThing(t, conn, "parent")
	outside := mkThing(t, conn, "outside")
	shared := mkThing(t, conn, "shared")
	under := mkThing(t, conn, "under-shared")
	// shared is a child of both parent (deleting) and outside (surviving).
	link(t, conn, shared.ID, parent.ID, EdgeTypeChildOf)
	link(t, conn, shared.ID, outside.ID, EdgeTypeChildOf)
	link(t, conn, under.ID, shared.ID, EdgeTypeChildOf)

	_, outcome, err := DeleteThing(conn, parent.ID, true)
	require.NoError(t, err)

	assert.Equal(t, []string{shared.ID}, ids(outcome.PreservedBoundaryDescendants))
	assert.Empty(t, outcome.CascadedDescendants, "the shared child is the only descendant and it is preserved")

	// The shared child and everything under it survive; only its edge to the
	// deleted parent is removed, its edge to the outside parent stays live.
	assert.False(t, tombstoned(t, conn, "SELECT deleted_at FROM things WHERE id = ?", shared.ID), "shared child survives")
	assert.False(t, tombstoned(t, conn, "SELECT deleted_at FROM things WHERE id = ?", under.ID), "cascade does not reach through the boundary")
	assert.True(t, tombstoned(t, conn, "SELECT deleted_at FROM edges WHERE source_id = ? AND target_id = ?", shared.ID, parent.ID), "edge to deleted parent removed")
	assert.False(t, tombstoned(t, conn, "SELECT deleted_at FROM edges WHERE source_id = ? AND target_id = ?", shared.ID, outside.ID), "edge to outside parent preserved")
}

// A delete over a subtree whose descendants are all terminal succeeds without
// cascade — closed descendants are not open work, so nothing is stranded. The
// terminal child is left live (its child_of edge to the deleted parent is gone,
// so it becomes a root), matching the pre-guard behavior for closed children.
func TestDeleteAllowsTerminalDescendantsWithoutCascade(t *testing.T) {
	_, conn := connForTest(t)
	parent := mkThing(t, conn, "parent")
	child := mkThing(t, conn, "child")
	setStatus(t, conn, child.ID, StatusDone)
	link(t, conn, child.ID, parent.ID, EdgeTypeChildOf)

	_, outcome, err := DeleteThing(conn, parent.ID, false)
	require.NoError(t, err)
	assert.Empty(t, outcome.CascadedDescendants)
	assert.True(t, tombstoned(t, conn, "SELECT deleted_at FROM things WHERE id = ?", parent.ID), "parent tombstoned")
	assert.False(t, tombstoned(t, conn, "SELECT deleted_at FROM things WHERE id = ?", child.ID), "terminal child left live")
}
