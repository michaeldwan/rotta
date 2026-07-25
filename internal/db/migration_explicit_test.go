package db

import (
	"context"
	"fmt"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"zombiezen.com/go/sqlite"
	"zombiezen.com/go/sqlite/sqlitex"
)

func TestExplicitMigrationsMoveOlderSupportedDBToTarget(t *testing.T) {
	path := filepath.Join(t.TempDir(), "test.db")

	previousSet := previousMigrationSet(t)
	db, err := openWithMigrationSet(path, backupsDir(path), previousSet)
	require.NoError(t, err, "open DB one version behind")
	require.NoError(t, db.Close())

	db, err = Open(path)
	require.NoError(t, err, "migrate older supported DB to target")
	defer db.Close()
	conn, err := db.Conn(t.Context())
	require.NoError(t, err)
	defer db.Put(conn)

	v, err := DatabaseSchemaVersion(conn)
	require.NoError(t, err)
	assert.Equal(t, TargetSchemaVersion(), v)
}

func TestMigration044MovesOnlyLiveTagsToThingsJSON(t *testing.T) {
	path := filepath.Join(t.TempDir(), "test.db")

	set, err := loadMigrationSet()
	require.NoError(t, err)
	var schema43, schema44 []migrationFileMeta
	for _, migration := range set.files {
		if migration.version <= 43 {
			schema43 = append(schema43, migration)
		}
		if migration.version <= 44 {
			schema44 = append(schema44, migration)
		}
	}
	require.Equal(t, 43, migrationSet{files: schema43}.targetVersion())
	require.Equal(t, 44, migrationSet{files: schema44}.targetVersion())

	db, err := openWithMigrationSet(path, backupsDir(path), migrationSet{files: schema43})
	require.NoError(t, err, "create schema version 43 database")
	conn, err := db.Conn(t.Context())
	require.NoError(t, err)
	require.NoError(t, Exec(conn, `INSERT INTO things (id, title, type, created_at, updated_at)
		VALUES ('tagged', 'tagged', 'observation', 1000, 1000),
		       ('untagged', 'untagged', 'observation', 1000, 1000)`))
	require.NoError(t, Exec(conn, `INSERT INTO tags (thing_id, tag, deleted_at) VALUES
		('tagged', 'zebra', NULL),
		('tagged', 'alpha', NULL),
		('tagged', 'removed', 1001)`))
	db.Put(conn)
	require.NoError(t, db.Close())

	db, err = openWithMigrationSet(path, backupsDir(path), migrationSet{files: schema44})
	require.NoError(t, err, "migrate schema version 43 database through 044")
	conn, err = db.Conn(t.Context())
	require.NoError(t, err)

	version, err := DatabaseSchemaVersion(conn)
	require.NoError(t, err)
	assert.Equal(t, 44, version)
	assert.Equal(t, int64(0), scanInt(t, conn, `SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name = 'tags'`))

	var tagsJSON string
	require.NoError(t, QueryRow(conn, "SELECT tags FROM things WHERE id = 'tagged'", func(stmt *sqlite.Stmt) error {
		tagsJSON = stmt.ColumnText(0)
		return nil
	}))
	assert.JSONEq(t, `["alpha", "zebra"]`, tagsJSON)
	db.Put(conn)
	require.NoError(t, db.Close())

	// The Go read path only runs against the current schema — the derived views
	// each connection builds at init are written against today's columns, so a
	// DB parked at an old version can't be read through GetThing. Finish the
	// migration, then confirm the backfilled JSON decodes the way a reader sees it.
	db, err = Open(path)
	require.NoError(t, err, "migrate the backfilled database to the current schema")
	defer db.Close()
	conn, err = db.Conn(t.Context())
	require.NoError(t, err)
	defer db.Put(conn)

	tagged, err := GetThing(conn, "tagged")
	require.NoError(t, err)
	assert.Equal(t, []string{"alpha", "zebra"}, tagged.Tags)
	untagged, err := GetThing(conn, "untagged")
	require.NoError(t, err)
	assert.Empty(t, untagged.Tags, "things with no live tag rows retain the empty-array default")
}

func TestExplicitMigrationsRejectNewerDB(t *testing.T) {
	path := filepath.Join(t.TempDir(), "test.db")

	db, err := Open(path)
	require.NoError(t, err, "create current DB")
	require.NoError(t, db.Close())
	stampUserVersion(t, path, TargetSchemaVersion()+1)

	db, err = Open(path)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "newer than target schema version")
	assert.Nil(t, db)
}

func TestExplicitMigrationsRejectDBOlderThanEarliestMigration(t *testing.T) {
	path := filepath.Join(t.TempDir(), "test.db")
	pool, err := sqlitex.NewPool(path, sqlitex.PoolOptions{PoolSize: 1, PrepareConn: prepareConn})
	require.NoError(t, err)
	conn, err := pool.Take(t.Context())
	require.NoError(t, err)
	require.NoError(t, sqlitex.ExecScript(conn, `
		CREATE TABLE legacy (id INTEGER PRIMARY KEY);
		PRAGMA user_version = 1;
	`))
	pool.Put(conn)
	require.NoError(t, pool.Close())

	db, err := openWithMigrationSet(path, backupsDir(path), migrationSet{files: []migrationFileMeta{
		{version: 3, sql: `CREATE TABLE current (id INTEGER PRIMARY KEY);`},
	}})
	require.Error(t, err)
	assert.Contains(t, err.Error(), "older than earliest supported schema version 3")
	assert.Nil(t, db)
}

func TestExplicitMigrationsPreserveNoForeignKeysMarker(t *testing.T) {
	path := filepath.Join(t.TempDir(), "test.db")
	version1 := migrationFileMeta{
		version: 1,
		sql: `-- migrate:no-foreign-keys
CREATE TABLE parents (id TEXT PRIMARY KEY);
CREATE TABLE children (id TEXT PRIMARY KEY, parent_id TEXT NOT NULL REFERENCES parents(id));
INSERT INTO children (id, parent_id) VALUES ('child', 'missing');`,
	}
	version1.opts = migrationOptsForSQL(version1.sql)
	version2 := migrationFileMeta{
		version: 2,
		sql: `-- migrate:no-foreign-keys
CREATE TABLE children_new (id TEXT PRIMARY KEY, parent_id TEXT NOT NULL REFERENCES parents(id));
INSERT INTO children_new SELECT id, parent_id FROM children;
DROP TABLE children;
ALTER TABLE children_new RENAME TO children;`,
	}
	version2.opts = migrationOptsForSQL(version2.sql)

	db, err := openWithMigrationSet(path, backupsDir(path), migrationSet{files: []migrationFileMeta{version1}})
	require.NoError(t, err, "create DB with intentionally orphaned child")
	require.NoError(t, db.Close())

	db, err = openWithMigrationSet(path, backupsDir(path), migrationSet{files: []migrationFileMeta{version1, version2}})
	require.NoError(t, err, "marked rebuild migration should run with foreign keys disabled")
	defer db.Close()
	conn, err := db.Conn(t.Context())
	require.NoError(t, err)
	defer db.Put(conn)

	v, err := DatabaseSchemaVersion(conn)
	require.NoError(t, err)
	assert.Equal(t, 2, v)
	assert.Equal(t, int64(1), scanInt(t, conn, `SELECT COUNT(*) FROM children WHERE id = 'child' AND parent_id = 'missing'`))
	assert.True(t, pragmaForeignKeys(t, conn), "foreign keys should be restored after migration")
}

func pragmaForeignKeys(t *testing.T, conn *sqlite.Conn) bool {
	t.Helper()
	var enabled bool
	require.NoError(t, sqlitex.ExecuteTransient(conn, "PRAGMA foreign_keys;", &sqlitex.ExecOptions{
		ResultFunc: func(stmt *sqlite.Stmt) error {
			enabled = stmt.ColumnBool(0)
			return nil
		},
	}))
	return enabled
}

func stampUserVersion(t *testing.T, path string, version int) {
	t.Helper()
	pool, err := sqlitex.NewPool(path, sqlitex.PoolOptions{PoolSize: 1, PrepareConn: prepareConn})
	require.NoError(t, err)
	conn, err := pool.Take(context.Background())
	require.NoError(t, err)
	require.NoError(t, sqlitex.ExecuteTransient(conn, fmt.Sprintf("PRAGMA user_version = %d", version), nil))
	pool.Put(conn)
	require.NoError(t, pool.Close())
}
