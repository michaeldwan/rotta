package db

import (
	"context"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"zombiezen.com/go/sqlite/sqlitex"
)

const migration031 = "031_collapse_status_to_disposition.sql"

// TestMigration031CollapsesStatusToDisposition seeds a pre-031 store carrying
// every retired shape — a planned row with an approved goal, a submitted row
// with an achieved goal, and terminal rows — then applies 031 (plus every
// migration after it, including 038's observed->open rename) and asserts:
//
//   - planned and submitted both map to open, never done (mapping to done
//     would fabricate a terminal confirmation nobody gave);
//   - every goal and stamp survives verbatim;
//   - the recreated things_frontier re-derives each row's place from its goals:
//     the approved-goal row is ready again, the achieved-goal row is
//     reviewable again, and the terminal rows still mirror their status.
func TestMigration031CollapsesStatusToDisposition(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "test.db")

	pool := openBefore(t, path, migration031)
	conn, err := pool.Get(ctx)
	require.NoError(t, err)
	exec := func(q string, args ...any) {
		t.Helper()
		require.NoError(t, sqlitex.ExecuteTransient(conn, q, &sqlitex.ExecOptions{Args: args}), "seed %q", q)
	}
	exec(`INSERT INTO things (id, title, body, status, created_at, updated_at, created_by, updated_by) VALUES
		('t031planned',   'was planned',   '', 'planned',   1000, 1000, 'md', 'md'),
		('t031submitted', 'was submitted', '', 'submitted', 1000, 1000, 'md', 'md'),
		('t031observed',  'stays observed','', 'observed',  1000, 1000, 'md', 'md'),
		('t031done',      'stays done',    '', 'done',      1000, 1000, 'md', 'md'),
		('t031canceled',  'stays canceled','', 'canceled',  1000, 1000, 'md', 'md')`)
	exec(`INSERT INTO goals (id, thing_id, outcome, verification, position, created_at, updated_at, created_by, updated_by) VALUES
		('g031approved', 't031planned',   'ship it',  'run the check', 1, 1000, 1000, 'md', 'md'),
		('g031achieved', 't031submitted', 'land it',  'see it green',  1, 1000, 1000, 'md', 'md')`)
	// Stamps as the write path would leave them: the planned row's goal is
	// approved; the submitted row's goal was approved then achieved.
	exec(`INSERT INTO stamps (id, goal_id, verdict, note, actor, created_at, write_order) VALUES
		('s031approve1', 'g031approved', 'approved', '', 'md', 2000, 1),
		('s031approve2', 'g031achieved', 'approved', '', 'md', 2000, 2),
		('s031achieve',  'g031achieved', 'achieved', '', 'md', 3000, 3)`)
	pool.Put(conn)
	require.NoError(t, pool.Close())

	d, err := Open(path)
	require.NoError(t, err, "apply migration 031")
	defer d.Close()
	conn, err = d.Conn(ctx)
	require.NoError(t, err)
	defer d.Put(conn)

	// planned and submitted collapse to observed (031), then rename to open (038);
	// terminal rows are untouched.
	assert.Equal(t, "open", migratedStatus(t, conn, "t031planned"), "planned maps to observed, then open")
	assert.Equal(t, "open", migratedStatus(t, conn, "t031submitted"), "submitted maps to observed, then open, never done")
	assert.Equal(t, "open", migratedStatus(t, conn, "t031observed"))
	assert.Equal(t, "done", migratedStatus(t, conn, "t031done"))
	assert.Equal(t, "canceled", migratedStatus(t, conn, "t031canceled"))

	// Goals and their stamp-derived state survive intact.
	planned, err := GetThing(conn, "t031planned")
	require.NoError(t, err)
	require.Len(t, planned.Goals, 1)
	assert.Equal(t, "g031approved", planned.Goals[0].ID)
	assert.Equal(t, "ship it", planned.Goals[0].Outcome)
	assert.Equal(t, "run the check", planned.Goals[0].Verification)
	assert.Equal(t, "approved", planned.Goals[0].State)

	submitted, err := GetThing(conn, "t031submitted")
	require.NoError(t, err)
	require.Len(t, submitted.Goals, 1)
	assert.Equal(t, "g031achieved", submitted.Goals[0].ID)
	assert.Equal(t, "achieved", submitted.Goals[0].State)
	assert.Equal(t, 3, int(scanInt(t, conn, "SELECT COUNT(*) FROM stamps WHERE deleted_at IS NULL")),
		"every stamp survives the collapse")

	// The recreated view keys its actionable branch on the live goal, so no row
	// strands: the approved-goal row is back on the ready frontier and the
	// achieved-goal row re-derives reviewable, with no status flip anywhere.
	assert.Equal(t, FrontierReady, planned.Frontier, "approved goal re-derives ready")
	assert.Equal(t, FrontierReviewable, submitted.Frontier, "achieved+fresh goal re-derives reviewable")
	goalless, err := GetThing(conn, "t031observed")
	require.NoError(t, err)
	assert.Equal(t, Frontier("open"), goalless.Frontier, "goalless open just mirrors")

	assert.Equal(t, TargetSchemaVersion(), int(scanInt(t, conn, "PRAGMA user_version")))
}
