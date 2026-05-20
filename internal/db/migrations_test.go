package db

import (
	"context"
	"path/filepath"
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

// TestMigration004TypeColumn opens a DB at schema 003, inserts rows with
// properties.type='"plan"' (the pre-T2 shape), then applies 004 and asserts:
//   - row counts preserved
//   - existing rows default to type='task'
//   - ListReady still excludes the legacy plan row via the transitional filter
//   - WalkPlanAncestors still finds the legacy plan via the transitional filter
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

	// Transitional filter: WalkPlanAncestors still finds the legacy plan.
	ancestors, err := WalkPlanAncestors(conn, "legacy-task")
	require.NoError(t, err)
	require.Len(t, ancestors, 1, "transitional dual-filter should find the legacy plan")
	assert.Equal(t, "legacy-plan", ancestors[0].ID)

	// Transitional filter: ListReady excludes the legacy plan.
	ready, err := ListReady(conn, "")
	require.NoError(t, err)
	for _, r := range ready {
		assert.NotEqual(t, "legacy-plan", r.ID, "transitional dual-filter should exclude the legacy plan from ready")
	}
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

	// Apply all remaining migrations including 008.
	db, err := Open(path)
	require.NoError(t, err)
	defer db.Close()
	conn, err = db.Conn(ctx)
	require.NoError(t, err)
	defer db.Put(conn)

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
	require.Len(t, facets, 4)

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
	assert.False(t, byKey["type"].MultiValue)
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
	assert.JSONEq(t, `["git@github.com:michaeldwan/agent-tasks.git"]`, read1("thing-string"))
	assert.JSONEq(t, `["already","array"]`, read1("thing-array"))
	// Tombstoned rows are left alone — they're not live data.
	assert.JSONEq(t, `"tombstoned"`, read1("thing-tombstoned"))
}
