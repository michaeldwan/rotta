// Package db provides the SQLite database layer for things.
package db

import (
	"context"
	"embed"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"zombiezen.com/go/sqlite"
	"zombiezen.com/go/sqlite/sqlitemigration"
	"zombiezen.com/go/sqlite/sqlitex"

	"github.com/michaeldwan/things/internal/backup"
	"github.com/michaeldwan/things/internal/id"
	"github.com/michaeldwan/things/internal/storage"
)

//go:embed migrations/*.sql
var migrationFiles embed.FS

var migrationNameRE = regexp.MustCompile(`^([0-9]{3})_[A-Za-z0-9][A-Za-z0-9_.-]*\.sql$`)

// migrationFileMeta carries the explicit schema version parsed from an
// NNN_name.sql filename. The filename version, not this file's index in the
// embedded set, is what gets written to PRAGMA user_version.
type migrationFileMeta struct {
	version int
	sql     string
	opts    *sqlitemigration.MigrationOptions
}

// migrationSet is sorted by explicit filename version. Gaps are valid: after a
// baseline squash this binary may carry migrations 001, 014, 016, and the target
// schema version is still 016, not len(files).
type migrationSet struct {
	files []migrationFileMeta
}

func loadMigrationSet() (migrationSet, error) {
	return loadMigrationSetFromFS(migrationFiles)
}

func loadMigrationSetFromFS(fsys fs.FS) (migrationSet, error) {
	// Migration filenames are the schema-version contract. Invalid names and
	// duplicate NNN prefixes fail at load time so schema validation and
	// TargetSchemaVersion use the same exact-version vocabulary.
	entries, err := fs.ReadDir(fsys, "migrations")
	if err != nil {
		return migrationSet{}, fmt.Errorf("db: read migrations: %w", err)
	}

	out := make([]migrationFileMeta, 0, len(entries))
	seen := map[int]string{}
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".sql") {
			continue
		}
		version, err := parseMigrationVersion(e.Name())
		if err != nil {
			return migrationSet{}, err
		}
		if prev, ok := seen[version]; ok {
			return migrationSet{}, fmt.Errorf("db: duplicate migration version %03d in %s and %s", version, prev, e.Name())
		}
		seen[version] = e.Name()

		data, err := fs.ReadFile(fsys, "migrations/"+e.Name())
		if err != nil {
			return migrationSet{}, fmt.Errorf("db: read migration %s: %w", e.Name(), err)
		}
		sql := string(data)
		out = append(out, migrationFileMeta{
			version: version,
			sql:     sql,
			opts:    migrationOptsForSQL(sql),
		})
	}
	sort.Slice(out, func(i, j int) bool {
		return out[i].version < out[j].version
	})
	return migrationSet{files: out}, nil
}

func parseMigrationVersion(name string) (int, error) {
	matches := migrationNameRE.FindStringSubmatch(name)
	if matches == nil {
		return 0, fmt.Errorf("db: invalid migration filename %q: want NNN_name.sql", name)
	}
	version, err := strconv.Atoi(matches[1])
	if err != nil {
		return 0, fmt.Errorf("db: parse migration version %q: %w", name, err)
	}
	if version == 0 {
		return 0, fmt.Errorf("db: invalid migration filename %q: version 000 is reserved for an empty DB", name)
	}
	return version, nil
}

func (m migrationSet) targetVersion() int {
	if len(m.files) == 0 {
		return 0
	}
	return m.files[len(m.files)-1].version
}

func (m migrationSet) earliestVersion() int {
	if len(m.files) == 0 {
		return 0
	}
	return m.files[0].version
}

func (m migrationSet) supportedVersion(n int) bool {
	if n == 0 {
		return true
	}
	for _, f := range m.files {
		if f.version == n {
			return true
		}
	}
	return false
}

func (m migrationSet) validateCurrentVersion(n int) error {
	if n == 0 {
		return nil
	}
	target := m.targetVersion()
	if n > target {
		return fmt.Errorf("database schema version %d is newer than target schema version %d", n, target)
	}
	earliest := m.earliestVersion()
	if earliest > 0 && n < earliest {
		return fmt.Errorf("database schema version %d is older than earliest supported schema version %d", n, earliest)
	}
	if !m.supportedVersion(n) {
		return fmt.Errorf("database schema version %d is not supported by embedded migrations", n)
	}
	return nil
}

func (m migrationSet) nextAfter(version int) (migrationFileMeta, bool) {
	for _, f := range m.files {
		if f.version > version {
			return f, true
		}
	}
	return migrationFileMeta{}, false
}

// fkOffMarker on a migration's first line disables foreign keys for that
// migration. A table-rebuild (CREATE new / DROP old / RENAME) or a primary-key
// remap must run with FKs off, or the INSERT…SELECT / id rewrite re-checks every
// row's outbound FK and a pre-existing or in-flight reference aborts the whole
// migration. Such a migration is a transform, not an integrity sweep: it carries
// rows through as-is and re-establishes integrity at commit.
const fkOffMarker = "-- migrate:no-foreign-keys"

// migrationOptsForSQL maps one migration's SQL to its per-migration options:
// DisableForeignKeys when it declares the fkOffMarker, else nil. Shared by
// loadMigrationSet and the migration tests so the marker rule lives in one
// place.
func migrationOptsForSQL(sql string) *sqlitemigration.MigrationOptions {
	if strings.HasPrefix(sql, fkOffMarker) {
		return &sqlitemigration.MigrationOptions{DisableForeignKeys: true}
	}
	return nil
}

// TargetSchemaVersion is the highest embedded migration filename version this
// binary migrates to.
func TargetSchemaVersion() int {
	set, err := loadMigrationSet()
	if err != nil {
		panic("db: failed to load embedded migrations: " + err.Error())
	}
	return set.targetVersion()
}

// DatabaseSchemaVersion returns the DB's PRAGMA user_version. For migrated DBs,
// this is the explicit migration filename version last applied.
func DatabaseSchemaVersion(conn *sqlite.Conn) (int, error) {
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

// prepareConn prepares each pooled connection the first time it is taken (the
// pool opens its connections eagerly but prepares them lazily): the base setup
// every connection needs, plus the derived views.
func prepareConn(conn *sqlite.Conn) error {
	if err := prepareBaseConn(conn); err != nil {
		return err
	}
	return createDerivedViews(conn)
}

// prepareBaseConn is the setup both the pool and the migration connection need:
// the connection pragmas and the scalar functions migrations 011 and 025 call.
func prepareBaseConn(conn *sqlite.Conn) error {
	for _, p := range connPragmas {
		if err := sqlitex.ExecuteTransient(conn, p.set, nil); err != nil {
			return fmt.Errorf("db: %s: %w", p.set, err)
		}
	}
	if err := registerRemapFuncs(conn); err != nil {
		return err
	}
	if err := registerContentDigest(conn); err != nil {
		return err
	}
	return nil
}

// registerContentDigest installs things_content_digest(outcome, verification),
// the scalar migration 025 uses to backfill goals.content_digest and
// stamps.bound_digest. It calls ContentDigest, so the migration and the Go
// author path compute byte-identical digests. Deterministic: the result depends
// only on the two text arguments.
func registerContentDigest(conn *sqlite.Conn) error {
	if err := conn.CreateFunction("things_content_digest", &sqlite.FunctionImpl{
		NArgs:         2,
		Deterministic: true,
		Scalar: func(_ sqlite.Context, args []sqlite.Value) (sqlite.Value, error) {
			return sqlite.BlobValue(ContentDigest(args[0].Text(), args[1].Text())), nil
		},
	}); err != nil {
		return fmt.Errorf("db: register things_content_digest: %w", err)
	}
	return nil
}

// ulidToken matches a syntactically valid ULID grammar token: 26 Crockford-ish
// base32 characters (0-9 and A-Z minus I, L, O, U), case-insensitive, on a word
// boundary. The prose remap also resolves 6..25-char prefixes of these, so the
// {6,26} bound lets a truncated reference match; a full ULID is exactly 26.
var ulidToken = regexp.MustCompile(`(?i)\b[0-9A-HJKMNP-TV-Z]{6,26}\b`)

// registerRemapFuncs installs things_remap_id and things_remap_prose, the two
// scalar functions migration 011 (id-format cutover) calls. Both back onto
// id.Remap. They exist for that one migration and are harmless afterward —
// nothing else calls them.
func registerRemapFuncs(conn *sqlite.Conn) error {
	// things_remap_id remaps a whole id column value. The same input always
	// produces the same id.
	if err := conn.CreateFunction("things_remap_id", &sqlite.FunctionImpl{
		NArgs:         1,
		Deterministic: true,
		Scalar: func(_ sqlite.Context, args []sqlite.Value) (sqlite.Value, error) {
			return sqlite.TextValue(id.Remap(args[0].Text())), nil
		},
	}); err != nil {
		return fmt.Errorf("db: register things_remap_id: %w", err)
	}

	// things_remap_prose rewrites embedded id references in free text. It is NOT
	// Deterministic: prefix salvage reads the _remap_old_ids snapshot via
	// ctx.Conn(), so its output depends on table state, not just the argument.
	if err := conn.CreateFunction("things_remap_prose", &sqlite.FunctionImpl{
		NArgs: 1,
		Scalar: func(ctx sqlite.Context, args []sqlite.Value) (sqlite.Value, error) {
			// A NULL column (e.g. an unset outcome) passes through as NULL, not "".
			if args[0].Type() == sqlite.TypeNull {
				return args[0], nil
			}
			return remapProse(ctx.Conn(), args[0].Text())
		},
	}); err != nil {
		return fmt.Errorf("db: register things_remap_prose: %w", err)
	}
	return nil
}

// remapProse rewrites every embedded id reference in text. For each ULID-grammar
// token: a full 26-char ULID becomes its Remap; a 6..25-char token that uniquely
// prefixes exactly one id in the _remap_old_ids snapshot becomes that id's Remap
// (a full new id); an ambiguous (≥2 matches) or no-match token is left unchanged.
// Lookups are cached within the call so the same token is resolved once.
func remapProse(conn *sqlite.Conn, text string) (sqlite.Value, error) {
	cache := map[string]string{} // token → replacement (replacement == token means "leave as-is")
	var outErr error
	out := ulidToken.ReplaceAllStringFunc(text, func(tok string) string {
		if outErr != nil {
			return tok
		}
		if repl, ok := cache[tok]; ok {
			return repl
		}
		repl, err := resolveToken(conn, tok)
		if err != nil {
			outErr = err
			return tok
		}
		cache[tok] = repl
		return repl
	})
	if outErr != nil {
		return sqlite.Value{}, outErr
	}
	return sqlite.TextValue(out), nil
}

// resolveToken maps one ULID-grammar token to its replacement, or back to itself
// when it neither is a full ULID nor uniquely prefixes one old id.
func resolveToken(conn *sqlite.Conn, tok string) (string, error) {
	// Canonicalize to lowercase before matching: stored ids are lowercase, and
	// id.Remap is case-sensitive, so an uppercase-rendered ULID reference (oklog's
	// String() is uppercase) must fold to the stored form first — otherwise the
	// full-token branch would Remap a different byte string and mint a dangling id.
	tok = strings.ToLower(tok)
	if len(tok) == 26 {
		return id.Remap(tok), nil
	}
	// A 6..25-char token: resolve it against the old-id snapshot. Replace only
	// when it prefixes exactly one id; count==1 means a unique prefix, and min(id)
	// then picks out that one matching id in the same pass. likeEscaper neutralizes
	// LIKE wildcards so the token matches as a literal prefix (the same prefix-match
	// machinery as GetThingByPrefix).
	var match string
	var count int
	err := QueryRow(conn,
		`SELECT count(*), min(id) FROM _remap_old_ids WHERE id LIKE ? || '%' ESCAPE '\'`,
		func(stmt *sqlite.Stmt) error {
			count = int(stmt.ColumnInt64(0))
			match = stmt.ColumnText(1)
			return nil
		}, likeEscaper.Replace(tok))
	if err != nil {
		return "", err
	}
	if count == 1 {
		return id.Remap(match), nil
	}
	return tok, nil
}

// DB is the database handle for things.
type DB struct {
	pool *sqlitex.Pool

	// path is the on-disk database path this DB was opened at, retained so callers
	// (e.g. `things web`'s per-DB lockfile) can derive sibling paths next to it.
	path string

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

type openOptions struct {
	periodicBackup bool
	now            func() time.Time
}

// OpenOption changes DB open behavior.
type OpenOption func(*openOptions)

// WithPeriodicBackup controls whether Open runs the periodic backup policy.
// When enabled, a due backup or prune failure makes Open fail.
func WithPeriodicBackup(enabled bool) OpenOption {
	return func(opts *openOptions) {
		opts.periodicBackup = enabled
	}
}

func withOpenNow(now func() time.Time) OpenOption {
	return func(opts *openOptions) {
		opts.now = now
	}
}

func collectOpenOptions(options []OpenOption) openOptions {
	opts := openOptions{now: time.Now}
	for _, option := range options {
		option(&opts)
	}
	return opts
}

// Open creates or opens the SQLite database at path. It creates parent
// directories as needed, runs migrations to the current schema version, and
// sets connection pragmas.
func Open(path string, options ...OpenOption) (*DB, error) {
	store := storage.FromDBPath(path)
	return OpenStorage(store, options...)
}

// OpenStorage opens the database in the resolved storage layout.
func OpenStorage(store storage.Resolved, options ...OpenOption) (*DB, error) {
	set, err := loadMigrationSet()
	if err != nil {
		return nil, err
	}
	return openWithMigrationSet(store.DBPath(), store.BackupsDir(), set, options...)
}

func openWithMigrationSet(path string, backupsDir string, set migrationSet, options ...OpenOption) (*DB, error) {
	opts := collectOpenOptions(options)
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, fmt.Errorf("db: create directory %s: %w", dir, err)
	}

	_, statErr := os.Stat(path)
	fileExisted := true
	if statErr != nil {
		if errors.Is(statErr, os.ErrNotExist) {
			fileExisted = false
		} else {
			return nil, fmt.Errorf("db: stat %s: %w", path, statErr)
		}
	}

	// Migrate on a dedicated connection, opened and closed before the pool
	// exists. Pool connections carry the derived temp views, and a migration
	// that renames or rebuilds a table re-parses every schema object, temp views
	// included — so the migrating connection must not have them.
	if err := migrateStore(path, backupsDir, set, opts, fileExisted); err != nil {
		return nil, err
	}

	pool, err := sqlitex.NewPool(path, sqlitex.PoolOptions{
		PoolSize:    10,
		PrepareConn: prepareConn,
	})
	if err != nil {
		return nil, fmt.Errorf("db: open pool %s: %w", path, err)
	}

	return &DB{pool: pool, path: path}, nil
}

// migrateStore brings the database at path to the migration set's target
// version, taking the pre-migration backup and the periodic backup around it.
func migrateStore(path string, backupsDir string, set migrationSet, opts openOptions, fileExisted bool) error {
	conn, err := sqlite.OpenConn(path)
	if err != nil {
		return fmt.Errorf("db: open %s: %w", path, err)
	}
	defer conn.Close()

	if err := prepareBaseConn(conn); err != nil {
		return err
	}

	v, err := DatabaseSchemaVersion(conn)
	if err != nil {
		return fmt.Errorf("db: read schema version %s: %w", path, err)
	}

	if err := set.validateCurrentVersion(v); err != nil {
		return fmt.Errorf("db: migrate %s: %w", path, err)
	}

	// Back up an existing, out-of-date DB before any migration transaction
	// begins. Fresh DBs and already-current DBs skip this so normal startup
	// does no backup I/O. Compare against the supplied migration set so tests can
	// exercise migration boundaries with a reduced set.
	if fileExisted && v < set.targetVersion() {
		if _, err := backup.Create(conn, backupsDir, backup.Premigrate, opts.now()); err != nil {
			return fmt.Errorf("db: backup %s: %w", path, err)
		}
	}

	if err := migrateExplicit(context.Background(), conn, set); err != nil {
		return fmt.Errorf("db: migrate %s: %w", path, err)
	}

	if opts.periodicBackup {
		if _, _, err := backup.RunPeriodic(conn, backupsDir, opts.now(), !fileExisted); err != nil {
			return fmt.Errorf("db: periodic backup %s: %w", path, err)
		}
	}
	return nil
}

// migrateExplicit applies pending migrations by explicit filename version and
// stamps PRAGMA user_version to that version after each file lands. This keeps
// DatabaseSchemaVersion stable across gaps and baseline squashes.
func migrateExplicit(ctx context.Context, conn *sqlite.Conn, set migrationSet) error {
	defer conn.SetInterrupt(conn.SetInterrupt(ctx.Done()))

	current, err := ensureApplicationID(conn)
	if err != nil {
		return fmt.Errorf("migrate database: %w", err)
	}

	foreignKeysEnabled, err := readForeignKeysEnabled(conn)
	if err != nil {
		return fmt.Errorf("migrate database: %w", err)
	}

	for {
		if err := set.validateCurrentVersion(current); err != nil {
			return fmt.Errorf("migrate database: %w", err)
		}
		migration, ok := set.nextAfter(current)
		if !ok {
			return nil
		}

		disableFKs := foreignKeysEnabled && migration.opts != nil && migration.opts.DisableForeignKeys
		if disableFKs {
			if err := setForeignKeys(conn, false); err != nil {
				return fmt.Errorf("migrate database: disable foreign keys: %w", err)
			}
		}

		if err := sqlitex.ExecuteTransient(conn, "BEGIN IMMEDIATE;", nil); err != nil {
			if disableFKs {
				_ = setForeignKeys(conn, true)
			}
			return fmt.Errorf("migrate database: apply migration %03d: %w", migration.version, err)
		}
		actual, err := DatabaseSchemaVersion(conn)
		if err != nil {
			rollback(conn)
			if disableFKs {
				_ = setForeignKeys(conn, true)
			}
			return fmt.Errorf("migrate database: %w", err)
		}
		if actual != current {
			rollback(conn)
			if disableFKs {
				if err := setForeignKeys(conn, true); err != nil {
					return fmt.Errorf("migrate database: reenable foreign keys: %w", err)
				}
			}
			current = actual
			continue
		}

		if err := sqlitex.ExecScript(conn, fmt.Sprintf("%s;\nPRAGMA user_version = %d;\n", migration.sql, migration.version)); err != nil {
			rollback(conn)
			if disableFKs {
				_ = setForeignKeys(conn, true)
			}
			return fmt.Errorf("migrate database: apply migration %03d: %w", migration.version, err)
		}
		if err := sqlitex.ExecuteTransient(conn, "COMMIT;", nil); err != nil {
			rollback(conn)
			if disableFKs {
				_ = setForeignKeys(conn, true)
			}
			return fmt.Errorf("migrate database: apply migration %03d: %w", migration.version, err)
		}
		if disableFKs {
			if err := setForeignKeys(conn, true); err != nil {
				return fmt.Errorf("migrate database: reenable foreign keys: %w", err)
			}
		}
		current = migration.version
	}
}

func ensureApplicationID(conn *sqlite.Conn) (schemaVersion int, err error) {
	end, err := sqlitex.ImmediateTransaction(conn)
	if err != nil {
		return 0, err
	}
	defer end(&err)

	var dbAppID int32
	if err := sqlitex.ExecuteTransient(conn, "PRAGMA application_id;", &sqlitex.ExecOptions{
		ResultFunc: func(stmt *sqlite.Stmt) error {
			dbAppID = stmt.ColumnInt32(0)
			return nil
		},
	}); err != nil {
		return 0, err
	}
	if dbAppID != 0 {
		return 0, fmt.Errorf("database application_id = %#x (expected 0x0)", dbAppID)
	}
	schemaVersion, err = DatabaseSchemaVersion(conn)
	if err != nil {
		return 0, err
	}
	if err := sqlitex.ExecuteTransient(conn, "PRAGMA application_id = 0;", nil); err != nil {
		return 0, err
	}
	return schemaVersion, nil
}

func readForeignKeysEnabled(conn *sqlite.Conn) (bool, error) {
	var enabled bool
	err := sqlitex.ExecuteTransient(conn, "PRAGMA foreign_keys;", &sqlitex.ExecOptions{
		ResultFunc: func(stmt *sqlite.Stmt) error {
			enabled = stmt.ColumnBool(0)
			return nil
		},
	})
	if err != nil {
		return false, err
	}
	return enabled, nil
}

func setForeignKeys(conn *sqlite.Conn, enabled bool) error {
	value := "off"
	if enabled {
		value = "on"
	}
	return sqlitex.ExecuteTransient(conn, "PRAGMA foreign_keys = "+value+";", nil)
}

func rollback(conn *sqlite.Conn) {
	if conn.AutocommitEnabled() {
		return
	}
	_ = sqlitex.ExecuteTransient(conn, "ROLLBACK;", nil)
}

// Path returns the on-disk database path the DB was opened at.
func (db *DB) Path() string { return db.path }

// Conn gets a connection from the pool. Caller must return it with Put.
func (db *DB) Conn(ctx context.Context) (*sqlite.Conn, error) {
	conn, err := db.pool.Take(ctx)
	if err != nil {
		return nil, fmt.Errorf("db: get connection: %w", err)
	}
	return conn, nil
}

func (db *DB) Put(conn *sqlite.Conn) {
	db.pool.Put(conn)
}

// DataVersion returns SQLite's PRAGMA data_version, read on a connection pinned
// for this purpose. The value advances whenever another connection commits, so
// it detects changes regardless of which table or row timestamp changed. The
// read-only TUI polls this to decide when to reload.
//
// The pinned connection is required, not an optimization: data_version is a
// per-connection counter, so two reads are only comparable when taken on the
// same connection.
func (db *DB) DataVersion(ctx context.Context) (int64, error) {
	db.wmMu.Lock()
	defer db.wmMu.Unlock()
	// Guard against a poll goroutine that outlived the program: Bubble Tea does
	// not join in-flight tea.Cmd goroutines, so a refresh() can reach here after
	// Close has begun. Without this, the lazy pool.Take below could check out a
	// connection during pool.Close() and hang its drain loop. The caller routes
	// this error to a harmless post-quit errMsg.
	if db.wmClosed {
		return 0, errors.New("db: closed")
	}
	if db.wmConn == nil {
		conn, err := db.pool.Take(ctx)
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
