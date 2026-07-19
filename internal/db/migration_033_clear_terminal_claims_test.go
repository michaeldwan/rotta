package db

import (
	"context"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"zombiezen.com/go/sqlite/sqlitex"
)

const migration033 = "033_clear_terminal_claims.sql"

// TestMigration033ClearsTerminalClaims seeds the shape 030 could leave behind —
// claims on a done thing and on a canceled one, alongside a claim on live work —
// and asserts the sweep drops exactly the terminal ones. The live claim must
// survive: the migration cleans up stale leases, it doesn't evict working agents.
func TestMigration033ClearsTerminalClaims(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "test.db")

	pool := openBefore(t, path, migration033)
	conn, err := pool.Get(ctx)
	require.NoError(t, err)
	exec := func(q string, args ...any) {
		t.Helper()
		require.NoError(t, sqlitex.ExecuteTransient(conn, q, &sqlitex.ExecOptions{Args: args}), "seed %q", q)
	}
	exec(`INSERT INTO things (id, title, body, status, created_at, updated_at, created_by, updated_by) VALUES
		('t033done',     'closed done',    '', 'done',     1000, 1000, 'md', 'md'),
		('t033canceled', 'closed canceled','', 'canceled', 1000, 1000, 'md', 'md'),
		('t033live',     'still going',    '', 'observed', 1000, 1000, 'md', 'md')`)
	exec(`INSERT INTO claims (thing_id, session, claimed_at) VALUES
		('t033done',     'ghost-a', 2000),
		('t033canceled', 'ghost-b', 2000),
		('t033live',     'working', 2000)`)
	pool.Put(conn)
	require.NoError(t, pool.Close())

	d, err := Open(path)
	require.NoError(t, err, "apply migration 033")
	defer d.Close()
	conn, err = d.Conn(ctx)
	require.NoError(t, err)
	defer d.Put(conn)

	for _, id := range []string{"t033done", "t033canceled"} {
		_, ok, err := GetClaim(conn, id)
		require.NoError(t, err)
		assert.Falsef(t, ok, "%s is terminal: its stale claim is swept", id)
	}
	live, ok, err := GetClaim(conn, "t033live")
	require.NoError(t, err)
	require.True(t, ok, "a claim on live work survives the sweep")
	assert.Equal(t, "working", live.Session)

	// The swept row is claimable again rather than rejected as held by a session
	// that no longer exists — the reason the sweep exists.
	setStatus(t, conn, "t033done", StatusObserved)
	_, err = SetClaim(conn, "t033done")
	assert.NoError(t, err, "a reopened, swept thing admits a fresh claim")

	assert.Equal(t, TargetSchemaVersion(), int(scanInt(t, conn, "PRAGMA user_version")))
}
