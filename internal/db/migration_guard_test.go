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

	"github.com/michaeldwan/things/internal/id"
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

	// The orphan is the only edge; query without an id predicate because Open
	// also runs migration 011, which remaps source_id/target_id off 'ghost-a'.
	var count int
	var createdType string
	require.NoError(t, sqlitex.ExecuteTransient(conn2,
		"SELECT count(*), typeof(created_at) FROM edges WHERE type = 'blocks'",
		&sqlitex.ExecOptions{ResultFunc: func(stmt *sqlite.Stmt) error {
			count = int(stmt.ColumnInt64(0))
			createdType = stmt.ColumnText(1)
			return nil
		}}))
	assert.Equal(t, 1, count, "orphan edge survived the rebuild")
	assert.Equal(t, "integer", createdType, "created_at is now stored as INTEGER")
}

// TestMigration007BackfillsPriority proves the priority backfill maps the
// live property distribution onto the new column: high/critical → 1, low → -1,
// medium/absent → 0 (the column DEFAULT). It builds the DB at every migration
// before 007, seeds priority properties, then applies 007 and reads the column.
func TestMigration007BackfillsPriority(t *testing.T) {
	migs := loadMigrationFiles(t)
	var idx int
	for i, m := range migs {
		if strings.HasPrefix(m.name, "007_") {
			idx = i
		}
	}
	require.Positive(t, idx, "expected the priority delta 007 to exist")
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "test.db")

	priorSQL := make([]string, idx)
	for i := range idx {
		priorSQL[i] = migs[i].sql
	}
	pool := sqlitemigration.NewPool(path, sqlitemigration.Schema{Migrations: priorSQL},
		sqlitemigration.Options{PoolSize: 1, PrepareConn: prepareConn})
	conn, err := pool.Get(ctx)
	require.NoError(t, err)
	exec := func(q string, args ...any) {
		t.Helper()
		require.NoError(t, sqlitex.ExecuteTransient(conn, q, &sqlitex.ExecOptions{Args: args}), "seed %q", q)
	}
	rows := map[string]string{
		"crit": `"critical"`, "high": `"high"`, "low": `"low"`,
		"med": `"medium"`, "none": "", // none = no priority property at all
	}
	for seedID := range rows {
		exec(`INSERT INTO things (id, title, body, status, type, created_at, updated_at, updated_by) VALUES (?, 't', '', 'observed', 'work', 1000, 1000, 'x')`, seedID)
	}
	for seedID, val := range rows {
		if val == "" {
			continue
		}
		exec(`INSERT INTO properties (thing_id, key, value, updated_at, updated_by) VALUES (?, 'priority', ?, 1000, 'x')`, seedID, val)
	}
	pool.Put(conn)
	require.NoError(t, pool.Close())

	d, err := Open(path)
	require.NoError(t, err, "priority backfill migration must apply cleanly")
	defer d.Close()
	conn2, err := d.Conn(ctx)
	require.NoError(t, err)
	defer d.Put(conn2)

	// Open also runs migration 011, which remaps every thing id, so look each row
	// up by its remapped id (id.Remap), not the original seed string.
	want := map[string]int64{"crit": 1, "high": 1, "low": -1, "med": 0, "none": 0}
	for seedID, exp := range want {
		var got int64
		require.NoError(t, sqlitex.ExecuteTransient(conn2,
			"SELECT priority FROM things WHERE id = ?",
			&sqlitex.ExecOptions{Args: []any{id.Remap(seedID)}, ResultFunc: func(stmt *sqlite.Stmt) error {
				got = stmt.ColumnInt64(0)
				return nil
			}}))
		assert.Equal(t, exp, got, "priority backfill for %q", seedID)
	}
}

// TestMigration008DropsPriorityProperty proves the contract step clears the
// property bag of priority: it builds the DB at every migration before 008,
// seeds priority property rows and confirms the seeded priority facet is live,
// applies 008, then asserts no priority property rows remain and the facet is
// tombstoned (the column is now priority's only home).
func TestMigration008DropsPriorityProperty(t *testing.T) {
	migs := loadMigrationFiles(t)
	var idx int
	for i, m := range migs {
		if strings.HasPrefix(m.name, "008_") {
			idx = i
		}
	}
	require.Positive(t, idx, "expected the priority-property drop delta 008 to exist")
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "test.db")

	priorSQL := make([]string, idx)
	for i := range idx {
		priorSQL[i] = migs[i].sql
	}
	pool := sqlitemigration.NewPool(path, sqlitemigration.Schema{Migrations: priorSQL},
		sqlitemigration.Options{PoolSize: 1, PrepareConn: prepareConn})
	conn, err := pool.Get(ctx)
	require.NoError(t, err)
	exec := func(q string, args ...any) {
		t.Helper()
		require.NoError(t, sqlitex.ExecuteTransient(conn, q, &sqlitex.ExecOptions{Args: args}), "seed %q", q)
	}
	exec(`INSERT INTO things (id, title, body, status, type, created_at, updated_at, updated_by) VALUES ('t1','t','','observed','work',1000,1000,'x')`)
	exec(`INSERT INTO properties (thing_id, key, value, updated_at, updated_by) VALUES ('t1','priority','"high"',1000,'x')`)
	exec(`INSERT INTO properties (thing_id, key, value, updated_at, updated_by) VALUES ('t1','area','"sync"',1000,'x')`)

	count := func(c *sqlite.Conn, query string) int64 {
		var n int64
		require.NoError(t, sqlitex.ExecuteTransient(c, query, &sqlitex.ExecOptions{
			ResultFunc: func(stmt *sqlite.Stmt) error { n = stmt.ColumnInt64(0); return nil },
		}))
		return n
	}
	require.Equal(t, int64(1), count(conn, "SELECT count(*) FROM properties WHERE key = 'priority'"), "priority property seeded")
	require.Equal(t, int64(1), count(conn, "SELECT count(*) FROM facets WHERE key = 'priority' AND deleted_at IS NULL"), "priority facet live before 008")
	pool.Put(conn)
	require.NoError(t, pool.Close())

	d, err := Open(path)
	require.NoError(t, err, "priority-property drop migration must apply cleanly")
	defer d.Close()
	conn2, err := d.Conn(ctx)
	require.NoError(t, err)
	defer d.Put(conn2)

	assert.Zero(t, count(conn2, "SELECT count(*) FROM properties WHERE key = 'priority'"), "no priority property rows remain")
	assert.Equal(t, int64(1), count(conn2, "SELECT count(*) FROM properties WHERE key = 'area'"), "unrelated property rows untouched")
	assert.Zero(t, count(conn2, "SELECT count(*) FROM facets WHERE key = 'priority' AND deleted_at IS NULL"), "priority facet retired")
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
	priorOpts := make([]*sqlitemigration.MigrationOptions, len(prior))
	for i, m := range prior {
		priorSQL[i] = m.sql
		priorOpts[i] = migrationOptsForSQL(m.sql)
	}

	pool := sqlitemigration.NewPool(path,
		sqlitemigration.Schema{Migrations: priorSQL, MigrationOptions: priorOpts},
		sqlitemigration.Options{PoolSize: 1, PrepareConn: prepareConn})
	conn, err := pool.Get(ctx)
	require.NoError(t, err)

	exec := func(q string, args ...any) {
		t.Helper()
		require.NoError(t, sqlitex.ExecuteTransient(conn, q, &sqlitex.ExecOptions{Args: args}), "seed %q", q)
	}
	// Rows are looked up after the delta by a stable non-id column (title, value,
	// type, body), not by id: migration 011 rewrites ids, so an id lookup would
	// miss the row and report a false timestamp violation. The titles/values are
	// unique so each query hits exactly one seeded row.
	if migrationGuardHasColumn(t, conn, "things", "type") {
		exec(`INSERT INTO things (id, title, body, status, type, created_at, updated_at, updated_by) VALUES ('g1','guard-thing','','observed','work',1000,?,?)`, sentinelMs, sentinelBy)
		exec(`INSERT INTO things (id, title, body, status, type, created_at, updated_at, updated_by) VALUES ('g2','guard-thing-2','','observed','work',1000,?,?)`, sentinelMs, sentinelBy)
	} else {
		exec(`INSERT INTO things (id, title, body, status, created_at, updated_at, updated_by) VALUES ('g1','guard-thing','','observed',1000,?,?)`, sentinelMs, sentinelBy)
		exec(`INSERT INTO things (id, title, body, status, created_at, updated_at, updated_by) VALUES ('g2','guard-thing-2','','observed',1000,?,?)`, sentinelMs, sentinelBy)
	}
	exec(`INSERT INTO properties (thing_id, key, value, updated_at, updated_by) VALUES ('g1','area','"guardprop"',?,?)`, sentinelMs, sentinelBy)
	exec(`INSERT INTO edges (source_id, target_id, type, created_at, created_by, updated_at, updated_by) VALUES ('g1','g2','blocks',1000,'x',?,?)`, sentinelMs, sentinelBy)
	exec(`UPDATE facets SET updated_at = ?, updated_by = ? WHERE key = 'area'`, sentinelMs, sentinelBy)
	exec(`INSERT INTO comments (id, thing_id, body, created_at, created_by, updated_at, updated_by) VALUES ('c1','g1','guard-comment',1000,'x',?,?)`, sentinelMs, sentinelBy)

	// goals and stamps only exist from migration 018/019 onward, so seed them
	// only when the delta chain has already created the table — matching the
	// things.type guard above. hasGoals/hasStamps also gate which checks below
	// get evaluated, so a query never targets a table absent from this chain.
	hasGoals := migrationGuardHasColumn(t, conn, "goals", "id")
	if hasGoals {
		exec(`INSERT INTO goals (id, thing_id, outcome, verification, position, created_at, updated_at, updated_by) VALUES ('gl1','g1','guard-goal-outcome','guard-goal-verification',1,1000,?,?)`, sentinelMs, sentinelBy)
	}
	hasStamps := hasGoals && migrationGuardHasColumn(t, conn, "stamps", "id")
	if hasStamps {
		exec(`INSERT INTO stamps (id, goal_id, verdict, note, actor, created_at) VALUES ('sl1','gl1','declared','guard-stamp',?,?)`, sentinelBy, sentinelMs)
	}

	pool.Put(conn)
	require.NoError(t, pool.Close())

	// Re-open with the delta applied. The delta carries its own MigrationOptions
	// (e.g. the no-foreign-keys marker on a table-rebuild or id-remap migration),
	// matching how production loadMigrationSet wires them.
	pool2 := sqlitemigration.NewPool(path,
		sqlitemigration.Schema{
			Migrations:       append(priorSQL, delta.sql),
			MigrationOptions: append(priorOpts, migrationOptsForSQL(delta.sql)),
		},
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

	checks := []struct {
		table string
		query string
	}{
		{"things", `SELECT updated_at, updated_by FROM things WHERE title = 'guard-thing'`},
		{"properties", `SELECT updated_at, updated_by FROM properties WHERE value = '"guardprop"' AND key = 'area'`},
		{"edges", `SELECT updated_at, updated_by FROM edges WHERE type = 'blocks'`},
		{"facets", `SELECT updated_at, updated_by FROM facets WHERE key = 'area'`},
		{"comments", `SELECT updated_at, updated_by FROM comments WHERE body = 'guard-comment'`},
	}
	if hasGoals {
		// tblGoals uses tombstoneLWW (updated_at/updated_by), like things/edges/etc.
		checks = append(checks, struct{ table, query string }{
			"goals", `SELECT updated_at, updated_by FROM goals WHERE outcome = 'guard-goal-outcome'`,
		})
	}
	if hasStamps {
		// tblStamps is append-only (appendOnlyLWW): its LWW timestamp is created_at,
		// not updated_at, and actor stands in for the "by" identity column the
		// table has no updated_by for.
		checks = append(checks, struct{ table, query string }{
			"stamps", `SELECT created_at, actor FROM stamps WHERE note = 'guard-stamp'`,
		})
	}

	var violations []string
	for _, c := range checks {
		if !preserved(c.query) {
			violations = append(violations, c.table)
		}
	}
	return violations
}

func migrationGuardHasColumn(t *testing.T, conn *sqlite.Conn, table, column string) bool {
	t.Helper()
	found := false
	require.NoError(t, sqlitex.ExecuteTransient(conn, "PRAGMA table_info("+table+")", &sqlitex.ExecOptions{
		ResultFunc: func(stmt *sqlite.Stmt) error {
			if stmt.ColumnText(1) == column {
				found = true
			}
			return nil
		},
	}))
	return found
}
