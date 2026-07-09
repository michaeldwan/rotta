package db

import (
	"context"
	"fmt"
	"path/filepath"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"zombiezen.com/go/sqlite"
	"zombiezen.com/go/sqlite/sqlitemigration"
	"zombiezen.com/go/sqlite/sqlitex"
)

const migration016 = "016_ratify_accidental_schema_version.sql"

// TestMigration016FreshDBLandsAtTargetVersion proves the current migration set
// lands fresh databases at the embedded target version.
func TestMigration016FreshDBLandsAtTargetVersion(t *testing.T) {
	path := filepath.Join(t.TempDir(), "test.db")

	d, err := Open(path)
	require.NoError(t, err, "open fresh DB")
	defer d.Close()
	conn, err := d.Conn(context.Background())
	require.NoError(t, err)
	defer d.Put(conn)

	assert.Equal(t, TargetSchemaVersion(), int(scanInt(t, conn, "PRAGMA user_version")), "fresh DB lands at target schema version")
}

// TestMigration016MigratesFrom15WithoutSchemaOrDataChanges proves 016 only
// advances PRAGMA user_version. The full sqlite_schema and every user-table row
// are byte-for-byte identical before and after applying it.
func TestMigration016MigratesFrom15WithoutSchemaOrDataChanges(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "test.db")

	pool := openBefore(t, path, migration016)
	conn, err := pool.Get(ctx)
	require.NoError(t, err)
	seedMigration016Probe(t, conn)
	beforeSchema := sqliteSchemaSignature(t, conn)
	beforeData := tableDataSignature(t, conn)
	assert.Equal(t, 15, int(scanInt(t, conn, "PRAGMA user_version")), "fixture starts at version 15")
	pool.Put(conn)
	require.NoError(t, pool.Close())

	d, err := openWithSchema(path, schemaThrough(t, migration016))
	require.NoError(t, err, "apply migration 016")
	defer d.Close()
	conn, err = d.Conn(ctx)
	require.NoError(t, err)
	defer d.Put(conn)

	assert.Equal(t, 16, int(scanInt(t, conn, "PRAGMA user_version")), "migration 016 only advances user_version")
	assert.Equal(t, beforeSchema, sqliteSchemaSignature(t, conn), "migration 016 must not change sqlite_schema")
	assert.Equal(t, beforeData, tableDataSignature(t, conn), "migration 016 must not change table data")
}

// TestMigration016AlreadyStampedDBOpens proves a database whose schema matches
// 015 but whose PRAGMA user_version was already stamped 16 opens successfully
// and migrates onward to the current target version.
func TestMigration016AlreadyStampedDBOpens(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "test.db")

	pool := openBefore(t, path, migration016)
	conn, err := pool.Get(ctx)
	require.NoError(t, err)
	seedMigration016Probe(t, conn)
	pool.Put(conn)
	require.NoError(t, pool.Close())
	stampUserVersion(t, path, 16)

	d, err := Open(path)
	require.NoError(t, err, "already-stamped version 16 DB should open")
	defer d.Close()
	conn, err = d.Conn(ctx)
	require.NoError(t, err)
	defer d.Put(conn)

	assert.Equal(t, TargetSchemaVersion(), int(scanInt(t, conn, "PRAGMA user_version")))
	assert.Equal(t, int64(1), scanInt(t, conn, `SELECT COUNT(*) FROM things WHERE id = 't016parent'`), "seeded data remains readable")
}

func schemaThrough(t *testing.T, name string) sqlitemigration.Schema {
	t.Helper()
	migs := loadMigrationFiles(t)
	cut := -1
	for i, m := range migs {
		if m.name == name {
			cut = i + 1
			break
		}
	}
	require.GreaterOrEqual(t, cut, 0, "%s must exist", name)
	sql := make([]string, cut)
	opts := make([]*sqlitemigration.MigrationOptions, cut)
	for i, m := range migs[:cut] {
		sql[i] = m.sql
		opts[i] = migrationOptsForSQL(m.sql)
	}
	return sqlitemigration.Schema{Migrations: sql, MigrationOptions: opts}
}

func seedMigration016Probe(t *testing.T, conn *sqlite.Conn) {
	t.Helper()
	exec := func(q string, args ...any) {
		t.Helper()
		require.NoError(t, sqlitex.ExecuteTransient(conn, q, &sqlitex.ExecOptions{Args: args}), "seed %q", q)
	}
	exec(`INSERT INTO things (id, title, body, status, type, subtype, outcome, conditions, created_at, created_by, updated_at, updated_by, created_host, updated_host, created_session, updated_session, scopes) VALUES ('t016parent', 'parent', 'body', 'planned', 'work', 'plan', 'done', 'checked', 1000, 'md', 1000, 'md', 'host', 'host', 'sess', 'sess', '["git:example"]')`)
	exec(`INSERT INTO things (id, title, body, status, type, created_at, created_by, updated_at, updated_by, created_host, updated_host, created_session, updated_session) VALUES ('t016child', 'child', '', 'observed', 'work', 1000, 'md', 1000, 'md', 'host', 'host', 'sess', 'sess')`)
	exec(`INSERT INTO properties (thing_id, key, value, updated_at, updated_by, deleted_at, deleted_by) VALUES ('t016parent', 'area', '"db"', 1000, 'md', NULL, NULL)`)
	exec(`INSERT INTO edges (source_id, target_id, type, created_at, created_by, updated_at, updated_by) VALUES ('t016child', 't016parent', 'child_of', 1000, 'md', 1000, 'md')`)
	exec(`INSERT INTO comments (id, thing_id, body, created_at, created_by, session, updated_at, updated_by) VALUES ('c016', 't016parent', 'comment', 1000, 'md', 'sess', 1000, 'md')`)
	exec(`UPDATE facets SET updated_at = 1000, updated_by = 'md' WHERE key = 'area'`)
}

func sqliteSchemaSignature(t *testing.T, conn *sqlite.Conn) []string {
	t.Helper()
	var out []string
	require.NoError(t, sqlitex.ExecuteTransient(conn,
		`SELECT type || '|' || name || '|' || tbl_name || '|' || COALESCE(sql, '')
		 FROM sqlite_schema
		 WHERE name NOT LIKE 'sqlite_%'
		 ORDER BY type, name, tbl_name`,
		&sqlitex.ExecOptions{ResultFunc: func(stmt *sqlite.Stmt) error {
			out = append(out, stmt.ColumnText(0))
			return nil
		}}))
	return out
}

func tableDataSignature(t *testing.T, conn *sqlite.Conn) []string {
	t.Helper()
	var tables []string
	require.NoError(t, sqlitex.ExecuteTransient(conn,
		`SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`,
		&sqlitex.ExecOptions{ResultFunc: func(stmt *sqlite.Stmt) error {
			tables = append(tables, stmt.ColumnText(0))
			return nil
		}}))

	var out []string
	for _, table := range tables {
		cols, err := TableColumns(conn, table)
		require.NoError(t, err, "table_info(%s)", table)
		colNames := ColumnNames(cols)
		query := fmt.Sprintf("SELECT %s FROM %s ORDER BY %s", JoinIdents(colNames), QuoteIdent(table), JoinIdents(colNames))
		require.NoError(t, sqlitex.ExecuteTransient(conn, query, &sqlitex.ExecOptions{ResultFunc: func(stmt *sqlite.Stmt) error {
			vals := make([]string, len(colNames))
			for i, name := range colNames {
				if stmt.ColumnType(i) == sqlite.TypeNull {
					vals[i] = name + "=<NULL>"
					continue
				}
				vals[i] = name + "=" + stmt.ColumnText(i)
			}
			out = append(out, table+":"+strings.Join(vals, ","))
			return nil
		}}), "read %s", table)
	}
	return out
}

func stampUserVersion(t *testing.T, path string, version int) {
	t.Helper()
	pool, err := sqlitex.NewPool(path, sqlitex.PoolOptions{PoolSize: 1, PrepareConn: prepareConn})
	require.NoError(t, err)
	conn, err := pool.Take(context.Background())
	require.NoError(t, err)
	require.NoError(t, sqlitex.ExecuteTransient(conn, fmt.Sprintf("PRAGMA user_version = %d", version), nil))
	pool.Put(conn)
	require.NoError(t, pool.Close())
}
