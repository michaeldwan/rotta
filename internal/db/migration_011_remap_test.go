package db

import (
	"context"
	"path/filepath"
	"regexp"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"zombiezen.com/go/sqlite"
	"zombiezen.com/go/sqlite/sqlitemigration"
	"zombiezen.com/go/sqlite/sqlitex"

	"github.com/michaeldwan/things/internal/id"
)

// These tests cover migration 011, the id-format cutover: every thing id and FK
// reference moves to entropy-first Crockford base32 (things_remap_id), embedded
// id references in free text are salvaged (things_remap_prose), and both run
// deterministically so independently-migrating installs converge.

// newIDPattern matches a migrated id: exactly 16 lowercase Crockford base32 chars
// (0-9 and a-z minus i, l, o, u).
var newIDPattern = regexp.MustCompile(`^[0-9a-hjkmnp-tv-z]{16}$`)

// openAtPre011 builds a DB at the schema just before 011 (all prior migrations
// applied) and returns it for seeding. The caller closes the returned pool.
func openAtPre011(t *testing.T, path string) *sqlitemigration.Pool {
	t.Helper()
	migs := loadMigrationFiles(t)
	require.Equal(t, "011_remap_ids.sql", migs[len(migs)-1].name, "011 must be the last migration")
	prior := migs[:len(migs)-1]
	sql := make([]string, len(prior))
	opts := make([]*sqlitemigration.MigrationOptions, len(prior))
	for i, m := range prior {
		sql[i] = m.sql
		opts[i] = migrationOptsForSQL(m.sql)
	}
	pool := sqlitemigration.NewPool(path,
		sqlitemigration.Schema{Migrations: sql, MigrationOptions: opts},
		sqlitemigration.Options{PoolSize: 1, PrepareConn: prepareConn})
	return pool
}

// scanText reads a single text column.
func scanText(t *testing.T, conn *sqlite.Conn, query string, args ...any) string {
	t.Helper()
	var out string
	require.NoError(t, sqlitex.ExecuteTransient(conn, query, &sqlitex.ExecOptions{
		Args:       args,
		ResultFunc: func(stmt *sqlite.Stmt) error { out = stmt.ColumnText(0); return nil },
	}))
	return out
}

// scanInt reads a single integer column.
func scanInt(t *testing.T, conn *sqlite.Conn, query string, args ...any) int64 {
	t.Helper()
	var out int64
	require.NoError(t, sqlitex.ExecuteTransient(conn, query, &sqlitex.ExecOptions{
		Args:       args,
		ResultFunc: func(stmt *sqlite.Stmt) error { out = stmt.ColumnInt64(0); return nil },
	}))
	return out
}

// TestMigration011RemapsIDsNoOrphans seeds a pre-011 DB with known ULID things, a
// child_of edge, a property, and a comment, then runs the migration and asserts
// every id matches the new format and every FK still resolves (zero orphans).
func TestMigration011RemapsIDsNoOrphans(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "test.db")

	const parent = "01hxxxxxxxxxxxxxxxxxxxxxxa"
	const child = "01hyyyyyyyyyyyyyyyyyyyyyyb"

	pool := openAtPre011(t, path)
	conn, err := pool.Get(ctx)
	require.NoError(t, err)
	exec := func(q string, args ...any) {
		t.Helper()
		require.NoError(t, sqlitex.ExecuteTransient(conn, q, &sqlitex.ExecOptions{Args: args}), "seed %q", q)
	}
	exec(`INSERT INTO things (id, title, body, status, type, created_at, updated_at, updated_by) VALUES (?, 'parent', '', 'observed', 'work', 1000, 1000, 'x')`, parent)
	exec(`INSERT INTO things (id, title, body, status, type, created_at, updated_at, updated_by) VALUES (?, 'child', '', 'observed', 'work', 1000, 1000, 'x')`, child)
	exec(`INSERT INTO edges (source_id, target_id, type, created_at, created_by, updated_at, updated_by) VALUES (?, ?, 'child_of', 1000, 'x', 1000, 'x')`, child, parent)
	exec(`INSERT INTO properties (thing_id, key, value, updated_at, updated_by) VALUES (?, 'area', '"sync"', 1000, 'x')`, parent)
	exec(`INSERT INTO comments (id, thing_id, body, scope, created_at, created_by, updated_at, updated_by) VALUES (?, ?, 'a comment', '[]', 1000, 'x', 1000, 'x')`, child, parent)
	pool.Put(conn)
	require.NoError(t, pool.Close())

	d, err := Open(path)
	require.NoError(t, err, "migration 011 must apply cleanly")
	defer d.Close()
	conn2, err := d.Conn(ctx)
	require.NoError(t, err)
	defer d.Put(conn2)

	// Every thing id is in the new format.
	require.NoError(t, sqlitex.ExecuteTransient(conn2, "SELECT id FROM things",
		&sqlitex.ExecOptions{ResultFunc: func(stmt *sqlite.Stmt) error {
			assert.Regexp(t, newIDPattern, stmt.ColumnText(0), "thing id is new format")
			return nil
		}}))

	// Zero orphans: every edge endpoint, property home, and comment home resolves
	// to an existing thing.
	assert.Zero(t, scanInt(t, conn2,
		`SELECT count(*) FROM edges WHERE source_id NOT IN (SELECT id FROM things) OR target_id NOT IN (SELECT id FROM things)`),
		"no orphaned edge endpoints")
	assert.Zero(t, scanInt(t, conn2,
		`SELECT count(*) FROM properties WHERE thing_id NOT IN (SELECT id FROM things)`),
		"no orphaned properties")
	assert.Zero(t, scanInt(t, conn2,
		`SELECT count(*) FROM comments WHERE thing_id IS NOT NULL AND thing_id NOT IN (SELECT id FROM things)`),
		"no orphaned comments")

	// The references point at the remapped ids specifically.
	assert.Equal(t, int64(1), scanInt(t, conn2,
		`SELECT count(*) FROM edges WHERE source_id = ? AND target_id = ? AND type = 'child_of'`,
		id.Remap(child), id.Remap(parent)), "child_of edge remapped to new ids")
	assert.Equal(t, id.Remap(parent), scanText(t, conn2, `SELECT thing_id FROM properties WHERE key = 'area'`))
	assert.Equal(t, id.Remap(parent), scanText(t, conn2, `SELECT thing_id FROM comments WHERE body = 'a comment'`))
}

// TestMigration011RemapsProse seeds a thing whose text columns, a comment body,
// and a property value embed (a) a full 26-char ULID, (b) a token uniquely
// prefixing one other id, and (c) an ambiguous prefix matching two ids. After
// migration the full and unique-prefix references equal the target's new id, the
// ambiguous token is unchanged, and no full ULID token remains anywhere.
func TestMigration011RemapsProse(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "test.db")

	// host carries the references; full is referenced by its complete id; unique
	// is referenced by a prefix no other id shares; ambiguousA/B share a 10-char
	// prefix so a 10-char token matches both.
	const host = "01hhhhhhhhhhhhhhhhhhhhhhhh"
	const full = "01hfffffffffffffffffffffff"
	const unique = "01hkkkkkkkkkkkkkkkkkkkkkkk"
	const ambiguousA = "01hambg000aaaaaaaaaaaaaaaa"
	const ambiguousB = "01hambg000bbbbbbbbbbbbbbbb"
	const upper = "01hvvvvvvvvvvvvvvvvvvvvvvv"
	const upperRef = "01HVVVVVVVVVVVVVVVVVVVVVVV" // same id rendered uppercase (oklog String() form); v is in the Crockford alphabet, u is not

	const uniquePrefix = "01hkkkkkkkk" // 11 chars, prefixes only `unique`
	const ambigPrefix = "01hambg000"   // 10 chars, prefixes both ambiguousA and ambiguousB

	// One field references full + unique-prefix + ambiguous + an uppercase full ULID;
	// reused across columns so each column exercises every case. The uppercase ref
	// must fold to the stored lowercase id before remap (ids are stored lowercase).
	prose := "see " + full + " and " + uniquePrefix + " and " + ambigPrefix + " and " + upperRef + " done"

	pool := openAtPre011(t, path)
	conn, err := pool.Get(ctx)
	require.NoError(t, err)
	exec := func(q string, args ...any) {
		t.Helper()
		require.NoError(t, sqlitex.ExecuteTransient(conn, q, &sqlitex.ExecOptions{Args: args}), "seed %q", q)
	}
	for _, refID := range []string{full, unique, ambiguousA, ambiguousB, upper} {
		exec(`INSERT INTO things (id, title, body, status, type, created_at, updated_at, updated_by) VALUES (?, 't', '', 'observed', 'work', 1000, 1000, 'x')`, refID)
	}
	exec(`INSERT INTO things (id, title, body, outcome, conditions, status, type, created_at, updated_at, updated_by) VALUES (?, ?, ?, ?, ?, 'observed', 'work', 1000, 1000, 'x')`,
		host, prose, prose, prose, prose)
	exec(`INSERT INTO comments (id, thing_id, body, scope, created_at, created_by, updated_at, updated_by) VALUES ('cmt', ?, ?, '[]', 1000, 'x', 1000, 'x')`, host, prose)
	exec(`INSERT INTO properties (thing_id, key, value, updated_at, updated_by) VALUES (?, 'note', ?, 1000, 'x')`, host, prose)
	pool.Put(conn)
	require.NoError(t, pool.Close())

	d, err := Open(path)
	require.NoError(t, err, "migration 011 must apply cleanly")
	defer d.Close()
	conn2, err := d.Conn(ctx)
	require.NoError(t, err)
	defer d.Put(conn2)

	// The uppercase ref folds to `upper` before remap, so it equals id.Remap(upper) —
	// the same value its lowercase form would produce, not Remap of the raw uppercase bytes.
	want := "see " + id.Remap(full) + " and " + id.Remap(unique) + " and " + ambigPrefix + " and " + id.Remap(upper) + " done"
	hostNew := id.Remap(host)

	for _, c := range []struct {
		label string
		query string
	}{
		{"title", `SELECT title FROM things WHERE id = ?`},
		{"body", `SELECT body FROM things WHERE id = ?`},
		{"outcome", `SELECT outcome FROM things WHERE id = ?`},
		{"conditions", `SELECT conditions FROM things WHERE id = ?`},
	} {
		assert.Equal(t, want, scanText(t, conn2, c.query, hostNew), "things.%s prose", c.label)
	}
	assert.Equal(t, want, scanText(t, conn2, `SELECT body FROM comments WHERE id = 'cmt'`), "comment body prose")
	assert.Equal(t, want, scanText(t, conn2, `SELECT value FROM properties WHERE key = 'note'`), "property value prose")

	// No full 26-char ULID token survives in any text column — every full ref was
	// either remapped (to a 16-char id) or never existed; the ambiguous prefix is
	// 11 chars, below the full-ULID length, so it is not a residual full ULID.
	fullULID := regexp.MustCompile(`(?i)\b[0-9A-HJKMNP-TV-Z]{26}\b`)
	for _, q := range []string{
		`SELECT title FROM things`, `SELECT body FROM things`,
		`SELECT outcome FROM things`, `SELECT conditions FROM things`,
		`SELECT body FROM comments`, `SELECT value FROM properties`,
	} {
		require.NoError(t, sqlitex.ExecuteTransient(conn2, q,
			&sqlitex.ExecOptions{ResultFunc: func(stmt *sqlite.Stmt) error {
				assert.NotRegexp(t, fullULID, stmt.ColumnText(0), "no full ULID token remains (%s)", q)
				return nil
			}}))
	}

	// The ambiguous prefix really was ambiguous (sanity on the fixture): both
	// targets still exist post-migration, so a unique-prefix salvage was impossible.
	assert.Equal(t, int64(2), scanInt(t, conn2,
		`SELECT count(*) FROM things WHERE id IN (?, ?)`, id.Remap(ambiguousA), id.Remap(ambiguousB)),
		"both ambiguous targets present")
}

// TestMigration011Deterministic runs the migration on two independent copies of
// one seeded DB and asserts both the ids and the migrated prose are byte-identical
// — the property that lets independently-migrating installs converge under sync.
func TestMigration011Deterministic(t *testing.T) {
	ctx := context.Background()

	const a = "01hwwwwwwwwwwwwwwwwwwwwwww"
	const b = "01hzzzzzzzzzzzzzzzzzzzzzzz"
	bPrefix := b[:12]
	prose := "links " + a + " and " + bPrefix

	seed := func(path string) {
		pool := openAtPre011(t, path)
		conn, err := pool.Get(ctx)
		require.NoError(t, err)
		exec := func(q string, args ...any) {
			require.NoError(t, sqlitex.ExecuteTransient(conn, q, &sqlitex.ExecOptions{Args: args}), "seed %q", q)
		}
		exec(`INSERT INTO things (id, title, body, status, type, created_at, updated_at, updated_by) VALUES (?, ?, '', 'observed', 'work', 1000, 1000, 'x')`, a, prose)
		exec(`INSERT INTO things (id, title, body, status, type, created_at, updated_at, updated_by) VALUES (?, 't', '', 'observed', 'work', 1000, 1000, 'x')`, b)
		pool.Put(conn)
		require.NoError(t, pool.Close())
	}

	read := func(path string) (ids []string, prose []string) {
		d, err := Open(path)
		require.NoError(t, err)
		defer d.Close()
		conn, err := d.Conn(ctx)
		require.NoError(t, err)
		defer d.Put(conn)
		require.NoError(t, sqlitex.ExecuteTransient(conn, "SELECT id, title FROM things ORDER BY id",
			&sqlitex.ExecOptions{ResultFunc: func(stmt *sqlite.Stmt) error {
				ids = append(ids, stmt.ColumnText(0))
				prose = append(prose, stmt.ColumnText(1))
				return nil
			}}))
		return ids, prose
	}

	path1 := filepath.Join(t.TempDir(), "one.db")
	path2 := filepath.Join(t.TempDir(), "two.db")
	seed(path1)
	seed(path2)

	ids1, prose1 := read(path1)
	ids2, prose2 := read(path2)

	require.Len(t, ids1, 2)
	assert.Equal(t, ids1, ids2, "remapped ids are byte-identical across independent migrations")
	assert.Equal(t, prose1, prose2, "remapped prose is byte-identical across independent migrations")
}
