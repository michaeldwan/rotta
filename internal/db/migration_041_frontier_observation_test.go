package db

import (
	"context"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// TestMigration041ObservationsDoNotBlockReviewable starts from migration 040's
// exact behavior, applies 041, and pins the split between review and completion:
// an observation stops blocking reviewable, committed work still blocks it, and
// the unchanged done gate still counts the observation.
func TestMigration041ObservationsDoNotBlockReviewable(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "test.db")

	pool := openBefore(t, path, migration041)
	conn, err := pool.Get(ctx)
	require.NoError(t, err)

	// Seed schema 040 directly. Current thing/goal helpers read migration 041's
	// is_content_stale projection, which doesn't exist at this boundary.
	const (
		observationParentID = "t041observationparent"
		observationID       = "t041observation"
		taskParentID        = "t041taskparent"
		taskID              = "t041task"
		observationGoalID   = "g041observation"
		taskGoalID          = "g041task"
	)
	digest := ContentDigest("o", "c")
	require.NoError(t, Exec(conn, `INSERT INTO things
		(id, title, status, type, created_at, updated_at, updated_by)
		VALUES
		(?, 'observation parent', 'open', 'plan', 1000, 1000, 'seeder'),
		(?, 'captured note', 'open', 'observation', 1050, 1050, 'seeder'),
		(?, 'task parent', 'open', 'plan', 1000, 1000, 'seeder'),
		(?, 'committed step', 'open', 'task', 1050, 1050, 'seeder')`,
		observationParentID,
		observationID,
		taskParentID,
		taskID,
	))
	require.NoError(t, Exec(conn, `INSERT INTO goals
		(id, thing_id, outcome, verification, position, content_digest, created_at, updated_at, updated_by)
		VALUES
		(?, ?, 'o', 'c', 1, ?, 1000, 1000, 'seeder'),
		(?, ?, 'o', 'c', 1, ?, 1000, 1000, 'seeder')`,
		observationGoalID,
		observationParentID,
		digest,
		taskGoalID,
		taskParentID,
		digest,
	))
	require.NoError(t, Exec(conn, `INSERT INTO stamps
		(id, goal_id, verdict, bound_digest, write_order, created_at)
		VALUES
		('s041observation', ?, 'achieved', ?, 1, 1300),
		('s041task', ?, 'achieved', ?, 2, 1300)`,
		observationGoalID,
		digest,
		taskGoalID,
		digest,
	))
	require.NoError(t, Exec(conn, `INSERT INTO edges
		(source_id, target_id, type, created_at, updated_at, updated_by)
		VALUES
		(?, ?, 'child_of', 1100, 1100, 'seeder'),
		(?, ?, 'child_of', 1100, 1100, 'seeder')`,
		observationID,
		observationParentID,
		taskID,
		taskParentID,
	))

	require.Equal(t, string(FrontierBlocked), scanText(t, conn,
		"SELECT frontier FROM things_frontier WHERE id = ?", observationParentID),
		"precondition: migration 040 blocks on an observation")
	require.Equal(t, observationID, scanText(t, conn,
		"SELECT source_id FROM frontier_reasons WHERE thing_id = ? AND type = 'unplanned_child'", observationParentID))
	require.Equal(t, string(FrontierBlocked), scanText(t, conn,
		"SELECT frontier FROM things_frontier WHERE id = ?", taskParentID),
		"precondition: migration 040 blocks on a task")

	observationParentUpdatedAt := scanInt(t, conn, "SELECT updated_at FROM things WHERE id = ?", observationParentID)
	taskParentUpdatedAt := scanInt(t, conn, "SELECT updated_at FROM things WHERE id = ?", taskParentID)

	pool.Put(conn)
	require.NoError(t, pool.Close())

	database, err := Open(path)
	require.NoError(t, err, "apply migration 041")
	defer database.Close()
	conn, err = database.Conn(ctx)
	require.NoError(t, err)
	defer database.Put(conn)

	got, err := GetThing(conn, observationParentID)
	require.NoError(t, err)
	assert.Equal(t, FrontierReviewable, got.Frontier, "an open observation no longer blocks reviewable")
	assert.Empty(t, got.FrontierReasons, "an observation contributes no blocking reason")

	got, err = GetThing(conn, taskParentID)
	require.NoError(t, err)
	assert.Equal(t, FrontierBlocked, got.Frontier, "an open task still blocks reviewable")
	assert.Equal(t, []FrontierReason{{Type: FrontierReasonUnplannedChild, ThingID: taskID}}, got.FrontierReasons)

	_, _, err = UpdateThing(conn, observationParentID, UpdateParams{Status: doneP(), Message: "shipped"})
	var openDescendants *OpenDescendantsError
	require.ErrorAs(t, err, &openDescendants, "done still refuses an open observation")
	require.Len(t, openDescendants.Open, 1)
	assert.Equal(t, observationID, openDescendants.Open[0].ID)

	assert.Equal(t, observationParentUpdatedAt, scanInt(t, conn, "SELECT updated_at FROM things WHERE id = ?", observationParentID),
		"the view-only migration and refused close don't rewrite the parent")
	assert.Equal(t, taskParentUpdatedAt, scanInt(t, conn, "SELECT updated_at FROM things WHERE id = ?", taskParentID),
		"the view-only migration doesn't rewrite the task parent")
	assert.Equal(t, TargetSchemaVersion(), int(scanInt(t, conn, "PRAGMA user_version")))
}
