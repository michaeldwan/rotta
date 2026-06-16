package db

import (
	"context"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"zombiezen.com/go/sqlite"
	"zombiezen.com/go/sqlite/sqlitemigration"
	"zombiezen.com/go/sqlite/sqlitex"
)

// These guards exist because migrations run on rows that other machines then
// merge against. Each machine migrates its own DB on open, and — since
// migrate-on-pull landed (git.Engine.Pull) — also forward-migrates a pulled
// remote's older snapshot before those rows reach the merge. Both paths feed the
// LWW merge (keyed on updated_at, updated_by). If a migration produces different
// rows on different machines, or stamps existing rows as freshly edited, the
// peers silently diverge or clobber each other. The guards make both failure
// modes structural rather than a discipline someone has to remember — and
// migrate-on-pull makes them more load-bearing, not less, because a migration's
// output now crosses the wire.

// sqlLineComment matches a single SQL line comment, so a determinism scan can
// strip comments before searching for forbidden builtins (a builtin named in a
// comment is not a real reference).
var sqlLineComment = regexp.MustCompile(`--[^\n]*`)

type migrationFile struct {
	name string
	sql  string
}

func loadMigrationFiles(t *testing.T) []migrationFile {
	t.Helper()
	entries, err := migrationFiles.ReadDir("migrations")
	require.NoError(t, err)
	var names []string
	for _, e := range entries {
		if !e.IsDir() && strings.HasSuffix(e.Name(), ".sql") {
			names = append(names, e.Name())
		}
	}
	sort.Strings(names)
	out := make([]migrationFile, len(names))
	for i, n := range names {
		b, err := migrationFiles.ReadFile("migrations/" + n)
		require.NoError(t, err)
		out[i] = migrationFile{name: n, sql: string(b)}
	}
	return out
}

// nonDeterministicSQL are SQLite builtins whose result depends on wall-clock,
// environment, or randomness — so two machines running the same migration get
// different rows. The 'now' time-string covers datetime('now') / julianday('now')
// / strftime(..., 'now').
var nonDeterministicSQL = []*regexp.Regexp{
	regexp.MustCompile(`(?i)\bunixepoch\b`),
	regexp.MustCompile(`(?i)\brandom`), // random() and randomblob()
	regexp.MustCompile(`(?i)\bcurrent_timestamp\b`),
	regexp.MustCompile(`(?i)\bcurrent_date\b`),
	regexp.MustCompile(`(?i)\bcurrent_time\b`),
	regexp.MustCompile(`(?i)'now'`),
}

// TestMigrationsAreDeterministic statically forbids non-deterministic builtins
// in migration SQL. A run-twice-on-one-machine test would miss clock/env
// dependence that only diverges ACROSS machines, so this is a static scan.
func TestMigrationsAreDeterministic(t *testing.T) {
	for _, m := range loadMigrationFiles(t) {
		sql := sqlLineComment.ReplaceAllString(m.sql, "") // ignore mentions in comments
		for _, re := range nonDeterministicSQL {
			assert.NotRegexp(t, re, sql,
				"%s references a non-deterministic SQLite builtin — migrations must produce identical rows on every machine", m.name)
		}
	}
}

// TestDeltaMigrationsPreserveTimestamps proves no delta migration (002+) bumps
// an existing row's updated_at/updated_by. Such a bump makes every migrated row
// look freshly edited and clobber the peer in the merge LWW.
//
// It runs over every real delta (002 onward) and also over two synthetic deltas
// — an additive one that must pass and a bumping one that must be caught —
// proving the check still fires even if every real delta happens to be clean.
func TestDeltaMigrationsPreserveTimestamps(t *testing.T) {
	migs := loadMigrationFiles(t)

	for i := 1; i < len(migs); i++ {
		t.Run(migs[i].name, func(t *testing.T) {
			violations := timestampViolations(t, migs[:i], migs[i])
			assert.Empty(t, violations, "%s bumped LWW timestamps on existing rows: %v", migs[i].name, violations)
		})
	}

	t.Run("synthetic-additive-passes", func(t *testing.T) {
		probe := migrationFile{name: "synthetic-add", sql: "ALTER TABLE things ADD COLUMN guard_probe TEXT;"}
		assert.Empty(t, timestampViolations(t, migs, probe),
			"an additive column migration must not touch existing rows")
	})

	t.Run("synthetic-bump-is-caught", func(t *testing.T) {
		probe := migrationFile{name: "synthetic-bump", sql: "UPDATE things SET updated_at = 999000, updated_by = 'migration';"}
		assert.NotEmpty(t, timestampViolations(t, migs, probe),
			"a migration that bumps updated_at must be caught — the guard is broken")
	})
}

// TestMigration002CarriesOrphanEdge proves the edges rebuild runs with foreign
// keys disabled: a pre-existing orphan edge (its endpoint thing missing) is
// carried through, not aborted on. Without the no-foreign-keys marker the
// INSERT…SELECT would re-check the outbound FK and brick the migration.
func TestMigration002CarriesOrphanEdge(t *testing.T) {
	migs := loadMigrationFiles(t)
	require.GreaterOrEqual(t, len(migs), 2, "expected the edges delta to exist")
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "test.db")

	// Build at the init only, then insert an orphan edge with FK enforcement off.
	pool := sqlitemigration.NewPool(path, sqlitemigration.Schema{Migrations: []string{migs[0].sql}},
		sqlitemigration.Options{PoolSize: 1, PrepareConn: prepareConn})
	conn, err := pool.Get(ctx)
	require.NoError(t, err)
	require.NoError(t, sqlitex.ExecuteTransient(conn, "PRAGMA foreign_keys = OFF;", nil))
	require.NoError(t, sqlitex.ExecuteTransient(conn,
		"INSERT INTO edges (source_id, target_id, type, created_at, created_by, updated_at, updated_by) VALUES ('ghost-a','ghost-b','blocks',1000,'x',5000,'x')", nil))
	pool.Put(conn)
	require.NoError(t, pool.Close())

	// Production open applies the edges delta; it must not abort on the orphan.
	d, err := Open(path)
	require.NoError(t, err, "edges rebuild must carry an orphan edge through, not abort")
	defer d.Close()
	conn2, err := d.Conn(ctx)
	require.NoError(t, err)
	defer d.Put(conn2)

	var count int
	var createdType string
	require.NoError(t, sqlitex.ExecuteTransient(conn2,
		"SELECT count(*), typeof(created_at) FROM edges WHERE source_id = 'ghost-a'",
		&sqlitex.ExecOptions{ResultFunc: func(stmt *sqlite.Stmt) error {
			count = int(stmt.ColumnInt64(0))
			createdType = stmt.ColumnText(1)
			return nil
		}}))
	assert.Equal(t, 1, count, "orphan edge survived the rebuild")
	assert.Equal(t, "integer", createdType, "created_at is now stored as INTEGER")
}

const (
	sentinelMs = int64(111000)
	sentinelBy = "sentinel"
)

// timestampViolations seeds LWW-bearing rows with sentinel updated_at/updated_by,
// applies delta on top of prior, and returns the tables whose seeded row no
// longer carries the sentinel — i.e. the migration touched a column it must not.
func timestampViolations(t *testing.T, prior []migrationFile, delta migrationFile) []string {
	t.Helper()
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "test.db")

	priorSQL := make([]string, len(prior))
	for i, m := range prior {
		priorSQL[i] = m.sql
	}

	pool := sqlitemigration.NewPool(path, sqlitemigration.Schema{Migrations: priorSQL},
		sqlitemigration.Options{PoolSize: 1, PrepareConn: prepareConn})
	conn, err := pool.Get(ctx)
	require.NoError(t, err)

	exec := func(q string, args ...any) {
		t.Helper()
		require.NoError(t, sqlitex.ExecuteTransient(conn, q, &sqlitex.ExecOptions{Args: args}), "seed %q", q)
	}
	exec(`INSERT INTO things (id, title, body, status, type, created_at, updated_at, updated_by) VALUES ('g1','g','','observed','work',1000,?,?)`, sentinelMs, sentinelBy)
	exec(`INSERT INTO things (id, title, body, status, type, created_at, updated_at, updated_by) VALUES ('g2','g','','observed','work',1000,?,?)`, sentinelMs, sentinelBy)
	exec(`INSERT INTO properties (thing_id, key, value, updated_at, updated_by) VALUES ('g1','area','"x"',?,?)`, sentinelMs, sentinelBy)
	exec(`INSERT INTO edges (source_id, target_id, type, created_at, created_by, updated_at, updated_by) VALUES ('g1','g2','blocks',1000,'x',?,?)`, sentinelMs, sentinelBy)
	exec(`UPDATE facets SET updated_at = ?, updated_by = ? WHERE key = 'area'`, sentinelMs, sentinelBy)
	exec(`INSERT INTO comments (id, thing_id, body, scope, created_at, created_by, updated_at, updated_by) VALUES ('c1','g1','x','[]',1000,'x',?,?)`, sentinelMs, sentinelBy)

	pool.Put(conn)
	require.NoError(t, pool.Close())

	// Re-open with the delta applied.
	pool2 := sqlitemigration.NewPool(path, sqlitemigration.Schema{Migrations: append(priorSQL, delta.sql)},
		sqlitemigration.Options{PoolSize: 1, PrepareConn: prepareConn})
	defer pool2.Close()
	conn2, err := pool2.Get(ctx)
	require.NoError(t, err)
	defer pool2.Put(conn2)

	preserved := func(query string) bool {
		var ms int64
		var by string
		err := sqlitex.ExecuteTransient(conn2, query, &sqlitex.ExecOptions{
			ResultFunc: func(stmt *sqlite.Stmt) error {
				ms = stmt.ColumnInt64(0)
				by = stmt.ColumnText(1)
				return nil
			},
		})
		require.NoError(t, err)
		return ms == sentinelMs && by == sentinelBy
	}

	var violations []string
	for _, c := range []struct {
		table string
		query string
	}{
		{"things", `SELECT updated_at, updated_by FROM things WHERE id = 'g1'`},
		{"properties", `SELECT updated_at, updated_by FROM properties WHERE thing_id = 'g1' AND key = 'area'`},
		{"edges", `SELECT updated_at, updated_by FROM edges WHERE source_id = 'g1' AND target_id = 'g2' AND type = 'blocks'`},
		{"facets", `SELECT updated_at, updated_by FROM facets WHERE key = 'area'`},
		{"comments", `SELECT updated_at, updated_by FROM comments WHERE id = 'c1'`},
	} {
		if !preserved(c.query) {
			violations = append(violations, c.table)
		}
	}
	return violations
}
