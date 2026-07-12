package db

import (
	"fmt"
	"strings"

	"zombiezen.com/go/sqlite"
	"zombiezen.com/go/sqlite/sqlitex"
)

// ColumnInfo is the subset of PRAGMA table_info used by schema tests.
type ColumnInfo struct {
	Name    string
	NotNull bool
}

// TableColumns reads a table's columns in declared schema order.
func TableColumns(conn *sqlite.Conn, table string) ([]ColumnInfo, error) {
	var cols []ColumnInfo
	err := sqlitex.ExecuteTransient(conn, fmt.Sprintf("PRAGMA table_info(%q)", table), &sqlitex.ExecOptions{
		ResultFunc: func(stmt *sqlite.Stmt) error {
			cols = append(cols, ColumnInfo{
				Name:    stmt.ColumnText(1),
				NotNull: stmt.ColumnInt64(3) != 0,
			})
			return nil
		},
	})
	if err != nil {
		return nil, fmt.Errorf("table_info(%s): %w", table, err)
	}
	return cols, nil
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
