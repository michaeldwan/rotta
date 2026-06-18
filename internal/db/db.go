// Package db provides the SQLite database layer for things.
package db

import (
	"context"
	"embed"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"

	"zombiezen.com/go/sqlite"
	"zombiezen.com/go/sqlite/sqlitemigration"
	"zombiezen.com/go/sqlite/sqlitex"
)

//go:embed migrations/*.sql
var migrationFiles embed.FS

// loadMigrations reads the embedded SQL files in order, returning the migration
// bodies and their per-migration options (the foreign-key toggle).
func loadMigrations() ([]string, []*sqlitemigration.MigrationOptions) {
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
	return migrations, migrationOpts
}

// schema returns the sqlitemigration.Schema built from embedded SQL files.
func schema() sqlitemigration.Schema {
	migrations, opts := loadMigrations()
	return sqlitemigration.Schema{Migrations: migrations, MigrationOptions: opts}
}

// MigrationCount is the number of embedded migrations, which equals the
// PRAGMA user_version a fully-migrated DB reports. The sync layer compares a
// remote's wire version against this to decide the pull direction (forward-
// migrate an older remote, refuse a newer one).
func MigrationCount() int {
	migrations, _ := loadMigrations()
	return len(migrations)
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

	// wmMu guards wmConn and wmClosed, the state for change-detection polling.
	// PRAGMA data_version is a per-connection counter: it only advances, and is
	// only comparable, across reads taken on the same connection. So the watermark
	// probe must reuse one connection rather than borrow a fresh pool connection
	// each poll. wmConn is acquired lazily on the first DataVersion call and held
	// out of the pool until Close.
	wmMu     sync.Mutex
	wmConn   *sqlite.Conn
	wmClosed bool
}

// Open creates or opens the SQLite database at path. It creates parent
// directories as needed, runs migrations to the current schema version, and
// sets connection pragmas.
func Open(path string) (*DB, error) {
	return openWithSchema(path, schema())
}

// OpenAtVersion opens the DB applying only the first n migrations, leaving
// PRAGMA user_version at n. migrate-on-pull uses it to build a snapshot whose
// schema matches an older remote's wire version before importing that remote's
// NDJSON; the caller then reopens with Open to forward-migrate the snapshot to
// the current version. n is clamped to [0, MigrationCount()].
func OpenAtVersion(path string, n int) (*DB, error) {
	migrations, opts := loadMigrations()
	if n > len(migrations) {
		n = len(migrations)
	}
	if n < 0 {
		n = 0
	}
	return openWithSchema(path, sqlitemigration.Schema{
		Migrations:       migrations[:n],
		MigrationOptions: opts[:n],
	})
}

func openWithSchema(path string, s sqlitemigration.Schema) (*DB, error) {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, fmt.Errorf("db: create directory %s: %w", dir, err)
	}

	pool := sqlitemigration.NewPool(path, s, sqlitemigration.Options{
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

// DataVersion returns SQLite's PRAGMA data_version, read on a connection pinned
// for this purpose. The value advances whenever *another* connection commits to
// the database — including a sync merge that imports rows carrying older
// updated_at timestamps — so it detects every local dataset change regardless of
// which table changed or what row timestamps it carries, which a MAX(updated_at)
// watermark cannot. The read-only TUI polls this to decide when to reload.
//
// The pinned connection is required, not an optimization: data_version is a
// per-connection counter, so two reads are only comparable when taken on the
// same connection.
func (db *DB) DataVersion(ctx context.Context) (int64, error) {
	db.wmMu.Lock()
	defer db.wmMu.Unlock()
	// Guard against a poll goroutine that outlived the program: Bubble Tea does
	// not join in-flight tea.Cmd goroutines, so a refresh() can reach here after
	// Close has begun. Without this, the lazy pool.Get below could check out a
	// connection during pool.Close() and hang its drain loop. The caller routes
	// this error to a harmless post-quit errMsg.
	if db.wmClosed {
		return 0, errors.New("db: closed")
	}
	if db.wmConn == nil {
		conn, err := db.pool.Get(ctx)
		if err != nil {
			return 0, fmt.Errorf("db: data_version connection: %w", err)
		}
		db.wmConn = conn
	}
	var v int64
	if err := QueryRow(db.wmConn, "PRAGMA data_version", func(stmt *sqlite.Stmt) error {
		v = stmt.ColumnInt64(0)
		return nil
	}); err != nil {
		return 0, fmt.Errorf("db: data_version: %w", err)
	}
	return v, nil
}

// Close returns the pinned data_version connection to the pool, then closes the
// pool. wmClosed is set under the lock first so any concurrent DataVersion (a
// poll goroutine that outlived the program) errors out instead of checking out a
// connection mid-close. Call once; the DB must not be used afterward.
func (db *DB) Close() error {
	db.wmMu.Lock()
	db.wmClosed = true
	if db.wmConn != nil {
		db.pool.Put(db.wmConn)
		db.wmConn = nil
	}
	db.wmMu.Unlock()
	return db.pool.Close()
}
