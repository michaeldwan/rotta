package db

import (
	"context"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"zombiezen.com/go/sqlite/sqlitex"
)

const migration035 = "035_frontier_open_child_no_goal_filter.sql"

// TestMigration035GoallessChildBlocksParent seeds a pre-035 store with the exact
// shape the frontier used to get wrong — a parent whose own goal is approved,
// holding one goalless child and one declared-goal child — applies 035, and
// asserts the parent flips from 'ready' to 'blocked' with one reason of each
// kind. Pre-035 that parent read 'ready' while `update status=done` would reject
// it with open_descendants; the store no longer contains an instance (the live
// case's child goal was approved before this landed), so this seeded upgrade is
// the only place the transition itself is pinned.
func TestMigration035GoallessChildBlocksParent(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "test.db")

	pool := openBefore(t, path, migration035)
	conn, err := pool.Get(ctx)
	require.NoError(t, err)
	exec := func(q string, args ...any) {
		t.Helper()
		require.NoError(t, sqlitex.ExecuteTransient(conn, q, &sqlitex.ExecOptions{Args: args}), "seed %q", q)
	}
	exec(`INSERT INTO things (id, title, body, status, created_at, updated_at, created_by, updated_by) VALUES
		('t035parent', 'the plan', '', 'observed', 1000, 1000, 'md', 'md'),
		('t035unplanned', 'somebody filed this', '', 'observed', 1000, 1000, 'md', 'md'),
		('t035declared', 'decided, not yet approved', '', 'observed', 1000, 1000, 'md', 'md')`)
	exec(`INSERT INTO goals (id, thing_id, outcome, verification, position, created_at, updated_at, created_by, updated_by) VALUES
		('g035parent', 't035parent', 'ship it', 'run the check', 1, 1000, 1000, 'md', 'md'),
		('g035declared', 't035declared', 'ship the part', 'run the part check', 1, 1000, 1000, 'md', 'md')`)
	// Only the parent's goal is stamped, so t035declared's goal stays 'declared'
	// and t035unplanned stays goalless.
	exec(`INSERT INTO stamps (id, goal_id, verdict, note, actor, created_at, write_order) VALUES
		('s035approve', 'g035parent', 'approved', '', 'md', 2000, 1)`)
	exec(`INSERT INTO edges (source_id, target_id, type, created_at) VALUES
		('t035unplanned', 't035parent', 'child_of', 1000),
		('t035declared', 't035parent', 'child_of', 1000)`)

	// Pre-035: neither child counts — one is goalless, the other's goal is still
	// 'declared' — so the parent claims to be pickable over two open children.
	require.Equal(t, "ready", scanText(t, conn, "SELECT frontier FROM things_frontier WHERE id = 't035parent'"),
		"precondition: pre-035 an open goalless or declared-goal child does not block")
	pool.Put(conn)
	require.NoError(t, pool.Close())

	d, err := Open(path)
	require.NoError(t, err, "apply migration 035")
	defer d.Close()
	conn, err = d.Conn(ctx)
	require.NoError(t, err)
	defer d.Put(conn)

	got, err := GetThing(conn, "t035parent")
	require.NoError(t, err)
	assert.Equal(t, FrontierBlocked, got.Frontier, "every open child holds the parent open after 035")
	assert.Equal(t, []FrontierReason{
		{Type: FrontierReasonOpenChild, ThingID: "t035declared"},
		{Type: FrontierReasonUnplannedChild, ThingID: "t035unplanned"},
	}, got.FrontierReasons, "the declared-goal child folds into open_child; only the goalless one is unplanned")

	assert.Equal(t, TargetSchemaVersion(), int(scanInt(t, conn, "PRAGMA user_version")))
}
