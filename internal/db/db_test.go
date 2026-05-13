package db

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"zombiezen.com/go/sqlite"
	"zombiezen.com/go/sqlite/sqlitex"
)

// openTestDB opens a database in a temp directory for testing.
func openTestDB(t *testing.T) *DB {
	t.Helper()
	path := filepath.Join(t.TempDir(), "test.db")
	db, err := Open(path)
	if err != nil {
		t.Fatalf("Open(%s): %v", path, err)
	}
	t.Cleanup(func() { db.Close() })
	return db
}

func TestOpen(t *testing.T) {
	openTestDB(t)
}

func TestOpenCreatesDirectory(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "sub", "nested", "test.db")

	db, err := Open(path)
	if err != nil {
		t.Fatalf("Open(%s): %v", path, err)
	}
	defer db.Close()

	if _, err := os.Stat(path); err != nil {
		t.Fatalf("database file not created: %v", err)
	}
}

func TestOpenIdempotent(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "test.db")

	// Open, migrate, close.
	db1, err := Open(path)
	if err != nil {
		t.Fatalf("first Open: %v", err)
	}
	db1.Close()

	// Open again — migrations should not fail on re-run.
	db2, err := Open(path)
	if err != nil {
		t.Fatalf("second Open: %v", err)
	}
	defer db2.Close()
}

func TestPragmas(t *testing.T) {
	db := openTestDB(t)

	conn, err := db.Conn(context.Background())
	if err != nil {
		t.Fatalf("Conn: %v", err)
	}
	defer db.Put(conn)

	for _, p := range connPragmas {
		var got string
		err := sqlitex.ExecuteTransient(conn, p.query, &sqlitex.ExecOptions{
			ResultFunc: func(stmt *sqlite.Stmt) error {
				got = stmt.ColumnText(0)
				return nil
			},
		})
		if err != nil {
			t.Errorf("%s: %v", p.query, err)
			continue
		}
		if got != p.want {
			t.Errorf("%s = %q, want %q", p.query, got, p.want)
		}
	}
}

func TestMigrationCreatesSchema(t *testing.T) {
	db := openTestDB(t)

	conn, err := db.Conn(context.Background())
	if err != nil {
		t.Fatalf("Conn: %v", err)
	}
	defer db.Put(conn)

	// Verify all three tables exist by querying sqlite_master.
	want := map[string]bool{"things": false, "properties": false, "edges": false}

	err = sqlitex.ExecuteTransient(conn,
		"SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%';",
		&sqlitex.ExecOptions{
			ResultFunc: func(stmt *sqlite.Stmt) error {
				name := stmt.ColumnText(0)
				if _, ok := want[name]; ok {
					want[name] = true
				}
				return nil
			},
		})
	if err != nil {
		t.Fatalf("query sqlite_master: %v", err)
	}

	for table, found := range want {
		if !found {
			t.Errorf("table %q not created by migration", table)
		}
	}
}
