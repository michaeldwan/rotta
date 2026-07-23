package db

import (
	"context"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"zombiezen.com/go/sqlite"
)

// mustTableColumns reads a table's column set, failing the test on error.
func mustTableColumns(t *testing.T, conn *sqlite.Conn, table string) []ColumnInfo {
	t.Helper()
	cols, err := TableColumns(conn, table)
	require.NoError(t, err, "table_info(%s)", table)
	return cols
}

// TestMigration028SchemaHasNoHostReferences pins a standing schema invariant:
// the "host" concept (created_host/updated_host columns and the like) dropped
// in migration 028 must never reappear anywhere in the schema.
func TestMigration028SchemaHasNoHostReferences(t *testing.T) {
	_, conn := connForTest(t)
	var definitions []string
	require.NoError(t, Query(conn,
		`SELECT sql FROM sqlite_master WHERE sql LIKE '%host%' ORDER BY name`,
		func(stmt *sqlite.Stmt) error {
			definitions = append(definitions, stmt.ColumnText(0))
			return nil
		},
	))
	assert.Empty(t, definitions)
}

// TestMigration030CreatesClaimsSchema pins the claims table shape: keyed by
// thing_id, carrying session + claimed_at and — deliberately — no host column
// (a claim is local runtime state, and the host concept was dropped in 028).
func TestMigration030CreatesClaimsSchema(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "test.db")

	d, err := Open(path)
	require.NoError(t, err)
	defer d.Close()
	conn, err := d.Conn(ctx)
	require.NoError(t, err)
	defer d.Put(conn)

	columns := ColumnNames(mustTableColumns(t, conn, "claims"))
	assert.ElementsMatch(t, []string{"thing_id", "session", "claimed_at"}, columns,
		"claims carries thing_id/session/claimed_at and no host column")
	assert.Equal(t, TargetSchemaVersion(), int(scanInt(t, conn, "PRAGMA user_version")))
}
