package db

import (
	"context"
	"path/filepath"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"zombiezen.com/go/sqlite"
	"zombiezen.com/go/sqlite/sqlitex"
)

const migration022 = "022_goal_position.sql"

func TestMigration022NormalizesStoredGoalPositions(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "test.db")

	pool := openBefore(t, path, migration022)
	conn, err := pool.Get(ctx)
	require.NoError(t, err)
	require.NoError(t, sqlitex.ExecuteTransient(conn,
		`INSERT INTO things (id, title, body, status, created_at, updated_at, updated_by)
		 VALUES ('t022', 'goal position', '', 'observed', 1000, 1000, 'md')`, nil))
	require.NoError(t, sqlitex.ExecuteTransient(conn,
		`INSERT INTO goals (id, thing_id, outcome, verification, position, created_at, updated_at, updated_by)
		 VALUES ('g022first', 't022', 'first', 'check', 1, 1000, 1000, 'md'),
		        ('g022third', 't022', 'third', 'check', 3, 1000, 1000, 'md')`, nil))
	require.NoError(t, sqlitex.ExecuteTransient(conn,
		`INSERT INTO things (id, title, body, status, created_at, updated_at, updated_by)
		 VALUES ('t022dup', 'goal position collision', '', 'observed', 1000, 1000, 'md')`, nil))
	// A stored COLLISION, not a gap: both goals landed at position 3. This is the
	// exact case migration 022 exists for (a client read the gap-hiding view from
	// migration 020 and wrote the derived rank back as if it were the raw column).
	// The ROW_NUMBER() PARTITION BY thing_id ORDER BY position, id tiebreak means
	// the lower id (g022dupA) gets the earlier position.
	require.NoError(t, sqlitex.ExecuteTransient(conn,
		`INSERT INTO goals (id, thing_id, outcome, verification, position, created_at, updated_at, updated_by)
		 VALUES ('g022dupB', 't022dup', 'dupB', 'check', 3, 1000, 1000, 'md'),
		        ('g022dupA', 't022dup', 'dupA', 'check', 3, 1000, 1000, 'md')`, nil))
	pool.Put(conn)
	require.NoError(t, pool.Close())

	// Reopen at the full current schema, not just through 022: the UpdateThing
	// append below is a Go write path (which authors content_digest, added in
	// 025), and mutation results read the things_frontier view. Open applies the
	// whole embedded set, so this tracks the current schema without naming a
	// migration that goes stale on the next one. Migration 022 still runs in the
	// chain over the pre-022 gapped seed above, so its normalization is still what
	// the assertions below prove.
	database, err := Open(path)
	require.NoError(t, err)
	defer database.Close()
	conn, err = database.Conn(ctx)
	require.NoError(t, err)
	defer database.Put(conn)

	goals, err := GetGoals(conn, "t022")
	require.NoError(t, err)
	require.Len(t, goals, 2)
	assert.Equal(t, []string{"g022first", "g022third"}, []string{goals[0].ID, goals[1].ID})
	assert.Equal(t, []int{1, 2}, []int{goals[0].Position, goals[1].Position})
	assert.Equal(t, []int{1, 2}, storedGoalPositions(t, conn, "t022"))
	assert.NotContains(t, strings.ToUpper(scanText(t, conn,
		"SELECT sql FROM sqlite_master WHERE type = 'view' AND name = 'goals_current'")), "ROW_NUMBER")

	dupGoals, err := GetGoals(conn, "t022dup")
	require.NoError(t, err)
	require.Len(t, dupGoals, 2)
	assert.Equal(t, []string{"g022dupA", "g022dupB"}, []string{dupGoals[0].ID, dupGoals[1].ID})
	assert.Equal(t, []int{1, 2}, []int{dupGoals[0].Position, dupGoals[1].Position})
	assert.Equal(t, []int{1, 2}, storedGoalPositions(t, conn, "t022dup"))

	_, _, err = UpdateThing(conn, "t022", UpdateParams{
		Goals: &[]GoalDeclaration{{Outcome: "appended", Verification: "check"}}})
	require.NoError(t, err)
	goals, err = GetGoals(conn, "t022")
	require.NoError(t, err)
	assert.Equal(t, []string{"g022first", "g022third"}, []string{goals[0].ID, goals[1].ID})
	assert.Equal(t, "appended", goals[2].Outcome)
	assert.Equal(t, []int{1, 2, 3}, []int{goals[0].Position, goals[1].Position, goals[2].Position})
	assert.Equal(t, []int{1, 2, 3}, storedGoalPositions(t, conn, "t022"))
	assert.Equal(t, TargetSchemaVersion(), int(scanInt(t, conn, "PRAGMA user_version")))
}

func storedGoalPositions(t *testing.T, conn *sqlite.Conn, thingID string) []int {
	t.Helper()
	positions := []int{}
	require.NoError(t, Query(conn,
		"SELECT position FROM goals WHERE thing_id = ? AND deleted_at IS NULL ORDER BY position, id",
		func(stmt *sqlite.Stmt) error {
			positions = append(positions, int(stmt.ColumnInt64(0)))
			return nil
		},
		thingID,
	))
	return positions
}
