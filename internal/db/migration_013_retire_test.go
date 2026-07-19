package db

import (
	"context"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"zombiezen.com/go/sqlite/sqlitemigration"
	"zombiezen.com/go/sqlite/sqlitex"
)

// openBefore builds a DB with every migration prior to the named one applied,
// stopping just before it, and returns the pool for seeding. The caller closes it.
func openBefore(t *testing.T, path, name string) *sqlitemigration.Pool {
	t.Helper()
	migs := loadMigrationFiles(t)
	cut := -1
	for i, m := range migs {
		if m.name == name {
			cut = i
			break
		}
	}
	require.GreaterOrEqual(t, cut, 0, "%s must exist", name)
	prior := migs[:cut]
	sql := make([]string, len(prior))
	opts := make([]*sqlitemigration.MigrationOptions, len(prior))
	for i, m := range prior {
		sql[i] = m.sql
		opts[i] = migrationOptsForSQL(m.sql)
	}
	return sqlitemigration.NewPool(path,
		sqlitemigration.Schema{Migrations: sql, MigrationOptions: opts},
		sqlitemigration.Options{PoolSize: 1, PrepareConn: prepareConn})
}

// TestMigration013RetiresCreatedByProperty seeds a legacy row carrying created_by
// both as the column (backfilled by 012) and as a duplicate property, runs 013,
// and asserts the property is soft-deleted with deleted_at later than updated_at
// while the column is untouched. An unrelated property survives.
//
// It stops at 013's own boundary rather than migrating to HEAD, because 013's
// output is a tombstone and 034 hard-deletes tombstones. Migrating all the way
// would assert 013's tombstone against a schema that has since swept it — a
// question about 034, not about 013.
func TestMigration013RetiresCreatedByProperty(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "test.db")

	const thingID = "0123456789abcdef"

	pool := openBefore(t, path, "013_retire_created_by_property.sql")
	conn, err := pool.Get(ctx)
	require.NoError(t, err)
	exec := func(q string, args ...any) {
		t.Helper()
		require.NoError(t, sqlitex.ExecuteTransient(conn, q, &sqlitex.ExecOptions{Args: args}), "seed %q", q)
	}
	exec(`INSERT INTO things (id, title, body, status, type, created_at, updated_at, updated_by, created_by) VALUES (?, 't', '', 'observed', 'work', 1000, 1000, 'x', 'md')`, thingID)
	exec(`INSERT INTO properties (thing_id, key, value, updated_at, updated_by) VALUES (?, 'created_by', '"md"', 1000, 'x')`, thingID)
	exec(`INSERT INTO properties (thing_id, key, value, updated_at, updated_by) VALUES (?, 'area', '"sync"', 1000, 'x')`, thingID)
	pool.Put(conn)
	require.NoError(t, pool.Close())

	// Every migration up to but not including 014 — i.e. through 013.
	applied := openBefore(t, path, "014_things_scopes.sql")
	t.Cleanup(func() { assert.NoError(t, applied.Close()) })
	c, err := applied.Get(ctx)
	require.NoError(t, err, "migration 013 must apply cleanly")
	t.Cleanup(func() { applied.Put(c) })

	// The duplicate created_by property is tombstoned with deleted_at later than
	// its last update.
	deletedAt := scanInt(t, c, `SELECT deleted_at FROM properties WHERE thing_id = ? AND key = 'created_by'`, thingID)
	updatedAt := scanInt(t, c, `SELECT updated_at FROM properties WHERE thing_id = ? AND key = 'created_by'`, thingID)
	assert.Greater(t, deletedAt, updatedAt, "tombstone effective timestamp must exceed the live row's")
	assert.Equal(t, "migration_013", scanText(t, c, `SELECT deleted_by FROM properties WHERE thing_id = ? AND key = 'created_by'`, thingID))

	// The first-class column is untouched; an unrelated property is left live.
	assert.Equal(t, "md", scanText(t, c, `SELECT created_by FROM things WHERE id = ?`, thingID), "column created_by unchanged")
	assert.Equal(t, 0, int(scanInt(t, c, `SELECT COUNT(*) FROM properties WHERE thing_id = ? AND key = 'area' AND deleted_at IS NOT NULL`, thingID)), "unrelated property stays live")
}
