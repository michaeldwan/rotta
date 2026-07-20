package db

import (
	"context"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"zombiezen.com/go/sqlite/sqlitex"
)

const migration038 = "038_rename_status_observed_to_open.sql"

// TestMigration038RenamesStatusObservedToOpen seeds a pre-038 store carrying
// a goalless observed row, an observed row with an approved goal, and
// terminal rows, applies 038, and asserts:
//
//   - observed rewrites to open on every live row;
//   - done and canceled rows are untouched;
//   - the goalless row's frontier still mirrors its (now open) status, since
//     things_frontier's ELSE branch reads the raw column rather than embedding
//     the literal;
//   - the goal-bearing row still derives ready — the actionable branch (live
//     status + a live goal) fires the same for 'open' as it did for
//     'observed', so the rename doesn't strand a row mid-flight.
func TestMigration038RenamesStatusObservedToOpen(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "test.db")

	pool := openBefore(t, path, migration038)
	conn, err := pool.Get(ctx)
	require.NoError(t, err)
	exec := func(q string, args ...any) {
		t.Helper()
		require.NoError(t, sqlitex.ExecuteTransient(conn, q, &sqlitex.ExecOptions{Args: args}), "seed %q", q)
	}
	exec(`INSERT INTO things (id, title, body, status, created_at, updated_at, created_by, updated_by) VALUES
		('t038observed', 'was observed',  '', 'observed', 1000, 1000, 'md', 'md'),
		('t038withgoal', 'was observed with a goal', '', 'observed', 1000, 1000, 'md', 'md'),
		('t038done',     'stays done',    '', 'done',     1000, 1000, 'md', 'md'),
		('t038canceled', 'stays canceled','', 'canceled', 1000, 1000, 'md', 'md')`)
	exec(`INSERT INTO goals (id, thing_id, outcome, verification, position, created_at, updated_at, created_by, updated_by) VALUES
		('g038approved', 't038withgoal', 'ship it', 'run the check', 1, 1000, 1000, 'md', 'md')`)
	exec(`INSERT INTO stamps (id, goal_id, verdict, note, actor, created_at, write_order) VALUES
		('s038approve', 'g038approved', 'approved', '', 'md', 2000, 1)`)
	pool.Put(conn)
	require.NoError(t, pool.Close())

	d, err := Open(path)
	require.NoError(t, err, "apply migration 038")
	defer d.Close()
	conn, err = d.Conn(ctx)
	require.NoError(t, err)
	defer d.Put(conn)

	assert.Equal(t, "open", migratedStatus(t, conn, "t038observed"), "observed rewrites to open")
	assert.Equal(t, "open", migratedStatus(t, conn, "t038withgoal"), "observed rewrites to open even with a live goal")
	assert.Equal(t, "done", migratedStatus(t, conn, "t038done"), "terminal rows are untouched")
	assert.Equal(t, "canceled", migratedStatus(t, conn, "t038canceled"), "terminal rows are untouched")
	assert.Equal(t, int64(1000), scanInt(t, conn, "SELECT updated_at FROM things WHERE id = 't038observed'"),
		"the rewrite does not bump updated_at")

	rewritten, err := GetThing(conn, "t038observed")
	require.NoError(t, err)
	assert.Equal(t, Frontier("open"), rewritten.Frontier, "goalless open just mirrors its status")

	withGoal, err := GetThing(conn, "t038withgoal")
	require.NoError(t, err)
	assert.Equal(t, FrontierReady, withGoal.Frontier, "an approved goal still derives ready after the rename")

	assert.Equal(t, TargetSchemaVersion(), int(scanInt(t, conn, "PRAGMA user_version")))
}
