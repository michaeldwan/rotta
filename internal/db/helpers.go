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

// withReadTx executes fn inside a read transaction. At the top level it opens a
// deferred transaction so readers see a consistent snapshot without taking the
// writer lock. When already inside a transaction it nests with a SAVEPOINT.
// Unlike WithTx, it skips type-invariant checks — the callback is read-only.
func withReadTx(conn *sqlite.Conn, fn func() error) (err error) {
	if conn.AutocommitEnabled() {
		endFn := sqlitex.Transaction(conn)
		defer endFn(&err)
		err = fn()
		return err
	}
	release := sqlitex.Save(conn)
	defer release(&err)
	err = fn()
	return err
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

// WithTx executes fn inside a transaction. If fn returns an error, the work is
// rolled back; otherwise it is committed.
//
// WithTx is reentrant. At the top level it opens an IMMEDIATE transaction. When
// already inside one — e.g. a `things apply` batch wrapping the per-op CRUD
// functions, which each call WithTx — it nests with a SAVEPOINT instead.
// A nested failure rolls back only its own savepoint; the outer transaction
// decides the batch's fate. This lets the singular CRUD functions compose into
// one all-or-nothing batch without duplicating their bodies.
//
// The top level is also where the type invariants are enforced (see
// internal/db/type_invariants.go): mutations register the rows they put in
// play, and the registered checks run against final state after fn succeeds,
// before the commit. Nesting deliberately does not check — that is what lets a
// compound apply batch reach a legal end state through steps that are not each
// legal on their own. That rests on a nested failure aborting the outer
// transaction, which every caller does today: a nested savepoint that rolled
// back leaves its registrations behind, and swallowing the failure to continue
// would have the outer commit check a row this transaction never wrote — the
// stored-history revalidation the registration rules exist to avoid.
func WithTx(conn *sqlite.Conn, fn func() error) (err error) {
	if conn.AutocommitEnabled() {
		endFn, beginErr := sqlitex.ImmediateTransaction(conn)
		if beginErr != nil {
			return fmt.Errorf("db begin tx: %w", beginErr)
		}
		defer endFn(&err)
		beginInvariantChecks(conn)
		defer endInvariantChecks(conn)
		if err = fn(); err != nil {
			return err
		}
		err = checkInvariants(conn)
		return err
	}
	release := sqlitex.Save(conn)
	defer release(&err)
	err = fn()
	return err
}
