package db

import (
	"context"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"zombiezen.com/go/sqlite/sqlitex"
)

// TestMigration014BackfillsTypedScopes seeds things carrying the realistic
// properties.scope shapes, runs 014, and asserts each value backfills to its
// typed identifier on the new things.scopes column. The classifier branches in
// order: leading '/' -> path:, else contains '/' -> git:, else project:
// ('unknown' falls in the project: branch). Multi-element arrays map
// element-wise, preserving order. After migration no live scope property rows
// survive and the scope facet is tombstoned.
//
// It stops at 014's own boundary (through 014, not to HEAD) because 014's
// output is a tombstone and 034 hard-deletes tombstones. Migrating all the way
// would assert 014's tombstone against a schema that has since swept it — a
// question about 034, not about 014. Same fix as 013's test.
func TestMigration014BackfillsTypedScopes(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "test.db")

	pool := openBefore(t, path, "014_things_scopes.sql")
	conn, err := pool.Get(ctx)
	require.NoError(t, err)
	exec := func(q string, args ...any) {
		t.Helper()
		require.NoError(t, sqlitex.ExecuteTransient(conn, q, &sqlitex.ExecOptions{Args: args}), "seed %q", q)
	}
	seed := func(id, scopeJSON string) {
		exec(`INSERT INTO things (id, title, body, status, type, created_at, updated_at, updated_by, created_by) VALUES (?, 't', '', 'observed', 'work', 1000, 1000, 'x', 'md')`, id)
		exec(`INSERT INTO properties (thing_id, key, value, updated_at, updated_by) VALUES (?, 'scope', ?, 1000, 'x')`, id, scopeJSON)
	}
	// id (16 chars) -> seeded scope value.
	seed("000000000000git0", `["github.com/michaeldwan/things"]`) // git remote: has '/' -> git:
	seed("0000000000proj00", `["myproject"]`)                     // bare name -> project:
	seed("0000000000path00", `["/Users/md/src/app"]`)             // leading '/' -> path:
	seed("0000000unknown00", `["unknown"]`)                       // 'unknown' -> project:unknown
	seed("00000000multi000", `["alpha","beta/gamma","/abs"]`)     // array maps element-wise
	// A thing with no scope property keeps the column default.
	exec(`INSERT INTO things (id, title, body, status, type, created_at, updated_at, updated_by, created_by) VALUES ('0000000000bare00', 't', '', 'observed', 'work', 1000, 1000, 'x', 'md')`)
	pool.Put(conn)
	require.NoError(t, pool.Close())

	// Every migration up to but not including 015 — i.e. through 014.
	applied := openBefore(t, path, "015_comments_require_home.sql")
	t.Cleanup(func() { assert.NoError(t, applied.Close()) })
	c, err := applied.Get(ctx)
	require.NoError(t, err, "migration 014 must apply cleanly")
	t.Cleanup(func() { applied.Put(c) })

	scopes := func(id string) string {
		return scanText(t, c, `SELECT scopes FROM things WHERE id = ?`, id)
	}
	assert.JSONEq(t, `["git:github.com/michaeldwan/things"]`, scopes("000000000000git0"))
	assert.JSONEq(t, `["project:myproject"]`, scopes("0000000000proj00"))
	assert.JSONEq(t, `["path:/Users/md/src/app"]`, scopes("0000000000path00"))
	assert.JSONEq(t, `["project:unknown"]`, scopes("0000000unknown00"))
	// Element order preserved; each element classified independently.
	assert.JSONEq(t, `["project:alpha","git:beta/gamma","path:/abs"]`, scopes("00000000multi000"))
	// A thing that never had a scope property keeps the empty-array default.
	assert.JSONEq(t, `[]`, scopes("0000000000bare00"))

	// No live scope property rows survive the migration.
	assert.Equal(t, 0, int(scanInt(t, c, `SELECT COUNT(*) FROM properties WHERE key = 'scope' AND deleted_at IS NULL`)), "scope property rows dropped")

	// The scope facet is tombstoned with the migration's fixed constants. Its
	// deleted_at and updated_at of 1 are later than the 001 seed's updated_at=0.
	assert.Equal(t, 0, int(scanInt(t, c, `SELECT COUNT(*) FROM facets WHERE key = 'scope' AND deleted_at IS NULL`)), "scope facet tombstoned")
	assert.Equal(t, int64(1), scanInt(t, c, `SELECT deleted_at FROM facets WHERE key = 'scope'`), "fixed deleted_at=1 follows the seed's updated_at=0")
	assert.Equal(t, int64(1), scanInt(t, c, `SELECT updated_at FROM facets WHERE key = 'scope'`))
	assert.Equal(t, "migration", scanText(t, c, `SELECT deleted_by FROM facets WHERE key = 'scope'`))
}
