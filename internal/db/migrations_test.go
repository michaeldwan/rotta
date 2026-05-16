package db

import (
	"context"
	"path/filepath"
	"testing"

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
