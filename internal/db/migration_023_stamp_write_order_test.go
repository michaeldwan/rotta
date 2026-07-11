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

const migration023 = "023_stamp_write_order.sql"

func TestMigration023BackfillsStampWriteOrderDeterministically(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "test.db")

	pool := openBefore(t, path, migration023)
	conn, err := pool.Get(ctx)
	require.NoError(t, err)
	exec := func(query string) {
		t.Helper()
		require.NoError(t, sqlitex.ExecuteTransient(conn, query, nil))
	}
	exec(`INSERT INTO things (id, title, body, status, created_at, updated_at, updated_by)
		VALUES ('t023', 'stamp order', '', 'planned', 1000, 1000, 'md')`)
	exec(`INSERT INTO goals (id, thing_id, outcome, verification, position, content_version, created_at, updated_at, updated_by)
		VALUES ('g023', 't023', 'value', 'check', 1, 1, 1000, 1000, 'md')`)
	exec(`INSERT INTO stamps (id, goal_id, verdict, actor, created_at)
		VALUES ('s023b', 'g023', 'approved', 'md', 2000),
		       ('s023a', 'g023', 'rejected', 'md', 2000)`)
	pool.Put(conn)
	require.NoError(t, pool.Close())

	database, err := openWithSchema(path, schemaThrough(t, migration023))
	require.NoError(t, err)
	defer database.Close()
	conn, err = database.Conn(ctx)
	require.NoError(t, err)
	defer database.Put(conn)

	var orders []int64
	require.NoError(t, Query(conn,
		"SELECT write_order FROM stamps ORDER BY id", func(stmt *sqlite.Stmt) error {
			orders = append(orders, stmt.ColumnInt64(0))
			return nil
		}))
	assert.Equal(t, []int64{1, 2}, orders)
	assert.Equal(t, int64(2000), scanInt(t, conn, "SELECT created_at FROM stamps WHERE id = 's023a'"))
	assert.Equal(t, int64(2000), scanInt(t, conn, "SELECT created_at FROM stamps WHERE id = 's023b'"))

	goals, err := GetGoals(conn, "t023")
	require.NoError(t, err)
	require.Len(t, goals, 1)
	assert.Equal(t, "approved", goals[0].Verdict)
	assert.Equal(t, 23, int(scanInt(t, conn, "PRAGMA user_version")))
}
