package db

import (
	"context"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"zombiezen.com/go/sqlite/sqlitex"
)

const migration021 = "021_drop_outcome_conditions.sql"

func TestMigration021DropsOutcomeConditions(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "test.db")

	pool := openBefore(t, path, migration021)
	conn, err := pool.Get(ctx)
	require.NoError(t, err)
	require.NoError(t, sqlitex.ExecuteTransient(conn,
		`INSERT INTO things (id, title, body, status, outcome, conditions, created_at, updated_at, updated_by)
		 VALUES ('t021', 'legacy', '', 'observed', 'old outcome', 'old conditions', 1000, 1000, 'md')`, nil))
	pool.Put(conn)
	require.NoError(t, pool.Close())

	database, err := Open(path)
	require.NoError(t, err)
	defer database.Close()
	conn, err = database.Conn(ctx)
	require.NoError(t, err)
	defer database.Put(conn)

	columns := ColumnNames(mustTableColumns(t, conn, "things"))
	assert.NotContains(t, columns, "outcome")
	assert.NotContains(t, columns, "conditions")
	assert.Equal(t, TargetSchemaVersion(), int(scanInt(t, conn, "PRAGMA user_version")))
}
