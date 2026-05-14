package db

import (
	"fmt"

	"zombiezen.com/go/sqlite"
	"zombiezen.com/go/sqlite/sqlitex"
)

// Exec executes a statement with positional parameters.
func Exec(conn *sqlite.Conn, query string, args ...any) error {
	if err := sqlitex.ExecuteTransient(conn, query, &sqlitex.ExecOptions{
		Args: args,
	}); err != nil {
		return fmt.Errorf("db exec: %w", err)
	}
	return nil
}

// ScanFunc reads column values from a result row.
type ScanFunc func(stmt *sqlite.Stmt) error

// QueryRow executes a query expected to return at most one row.
// If no rows are returned, scan is not called and no error is returned.
func QueryRow(conn *sqlite.Conn, query string, scan ScanFunc, args ...any) error {
	called := false
	err := sqlitex.ExecuteTransient(conn, query, &sqlitex.ExecOptions{
		Args: args,
		ResultFunc: func(stmt *sqlite.Stmt) error {
			if called {
				return fmt.Errorf("db query row: expected at most 1 row, got multiple")
			}
			called = true
			return scan(stmt)
		},
	})
	if err != nil {
		return fmt.Errorf("db query row: %w", err)
	}
	return nil
}

// Query executes a query and calls scan for each row.
func Query(conn *sqlite.Conn, query string, scan ScanFunc, args ...any) error {
	err := sqlitex.ExecuteTransient(conn, query, &sqlitex.ExecOptions{
		Args:       args,
		ResultFunc: scan,
	})
	if err != nil {
		return fmt.Errorf("db query: %w", err)
	}
	return nil
}

// WithTx executes fn inside a transaction. If fn returns an error, the
// transaction is rolled back. Otherwise it is committed.
func WithTx(conn *sqlite.Conn, fn func() error) error {
	endFn, err := sqlitex.ImmediateTransaction(conn)
	if err != nil {
		return fmt.Errorf("db begin tx: %w", err)
	}
	defer endFn(&err)
	err = fn()
	return err
}
