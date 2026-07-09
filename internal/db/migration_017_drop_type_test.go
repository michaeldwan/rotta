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

const migration017 = "017_drop_thing_type.sql"

func TestMigration017DropsTypeAndBackfillsSubtype(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "test.db")

	pool := openBefore(t, path, migration017)
	conn, err := pool.Get(ctx)
	require.NoError(t, err)
	exec := func(q string, args ...any) {
		t.Helper()
		require.NoError(t, sqlitex.ExecuteTransient(conn, q, &sqlitex.ExecOptions{Args: args}), "seed %q", q)
	}
	seed := func(id, typ string, subtype any, updatedAt int64, updatedBy string) {
		t.Helper()
		exec(`INSERT INTO things (id, title, body, status, type, subtype, created_at, updated_at, updated_by, created_by)
			VALUES (?, ?, '', 'observed', ?, ?, 1000, ?, ?, 'tester')`, id, id, typ, subtype, updatedAt, updatedBy)
	}

	seed("t017issue", "issue", nil, 2001, "actor-issue")
	seed("t017plan", "plan", "", 2002, "actor-plan")
	seed("t017note", "note", nil, 2003, "actor-note")
	seed("t017task", "task", "", 2004, "actor-task")
	seed("t017work", "work", nil, 2005, "actor-work")
	seed("t017keep", "issue", "bug", 2006, "actor-keep")
	seed("t017comment", "comment", nil, 2007, "actor-comment")
	exec(`INSERT INTO properties (thing_id, key, value, updated_at, updated_by) VALUES ('t017comment', 'area', '"old-comment"', 2007, 'actor-comment')`)
	exec(`INSERT INTO properties (thing_id, key, value, updated_at, updated_by) VALUES ('t017keep', 'area', '"kept"', 2006, 'actor-keep')`)
	exec(`INSERT INTO comments (id, thing_id, body, created_at, created_by, session, updated_at, updated_by) VALUES ('c017comment', 't017comment', 'old comment thing note', 2007, 'actor-comment', '', 2007, 'actor-comment')`)
	exec(`INSERT INTO comments (id, thing_id, body, created_at, created_by, session, updated_at, updated_by) VALUES ('c017keep', 't017keep', 'kept note', 2006, 'actor-keep', '', 2006, 'actor-keep')`)
	exec(`INSERT INTO edges (source_id, target_id, type, created_at, created_by, updated_at, updated_by) VALUES ('t017comment', 't017keep', 'relates_to', 2007, 'actor-comment', 2007, 'actor-comment')`)
	exec(`INSERT INTO edges (source_id, target_id, type, created_at, created_by, updated_at, updated_by) VALUES ('t017keep', 't017issue', 'relates_to', 2006, 'actor-keep', 2006, 'actor-keep')`)
	pool.Put(conn)
	require.NoError(t, pool.Close())

	d, err := openWithSchema(path, schemaThrough(t, migration017))
	require.NoError(t, err, "apply migration 017")
	defer d.Close()
	conn, err = d.Conn(ctx)
	require.NoError(t, err)
	defer d.Put(conn)

	cols, err := TableColumns(conn, "things")
	require.NoError(t, err)
	assert.NotContains(t, ColumnNames(cols), "type", "migration 017 must drop the things.type column")
	exec(`INSERT INTO things (id, title, body, created_at, updated_at, updated_by) VALUES ('t017default', 'default status', '', 3000, 3000, 'actor-default')`)
	assert.Equal(t, "observed", migratedStatus(t, conn, "t017default"), "rebuilt status column must default to the current create default")

	assert.Equal(t, "issue", migratedSubtype(t, conn, "t017issue"))
	assert.Equal(t, "plan", migratedSubtype(t, conn, "t017plan"))
	assert.Equal(t, "question", migratedSubtype(t, conn, "t017note"))
	assert.Empty(t, migratedSubtype(t, conn, "t017task"))
	assert.Empty(t, migratedSubtype(t, conn, "t017work"))
	assert.Equal(t, "bug", migratedSubtype(t, conn, "t017keep"), "existing non-empty subtype must win over legacy type")
	assert.Equal(t, int64(0), scanInt(t, conn, `SELECT COUNT(*) FROM things WHERE id = 't017comment'`), "legacy comment-typed thing rows are discarded")
	assert.Equal(t, int64(0), scanInt(t, conn, `SELECT COUNT(*) FROM properties WHERE thing_id = 't017comment'`), "properties owned by discarded comment-typed rows are discarded")
	assert.Equal(t, int64(0), scanInt(t, conn, `SELECT COUNT(*) FROM comments WHERE thing_id = 't017comment'`), "comments homed on discarded comment-typed rows are discarded")
	assert.Equal(t, int64(0), scanInt(t, conn, `SELECT COUNT(*) FROM edges WHERE source_id = 't017comment' OR target_id = 't017comment'`), "edges touching discarded comment-typed rows are discarded")
	assert.Equal(t, int64(1), scanInt(t, conn, `SELECT COUNT(*) FROM properties WHERE thing_id = 't017keep'`), "unrelated properties survive")
	assert.Equal(t, int64(1), scanInt(t, conn, `SELECT COUNT(*) FROM comments WHERE thing_id = 't017keep'`), "unrelated comments survive")
	assert.Equal(t, int64(1), scanInt(t, conn, `SELECT COUNT(*) FROM edges WHERE source_id = 't017keep' AND target_id = 't017issue'`), "unrelated edges survive")
	assert.Equal(t, int64(0), scanInt(t, conn, `SELECT COUNT(*) FROM pragma_foreign_key_check`), "migration 017 must not leave FK orphans")

	updatedAt, updatedBy := migratedUpdateStamp(t, conn, "t017issue")
	assert.Equal(t, int64(2001), updatedAt)
	assert.Equal(t, "actor-issue", updatedBy)
	updatedAt, updatedBy = migratedUpdateStamp(t, conn, "t017keep")
	assert.Equal(t, int64(2006), updatedAt)
	assert.Equal(t, "actor-keep", updatedBy)
}

func migratedStatus(t *testing.T, conn *sqlite.Conn, id string) string {
	t.Helper()
	return migratedStringColumn(t, conn, "status", id)
}

func migratedSubtype(t *testing.T, conn *sqlite.Conn, id string) string {
	t.Helper()
	return migratedStringColumn(t, conn, "COALESCE(subtype, '')", id)
}

func migratedStringColumn(t *testing.T, conn *sqlite.Conn, expr, id string) string {
	t.Helper()
	var value string
	var found bool
	require.NoError(t, sqlitex.ExecuteTransient(conn,
		"SELECT "+expr+" FROM things WHERE id = ?",
		&sqlitex.ExecOptions{
			Args: []any{id},
			ResultFunc: func(stmt *sqlite.Stmt) error {
				found = true
				value = stmt.ColumnText(0)
				return nil
			},
		}))
	require.True(t, found, "migrated row %s must exist", id)
	return value
}

func migratedUpdateStamp(t *testing.T, conn *sqlite.Conn, id string) (int64, string) {
	t.Helper()
	var updatedAt int64
	var updatedBy string
	var found bool
	require.NoError(t, sqlitex.ExecuteTransient(conn,
		"SELECT updated_at, updated_by FROM things WHERE id = ?",
		&sqlitex.ExecOptions{
			Args: []any{id},
			ResultFunc: func(stmt *sqlite.Stmt) error {
				found = true
				updatedAt = stmt.ColumnInt64(0)
				updatedBy = stmt.ColumnText(1)
				return nil
			},
		}))
	require.True(t, found, "migrated row %s must exist", id)
	return updatedAt, updatedBy
}
