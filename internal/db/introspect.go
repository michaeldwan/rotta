package db

import (
	"fmt"
	"strings"

	"zombiezen.com/go/sqlite"
	"zombiezen.com/go/sqlite/sqlitex"
)

// ColumnInfo is the slice of PRAGMA table_info that the sync codec and the merge
// upserts both read: a column's name, NOT NULL flag, and 1-based PK position (0
// when it isn't part of the primary key).
type ColumnInfo struct {
	Name    string
	NotNull bool
	PK      int // 0 = not part of the PK; otherwise 1-based position
}

// TableColumns reads a table's columns in declared (schema) order. This is the
// one home for live-schema introspection — both the sync codec and the merge
// upserts drive their column lists from it, so adding a synced column rides the
// wire and the merge automatically without naming it in either place.
func TableColumns(conn *sqlite.Conn, table string) ([]ColumnInfo, error) {
	var cols []ColumnInfo
	err := sqlitex.ExecuteTransient(conn, fmt.Sprintf("PRAGMA table_info(%q)", table), &sqlitex.ExecOptions{
		ResultFunc: func(stmt *sqlite.Stmt) error {
			cols = append(cols, ColumnInfo{
				Name:    stmt.ColumnText(1),
				NotNull: stmt.ColumnInt64(3) != 0,
				PK:      int(stmt.ColumnInt64(5)),
			})
			return nil
		},
	})
	if err != nil {
		return nil, fmt.Errorf("table_info(%s): %w", table, err)
	}
	return cols, nil
}

// PKColumns returns the primary-key column names in key order.
func PKColumns(cols []ColumnInfo) []string {
	var pk []ColumnInfo
	for _, c := range cols {
		if c.PK > 0 {
			pk = append(pk, c)
		}
	}
	// Sort by pk position (small fixed sets; insertion sort keeps it dependency-free).
	for i := 1; i < len(pk); i++ {
		for j := i; j > 0 && pk[j-1].PK > pk[j].PK; j-- {
			pk[j-1], pk[j] = pk[j], pk[j-1]
		}
	}
	names := make([]string, len(pk))
	for i, c := range pk {
		names[i] = c.Name
	}
	return names
}

// ColumnNames pulls the column names out in schema order.
func ColumnNames(cols []ColumnInfo) []string {
	names := make([]string, len(cols))
	for i, c := range cols {
		names[i] = c.Name
	}
	return names
}

// QuoteIdent wraps a SQL identifier in double quotes. Only ever applied to
// schema-derived table/column names, never user input.
func QuoteIdent(name string) string {
	return `"` + strings.ReplaceAll(name, `"`, `""`) + `"`
}

// JoinIdents quotes each identifier and joins them with ", ".
func JoinIdents(names []string) string {
	quoted := make([]string, len(names))
	for i, n := range names {
		quoted[i] = QuoteIdent(n)
	}
	return strings.Join(quoted, ", ")
}

// UpdateAssignments builds the `col = excluded.col` list for ON CONFLICT DO
// UPDATE, skipping the primary-key columns (the conflict target).
func UpdateAssignments(names, pk []string) string {
	isPK := make(map[string]bool, len(pk))
	for _, n := range pk {
		isPK[n] = true
	}
	var sets []string
	for _, n := range names {
		if isPK[n] {
			continue
		}
		sets = append(sets, QuoteIdent(n)+" = excluded."+QuoteIdent(n))
	}
	return strings.Join(sets, ", ")
}
