package db

import (
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"zombiezen.com/go/sqlite"
	"zombiezen.com/go/sqlite/sqlitex"
)

func TestOpenAtVersionZeroCreatesEmptyDB(t *testing.T) {
	path := filepath.Join(t.TempDir(), "empty.db")

	d, err := OpenAtVersion(path, 0)
	require.NoError(t, err)
	defer d.Close()
	conn, err := d.Conn(t.Context())
	require.NoError(t, err)
	defer d.Put(conn)

	v, err := DatabaseSchemaVersion(conn)
	require.NoError(t, err)
	assert.Equal(t, 0, v)
	assert.False(t, tableExists(t, conn, "things"), "version 0 should not apply any schema migrations")
}

func TestOpenAtVersionAppliesThroughExactEmbeddedVersion(t *testing.T) {
	path := filepath.Join(t.TempDir(), "v14.db")

	d, err := OpenAtVersion(path, 14)
	require.NoError(t, err)
	defer d.Close()
	conn, err := d.Conn(t.Context())
	require.NoError(t, err)
	defer d.Put(conn)

	v, err := DatabaseSchemaVersion(conn)
	require.NoError(t, err)
	assert.Equal(t, 14, v)
	assert.True(t, tableExists(t, conn, "comments"), "migrations <= 14 should have created comments")
	assert.True(t, columnExists(t, conn, "comments", "scope"), "migration 015 should not have run")
}

func TestOpenAtVersionRejectsNonEmbeddedVersions(t *testing.T) {
	for _, tc := range []struct {
		name    string
		version int
	}{
		{name: "negative", version: -1},
		{name: "newer-than-target", version: TargetSchemaVersion() + 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			d, err := OpenAtVersion(filepath.Join(t.TempDir(), "bad.db"), tc.version)
			require.Error(t, err)
			assert.Nil(t, d)
			assert.Contains(t, err.Error(), "not an embedded migration version")
		})
	}
}

func tableExists(t *testing.T, conn *sqlite.Conn, table string) bool {
	t.Helper()
	return scanInt(t, conn, `SELECT COUNT(*) FROM sqlite_schema WHERE type = 'table' AND name = ?`, table) > 0
}

func columnExists(t *testing.T, conn *sqlite.Conn, table, column string) bool {
	t.Helper()
	var found bool
	require.NoError(t, sqlitex.ExecuteTransient(conn, "SELECT COUNT(*) FROM pragma_table_info(?) WHERE name = ?", &sqlitex.ExecOptions{
		Args: []any{table, column},
		ResultFunc: func(stmt *sqlite.Stmt) error {
			found = stmt.ColumnInt(0) > 0
			return nil
		},
	}))
	return found
}
