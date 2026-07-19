package db

import (
	"context"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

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
