package db

import (
	"context"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"zombiezen.com/go/sqlite/sqlitex"
)

const migration029 = "029_retire_active_status.sql"

// TestMigration029RetiresActiveStatus seeds a row at status=active and one at
// status=planned in the pre-029 schema and applies the remaining migrations.
// 029 reverts active to planned; 031 then collapses planned into observed,
// and 038 renames observed to open, so after the full chain both rows read
// open. Migration 031's own test covers that collapse over a richer fixture.
func TestMigration029RetiresActiveStatus(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "test.db")

	pool := openBefore(t, path, migration029)
	conn, err := pool.Get(ctx)
	require.NoError(t, err)
	exec := func(q string, args ...any) {
		t.Helper()
		require.NoError(t, sqlitex.ExecuteTransient(conn, q, &sqlitex.ExecOptions{Args: args}), "seed %q", q)
	}
	exec(`INSERT INTO things (id, title, body, status, created_at, updated_at, updated_by, created_by)
		VALUES ('t029active', 'was active', '', 'active', 1000, 1000, 'tester', 'tester')`)
	exec(`INSERT INTO things (id, title, body, status, created_at, updated_at, updated_by, created_by)
		VALUES ('t029planned', 'stays planned', '', 'planned', 1000, 1000, 'tester', 'tester')`)
	pool.Put(conn)
	require.NoError(t, pool.Close())

	d, err := Open(path)
	require.NoError(t, err, "apply migration 029")
	defer d.Close()
	conn, err = d.Conn(ctx)
	require.NoError(t, err)
	defer d.Put(conn)

	assert.Equal(t, "open", migratedStatus(t, conn, "t029active"), "active row migrates to planned (029), then observed (031), then open (038)")
	assert.Equal(t, "open", migratedStatus(t, conn, "t029planned"), "planned row is untouched by 029, collapsed to observed by 031, renamed to open by 038")
}
