package db

import (
	"context"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"zombiezen.com/go/sqlite/sqlitex"
)

const migration032 = "032_frontier_claim_signal.sql"

// TestMigration032DropsClaimedFromFrontier seeds a pre-032 store carrying a
// live claim on an otherwise-ready thing (the exact shape 030/031 would have
// read as frontier='claimed'), applies 032, and asserts the claim no longer
// changes the frontier value — the thing still reads 'ready', with the claim
// row itself untouched.
func TestMigration032DropsClaimedFromFrontier(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "test.db")

	pool := openBefore(t, path, migration032)
	conn, err := pool.Get(ctx)
	require.NoError(t, err)
	exec := func(q string, args ...any) {
		t.Helper()
		require.NoError(t, sqlitex.ExecuteTransient(conn, q, &sqlitex.ExecOptions{Args: args}), "seed %q", q)
	}
	exec(`INSERT INTO things (id, title, body, status, created_at, updated_at, created_by, updated_by) VALUES
		('t032ready', 'in flight', '', 'observed', 1000, 1000, 'md', 'md')`)
	exec(`INSERT INTO goals (id, thing_id, outcome, verification, position, created_at, updated_at, created_by, updated_by) VALUES
		('g032ready', 't032ready', 'ship it', 'run the check', 1, 1000, 1000, 'md', 'md')`)
	exec(`INSERT INTO stamps (id, goal_id, verdict, note, actor, created_at, write_order) VALUES
		('s032approve', 'g032ready', 'approved', '', 'md', 2000, 1)`)
	exec(`INSERT INTO claims (thing_id, session, claimed_at) VALUES ('t032ready', 'sess-1', 3000)`)
	// Pre-032, this thing reads frontier='claimed' (030/031's CASE branch).
	assert.Equal(t, "claimed", scanText(t, conn, "SELECT frontier FROM things_frontier WHERE id = 't032ready'"),
		"precondition: pre-032 the claim overrides the frontier value")
	pool.Put(conn)
	require.NoError(t, pool.Close())

	d, err := Open(path)
	require.NoError(t, err, "apply migration 032")
	defer d.Close()
	conn, err = d.Conn(ctx)
	require.NoError(t, err)
	defer d.Put(conn)

	got, err := GetThing(conn, "t032ready")
	require.NoError(t, err)
	assert.Equal(t, FrontierReady, got.Frontier, "the claim no longer overrides the frontier value")
	assert.True(t, got.Claimed, "the claimed signal still reads true")

	claim, ok, err := GetClaim(conn, "t032ready")
	require.NoError(t, err)
	require.True(t, ok, "the claim row itself survives the migration untouched")
	assert.Equal(t, "sess-1", claim.Session)

	assert.Equal(t, TargetSchemaVersion(), int(scanInt(t, conn, "PRAGMA user_version")))
}
