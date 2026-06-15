package db

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"zombiezen.com/go/sqlite"
	"zombiezen.com/go/sqlite/sqlitex"
)

// openTestDB opens a database in a temp directory for testing.
func openTestDB(t *testing.T) *DB {
	t.Helper()
	path := filepath.Join(t.TempDir(), "test.db")
	db, err := Open(path)
	require.NoError(t, err, "Open(%s)", path)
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
	require.NoError(t, err, "Open(%s)", path)
	defer db.Close()

	_, err = os.Stat(path)
	require.NoError(t, err, "database file not created")
}

func TestOpenIdempotent(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "test.db")

	// Open, migrate, close.
	db1, err := Open(path)
	require.NoError(t, err, "first Open")
	db1.Close()

	// Open again — migrations should not fail on re-run.
	db2, err := Open(path)
	require.NoError(t, err, "second Open")
	defer db2.Close()
}

func TestPragmas(t *testing.T) {
	db := openTestDB(t)

	conn, err := db.Conn(context.Background())
	require.NoError(t, err, "Conn")
	defer db.Put(conn)

	for _, p := range connPragmas {
		var got string
		err := sqlitex.ExecuteTransient(conn, p.query, &sqlitex.ExecOptions{
			ResultFunc: func(stmt *sqlite.Stmt) error {
				got = stmt.ColumnText(0)
				return nil
			},
		})
		if !assert.NoError(t, err, p.query) {
			continue
		}
		assert.Equal(t, p.want, got, p.query)
	}
}

func TestMigrationCreatesSchema(t *testing.T) {
	db := openTestDB(t)

	conn, err := db.Conn(context.Background())
	require.NoError(t, err, "Conn")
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
	require.NoError(t, err, "query sqlite_master")

	for table, found := range want {
		assert.True(t, found, "table %q not created by migration", table)
	}
}
