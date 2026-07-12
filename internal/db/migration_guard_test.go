package db

import (
	"context"
	"path/filepath"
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
