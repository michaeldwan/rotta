package db

import (
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"zombiezen.com/go/sqlite"
)

func TestMigration052MovesFiledLocationProperties(t *testing.T) {
	path := filepath.Join(t.TempDir(), "test.db")
	set, err := loadMigrationSet()
	require.NoError(t, err)
	var before []migrationFileMeta
	for _, migration := range set.files {
		if migration.version < 52 {
			before = append(before, migration)
		}
	}
	require.Equal(t, 51, migrationSet{files: before}.targetVersion())

	database, err := openWithMigrationSet(path, backupsDir(path), migrationSet{files: before})
	require.NoError(t, err)
	conn, err := database.Conn(t.Context())
	require.NoError(t, err)
	require.NoError(t, Exec(conn, `INSERT INTO things (id, title, type, created_at, updated_at) VALUES
		('old', 'old', 'note', 1000, 1000),
		('stamped', 'stamped', 'note', 1000, 1000),
		('partial', 'partial', 'note', 1000, 1000),
		('nullable', 'nullable', 'note', 1000, 1000),
		('removed', 'removed', 'note', 1000, 1000),
		('scalar', 'scalar', 'note', 1000, 1000),
		('numbers', 'numbers', 'note', 1000, 1000),
		('deleted', 'deleted', 'note', 1000, 1000)`))
	require.NoError(t, Exec(conn, `INSERT INTO properties (thing_id, key, value, deleted_at) VALUES
		('old', 'cwd', '"/old"', NULL),
		('old', 'worktree', '"/repo"', NULL),
		('old', 'git_dir', '"/repo/.git"', NULL),
		('old', 'git_remote', '"git@example:repo"', NULL),
		('old', 'agent', '"worker"', NULL),
		('old', 'custom', '42', NULL),
		('partial', 'cwd', '"/detected"', NULL),
		('partial', 'filed_from', '{"cwd":"/caller","extra":true}', NULL),
		('nullable', 'cwd', '"/detected"', NULL),
		('nullable', 'worktree', '"/repo"', NULL),
		('nullable', 'filed_from', '{"cwd":null,"extra":true,"other":{"x":2}}', NULL),
		('removed', 'cwd', '"/detected"', NULL),
		('removed', 'filed_from', '{"cwd":"/old"}', 1001),
		('scalar', 'cwd', '"/detected"', NULL),
		('scalar', 'filed_from', '"note"', NULL),
		('numbers', 'worktree', '"/repo"', NULL),
		('numbers', 'git_dir', '"/repo/.git"', NULL),
		('numbers', 'git_remote', '"git@example:repo"', NULL),
		('numbers', 'filed_from', '{"n":0.30000000000000004,"big":18446744073709551616}', NULL),
		('deleted', 'cwd', '"/gone"', 1001)`))
	require.NoError(t, Exec(conn, `INSERT INTO properties (thing_id, key, value, updated_at, updated_by) VALUES
		('stamped', 'cwd', '"/s"', 5, 'zed'),
		('stamped', 'worktree', '"/w"', 9, 'amy')`))
	database.Put(conn)
	require.NoError(t, database.Close())

	database, err = Open(path)
	require.NoError(t, err)
	defer database.Close()
	conn, err = database.Conn(t.Context())
	require.NoError(t, err)
	defer database.Put(conn)

	old, err := GetThing(conn, "old")
	require.NoError(t, err)
	assert.JSONEq(t, `{"cwd":"/old","worktree":"/repo","git_dir":"/repo/.git","git_remote":"git@example:repo"}`, string(old.Properties["filed_from"]))
	assert.JSONEq(t, `"worker"`, string(old.Properties["agent"]))
	assert.JSONEq(t, `42`, string(old.Properties["custom"]))
	for _, key := range []string{"cwd", "worktree", "git_dir", "git_remote"} {
		assert.NotContains(t, old.Properties, key)
	}

	partial, err := GetThing(conn, "partial")
	require.NoError(t, err)
	assert.JSONEq(t, `{"cwd":"/caller","extra":true}`, string(partial.Properties["filed_from"]))
	assert.NotContains(t, partial.Properties, "cwd")

	nullable, err := GetThing(conn, "nullable")
	require.NoError(t, err)
	assert.JSONEq(t, `{"cwd":null,"worktree":"/repo","extra":true,"other":{"x":2}}`, string(nullable.Properties["filed_from"]))
	assert.NotContains(t, nullable.Properties, "cwd")
	assert.NotContains(t, nullable.Properties, "worktree")

	// A deleted filed_from was the caller's own data under a then-ordinary key;
	// the row is reused for the location instead of the location being dropped.
	removed, err := GetThing(conn, "removed")
	require.NoError(t, err)
	assert.JSONEq(t, `{"cwd":"/detected"}`, string(removed.Properties["filed_from"]))
	assert.NotContains(t, removed.Properties, "cwd")
	var tombstones int
	require.NoError(t, QueryRow(conn, `SELECT count(*) FROM properties WHERE thing_id = 'removed' AND deleted_at IS NOT NULL`, func(stmt *sqlite.Stmt) error {
		tombstones = int(stmt.ColumnInt64(0))
		return nil
	}))
	assert.Zero(t, tombstones)

	// A non-object filed_from can't hold the location, so the location stays put.
	scalar, err := GetThing(conn, "scalar")
	require.NoError(t, err)
	assert.JSONEq(t, `"note"`, string(scalar.Properties["filed_from"]))
	assert.JSONEq(t, `"/detected"`, string(scalar.Properties["cwd"]))

	// Existing members keep their exact text; JSONEq would compare as float64.
	numbers, err := GetThing(conn, "numbers")
	require.NoError(t, err)
	assert.Contains(t, string(numbers.Properties["filed_from"]), `0.30000000000000004`)
	assert.Contains(t, string(numbers.Properties["filed_from"]), `18446744073709551616`)
	assert.Contains(t, string(numbers.Properties["filed_from"]), `"worktree":"/repo"`)
	assert.Contains(t, string(numbers.Properties["filed_from"]), `"git_dir":"/repo/.git"`)
	assert.Contains(t, string(numbers.Properties["filed_from"]), `"git_remote":"git@example:repo"`)
	for _, key := range []string{"worktree", "git_dir", "git_remote"} {
		assert.NotContains(t, numbers.Properties, key)
	}

	var updatedAt int64
	var updatedBy string
	require.NoError(t, QueryRow(conn, `SELECT updated_at, updated_by FROM properties WHERE thing_id = 'stamped' AND key = 'filed_from'`, func(stmt *sqlite.Stmt) error {
		updatedAt, updatedBy = stmt.ColumnInt64(0), stmt.ColumnText(1)
		return nil
	}))
	assert.Equal(t, int64(9), updatedAt)
	assert.Equal(t, "amy", updatedBy)

	deleted, err := GetThing(conn, "deleted")
	require.NoError(t, err)
	assert.NotContains(t, deleted.Properties, "filed_from")

	version, err := DatabaseSchemaVersion(conn)
	require.NoError(t, err)
	assert.Equal(t, TargetSchemaVersion(), version)
}
