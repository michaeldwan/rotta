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

	"github.com/michaeldwan/things/internal/id"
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

// openAtSchema creates a database migrated to exactly version, for the tests
// that seed a historical schema and then migrate it forward.
func openAtSchema(t *testing.T, path string, version int) *DB {
	t.Helper()
	set, err := loadMigrationSet()
	require.NoError(t, err)
	var truncated []migrationFileMeta
	for _, migration := range set.files {
		if migration.version <= version {
			truncated = append(truncated, migration)
		}
	}
	require.Equal(t, version, migrationSet{files: truncated}.targetVersion())

	database, err := openWithMigrationSet(path, backupsDir(path), migrationSet{files: truncated})
	require.NoErrorf(t, err, "create schema version %d database", version)
	return database
}

// The seed* helpers below write rows with raw INSERTs instead of CreateThing
// and friends. The db package's CRUD hydrates every write through
// goals_current, whose projection follows the current view file — at a
// historical schema that read fails to prepare, so seeding a pre-migration
// fixture has to go straight at the tables.
func seedThing(t *testing.T, conn *sqlite.Conn, thingID, title, thingType string) {
	t.Helper()
	require.NoError(t, Exec(conn,
		`INSERT INTO things (id, title, body, status, type, created_at, updated_at)
		 VALUES (?, ?, '', 'open', ?, 1000, 1000)`,
		thingID, title, thingType))
}

func seedChildOf(t *testing.T, conn *sqlite.Conn, sourceID, targetID string) {
	t.Helper()
	require.NoError(t, Exec(conn,
		`INSERT INTO edges (source_id, target_id, type, created_at) VALUES (?, ?, 'child_of', 1000)`,
		sourceID, targetID))
}

// seedApprovedGoal lands a goal on thingID plus an approved stamp bound to the
// same digest, so goals_current reads the goal approved. The stamp's free text
// goes in the `note` column: every caller seeds a schema older than migration
// 050, which is the migration that renames it to `description`.
func seedApprovedGoal(t *testing.T, conn *sqlite.Conn, goalID, thingID, stampText string) {
	t.Helper()
	require.NoError(t, Exec(conn,
		`INSERT INTO goals (id, thing_id, outcome, verification, position, created_at, updated_at, content_digest)
		 VALUES (?, ?, 'o', 'v', 1, 1000, 1000, ?)`,
		goalID, thingID, ContentDigest("o", "v")))
	require.NoError(t, Exec(conn,
		`INSERT INTO stamps (id, goal_id, verdict, note, actor, session, bound_digest, write_order, created_at)
		 VALUES (?, ?, 'approved', ?, 'tester', 'sess', ?, 1, 1000)`,
		id.New(), goalID, stampText, ContentDigest("o", "v")))
}

func TestMigration049RetypesStoredRowsAndPreservesNoteBridge(t *testing.T) {
	path := filepath.Join(t.TempDir(), "test.db")

	database := openAtSchema(t, path, 48)
	conn, err := database.Conn(t.Context())
	require.NoError(t, err)

	seedThing(t, conn, "plan", "parent plan", "plan")
	seedApprovedGoal(t, conn, "plan-goal", "plan", "")
	seedThing(t, conn, "bridge", "bridge", "observation")
	seedChildOf(t, conn, "bridge", "plan")
	seedThing(t, conn, "task", "nested task", "task")
	seedChildOf(t, conn, "task", "bridge")

	seedThing(t, conn, "deleted", "deleted before rename", "observation")
	require.NoError(t, Exec(conn,
		"UPDATE things SET deleted_at = 1001, deleted_by = 'tester' WHERE id = 'deleted'"))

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
		"SELECT count(*) FROM things WHERE id = 'deleted' AND type = 'note' AND deleted_at = 1001"),
		"deleted observation retypes without restoring it")

	parent, err := GetThing(conn, "plan")
	require.NoError(t, err)
	assert.Equal(t, FrontierBlocked, parent.Frontier)
	assert.Contains(t, parent.FrontierReasons,
		FrontierReason{Type: FrontierReasonOpenChild, ThingID: "task"})
	assert.Contains(t, readyIDs(t, conn), "task", "nested task is ready")
}

// TestMigration050RenamesStampNoteToDescription pins the column rename and the
// text surviving it: a stamp written under the old `note` column reads back as
// the goal's Description through goals_current, which projects the renamed
// column.
func TestMigration050RenamesStampNoteToDescription(t *testing.T) {
	path := filepath.Join(t.TempDir(), "test.db")

	database := openAtSchema(t, path, 49)
	conn, err := database.Conn(t.Context())
	require.NoError(t, err)

	seedThing(t, conn, "plan", "goal owner", "plan")
	seedApprovedGoal(t, conn, "plan-goal", "plan", "approved against the text as written")
	require.Equal(t, int64(1), scanInt(t, conn,
		"SELECT count(*) FROM stamps WHERE note = ?", "approved against the text as written"),
		"precondition: the stamp text is stored under the pre-rename column")
	database.Put(conn)
	require.NoError(t, database.Close())

	database, err = Open(path)
	require.NoError(t, err, "migrate populated schema 49 database to the current schema")
	defer database.Close()
	conn, err = database.Conn(t.Context())
	require.NoError(t, err)
	defer database.Put(conn)

	columns := ColumnNames(mustTableColumns(t, conn, "stamps"))
	assert.Contains(t, columns, "description")
	assert.NotContains(t, columns, "note")

	goals, err := GetGoals(conn, "plan")
	require.NoError(t, err)
	require.Len(t, goals, 1)
	assert.Equal(t, "approved", goals[0].State, "the stamp still blesses the goal after the rename")
	assert.Equal(t, "approved against the text as written", goals[0].Description,
		"the stamp's free text carries across the rename")
}

// TestMigration051DropsPriorityFromPopulatedStore pins that the column drop
// survives a store that has rows in it: the table loses the column and the rows
// still read back through the re-indexed scan.
func TestMigration051DropsPriorityFromPopulatedStore(t *testing.T) {
	path := filepath.Join(t.TempDir(), "test.db")

	database := openAtSchema(t, path, 50)
	conn, err := database.Conn(t.Context())
	require.NoError(t, err)
	require.NoError(t, Exec(conn,
		`INSERT INTO things (id, title, type, priority, created_at, updated_at)
		 VALUES ('important', 'important', 'note', 1, 1000, 1000)`))
	database.Put(conn)
	require.NoError(t, database.Close())

	database, err = Open(path)
	require.NoError(t, err, "migrate the populated schema 50 database through 051")
	defer database.Close()
	conn, err = database.Conn(t.Context())
	require.NoError(t, err)
	defer database.Put(conn)

	assert.NotContains(t, ColumnNames(mustTableColumns(t, conn, "things")), "priority")
	thing, err := GetThing(conn, "important")
	require.NoError(t, err)
	assert.Equal(t, "important", thing.Title)
}

// TestMigration053MakesSessionClaimsHeldBySession pins the backfill: a claim
// made before 053 was a CLI claim, so its session becomes its holder. The same
// session still re-claims it idempotently, and another session is refused.
func TestMigration053MakesSessionClaimsHeldBySession(t *testing.T) {
	path := filepath.Join(t.TempDir(), "test.db")

	database := openAtSchema(t, path, 52)
	conn, err := database.Conn(t.Context())
	require.NoError(t, err)
	require.NoError(t, Exec(conn,
		`INSERT INTO things (id, title, type, status, created_at, updated_at)
		 VALUES ('held', 'held', 'task', 'open', 1000, 1000)`))
	require.NoError(t, Exec(conn,
		`INSERT INTO claims (thing_id, session, claimed_at) VALUES ('held', 'sess-old', 2000)`))
	database.Put(conn)
	require.NoError(t, database.Close())

	database, err = Open(path)
	require.NoError(t, err, "migrate the schema 52 database with a claim through 053")
	defer database.Close()
	conn, err = database.Conn(t.Context())
	require.NoError(t, err)
	defer database.Put(conn)

	assert.Equal(t, "sess-old", storedHolder(t, conn, "held"),
		"the old claim's session becomes its holder")
	claim, ok, err := GetClaim(conn, "held")
	require.NoError(t, err)
	require.True(t, ok)
	assert.Equal(t, "sess-old", claim.Session)
	assert.Empty(t, claim.ClaimedBy, "the old claim's actor was never recorded")

	_, err = setClaimAs(conn, "held", "sess-new")
	var held *ClaimHeldError
	require.ErrorAs(t, err, &held, "another session is refused the migrated claim")
	assert.Equal(t, "sess-old", held.Session)
	_, err = setClaimAs(conn, "held", "sess-old")
	assert.NoError(t, err, "the holding session re-claims it idempotently")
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
