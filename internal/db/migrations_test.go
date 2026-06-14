package db

import (
	"context"
	"path/filepath"
	"sort"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"zombiezen.com/go/sqlite"
	"zombiezen.com/go/sqlite/sqlitemigration"
	"zombiezen.com/go/sqlite/sqlitex"
)

// TestMigration002SyncFoundations runs the 001 -> 002 upgrade against a DB
// populated under the 001 schema and asserts the ticket's acceptance criteria.
func TestMigration002SyncFoundations(t *testing.T) {
	migrations, err := migrationFiles.ReadFile("migrations/001_initial_schema.sql")
	if err != nil {
		t.Fatalf("read 001: %v", err)
	}
	// Open with only 001 applied so we can populate legacy-shape rows.
	path := filepath.Join(t.TempDir(), "test.db")
	pool := sqlitemigration.NewPool(path, sqlitemigration.Schema{
		Migrations: []string{string(migrations)},
	}, sqlitemigration.Options{PoolSize: 1, PrepareConn: prepareConn})
	defer pool.Close()

	ctx := context.Background()
	conn, err := pool.Get(ctx)
	if err != nil {
		t.Fatalf("Get: %v", err)
	}

	// Populate with seconds-precision RFC3339 timestamps and a couple of edges
	// + properties referencing the things.
	const ts = "2025-01-01T00:00:00Z" // 1735689600 sec, *1000 = 1735689600000 ms
	const tsMs = int64(1735689600000)

	mustExec := func(q string, args ...any) {
		t.Helper()
		if err := sqlitex.ExecuteTransient(conn, q, &sqlitex.ExecOptions{Args: args}); err != nil {
			t.Fatalf("exec %q: %v", q, err)
		}
	}
	mustExec("INSERT INTO things (id, title, body, status, created_at, updated_at) VALUES (?, ?, '', 'open', ?, ?)",
		"thing-a", "A", ts, ts)
	mustExec("INSERT INTO things (id, title, body, status, created_at, updated_at) VALUES (?, ?, '', 'open', ?, ?)",
		"thing-b", "B", ts, ts)
	mustExec("INSERT INTO properties (thing_id, key, value) VALUES (?, ?, ?)",
		"thing-a", "priority", `"high"`)
	mustExec("INSERT INTO edges (source_id, target_id, type, reason, created_at, created_by) VALUES (?, ?, 'child_of', NULL, ?, '')",
		"thing-a", "thing-b", ts)

	pool.Put(conn)
	pool.Close()

	// Re-open with both migrations using the production schema(). This applies 002.
	db, err := Open(path)
	if err != nil {
		t.Fatalf("Open after 002: %v", err)
	}
	defer db.Close()
	conn, err = db.Conn(ctx)
	if err != nil {
		t.Fatalf("Conn: %v", err)
	}
	defer db.Put(conn)

	// Row counts unchanged.
	assertCount := func(table string, want int) {
		t.Helper()
		var got int
		if err := QueryRow(conn, "SELECT COUNT(*) FROM "+table, func(stmt *sqlite.Stmt) error {
			got = int(stmt.ColumnInt64(0))
			return nil
		}); err != nil {
			t.Fatalf("count %s: %v", table, err)
		}
		if got != want {
			t.Errorf("count(%s) = %d, want %d", table, got, want)
		}
	}
	assertCount("things", 2)
	assertCount("properties", 1)
	assertCount("edges", 1)

	// schema_version recorded.
	var version string
	if err := QueryRow(conn, "SELECT value FROM meta WHERE key = 'schema_version'", func(stmt *sqlite.Stmt) error {
		version = stmt.ColumnText(0)
		return nil
	}); err != nil {
		t.Fatalf("meta read: %v", err)
	}
	if version != "2" {
		t.Errorf("schema_version = %q, want %q", version, "2")
	}

	// Timestamps converted to INTEGER ms.
	var gotCreated, gotUpdated int64
	var createdType, updatedType string
	if err := QueryRow(conn,
		"SELECT created_at, updated_at, typeof(created_at), typeof(updated_at) FROM things WHERE id = ?",
		func(stmt *sqlite.Stmt) error {
			gotCreated = stmt.ColumnInt64(0)
			gotUpdated = stmt.ColumnInt64(1)
			createdType = stmt.ColumnText(2)
			updatedType = stmt.ColumnText(3)
			return nil
		}, "thing-a"); err != nil {
		t.Fatalf("things read: %v", err)
	}
	if createdType != "integer" || updatedType != "integer" {
		t.Errorf("typeof timestamps = (%s, %s), want (integer, integer)", createdType, updatedType)
	}
	if gotCreated != tsMs || gotUpdated != tsMs {
		t.Errorf("timestamps = (%d, %d), want (%d, %d)", gotCreated, gotUpdated, tsMs, tsMs)
	}

	// updated_by = 'legacy' on every row.
	for _, q := range []string{
		"SELECT COUNT(*) FROM things      WHERE updated_by != 'legacy'",
		"SELECT COUNT(*) FROM properties  WHERE updated_by != 'legacy'",
		"SELECT COUNT(*) FROM edges       WHERE updated_by != 'legacy'",
	} {
		var n int
		if err := QueryRow(conn, q, func(stmt *sqlite.Stmt) error {
			n = int(stmt.ColumnInt64(0))
			return nil
		}); err != nil {
			t.Fatalf("query %q: %v", q, err)
		}
		if n != 0 {
			t.Errorf("non-legacy rows in %q: %d", q, n)
		}
	}

	// Partial indexes exist.
	wantIdx := map[string]bool{"idx_properties_live": false, "idx_edges_live": false}
	if err := Query(conn,
		"SELECT name FROM sqlite_master WHERE type = 'index'",
		func(stmt *sqlite.Stmt) error {
			if _, ok := wantIdx[stmt.ColumnText(0)]; ok {
				wantIdx[stmt.ColumnText(0)] = true
			}
			return nil
		}); err != nil {
		t.Fatalf("indexes: %v", err)
	}
	for name, found := range wantIdx {
		if !found {
			t.Errorf("index %s missing", name)
		}
	}
}

// TestMigration004TypeColumn asserts row counts survive the 004 column add
// and pre-backfill rows default to type='task'. Backfill correctness lives in
// TestMigration008BackfillTypes.
func TestMigration004TypeColumn(t *testing.T) {
	read := func(name string) string {
		t.Helper()
		b, err := migrationFiles.ReadFile("migrations/" + name)
		require.NoError(t, err)
		return string(b)
	}
	migrations := []string{
		read("001_initial_schema.sql"),
		read("002_sync_foundations.sql"),
		read("003_changes.sql"),
	}
	opts := make([]*sqlitemigration.MigrationOptions, len(migrations))
	opts[1] = &sqlitemigration.MigrationOptions{DisableForeignKeys: true}

	path := filepath.Join(t.TempDir(), "test.db")
	pool := sqlitemigration.NewPool(path, sqlitemigration.Schema{
		Migrations:       migrations,
		MigrationOptions: opts,
	}, sqlitemigration.Options{PoolSize: 1, PrepareConn: prepareConn})

	ctx := context.Background()
	conn, err := pool.Get(ctx)
	require.NoError(t, err)

	const tsMs = int64(1735689600000)
	mustExec := func(q string, args ...any) {
		t.Helper()
		require.NoError(t, sqlitex.ExecuteTransient(conn, q, &sqlitex.ExecOptions{Args: args}))
	}
	mustExec("INSERT INTO things (id, title, body, status, created_at, updated_at, updated_by) VALUES (?, ?, '', 'open', ?, ?, 'legacy')",
		"legacy-plan", "Legacy plan", tsMs, tsMs)
	mustExec("INSERT INTO things (id, title, body, status, created_at, updated_at, updated_by) VALUES (?, ?, '', 'open', ?, ?, 'legacy')",
		"legacy-task", "Legacy task", tsMs, tsMs)
	mustExec("INSERT INTO properties (thing_id, key, value, updated_at, updated_by) VALUES (?, 'type', '\"plan\"', ?, 'legacy')",
		"legacy-plan", tsMs)
	mustExec("INSERT INTO edges (source_id, target_id, type, reason, created_at, created_by, updated_at, updated_by) VALUES (?, ?, 'child_of', NULL, ?, '', ?, 'legacy')",
		"legacy-task", "legacy-plan", tsMs, tsMs)
	pool.Put(conn)
	pool.Close()

	// Apply migrations up to 004 only — this test verifies post-004,
	// pre-backfill state. The backfill itself lives in 008 and has its own
	// test. Migration 009 (subtype column) is included because Go-level
	// query helpers reference t.subtype unconditionally; including 009
	// adds the column without disturbing the type-column assertions.
	upTo := []string{
		read("001_initial_schema.sql"),
		read("002_sync_foundations.sql"),
		read("003_changes.sql"),
		read("004_types.sql"),
		read("005_status_addresses.sql"),
		read("006_facets.sql"),
		read("007_scope_backfill.sql"),
		read("009_subtype.sql"),
		read("012_outcome_conditions.sql"),
	}
	upToOpts := make([]*sqlitemigration.MigrationOptions, len(upTo))
	upToOpts[1] = &sqlitemigration.MigrationOptions{DisableForeignKeys: true}
	pool = sqlitemigration.NewPool(path, sqlitemigration.Schema{
		Migrations:       upTo,
		MigrationOptions: upToOpts,
	}, sqlitemigration.Options{PoolSize: 1, PrepareConn: prepareConn})
	defer pool.Close()
	conn, err = pool.Get(ctx)
	require.NoError(t, err)
	defer pool.Put(conn)

	// Row counts preserved.
	var count int
	require.NoError(t, QueryRow(conn, "SELECT COUNT(*) FROM things", func(stmt *sqlite.Stmt) error {
		count = int(stmt.ColumnInt64(0))
		return nil
	}))
	assert.Equal(t, 2, count, "things count after 004")

	// Existing rows default to type='task'.
	var typ string
	require.NoError(t, QueryRow(conn, "SELECT type FROM things WHERE id = ?", func(stmt *sqlite.Stmt) error {
		typ = stmt.ColumnText(0)
		return nil
	}, "legacy-plan"))
	assert.Equal(t, "task", typ, "legacy plan defaults to task until backfill")

	// WalkPlanAncestors is type-agnostic post-collapse: it returns every
	// child_of ancestor regardless of (now-legacy) type, so legacy-plan is
	// reachable from legacy-task even before any type backfill.
	ancestors, err := WalkPlanAncestors(conn, "legacy-task")
	require.NoError(t, err)
	require.Len(t, ancestors, 1)
	assert.Equal(t, "legacy-plan", ancestors[0].ID)
}

// TestMigration008BackfillTypes verifies the locked T9 heuristic: things with a
// valid properties.type adopt that value; things lacking properties.type but
// with incoming child_of edges become 'plan'; everything else stays 'task'.
// properties.type rows are preserved as historical data.
func TestMigration008BackfillTypes(t *testing.T) {
	read := func(name string) string {
		t.Helper()
		b, err := migrationFiles.ReadFile("migrations/" + name)
		require.NoError(t, err)
		return string(b)
	}
	// Set up at schema 004 so we can populate rows before 008 backfills them.
	migrations := []string{
		read("001_initial_schema.sql"),
		read("002_sync_foundations.sql"),
		read("003_changes.sql"),
		read("004_types.sql"),
	}
	opts := make([]*sqlitemigration.MigrationOptions, len(migrations))
	opts[1] = &sqlitemigration.MigrationOptions{DisableForeignKeys: true}

	path := filepath.Join(t.TempDir(), "test.db")
	pool := sqlitemigration.NewPool(path, sqlitemigration.Schema{
		Migrations:       migrations,
		MigrationOptions: opts,
	}, sqlitemigration.Options{PoolSize: 1, PrepareConn: prepareConn})

	ctx := context.Background()
	conn, err := pool.Get(ctx)
	require.NoError(t, err)

	const tsMs = int64(1735689600000)
	mustExec := func(q string, args ...any) {
		t.Helper()
		require.NoError(t, sqlitex.ExecuteTransient(conn, q, &sqlitex.ExecOptions{Args: args}))
	}
	insertThing := func(id, title string) {
		mustExec("INSERT INTO things (id, title, body, status, type, created_at, updated_at, updated_by) VALUES (?, ?, '', 'open', 'task', ?, ?, 'legacy')",
			id, title, tsMs, tsMs)
	}
	insertType := func(thingID, typ string) {
		mustExec("INSERT INTO properties (thing_id, key, value, updated_at, updated_by) VALUES (?, 'type', ?, ?, 'legacy')",
			thingID, `"`+typ+`"`, tsMs)
	}
	insertChildOf := func(child, parent string) {
		mustExec("INSERT INTO edges (source_id, target_id, type, reason, created_at, created_by, updated_at, updated_by) VALUES (?, ?, 'child_of', NULL, ?, '', ?, 'legacy')",
			child, parent, tsMs, tsMs)
	}

	// Branch 1: valid properties.type wins, for every enum value.
	insertThing("has-prop-issue", "explicit issue")
	insertType("has-prop-issue", "issue")
	insertThing("has-prop-plan", "explicit plan")
	insertType("has-prop-plan", "plan")
	insertThing("has-prop-note", "explicit note")
	insertType("has-prop-note", "note")
	insertThing("has-prop-task", "explicit task")
	insertType("has-prop-task", "task")
	// Branch 1 + incoming child_of: properties.type='task' must NOT be overridden
	// by step 2's plan inference. This exercises the NOT EXISTS guard.
	insertThing("explicit-task-parent", "explicit task with child")
	insertType("explicit-task-parent", "task")
	insertThing("child-of-explicit-task", "child")
	insertChildOf("child-of-explicit-task", "explicit-task-parent")
	// Branch 2: no properties.type, has incoming child_of → 'plan'.
	insertThing("inferred-plan", "parent of something")
	insertThing("child", "child")
	insertChildOf("child", "inferred-plan")
	// Branch 3: no properties.type, no incoming child_of → 'task' (default).
	insertThing("orphan", "no edges no props")
	// Edge case: invalid properties.type value falls through to branch 2/3.
	insertThing("garbage-prop", "garbage type value")
	insertType("garbage-prop", "garbage")
	// Edge case: tombstoned properties.type does not count.
	insertThing("tombstoned-prop", "deleted type prop")
	mustExec("INSERT INTO properties (thing_id, key, value, updated_at, updated_by, deleted_at, deleted_by) VALUES (?, 'type', '\"plan\"', ?, 'legacy', ?, 'legacy')",
		"tombstoned-prop", tsMs, tsMs)
	// Edge case: tombstoned child_of edge does not infer plan. Uses a dedicated
	// child so the fixture is independent of branch 2's `child`.
	insertThing("tombstoned-edge-parent", "parent of tombstoned edge")
	insertThing("tombstoned-edge-child", "child via tombstoned edge")
	mustExec("INSERT INTO edges (source_id, target_id, type, reason, created_at, created_by, updated_at, updated_by, deleted_at, deleted_by) VALUES (?, ?, 'child_of', NULL, ?, '', ?, 'legacy', ?, 'legacy')",
		"tombstoned-edge-child", "tombstoned-edge-parent", tsMs, tsMs, tsMs)

	pool.Put(conn)
	pool.Close()

	// Apply migrations through 013 (not 014) — this test verifies the 008
	// backfill heuristic, which produces the pre-collapse type vocabulary.
	// Migration 014 (type collapse) is verified separately in
	// TestMigration014CollapseTypes; applying it here would rewrite every type
	// to 'work' and erase the distinctions 008 draws.
	through013 := []string{
		read("001_initial_schema.sql"),
		read("002_sync_foundations.sql"),
		read("003_changes.sql"),
		read("004_types.sql"),
		read("005_status_addresses.sql"),
		read("006_facets.sql"),
		read("007_scope_backfill.sql"),
		read("008_backfill_types.sql"),
		read("009_subtype.sql"),
		read("010_subtype_backfill.sql"),
		read("011_tombstone_legacy_type_property.sql"),
		read("012_outcome_conditions.sql"),
		read("013_status_progression.sql"),
	}
	through013Opts := make([]*sqlitemigration.MigrationOptions, len(through013))
	through013Opts[1] = &sqlitemigration.MigrationOptions{DisableForeignKeys: true}
	pool = sqlitemigration.NewPool(path, sqlitemigration.Schema{
		Migrations:       through013,
		MigrationOptions: through013Opts,
	}, sqlitemigration.Options{PoolSize: 1, PrepareConn: prepareConn})
	defer pool.Close()
	conn, err = pool.Get(ctx)
	require.NoError(t, err)
	defer pool.Put(conn)

	getType := func(id string) string {
		var typ string
		require.NoError(t, QueryRow(conn, "SELECT type FROM things WHERE id = ?", func(stmt *sqlite.Stmt) error {
			typ = stmt.ColumnText(0)
			return nil
		}, id))
		return typ
	}

	// Branch 1: properties.type wins, all enum values.
	assert.Equal(t, "issue", getType("has-prop-issue"))
	assert.Equal(t, "plan", getType("has-prop-plan"))
	assert.Equal(t, "note", getType("has-prop-note"))
	assert.Equal(t, "task", getType("has-prop-task"))
	// Step 2 NOT EXISTS guard: explicit properties.type='task' on a parent
	// stays 'task' even though incoming child_of would otherwise infer 'plan'.
	assert.Equal(t, "task", getType("explicit-task-parent"))
	// Branch 2: inferred plan from incoming child_of.
	assert.Equal(t, "plan", getType("inferred-plan"))
	// Branch 3: defaults to task.
	assert.Equal(t, "task", getType("orphan"))
	assert.Equal(t, "task", getType("child"), "outgoing child_of doesn't infer plan")
	// Garbage properties.type ignored; no incoming child_of → 'task'.
	assert.Equal(t, "task", getType("garbage-prop"))
	// Tombstoned properties.type ignored; no incoming child_of → 'task'.
	assert.Equal(t, "task", getType("tombstoned-prop"))
	// Tombstoned child_of doesn't infer plan.
	assert.Equal(t, "task", getType("tombstoned-edge-parent"))

	// Every row has a valid type in the enum.
	var bad int
	require.NoError(t, QueryRow(conn,
		"SELECT COUNT(*) FROM things WHERE type NOT IN ('issue','plan','task','note')",
		func(stmt *sqlite.Stmt) error {
			bad = int(stmt.ColumnInt64(0))
			return nil
		}))
	assert.Zero(t, bad, "all rows should have valid type")

	// Migration 010 deletes all properties.type rows after backfill — the
	// data lives on things.type now. Both live and tombstoned rows go.
	var propCount int
	require.NoError(t, QueryRow(conn,
		"SELECT COUNT(*) FROM properties WHERE key = 'type'",
		func(stmt *sqlite.Stmt) error {
			propCount = int(stmt.ColumnInt64(0))
			return nil
		}))
	assert.Zero(t, propCount, "properties.type rows are deleted by migration 010")
}

// TestMigration006Facets opens at schema 005, populates a thing + property +
// edge, then applies 006 and asserts row counts preserved and the four seed
// facets are present with the correct shape.
func TestMigration006Facets(t *testing.T) {
	read := func(name string) string {
		t.Helper()
		b, err := migrationFiles.ReadFile("migrations/" + name)
		require.NoError(t, err)
		return string(b)
	}
	migrations := []string{
		read("001_initial_schema.sql"),
		read("002_sync_foundations.sql"),
		read("003_changes.sql"),
		read("004_types.sql"),
		read("005_status_addresses.sql"),
	}
	opts := make([]*sqlitemigration.MigrationOptions, len(migrations))
	opts[1] = &sqlitemigration.MigrationOptions{DisableForeignKeys: true}

	path := filepath.Join(t.TempDir(), "test.db")
	pool := sqlitemigration.NewPool(path, sqlitemigration.Schema{
		Migrations:       migrations,
		MigrationOptions: opts,
	}, sqlitemigration.Options{PoolSize: 1, PrepareConn: prepareConn})

	ctx := context.Background()
	conn, err := pool.Get(ctx)
	require.NoError(t, err)

	const tsMs = int64(1735689600000)
	mustExec := func(q string, args ...any) {
		t.Helper()
		require.NoError(t, sqlitex.ExecuteTransient(conn, q, &sqlitex.ExecOptions{Args: args}))
	}
	mustExec("INSERT INTO things (id, title, body, status, type, created_at, updated_at, updated_by) VALUES (?, ?, '', 'open', 'task', ?, ?, 'legacy')",
		"thing-a", "A", tsMs, tsMs)
	mustExec("INSERT INTO properties (thing_id, key, value, updated_at, updated_by) VALUES (?, 'area', '\"sync\"', ?, 'legacy')",
		"thing-a", tsMs)
	pool.Put(conn)
	pool.Close()

	// Apply all migrations including 006.
	db, err := Open(path)
	require.NoError(t, err)
	defer db.Close()
	conn, err = db.Conn(ctx)
	require.NoError(t, err)
	defer db.Put(conn)

	assertCount := func(table string, want int) {
		t.Helper()
		var got int
		require.NoError(t, QueryRow(conn, "SELECT COUNT(*) FROM "+table, func(stmt *sqlite.Stmt) error {
			got = int(stmt.ColumnInt64(0))
			return nil
		}))
		assert.Equal(t, want, got, "count(%s)", table)
	}
	assertCount("things", 1)
	assertCount("properties", 1)
	assertCount("facets", 4)

	facets, err := ListFacets(conn)
	require.NoError(t, err)
	require.Len(t, facets, 3)

	byKey := map[string]Facet{}
	for _, f := range facets {
		byKey[f.Key] = f
	}
	zero := FormatMS(0)
	assert.Equal(t, zero, byKey["scope"].CreatedAt)
	assert.True(t, byKey["scope"].MultiValue)
	assert.Equal(t, "provenance", byKey["scope"].AutoPopulate)
	assert.Equal(t, "seed", byKey["scope"].UpdatedBy)
	assert.False(t, byKey["area"].MultiValue)
	assert.False(t, byKey["priority"].MultiValue)
	assert.NotContains(t, byKey, "type", "type facet is tombstoned by migration 011")
}

// TestMigration007ScopeBackfill seeds string-shaped scope values at schema
// 006 and asserts they're normalized to single-element arrays by 007, while
// already-array values are left untouched.
func TestMigration007ScopeBackfill(t *testing.T) {
	read := func(name string) string {
		t.Helper()
		b, err := migrationFiles.ReadFile("migrations/" + name)
		require.NoError(t, err)
		return string(b)
	}
	migrations := []string{
		read("001_initial_schema.sql"),
		read("002_sync_foundations.sql"),
		read("003_changes.sql"),
		read("004_types.sql"),
		read("005_status_addresses.sql"),
		read("006_facets.sql"),
	}
	opts := make([]*sqlitemigration.MigrationOptions, len(migrations))
	opts[1] = &sqlitemigration.MigrationOptions{DisableForeignKeys: true}

	path := filepath.Join(t.TempDir(), "test.db")
	pool := sqlitemigration.NewPool(path, sqlitemigration.Schema{
		Migrations:       migrations,
		MigrationOptions: opts,
	}, sqlitemigration.Options{PoolSize: 1, PrepareConn: prepareConn})

	ctx := context.Background()
	conn, err := pool.Get(ctx)
	require.NoError(t, err)

	const tsMs = int64(1735689600000)
	mustExec := func(q string, args ...any) {
		t.Helper()
		require.NoError(t, sqlitex.ExecuteTransient(conn, q, &sqlitex.ExecOptions{Args: args}))
	}
	mustExec("INSERT INTO things (id, title, body, status, type, created_at, updated_at, updated_by) VALUES (?, ?, '', 'open', 'task', ?, ?, 'legacy')",
		"thing-string", "string scope", tsMs, tsMs)
	mustExec("INSERT INTO things (id, title, body, status, type, created_at, updated_at, updated_by) VALUES (?, ?, '', 'open', 'task', ?, ?, 'legacy')",
		"thing-array", "array scope", tsMs, tsMs)
	mustExec("INSERT INTO things (id, title, body, status, type, created_at, updated_at, updated_by) VALUES (?, ?, '', 'open', 'task', ?, ?, 'legacy')",
		"thing-tombstoned", "tombstoned scope", tsMs, tsMs)
	mustExec("INSERT INTO properties (thing_id, key, value, updated_at, updated_by) VALUES (?, 'scope', '\"git@github.com:michaeldwan/agent-tasks.git\"', ?, 'legacy')",
		"thing-string", tsMs)
	mustExec("INSERT INTO properties (thing_id, key, value, updated_at, updated_by) VALUES (?, 'scope', '[\"already\",\"array\"]', ?, 'legacy')",
		"thing-array", tsMs)
	mustExec("INSERT INTO properties (thing_id, key, value, updated_at, updated_by, deleted_at, deleted_by) VALUES (?, 'scope', '\"tombstoned\"', ?, 'legacy', ?, 'legacy')",
		"thing-tombstoned", tsMs, tsMs)
	pool.Put(conn)
	pool.Close()

	// Apply migration 007.
	db, err := Open(path)
	require.NoError(t, err)
	defer db.Close()
	conn, err = db.Conn(ctx)
	require.NoError(t, err)
	defer db.Put(conn)

	read1 := func(thingID string) string {
		var v string
		require.NoError(t, QueryRow(conn,
			"SELECT value FROM properties WHERE thing_id = ? AND key = 'scope'",
			func(stmt *sqlite.Stmt) error {
				v = stmt.ColumnText(0)
				return nil
			}, thingID))
		return v
	}
	// 007 reshapes the legacy string scope to a single-element array; 016 (also
	// applied by Open) then normalizes that array's raw remote to host/path.
	assert.JSONEq(t, `["github.com/michaeldwan/agent-tasks"]`, read1("thing-string"))
	assert.JSONEq(t, `["already","array"]`, read1("thing-array"))
	// Tombstoned rows are left alone — they're not live data.
	assert.JSONEq(t, `"tombstoned"`, read1("thing-tombstoned"))
}

// TestMigration013StatusProgression seeds the old status enum at schema 012 and
// asserts the locked mapping after 013: open+whitespace→observed,
// open+body→planned (outcome backfilled from title + marker, but never
// clobbering a pre-existing outcome), active→active, verified→submitted,
// done/canceled unchanged. Counts preserved; no old status survives.
func TestMigration013StatusProgression(t *testing.T) {
	read := func(name string) string {
		t.Helper()
		b, err := migrationFiles.ReadFile("migrations/" + name)
		require.NoError(t, err)
		return string(b)
	}
	// Stand up the schema through 012 so we can write legacy-status rows before
	// 013 migrates them.
	migrations := []string{
		read("001_initial_schema.sql"),
		read("002_sync_foundations.sql"),
		read("003_changes.sql"),
		read("004_types.sql"),
		read("005_status_addresses.sql"),
		read("006_facets.sql"),
		read("007_scope_backfill.sql"),
		read("008_backfill_types.sql"),
		read("009_subtype.sql"),
		read("010_subtype_backfill.sql"),
		read("011_tombstone_legacy_type_property.sql"),
		read("012_outcome_conditions.sql"),
	}
	opts := make([]*sqlitemigration.MigrationOptions, len(migrations))
	opts[1] = &sqlitemigration.MigrationOptions{DisableForeignKeys: true}

	path := filepath.Join(t.TempDir(), "test.db")
	pool := sqlitemigration.NewPool(path, sqlitemigration.Schema{
		Migrations:       migrations,
		MigrationOptions: opts,
	}, sqlitemigration.Options{PoolSize: 1, PrepareConn: prepareConn})

	ctx := context.Background()
	conn, err := pool.Get(ctx)
	require.NoError(t, err)

	const tsMs = int64(1735689600000)
	insert := func(id, title, body, status, outcome string) {
		t.Helper()
		var outcomeArg any
		if outcome != "" {
			outcomeArg = outcome
		}
		require.NoError(t, sqlitex.ExecuteTransient(conn,
			"INSERT INTO things (id, title, body, status, type, created_at, updated_at, updated_by, outcome) VALUES (?, ?, ?, ?, 'task', ?, ?, 'legacy', ?)",
			&sqlitex.ExecOptions{Args: []any{id, title, body, status, tsMs, tsMs, outcomeArg}}))
	}

	insert("obs-empty", "Obs Empty", "", "open", "")
	insert("obs-ws", "Obs Whitespace", "   \n\t  ", "open", "")
	insert("plan-backfill", "Plan One", "a real body", "open", "")
	insert("plan-keep", "Plan Two", "has body", "open", "explicit outcome")
	insert("act", "Active", "x", "active", "") // gated, no outcome → must be backfilled
	insert("act-keep", "Active Kept", "x", "active", "had one")
	insert("ver", "Verified", "x", "verified", "") // gated, no outcome → must be backfilled
	insert("don", "Done", "x", "done", "shipped")
	insert("can", "Canceled", "x", "canceled", "")

	pool.Put(conn)
	pool.Close()

	// Open with the production schema — applies 013.
	database, err := Open(path)
	require.NoError(t, err)
	defer database.Close()
	conn, err = database.Conn(ctx)
	require.NoError(t, err)
	defer database.Put(conn)

	getStatus := func(id string) string {
		var s string
		require.NoError(t, QueryRow(conn, "SELECT status FROM things WHERE id = ?", func(stmt *sqlite.Stmt) error {
			s = stmt.ColumnText(0)
			return nil
		}, id))
		return s
	}
	getOutcome := func(id string) (string, bool) {
		var s string
		var present bool
		require.NoError(t, QueryRow(conn, "SELECT outcome FROM things WHERE id = ?", func(stmt *sqlite.Stmt) error {
			if stmt.ColumnType(0) != sqlite.TypeNull {
				s = stmt.ColumnText(0)
				present = true
			}
			return nil
		}, id))
		return s, present
	}
	hasBackfillMarker := func(id string) bool {
		var found bool
		require.NoError(t, QueryRow(conn,
			"SELECT value FROM properties WHERE thing_id = ? AND key = 'outcome_backfilled' AND deleted_at IS NULL",
			func(stmt *sqlite.Stmt) error {
				found = stmt.ColumnText(0) == "true"
				return nil
			}, id))
		return found
	}

	// Status mapping.
	assert.Equal(t, "observed", getStatus("obs-empty"))
	assert.Equal(t, "observed", getStatus("obs-ws"), "whitespace-only body maps to observed")
	assert.Equal(t, "planned", getStatus("plan-backfill"))
	assert.Equal(t, "planned", getStatus("plan-keep"))
	assert.Equal(t, "active", getStatus("act"))
	assert.Equal(t, "active", getStatus("act-keep"))
	assert.Equal(t, "submitted", getStatus("ver"), "verified maps to submitted")
	assert.Equal(t, "done", getStatus("don"))
	assert.Equal(t, "canceled", getStatus("can"))

	// Outcome backfill from title, with marker, for every row landing in a
	// gated status (planned/active/submitted) without one.
	for _, id := range []string{"plan-backfill", "act", "ver"} {
		o, present := getOutcome(id)
		assert.Truef(t, present, "%s: gated row must have a backfilled outcome", id)
		assert.NotEmptyf(t, o, "%s: backfilled outcome is the (non-empty) title", id)
		assert.Truef(t, hasBackfillMarker(id), "%s: backfilled row gets the marker", id)
	}
	bo, _ := getOutcome("plan-backfill")
	assert.Equal(t, "Plan One", bo, "outcome backfilled from title")

	// Pre-existing outcomes are never clobbered and get no marker.
	for _, tc := range []struct{ id, want string }{
		{"plan-keep", "explicit outcome"},
		{"act-keep", "had one"},
	} {
		o, present := getOutcome(tc.id)
		assert.Truef(t, present, "%s: outcome present", tc.id)
		assert.Equalf(t, tc.want, o, "%s: pre-existing outcome is never clobbered", tc.id)
		assert.Falsef(t, hasBackfillMarker(tc.id), "%s: untouched outcome gets no marker", tc.id)
	}

	// observed rows never get a backfilled outcome.
	_, present := getOutcome("obs-empty")
	assert.False(t, present, "observed rows have no outcome")
	assert.False(t, hasBackfillMarker("obs-empty"))

	// Counts preserved and no old status survives.
	var count, stale int
	require.NoError(t, QueryRow(conn, "SELECT COUNT(*) FROM things", func(stmt *sqlite.Stmt) error {
		count = int(stmt.ColumnInt64(0))
		return nil
	}))
	assert.Equal(t, 9, count, "row count preserved")
	require.NoError(t, QueryRow(conn,
		"SELECT COUNT(*) FROM things WHERE status NOT IN ('observed','planned','active','submitted','done','canceled')",
		func(stmt *sqlite.Stmt) error {
			stale = int(stmt.ColumnInt64(0))
			return nil
		}))
	assert.Zero(t, stale, "no row left with an old status")

	// The invariant the gate assumes: no row rests in a gated status without an
	// outcome. This is what finding #1 of the code review caught — the original
	// migration backfilled only open+body rows, leaving migrated active/verified
	// rows outcome-less and leaking into `ready`.
	var ungated int
	require.NoError(t, QueryRow(conn,
		"SELECT COUNT(*) FROM things WHERE status IN ('planned','active','submitted') AND (outcome IS NULL OR trim(outcome) = '')",
		func(stmt *sqlite.Stmt) error {
			ungated = int(stmt.ColumnInt64(0))
			return nil
		}))
	assert.Zero(t, ungated, "no gated-status row left without an outcome")
}

// TestMigration014CollapseTypes seeds the old type vocabulary at schema 013 and
// asserts the locked collapse after 014: task→work, issue→work(subtype issue),
// plan→work(subtype plan), note+question→work(subtype question, outcome
// "answer recorded"), note+decision→decision (subtype cleared), and a
// subtypeless note swept to work. Open applies every later migration too, so the
// decision rows surface here as `comment` (migration 018's record-type rename).
// Counts preserved; no old type survives.
func TestMigration014CollapseTypes(t *testing.T) {
	read := func(name string) string {
		t.Helper()
		b, err := migrationFiles.ReadFile("migrations/" + name)
		require.NoError(t, err)
		return string(b)
	}
	// Stand up the schema through 013 so we can write old-type rows before 014.
	migrations := []string{
		read("001_initial_schema.sql"),
		read("002_sync_foundations.sql"),
		read("003_changes.sql"),
		read("004_types.sql"),
		read("005_status_addresses.sql"),
		read("006_facets.sql"),
		read("007_scope_backfill.sql"),
		read("008_backfill_types.sql"),
		read("009_subtype.sql"),
		read("010_subtype_backfill.sql"),
		read("011_tombstone_legacy_type_property.sql"),
		read("012_outcome_conditions.sql"),
		read("013_status_progression.sql"),
	}
	opts := make([]*sqlitemigration.MigrationOptions, len(migrations))
	opts[1] = &sqlitemigration.MigrationOptions{DisableForeignKeys: true}

	path := filepath.Join(t.TempDir(), "test.db")
	pool := sqlitemigration.NewPool(path, sqlitemigration.Schema{
		Migrations:       migrations,
		MigrationOptions: opts,
	}, sqlitemigration.Options{PoolSize: 1, PrepareConn: prepareConn})

	ctx := context.Background()
	conn, err := pool.Get(ctx)
	require.NoError(t, err)

	const tsMs = int64(1735689600000)
	insert := func(id, typ, subtype, status, outcome string) {
		t.Helper()
		var subtypeArg, outcomeArg any
		if subtype != "" {
			subtypeArg = subtype
		}
		if outcome != "" {
			outcomeArg = outcome
		}
		require.NoError(t, sqlitex.ExecuteTransient(conn,
			"INSERT INTO things (id, title, body, status, type, subtype, created_at, updated_at, updated_by, outcome) VALUES (?, ?, '', ?, ?, ?, ?, ?, 'legacy', ?)",
			&sqlitex.ExecOptions{Args: []any{id, "T-" + id, status, typ, subtypeArg, tsMs, tsMs, outcomeArg}}))
	}

	insert("task", "task", "", "planned", "ship it")
	insert("issue", "issue", "", "observed", "")
	insert("plan", "plan", "", "planned", "organize")
	insert("question", "note", "question", "planned", "title-backfilled outcome")
	insert("decision", "note", "decision", "done", "")
	// A decision note that carried an explicit outcome (the old create path
	// never forbade it). Migration 014 clears the outcome when collapsing it to
	// the record type, so the migrated row was valid under the rules of its day.
	insert("decision-outcome", "note", "decision", "done", "some lingering outcome")
	insert("bare-note", "note", "", "done", "")
	// A row with an unexpected type value the targeted branches don't match —
	// the catch-all must still sweep it to a valid type.
	insert("weird", "milestone", "", "observed", "")

	pool.Put(conn)
	pool.Close()

	// Open with the production schema — applies 014.
	database, err := Open(path)
	require.NoError(t, err)
	defer database.Close()
	conn, err = database.Conn(ctx)
	require.NoError(t, err)
	defer database.Put(conn)

	type row struct {
		typ, subtype, outcome string
		subtypeNull           bool
	}
	get := func(id string) row {
		var r row
		require.NoError(t, QueryRow(conn,
			"SELECT type, subtype, outcome FROM things WHERE id = ?",
			func(stmt *sqlite.Stmt) error {
				r.typ = stmt.ColumnText(0)
				r.subtypeNull = stmt.ColumnType(1) == sqlite.TypeNull
				r.subtype = stmt.ColumnText(1)
				r.outcome = stmt.ColumnText(2)
				return nil
			}, id))
		return r
	}

	assert.Equal(t, row{typ: "work", subtypeNull: true, outcome: "ship it"}, get("task"))
	assert.Equal(t, row{typ: "work", subtype: "issue"}, get("issue"))
	assert.Equal(t, row{typ: "work", subtype: "plan", outcome: "organize"}, get("plan"))
	// question: outcome overwritten authoritatively, subtype preserved.
	assert.Equal(t, row{typ: "work", subtype: "question", outcome: "answer recorded"}, get("question"))
	// decision: 014 maps it to the `decision` record; 018 renames that to
	// `comment`; 019 then relocates every comment out of `things` into the
	// standalone comments table (Open applies every migration). So both decision
	// rows end up in comments, gone from things — with their lingering outcome
	// dropped (the comments table carries no outcome column at all).
	inComments := func(id string) bool {
		var n int
		require.NoError(t, QueryRow(conn,
			"SELECT COUNT(*) FROM comments WHERE id = ?",
			func(stmt *sqlite.Stmt) error { n = int(stmt.ColumnInt64(0)); return nil }, id))
		return n == 1
	}
	assert.True(t, inComments("decision"), "decision → comment → comments table")
	assert.True(t, inComments("decision-outcome"), "decision w/ outcome → comments table")
	// subtypeless note swept to plain work.
	assert.Equal(t, row{typ: "work", subtypeNull: true}, get("bare-note"))
	// unexpected type swept to work by the catch-all.
	assert.Equal(t, row{typ: "work", subtypeNull: true}, get("weird"))

	// All eight rows accounted for: six work rows in things, two relocated to
	// comments; no old type survives.
	var count, comments, stale int
	require.NoError(t, QueryRow(conn, "SELECT COUNT(*) FROM things", func(stmt *sqlite.Stmt) error {
		count = int(stmt.ColumnInt64(0))
		return nil
	}))
	assert.Equal(t, 6, count, "six work rows remain in things")
	require.NoError(t, QueryRow(conn, "SELECT COUNT(*) FROM comments", func(stmt *sqlite.Stmt) error {
		comments = int(stmt.ColumnInt64(0))
		return nil
	}))
	assert.Equal(t, 2, comments, "two decision rows relocated to comments")
	require.NoError(t, QueryRow(conn,
		"SELECT COUNT(*) FROM things WHERE type NOT IN ('work','comment')",
		func(stmt *sqlite.Stmt) error {
			stale = int(stmt.ColumnInt64(0))
			return nil
		}))
	assert.Zero(t, stale, "no row left with an old type")
}

// migrationsBefore returns every embedded migration whose filename sorts before
// `stop`, in order, with the 002 foreign-keys-disabled option positioned to
// match. Lets a migration test stand up the schema state immediately prior to
// the migration under test without listing two dozen filenames by hand.
func migrationsBefore(t *testing.T, stop string) ([]string, []*sqlitemigration.MigrationOptions) {
	t.Helper()
	entries, err := migrationFiles.ReadDir("migrations")
	require.NoError(t, err)
	var names []string
	for _, e := range entries {
		if !e.IsDir() && strings.HasSuffix(e.Name(), ".sql") && e.Name() < stop {
			names = append(names, e.Name())
		}
	}
	sort.Strings(names)
	migrations := make([]string, len(names))
	opts := make([]*sqlitemigration.MigrationOptions, len(names))
	for i, name := range names {
		b, err := migrationFiles.ReadFile("migrations/" + name)
		require.NoError(t, err)
		migrations[i] = string(b)
		if strings.HasPrefix(name, "002_") {
			opts[i] = &sqlitemigration.MigrationOptions{DisableForeignKeys: true}
		}
	}
	return migrations, opts
}

// TestMigration016NormalizeScopeRemotes seeds raw-remote scope values under the
// pre-016 schema and asserts 016 rewrites each array element to canonical
// host/path, leaving opaque names and tombstoned rows untouched.
func TestMigration016NormalizeScopeRemotes(t *testing.T) {
	migrations, opts := migrationsBefore(t, "016_")

	path := filepath.Join(t.TempDir(), "test.db")
	pool := sqlitemigration.NewPool(path, sqlitemigration.Schema{
		Migrations:       migrations,
		MigrationOptions: opts,
	}, sqlitemigration.Options{PoolSize: 1, PrepareConn: prepareConn})

	ctx := context.Background()
	conn, err := pool.Get(ctx)
	require.NoError(t, err)

	const tsMs = int64(1735689600000)
	mk := func(id, scopeJSON string) {
		t.Helper()
		require.NoError(t, sqlitex.ExecuteTransient(conn,
			"INSERT INTO things (id, title, body, status, type, created_at, updated_at, updated_by) VALUES (?, ?, '', 'observed', 'work', ?, ?, 'legacy')",
			&sqlitex.ExecOptions{Args: []any{id, "T-" + id, tsMs, tsMs}}))
		require.NoError(t, sqlitex.ExecuteTransient(conn,
			"INSERT INTO properties (thing_id, key, value, updated_at, updated_by) VALUES (?, 'scope', ?, ?, 'legacy')",
			&sqlitex.ExecOptions{Args: []any{id, scopeJSON, tsMs}}))
	}
	mk("scp", `["git@github.com:michaeldwan/agent-tasks.git"]`)
	mk("https", `["https://github.com/michaeldwan/agent-tasks.git"]`)
	mk("ssh", `["ssh://git@github.com/acme/widgets.git"]`)
	mk("multi", `["git@github.com:acme/widgets.git","opaque-name"]`)
	mk("opaque", `["my-notes"]`)
	mk("canonical", `["github.com/already/canon"]`)
	// A tombstoned scope row must be left alone.
	require.NoError(t, sqlitex.ExecuteTransient(conn,
		"INSERT INTO things (id, title, body, status, type, created_at, updated_at, updated_by) VALUES ('tomb', 'tomb', '', 'observed', 'work', ?, ?, 'legacy')",
		&sqlitex.ExecOptions{Args: []any{tsMs, tsMs}}))
	require.NoError(t, sqlitex.ExecuteTransient(conn,
		"INSERT INTO properties (thing_id, key, value, updated_at, updated_by, deleted_at, deleted_by) VALUES ('tomb', 'scope', ?, ?, 'legacy', ?, 'legacy')",
		&sqlitex.ExecOptions{Args: []any{`["git@github.com:dead/repo.git"]`, tsMs, tsMs}}))

	pool.Put(conn)
	pool.Close()

	db, err := Open(path)
	require.NoError(t, err)
	defer db.Close()
	conn, err = db.Conn(ctx)
	require.NoError(t, err)
	defer db.Put(conn)

	read := func(id string) string {
		var v string
		require.NoError(t, QueryRow(conn,
			"SELECT value FROM properties WHERE thing_id = ? AND key = 'scope'",
			func(stmt *sqlite.Stmt) error { v = stmt.ColumnText(0); return nil }, id))
		return v
	}
	assert.JSONEq(t, `["github.com/michaeldwan/agent-tasks"]`, read("scp"))
	assert.JSONEq(t, `["github.com/michaeldwan/agent-tasks"]`, read("https"))
	assert.JSONEq(t, `["github.com/acme/widgets"]`, read("ssh"))
	assert.JSONEq(t, `["github.com/acme/widgets","opaque-name"]`, read("multi"))
	assert.JSONEq(t, `["my-notes"]`, read("opaque"))
	assert.JSONEq(t, `["github.com/already/canon"]`, read("canonical"))
	assert.JSONEq(t, `["git@github.com:dead/repo.git"]`, read("tomb"), "tombstoned row untouched")
}

// TestMigration018RenameComment seeds both legacy record types (decision and
// commentary) under the pre-018 schema and asserts 018 collapses both to the
// single stored type `comment`, leaves work untouched, and is idempotent on a
// second application.
func TestMigration018RenameComment(t *testing.T) {
	migrations, opts := migrationsBefore(t, "018_")

	path := filepath.Join(t.TempDir(), "test.db")
	pool := sqlitemigration.NewPool(path, sqlitemigration.Schema{
		Migrations:       migrations,
		MigrationOptions: opts,
	}, sqlitemigration.Options{PoolSize: 1, PrepareConn: prepareConn})

	ctx := context.Background()
	conn, err := pool.Get(ctx)
	require.NoError(t, err)

	const tsMs = int64(1735689600000)
	insert := func(id, typ string) {
		t.Helper()
		require.NoError(t, sqlitex.ExecuteTransient(conn,
			"INSERT INTO things (id, title, body, status, type, created_at, updated_at, updated_by) VALUES (?, ?, '', 'done', ?, ?, ?, 'legacy')",
			&sqlitex.ExecOptions{Args: []any{id, "T-" + id, typ, tsMs, tsMs}}))
	}
	insert("dec", "decision")
	insert("com", "commentary")
	insert("wrk", "work")

	pool.Put(conn)
	pool.Close()

	// Open with the production schema — applies 018.
	database, err := Open(path)
	require.NoError(t, err)
	defer database.Close()
	conn, err = database.Conn(ctx)
	require.NoError(t, err)
	defer database.Put(conn)

	typeOf := func(id string) string {
		var typ string
		require.NoError(t, QueryRow(conn,
			"SELECT type FROM things WHERE id = ?",
			func(stmt *sqlite.Stmt) error { typ = stmt.ColumnText(0); return nil }, id))
		return typ
	}
	inComments := func(id string) bool {
		var n int
		require.NoError(t, QueryRow(conn,
			"SELECT COUNT(*) FROM comments WHERE id = ?",
			func(stmt *sqlite.Stmt) error { n = int(stmt.ColumnInt64(0)); return nil }, id))
		return n == 1
	}
	// 018 collapsed decision/commentary → comment; the later 019 then relocated
	// every comment out of `things` into the standalone comments table. So under
	// the full production schema the dec/com rows land in comments (floating, no
	// targets) and the work row is untouched.
	assert.True(t, inComments("dec"), "decision → comment → comments table")
	assert.True(t, inComments("com"), "commentary → comment → comments table")
	assert.Equal(t, "work", typeOf("wrk"), "work untouched")
	var stale int
	require.NoError(t, QueryRow(conn,
		"SELECT COUNT(*) FROM things WHERE type = 'comment'",
		func(stmt *sqlite.Stmt) error { stale = int(stmt.ColumnInt64(0)); return nil }))
	assert.Zero(t, stale, "no comment rows remain in things")

	// Idempotent: a second application of 018 is a no-op (its filter is on the old
	// type values, none of which remain).
	b, err := migrationFiles.ReadFile("migrations/018_rename_comment.sql")
	require.NoError(t, err)
	require.NoError(t, sqlitex.ExecuteScript(conn, string(b), nil))
	assert.True(t, inComments("dec"))
	assert.True(t, inComments("com"))
	assert.Equal(t, "work", typeOf("wrk"))
}

// TestMigration019CommentsTable seeds the three real comment shapes — single
// target, plan + descendants, and a sibling pair — plus a floating comment under
// the pre-019 schema, then asserts 019 relocates each to the standalone comments
// table homed by the lowest-common-ancestor rule, carries body/provenance, drops
// the old rows + relates_to edges, and is idempotent.
func TestMigration019CommentsTable(t *testing.T) {
	migrations, opts := migrationsBefore(t, "019_")

	path := filepath.Join(t.TempDir(), "test.db")
	pool := sqlitemigration.NewPool(path, sqlitemigration.Schema{
		Migrations:       migrations,
		MigrationOptions: opts,
	}, sqlitemigration.Options{PoolSize: 1, PrepareConn: prepareConn})

	ctx := context.Background()
	conn, err := pool.Get(ctx)
	require.NoError(t, err)

	const tsMs = int64(1735689600000)
	mustExec := func(sql string, args ...any) {
		t.Helper()
		require.NoError(t, sqlitex.ExecuteTransient(conn, sql, &sqlitex.ExecOptions{Args: args}))
	}
	// work item (plan or child); status/subtype don't matter to the migration.
	work := func(id string) {
		t.Helper()
		mustExec("INSERT INTO things (id, title, body, status, type, created_at, updated_at, updated_by) VALUES (?, ?, '', 'planned', 'work', ?, ?, 'legacy')",
			id, "T-"+id, tsMs, tsMs)
	}
	// comment row + its provenance properties, exactly as the old create path stored them.
	comment := func(id, body string) {
		t.Helper()
		mustExec("INSERT INTO things (id, title, body, status, type, created_at, updated_at, updated_by) VALUES (?, '', ?, 'done', 'comment', ?, ?, 'author')",
			id, body, tsMs, tsMs)
		mustExec("INSERT INTO properties (thing_id, key, value, updated_at, updated_by) VALUES (?, 'created_by', '\"alice\"', ?, 'legacy')", id, tsMs)
		mustExec("INSERT INTO properties (thing_id, key, value, updated_at, updated_by) VALUES (?, 'session', '\"s1\"', ?, 'legacy')", id, tsMs)
		mustExec(`INSERT INTO properties (thing_id, key, value, updated_at, updated_by) VALUES (?, 'scope', '["github.com/acme/widgets"]', ?, 'legacy')`, id, tsMs)
	}
	relatesTo := func(commentID, targetID string) {
		t.Helper()
		mustExec("INSERT INTO edges (source_id, target_id, type, reason, created_at, created_by, updated_at, updated_by) VALUES (?, ?, 'relates_to', NULL, ?, 'author', ?, 'author')",
			commentID, targetID, tsMs, tsMs)
	}
	childOf := func(childID, parentID string) {
		t.Helper()
		mustExec("INSERT INTO edges (source_id, target_id, type, reason, created_at, created_by, updated_at, updated_by) VALUES (?, ?, 'child_of', NULL, ?, '', ?, 'legacy')",
			childID, parentID, tsMs, tsMs)
	}

	// Tree: plan P with three children A, B, C.
	work("P")
	work("A")
	work("B")
	work("C")
	childOf("A", "P")
	childOf("B", "P")
	childOf("C", "P")

	// (a) single target -> homes on the target.
	comment("c_single", "single body")
	relatesTo("c_single", "A")
	// (b) plan + two of its descendants -> homes on the plan (LCA, lossless).
	comment("c_plan_desc", "plan+desc body")
	relatesTo("c_plan_desc", "P")
	relatesTo("c_plan_desc", "A")
	relatesTo("c_plan_desc", "B")
	// (c) sibling pair (neither an ancestor of the other) -> homes on parent plan
	//     (the LCA, which is NOT a target).
	comment("c_siblings", "sibling body")
	relatesTo("c_siblings", "A")
	relatesTo("c_siblings", "B")
	// (d) floating (zero targets) -> thing_id NULL.
	comment("c_float", "floating body")
	// (e) disjoint targets (two roots with no common ancestor) -> fallback to the
	//     lowest target id. R1 < R2, so the comment homes on R1.
	work("R1")
	work("R2")
	comment("c_disjoint", "disjoint body")
	relatesTo("c_disjoint", "R2")
	relatesTo("c_disjoint", "R1")
	// (f) a comment with a NON-relates_to edge (child_of) on top of its relates_to.
	//     The live command never wrote this, but the cleanup must drop EVERY edge
	//     touching a former comment id — not just relates_to — or the child_of edge
	//     survives as an orphan endpoint that codec.go would sync to peers.
	comment("c_childof", "child-of body")
	relatesTo("c_childof", "A")
	childOf("c_childof", "P")

	pool.Put(conn)
	pool.Close()

	// Open with the production schema — applies 019.
	database, err := Open(path)
	require.NoError(t, err)
	defer database.Close()
	conn, err = database.Conn(ctx)
	require.NoError(t, err)
	defer database.Put(conn)

	type row struct {
		thingID                                             string
		thingNull                                           bool
		body, createdBy, session, scope, created, updatedBy string
		updated                                             string
	}
	read := func(id string) row {
		t.Helper()
		var r row
		require.NoError(t, QueryRow(conn,
			"SELECT thing_id, body, created_by, session, scope, created_at, updated_at, updated_by FROM comments WHERE id = ?",
			func(stmt *sqlite.Stmt) error {
				r.thingNull = stmt.ColumnType(0) == sqlite.TypeNull
				r.thingID = stmt.ColumnText(0)
				r.body = stmt.ColumnText(1)
				r.createdBy = stmt.ColumnText(2)
				r.session = stmt.ColumnText(3)
				r.scope = stmt.ColumnText(4)
				r.created = stmt.ColumnText(5)
				r.updated = stmt.ColumnText(6)
				r.updatedBy = stmt.ColumnText(7)
				return nil
			}, id))
		return r
	}

	a := read("c_single")
	assert.Equal(t, "A", a.thingID, "single target homes on its target")
	assert.Equal(t, "single body", a.body)
	assert.Equal(t, "alice", a.createdBy, "created_by copied from properties")
	assert.Equal(t, "s1", a.session, "session copied from properties")
	assert.JSONEq(t, `["github.com/acme/widgets"]`, a.scope)
	assert.Equal(t, "1735689600000", a.created, "created_at copied")
	// updated_at/updated_by ride along from the things row — they feed sync LWW,
	// so a wrong value would mis-resolve a post-migration merge.
	assert.Equal(t, "1735689600000", a.updated, "updated_at copied from the things row")
	assert.Equal(t, "author", a.updatedBy, "updated_by copied from the things row")

	b := read("c_plan_desc")
	assert.Equal(t, "P", b.thingID, "plan + descendants home on the plan (LCA)")

	c := read("c_siblings")
	assert.Equal(t, "P", c.thingID, "sibling pair homes on the parent plan (LCA, not a target)")

	f := read("c_float")
	assert.True(t, f.thingNull, "floating comment has NULL thing_id")
	assert.Equal(t, "floating body", f.body)

	d := read("c_disjoint")
	assert.Equal(t, "R1", d.thingID, "disjoint targets fall back to the lowest target id, never dropped")

	// No type='comment' rows and no relates_to edges from any former comment id survive.
	count := func(sql string, args ...any) int {
		var n int
		require.NoError(t, QueryRow(conn, sql, func(stmt *sqlite.Stmt) error {
			n = int(stmt.ColumnInt64(0))
			return nil
		}, args...))
		return n
	}
	assert.Zero(t, count("SELECT COUNT(*) FROM things WHERE type = 'comment'"), "no comment rows left in things")
	formerComments := "('c_single','c_plan_desc','c_siblings','c_float','c_disjoint','c_childof')"
	assert.Zero(t, count("SELECT COUNT(*) FROM edges WHERE source_id IN "+formerComments+" OR target_id IN "+formerComments),
		"every edge touching a former comment id is dropped, any type, either endpoint")
	assert.Equal(t, 6, count("SELECT COUNT(*) FROM comments"), "all six comments relocated")

	// Idempotent: re-applying the migration script is a clean no-op.
	raw, err := migrationFiles.ReadFile("migrations/019_comments_table.sql")
	require.NoError(t, err)
	require.NoError(t, sqlitex.ExecuteScript(conn, string(raw), nil))
	assert.Equal(t, 6, count("SELECT COUNT(*) FROM comments"), "re-run inserts no duplicates")
	assert.Equal(t, "A", read("c_single").thingID, "re-run leaves homes unchanged")

	// thing_id's ON DELETE CASCADE makes a dangling home unrepresentable: hard-
	// delete the home thing A and the comment homed on it (c_single) goes with it.
	require.NoError(t, Exec(conn, "DELETE FROM things WHERE id = 'A'"))
	assert.Zero(t, count("SELECT COUNT(*) FROM comments WHERE id = 'c_single'"),
		"comment cascades when its home thing is hard-deleted")
}
