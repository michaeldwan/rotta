// Package db provides the SQLite database layer for things.
package db

import (
	"context"
	"embed"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"zombiezen.com/go/sqlite"
	"zombiezen.com/go/sqlite/sqlitemigration"
	"zombiezen.com/go/sqlite/sqlitex"
)

//go:embed migrations/*.sql
var migrationFiles embed.FS

// schema returns the sqlitemigration.Schema built from embedded SQL files.
func schema() sqlitemigration.Schema {
	entries, err := migrationFiles.ReadDir("migrations")
	if err != nil {
		panic("db: failed to read embedded migrations: " + err.Error())
	}

	var names []string
	for _, e := range entries {
		if !e.IsDir() && strings.HasSuffix(e.Name(), ".sql") {
			names = append(names, e.Name())
		}
	}
	sort.Strings(names)

	migrations := make([]string, len(names))
	// A table-rebuild migration (CREATE new / DROP old / RENAME) must run with
	// foreign keys disabled, or the INSERT…SELECT re-checks every row's outbound
	// FKs and a pre-existing orphan row aborts the whole migration. Such a
	// migration declares itself with the marker comment on its first line; the
	// migration is a type change, not an integrity sweep, so it carries rows
	// through as-is.
	const fkOffMarker = "-- migrate:no-foreign-keys"
	migrationOpts := make([]*sqlitemigration.MigrationOptions, len(names))
	for i, name := range names {
		data, err := migrationFiles.ReadFile("migrations/" + name)
		if err != nil {
			panic("db: failed to read migration " + name + ": " + err.Error())
		}
		migrations[i] = string(data)
		if strings.HasPrefix(string(data), fkOffMarker) {
			migrationOpts[i] = &sqlitemigration.MigrationOptions{DisableForeignKeys: true}
		}
	}

	return sqlitemigration.Schema{
		Migrations:       migrations,
		MigrationOptions: migrationOpts,
	}
}

// SchemaVersion returns the DB's PRAGMA user_version. The migration runner sets
// it to the number of applied migrations, so it is the single version the sync
// wire is stamped with and gated on (one number, not a separate wire constant).
func SchemaVersion(conn *sqlite.Conn) (int, error) {
	var v int
	err := sqlitex.ExecuteTransient(conn, "PRAGMA user_version;", &sqlitex.ExecOptions{
		ResultFunc: func(stmt *sqlite.Stmt) error {
			v = int(stmt.ColumnInt64(0))
			return nil
		},
	})
	if err != nil {
		return 0, fmt.Errorf("db: read user_version: %w", err)
	}
	return v, nil
}

// pragma defines a connection pragma to set and how to verify it.
type pragma struct {
	set   string // statement to execute, e.g. "PRAGMA journal_mode = WAL;"
	query string // statement to read back, e.g. "PRAGMA journal_mode;"
	want  string // expected value when read back
}

// connPragmas are applied to every connection in the pool.
var connPragmas = []pragma{
	{"PRAGMA journal_mode = WAL;", "PRAGMA journal_mode;", "wal"},
	{"PRAGMA foreign_keys = ON;", "PRAGMA foreign_keys;", "1"},
	{"PRAGMA busy_timeout = 5000;", "PRAGMA busy_timeout;", "5000"},
	{"PRAGMA synchronous = NORMAL;", "PRAGMA synchronous;", "1"}, // safe with WAL, faster than FULL
}

// prepareConn sets pragmas on each connection as it enters the pool.
func prepareConn(conn *sqlite.Conn) error {
	for _, p := range connPragmas {
		if err := sqlitex.ExecuteTransient(conn, p.set, nil); err != nil {
			return fmt.Errorf("db: %s: %w", p.set, err)
		}
	}
	return nil
}

// DB is the database handle for things.
type DB struct {
	pool *sqlitemigration.Pool
}

// Open creates or opens the SQLite database at path. It creates parent
// directories as needed, runs migrations, and sets connection pragmas.
func Open(path string) (*DB, error) {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, fmt.Errorf("db: create directory %s: %w", dir, err)
	}

	pool := sqlitemigration.NewPool(path, schema(), sqlitemigration.Options{
		PoolSize:    10,
		PrepareConn: prepareConn,
	})

	// Block until migrations complete and verify the pool is usable.
	conn, err := pool.Get(context.Background())
	if err != nil {
		pool.Close()
		return nil, fmt.Errorf("db: open %s: %w", path, err)
	}
	pool.Put(conn)

	return &DB{pool: pool}, nil
}

// Conn gets a connection from the pool. Caller must return it with Put.
func (db *DB) Conn(ctx context.Context) (*sqlite.Conn, error) {
	conn, err := db.pool.Get(ctx)
	if err != nil {
		return nil, fmt.Errorf("db: get connection: %w", err)
	}
	return conn, nil
}

func (db *DB) Put(conn *sqlite.Conn) {
	db.pool.Put(conn)
}

func (db *DB) Close() error {
	return db.pool.Close()
}
