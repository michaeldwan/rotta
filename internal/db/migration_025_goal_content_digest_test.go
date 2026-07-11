package db

import (
	"context"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"zombiezen.com/go/sqlite"
	"zombiezen.com/go/sqlite/sqlitex"
)

const migration025 = "025_goal_content_digest.sql"

// Migration 025 replaces the content_version/bound_version counter with content
// digests. It must: drop the two triggers and the counter columns; backfill every
// goal's content_digest from its current text; and port each existing stamp's
// staleness verdict — a stamp that blessed the goal's CURRENT text reads fresh,
// one the goal was edited past reads stale — with nothing lost.
func TestMigration025PortsStalenessToDigests(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "test.db")

	pool := openBefore(t, path, migration025)
	conn, err := pool.Get(ctx)
	require.NoError(t, err)
	exec := func(query string, args ...any) {
		t.Helper()
		require.NoError(t, sqlitex.ExecuteTransient(conn, query, &sqlitex.ExecOptions{Args: args}))
	}
	exec(`INSERT INTO things (id, title, body, status, created_at, updated_at, updated_by)
		VALUES ('t025', 'digest port', '', 'planned', 1000, 1000, 'md')`)
	// A fresh approval: the stamp blessed the goal's current text (bound_version ==
	// content_version), so it must read fresh after the port.
	exec(`INSERT INTO goals (id, thing_id, outcome, verification, position, content_version, created_at, updated_at, updated_by)
		VALUES ('g025fresh', 't025', 'fresh outcome', 'fresh check', 1, 1, 1000, 1000, 'md')`)
	exec(`INSERT INTO stamps (id, goal_id, verdict, actor, created_at) VALUES ('s025fresh', 'g025fresh', 'approved', 'rev', 1100)`)
	// A stale approval: the goal was edited past the stamp. Force bound_version
	// below content_version (the AFTER-INSERT trigger binds it to the current
	// version, so overwrite it afterward to model the pre-025 stale state).
	exec(`INSERT INTO goals (id, thing_id, outcome, verification, position, content_version, created_at, updated_at, updated_by)
		VALUES ('g025stale', 't025', 'stale outcome', 'stale check', 2, 3, 1000, 1000, 'md')`)
	exec(`INSERT INTO stamps (id, goal_id, verdict, actor, created_at) VALUES ('s025stale', 'g025stale', 'approved', 'rev', 1100)`)
	exec(`UPDATE stamps SET bound_version = 1 WHERE id = 's025stale'`)
	pool.Put(conn)
	require.NoError(t, pool.Close())

	database, err := openWithSchema(path, schemaThrough(t, migration025))
	require.NoError(t, err)
	defer database.Close()
	conn, err = database.Conn(ctx)
	require.NoError(t, err)
	defer database.Put(conn)

	// Triggers and counter columns are gone; digest columns are present.
	assert.Equal(t, int64(0), scanInt(t, conn,
		"SELECT COUNT(*) FROM sqlite_schema WHERE type = 'trigger' AND name IN ('goal_content_bump', 'stamp_bind_version')"),
		"both counter triggers are dropped")
	goalCols := ColumnNames(mustTableColumns(t, conn, "goals"))
	assert.Contains(t, goalCols, "content_digest")
	assert.NotContains(t, goalCols, "content_version")
	stampCols := ColumnNames(mustTableColumns(t, conn, "stamps"))
	assert.Contains(t, stampCols, "bound_digest")
	assert.NotContains(t, stampCols, "bound_version")

	goals, err := GetGoals(conn, "t025")
	require.NoError(t, err)
	require.Len(t, goals, 2)
	byID := map[string]Goal{}
	for _, g := range goals {
		byID[g.ID] = g
	}
	assert.False(t, byID["g025fresh"].IsStale, "a stamp that blessed the current text ports as fresh")
	assert.True(t, byID["g025stale"].IsStale, "a stamp the goal was edited past ports as stale")

	// The fresh goal's stored content_digest is the digest of its current text —
	// so a revert to exactly that text would read fresh, and it equals the port's
	// bound_digest. Losslessness: nothing about the fresh binding was invented.
	assert.Equal(t, ContentDigest("fresh outcome", "fresh check"),
		scanBlob(t, conn, "SELECT content_digest FROM goals WHERE id = 'g025fresh'"))
	assert.Equal(t, ContentDigest("fresh outcome", "fresh check"),
		scanBlob(t, conn, "SELECT bound_digest FROM stamps WHERE id = 's025fresh'"),
		"the fresh stamp bound the goal's current digest")

	// The stale stamp's bound_digest is the 1-byte x'00' sentinel, not a real
	// digest — the merge tiebreak in internal/db/merge.go depends on this exact
	// byte value always comparing less than any real 16-byte digest (see this
	// migration's header comment). Assert the raw bytes, not just the derived
	// IsStale, so a future change to the sentinel or the backfill is caught here.
	assert.Equal(t, []byte{0x00}, scanBlob(t, conn, "SELECT bound_digest FROM stamps WHERE id = 's025stale'"),
		"the stale stamp's bound_digest ports to the 1-byte sentinel")

	assert.Equal(t, 25, int(scanInt(t, conn, "PRAGMA user_version")))
}

func scanBlob(t *testing.T, conn *sqlite.Conn, query string, args ...any) []byte {
	t.Helper()
	var out []byte
	require.NoError(t, QueryRow(conn, query, func(stmt *sqlite.Stmt) error {
		out = make([]byte, stmt.ColumnLen(0))
		stmt.ColumnBytes(0, out)
		return nil
	}, args...))
	return out
}
