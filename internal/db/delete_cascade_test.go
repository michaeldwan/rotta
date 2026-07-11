package db

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// Deleting a parent cascades by default over its open child_of descendant:
// both the parent and the child are tombstoned, and the child is reported.
func TestDeleteCascadesOpenDescendantByDefault(t *testing.T) {
	_, conn := connForTest(t)
	parent := mkThing(t, conn, "parent")
	child := mkThing(t, conn, "child")
	link(t, conn, child.ID, parent.ID, EdgeTypeChildOf)

	_, outcome, err := DeleteThing(conn, parent.ID)
	require.NoError(t, err)
	assert.Equal(t, []string{child.ID}, ids(outcome.CascadedDescendants))

	assert.True(t, tombstoned(t, conn, "SELECT deleted_at FROM things WHERE id = ?", parent.ID), "parent tombstoned")
	assert.True(t, tombstoned(t, conn, "SELECT deleted_at FROM things WHERE id = ?", child.ID), "child tombstoned")
}

// Goals are homed children: deleting a thing tombstones its own goals, and the
// cascade over a closing descendant tombstones that descendant's goals too.
func TestDeleteTombstonesGoals(t *testing.T) {
	_, conn := connForTest(t)
	parent := mkThing(t, conn, "parent")
	child := mkThing(t, conn, "child")
	link(t, conn, child.ID, parent.ID, EdgeTypeChildOf)

	pg, err := CreateGoal(conn, parent.ID, CreateGoalParams{Outcome: "parent value", Verification: "parent check"})
	require.NoError(t, err)
	cg, err := CreateGoal(conn, child.ID, CreateGoalParams{Outcome: "child value", Verification: "child check"})
	require.NoError(t, err)

	_, _, err = DeleteThing(conn, parent.ID)
	require.NoError(t, err)

	assert.True(t, tombstoned(t, conn, "SELECT deleted_at FROM goals WHERE id = ?", pg.ID), "root's own goal tombstoned")
	assert.True(t, tombstoned(t, conn, "SELECT deleted_at FROM goals WHERE id = ?", cg.ID), "cascaded child's goal tombstoned")
}

// A default delete tombstones the parent and every eligible descendant — their
// rows and owned edges — and reports them. A grandchild proves the cascade walks
// the full closing subtree, not just direct children.
func TestDeleteCascade(t *testing.T) {
	_, conn := connForTest(t)
	parent := mkThing(t, conn, "parent")
	child := mkThing(t, conn, "child")
	grandchild := mkThing(t, conn, "grandchild")
	link(t, conn, child.ID, parent.ID, EdgeTypeChildOf)
	link(t, conn, grandchild.ID, child.ID, EdgeTypeChildOf)

	thing, outcome, err := DeleteThing(conn, parent.ID)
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

	_, outcome, err := DeleteThing(conn, parent.ID)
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

// The delete-sweeps-terminal asymmetry: a delete tombstones terminal descendants
// too (EligibleDescendants includes them — delete means the row should not exist
// anywhere), unlike cancel, which only touches open descendants. The terminal
// child is tombstoned and reported, not detached into a root.
func TestDeleteSweepsTerminalDescendants(t *testing.T) {
	_, conn := connForTest(t)
	parent := mkThing(t, conn, "parent")
	child := mkThing(t, conn, "child")
	setStatus(t, conn, child.ID, StatusDone)
	link(t, conn, child.ID, parent.ID, EdgeTypeChildOf)

	_, outcome, err := DeleteThing(conn, parent.ID)
	require.NoError(t, err)
	assert.Equal(t, []string{child.ID}, ids(outcome.CascadedDescendants))
	assert.True(t, tombstoned(t, conn, "SELECT deleted_at FROM things WHERE id = ?", parent.ID), "parent tombstoned")
	assert.True(t, tombstoned(t, conn, "SELECT deleted_at FROM things WHERE id = ?", child.ID), "terminal child swept by the delete cascade")
}
