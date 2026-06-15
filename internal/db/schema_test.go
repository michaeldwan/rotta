package db

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"zombiezen.com/go/sqlite"
)

// dumpSchema renders a deterministic, normalized description of the database's
// schema: every table/index's sqlite_master SQL (comments stripped, whitespace
// collapsed) plus each table's PRAGMA table_info. It is the comparison surface
// for the init-equals-old-migrations equivalence test and excludes
// PRAGMA user_version by design — the squash deliberately changes the version
// (19 -> 1) while preserving the schema shape.
func dumpSchema(t *testing.T, conn *sqlite.Conn) string {
	t.Helper()

	type object struct {
		typ, name, sql string
	}
	var objects []object
	require.NoError(t, Query(conn,
		"SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'",
		func(stmt *sqlite.Stmt) error {
			objects = append(objects, object{
				typ:  stmt.ColumnText(0),
				name: stmt.ColumnText(1),
				sql:  normalizeSQL(stmt.ColumnText(2)),
			})
			return nil
		}))
	sort.Slice(objects, func(i, j int) bool {
		if objects[i].typ != objects[j].typ {
			return objects[i].typ < objects[j].typ
		}
		return objects[i].name < objects[j].name
	})

	var tables []string
	for _, o := range objects {
		if o.typ == "table" {
			tables = append(tables, o.name)
		}
	}

	var b strings.Builder
	for _, o := range objects {
		fmt.Fprintf(&b, "%s %s\n  %s\n", o.typ, o.name, o.sql)
	}
	b.WriteString("\n")
	for _, table := range tables {
		fmt.Fprintf(&b, "table_info %s\n", table)
		require.NoError(t, Query(conn, fmt.Sprintf("PRAGMA table_info(%q)", table),
			func(stmt *sqlite.Stmt) error {
				// cid, name, type, notnull, dflt_value, pk
				fmt.Fprintf(&b, "  %d %s %s notnull=%d default=%s pk=%d\n",
					stmt.ColumnInt64(0), stmt.ColumnText(1), stmt.ColumnText(2),
					stmt.ColumnInt64(3), columnDefault(stmt, 4), stmt.ColumnInt64(5))
				return nil
			}))
	}
	return b.String()
}

func columnDefault(stmt *sqlite.Stmt, col int) string {
	if stmt.ColumnType(col) == sqlite.TypeNull {
		return "<null>"
	}
	return stmt.ColumnText(col)
}

var (
	sqlLineComment = regexp.MustCompile(`--[^\n]*`)
	sqlWhitespace  = regexp.MustCompile(`\s+`)
	sqlSpaceBefore = regexp.MustCompile(`\s+([,)])`)
	sqlSpaceAfter  = regexp.MustCompile(`\(\s+`)
)

// normalizeSQL canonicalizes a CREATE statement so two SQL texts that declare
// the same schema compare equal regardless of authoring style. It strips line
// comments, removes identifier double-quotes (the historical `things` rebuild
// left `CREATE TABLE "things"`), collapses whitespace, and tightens spacing
// around parentheses and commas (an ALTER-appended column left `DEFAULT ” ,
// type`). Semantics (column types, defaults, CHECK constraints, table options)
// survive; only cosmetic drift is erased — and table_info is compared
// independently to catch any column-level difference this might mask.
func normalizeSQL(sql string) string {
	sql = sqlLineComment.ReplaceAllString(sql, "")
	sql = strings.ReplaceAll(sql, `"`, "")
	sql = sqlWhitespace.ReplaceAllString(sql, " ")
	sql = sqlSpaceBefore.ReplaceAllString(sql, "$1")
	sql = sqlSpaceAfter.ReplaceAllString(sql, "(")
	return strings.TrimSpace(sql)
}

// TestInitMatchesGolden builds a DB from the current migration set and asserts
// its normalized schema matches the committed golden. The golden was first
// captured from the historical 001..019 migrations to prove the squash
// (001_init.sql) reproduced them faithfully; it now tracks the live schema
// (init + any deltas) and guards against accidental drift. Regenerate after an
// intentional schema change with:
//
//	DUMP_GOLDEN=1 go test ./internal/db/ -run TestDumpGolden
func TestInitMatchesGolden(t *testing.T) {
	want, err := os.ReadFile(filepath.Join("testdata", "schema_golden.txt"))
	require.NoError(t, err, "read golden; regenerate with DUMP_GOLDEN=1")

	path := filepath.Join(t.TempDir(), "test.db")
	db, err := Open(path)
	require.NoError(t, err)
	defer db.Close()
	conn, err := db.Conn(context.Background())
	require.NoError(t, err)
	defer db.Put(conn)

	assert.Equal(t, string(want), dumpSchema(t, conn),
		"init schema diverged from the 001..019 golden")
}

// TestDumpGolden regenerates testdata/schema_golden.txt from the current
// migration set. Run it after an intentional schema change (a new delta
// migration) to refresh the golden TestInitMatchesGolden compares against:
//
//	DUMP_GOLDEN=1 go test ./internal/db/ -run TestDumpGolden
func TestDumpGolden(t *testing.T) {
	if os.Getenv("DUMP_GOLDEN") == "" {
		t.Skip("set DUMP_GOLDEN=1 to regenerate the schema golden")
	}
	path := filepath.Join(t.TempDir(), "test.db")
	db, err := Open(path)
	require.NoError(t, err)
	defer db.Close()
	conn, err := db.Conn(context.Background())
	require.NoError(t, err)
	defer db.Put(conn)

	out := filepath.Join("testdata", "schema_golden.txt")
	require.NoError(t, os.MkdirAll("testdata", 0o755))
	require.NoError(t, os.WriteFile(out, []byte(dumpSchema(t, conn)), 0o644))
	t.Logf("wrote %s", out)
}
