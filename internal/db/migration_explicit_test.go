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

// TestMigration048DropsSubtreeStalenessFromAPopulatedStore upgrades a store that
// actually carries the machinery — a committed_subtree_versions row and an
// achieved stamp whose bound_subtree_version disagrees with it — rather than
// replaying from empty, which exercises none of the drop. What it pins is the
// drop: afterward the table, all five triggers, and the stamps column are gone.
// It deliberately does NOT claim a before/after on the goal's state. The
// schema-47 connection already builds HEAD's goals_current.sql, which no longer
// names bound_subtree_version, so the goal reads achieved on both sides of the
// migration. The state read at the end only confirms the drop leaves that path
// working.
func TestMigration048DropsSubtreeStalenessFromAPopulatedStore(t *testing.T) {
	path := filepath.Join(t.TempDir(), "test.db")

	set, err := loadMigrationSet()
	require.NoError(t, err)
	var schema47 []migrationFileMeta
	for _, migration := range set.files {
		if migration.version <= 47 {
			schema47 = append(schema47, migration)
		}
	}
	require.Equal(t, 47, migrationSet{files: schema47}.targetVersion())

	database, err := openWithMigrationSet(path, backupsDir(path), migrationSet{files: schema47})
	require.NoError(t, err, "create schema version 47 database")
	conn, err := database.Conn(t.Context())
	require.NoError(t, err)

	// A plan with one goal, stamped achieved against the goal's own text and
	// against subtree version 1, then bumped to version 2 behind the stamp's back.
	require.NoError(t, Exec(conn, `INSERT INTO things (id, title, type, status, created_at, updated_at)
		VALUES ('plan', 'lapsed plan', 'plan', 'open', 1000, 1000)`))
	require.NoError(t, Exec(conn, `INSERT INTO goals (id, thing_id, outcome, verification, position, content_digest, created_at, updated_at)
		VALUES ('goal', 'plan', 'o', 'v', 1, ?, 1000, 1000)`, ContentDigest("o", "v")))
	require.NoError(t, Exec(conn, `INSERT INTO stamps (id, goal_id, verdict, bound_digest, bound_subtree_version, write_order, created_at)
		VALUES ('stamp', 'goal', 'achieved', ?, 1, 1, 1000)`, ContentDigest("o", "v")))
	require.NoError(t, Exec(conn, `INSERT INTO committed_subtree_versions (thing_id, version) VALUES ('plan', 2)`))
	database.Put(conn)
	require.NoError(t, database.Close())

	database, err = Open(path)
	require.NoError(t, err, "migrate the populated schema 47 database through 048")
	defer database.Close()
	conn, err = database.Conn(t.Context())
	require.NoError(t, err)
	defer database.Put(conn)

	version, err := DatabaseSchemaVersion(conn)
	require.NoError(t, err)
	assert.Equal(t, TargetSchemaVersion(), version)
	assert.Equal(t, int64(0), scanInt(t, conn,
		`SELECT count(*) FROM sqlite_master WHERE name = 'committed_subtree_versions'`),
		"the table goes, rows and all")
	assert.Equal(t, int64(0), scanInt(t, conn,
		`SELECT count(*) FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'committed_subtree_%'`),
		"all five write-side triggers go")
	assert.NotContains(t, ColumnNames(mustTableColumns(t, conn, "stamps")), "bound_subtree_version")

	goals, err := GetGoals(conn, "plan")
	require.NoError(t, err)
	require.Len(t, goals, 1)
	assert.Equal(t, "achieved", goals[0].State,
		"the goal still reads achieved once the column and its rows are gone")
}

func TestMigration049RetypesStoredRowsAndPreservesNoteBridge(t *testing.T) {
	path := filepath.Join(t.TempDir(), "test.db")

	set, err := loadMigrationSet()
	require.NoError(t, err)
	var schema48 []migrationFileMeta
	for _, migration := range set.files {
		if migration.version <= 48 {
			schema48 = append(schema48, migration)
		}
	}
	require.Equal(t, 48, migrationSet{files: schema48}.targetVersion())

	database, err := openWithMigrationSet(path, backupsDir(path), migrationSet{files: schema48})
	require.NoError(t, err, "create schema version 48 database")
	conn, err := database.Conn(t.Context())
	require.NoError(t, err)

	plan := mkReady(t, conn, "parent plan")
	bridge := mkNote(t, conn, "bridge")
	link(t, conn, bridge.ID, plan.ID, EdgeTypeChildOf)
	task := mkTask(t, conn, "nested task", plan.ID)
	require.NoError(t, Exec(conn, "UPDATE edges SET target_id = ? WHERE source_id = ?", bridge.ID, task.ID))
	require.NoError(t, Exec(conn, "UPDATE things SET type = 'observation' WHERE id = ?", bridge.ID))

	deleted := mkNote(t, conn, "deleted before rename")
	require.NoError(t, Exec(conn,
		"UPDATE things SET type = 'observation', deleted_at = 1001, deleted_by = 'tester' WHERE id = ?",
		deleted.ID))

	beforeCount := scanInt(t, conn, "SELECT count(*) FROM things")
	beforeRetypedCount := scanInt(t, conn, "SELECT count(*) FROM things WHERE type = 'observation'")
	require.Equal(t, int64(2), beforeRetypedCount, "fixture has live and deleted observations")
	database.Put(conn)
	require.NoError(t, database.Close())

	database, err = Open(path)
	require.NoError(t, err, "migrate populated schema 48 database to the current schema")
	defer database.Close()
	conn, err = database.Conn(t.Context())
	require.NoError(t, err)
	defer database.Put(conn)

	assert.Equal(t, beforeCount, scanInt(t, conn, "SELECT count(*) FROM things"))
	assert.Equal(t, int64(0), scanInt(t, conn, "SELECT count(*) FROM things WHERE type = 'observation'"))
	assert.Equal(t, beforeRetypedCount, scanInt(t, conn, "SELECT count(*) FROM things WHERE type = 'note'"),
		"migration retypes every observation, including deleted rows")
	assert.Equal(t, int64(1), scanInt(t, conn,
		"SELECT count(*) FROM things WHERE id = ? AND type = 'note' AND deleted_at = 1001", deleted.ID),
		"deleted observation retypes without restoring it")

	parent, err := GetThing(conn, plan.ID)
	require.NoError(t, err)
	assert.Equal(t, FrontierBlocked, parent.Frontier)
	assert.Contains(t, parent.FrontierReasons,
		FrontierReason{Type: FrontierReasonOpenChild, ThingID: task.ID})
	assert.Contains(t, readyIDs(t, conn), task.ID, "nested task is ready")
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
