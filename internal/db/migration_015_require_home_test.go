package db

import (
	"context"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"zombiezen.com/go/sqlite/sqlitex"
)

// TestMigration015DropsFloatingComments proves migration 015's headline behavior:
// the table rebuild carries every homed comment through (the "copy is the delete"
// — INSERT…SELECT WHERE thing_id IS NOT NULL) and drops the floating rows. A
// comment homed on a since-deleted thing (a pre-existing orphan) survives too,
// because the rebuild runs with foreign keys disabled — without that an orphan
// would abort the migration. After the rebuild thing_id is NOT NULL and the
// scope column is gone.
func TestMigration015DropsFloatingComments(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "test.db")

	const (
		homeID     = "0123456789abcdef"
		ghostID    = "fedcba9876543210" // a thing_id with no live things row
		sentinelMs = int64(111000)
		sentinelBy = "sentinel"
	)

	pool := openBefore(t, path, "015_comments_require_home.sql")
	conn, err := pool.Get(ctx)
	require.NoError(t, err)
	// Seed with foreign keys off so the orphan comment (homed on a thing that
	// does not exist) can be inserted, mirroring the orphan-carry the rebuild
	// must tolerate.
	require.NoError(t, sqlitex.ExecuteTransient(conn, "PRAGMA foreign_keys = OFF;", nil))
	exec := func(q string, args ...any) {
		t.Helper()
		require.NoError(t, sqlitex.ExecuteTransient(conn, q, &sqlitex.ExecOptions{Args: args}), "seed %q", q)
	}
	exec(`INSERT INTO things (id, title, body, status, type, created_at, updated_at, updated_by) VALUES (?, 'home', '', 'planned', 'work', 1000, 1000, 'x')`, homeID)
	// A homed comment carrying a sentinel timestamp — must survive untouched.
	exec(`INSERT INTO comments (id, thing_id, body, created_at, created_by, updated_at, updated_by) VALUES ('cmt-homed', ?, 'keep me', 1000, 'x', ?, ?)`, homeID, sentinelMs, sentinelBy)
	// A floating comment (thing_id NULL) — must be deleted by the rebuild.
	exec(`INSERT INTO comments (id, thing_id, body, created_at, created_by, updated_at, updated_by) VALUES ('cmt-floating', NULL, 'delete me', 1000, 'x', 1000, 'x')`)
	// A comment homed on a non-existent thing — the rebuild must carry it, not abort.
	exec(`INSERT INTO comments (id, thing_id, body, created_at, created_by, updated_at, updated_by) VALUES ('cmt-orphan', ?, 'orphan note', 1000, 'x', 1000, 'x')`, ghostID)
	pool.Put(conn)
	require.NoError(t, pool.Close())

	d, err := Open(path)
	require.NoError(t, err, "migration 015 must apply cleanly, carrying the orphan comment through")
	defer d.Close()
	c, err := d.Conn(ctx)
	require.NoError(t, err)
	defer d.Put(c)

	// Rows are matched by body, not id: migration 011 (applied before 015) rewrites
	// ids, so an id lookup would miss.
	assert.Equal(t, int64(0), scanInt(t, c, `SELECT COUNT(*) FROM comments WHERE body = 'delete me'`),
		"the floating comment is dropped by the rebuild")
	assert.Equal(t, int64(1), scanInt(t, c, `SELECT COUNT(*) FROM comments WHERE body = 'keep me'`),
		"the homed comment survives the rebuild")
	assert.Equal(t, int64(1), scanInt(t, c, `SELECT COUNT(*) FROM comments WHERE body = 'orphan note'`),
		"the orphan comment is carried through, not aborted on")

	// The surviving homed comment keeps its update provenance -- the rebuild
	// copies updated_at and updated_by verbatim, so it doesn't look freshly edited.
	assert.Equal(t, sentinelMs, scanInt(t, c, `SELECT updated_at FROM comments WHERE body = 'keep me'`),
		"the rebuild preserves updated_at")
	assert.Equal(t, sentinelBy, scanText(t, c, `SELECT updated_by FROM comments WHERE body = 'keep me'`),
		"the rebuild preserves updated_by")

	// thing_id is now NOT NULL and the scope column is gone.
	cols, err := TableColumns(c, "comments")
	require.NoError(t, err)
	assert.NotContains(t, ColumnNames(cols), "scope", "comments.scope is dropped")
	var thingID ColumnInfo
	for _, col := range cols {
		if col.Name == "thing_id" {
			thingID = col
		}
	}
	assert.True(t, thingID.NotNull, "comments.thing_id is NOT NULL after the rebuild")

	// The live-row index is recreated with the old table dropped.
	assert.Equal(t, int64(1), scanInt(t, c,
		`SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = 'idx_comments_thing_id'`),
		"idx_comments_thing_id is recreated")
}
