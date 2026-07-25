package db

import (
	"embed"
	"fmt"
	"io/fs"
	"strings"
	"sync"

	"zombiezen.com/go/sqlite"
	"zombiezen.com/go/sqlite/sqlitex"
)

// views/ holds the five views that derive goal state and the frontier. They are
// connection-local TEMP views created on every pooled connection rather than
// persistent schema minted by a migration, so changing a derivation is an edit
// to one .sql file instead of a new migration.
//
// The three `*_live` views (things_live, edges_live, claims_live) stay in the
// persistent schema. The committed_subtree_versions triggers reference
// things_live and edges_live, and a persistent trigger cannot reference a
// connection-local temp view.
//
// File order doesn't matter: SQLite resolves a view body's table names when the
// view is queried, not when it is created, so a view may be created before the
// views it reads. The same deferral means creating them never fails on a schema
// they don't fit, which is why keeping them off the migrating connection is a
// deliberate choice — see openWithMigrationSet for what goes wrong otherwise.
//
// A view body may name any column up to the target schema version: Open always
// migrates to target before the pool exists, so every pooled connection is at
// today's schema. The deferral is what makes a DB parked below target fail at
// query time rather than at connect. Only tests park one there, by handing
// openWithMigrationSet — the same function OpenStorage calls with the full
// set — a reduced one. Such a connection has to finish migrating before it
// touches goals at all, not just before it reads them: CreateGoal's INSERT
// names human_checkable directly, so the write path breaks on a pre-046 schema
// exactly as a goals_current read does.
//
// The definitions are ported verbatim from migrations 039 (ancestor_blockers)
// and 041 (the rest); migration 045 drops the persistent copies.
//
//go:embed views/*.sql
var viewFiles embed.FS

// derivedViewsSQL reads the embedded view files once and concatenates them into
// one script.
var derivedViewsSQL = sync.OnceValues(func() (string, error) {
	names, err := fs.Glob(viewFiles, "views/*.sql")
	if err != nil {
		return "", fmt.Errorf("db: list view files: %w", err)
	}
	var script strings.Builder
	for _, name := range names {
		data, err := fs.ReadFile(viewFiles, name)
		if err != nil {
			return "", fmt.Errorf("db: read %s: %w", name, err)
		}
		script.Write(data)
		script.WriteString("\n")
	}
	return script.String(), nil
})

// createDerivedViews defines the derived views on one connection.
func createDerivedViews(conn *sqlite.Conn) error {
	script, err := derivedViewsSQL()
	if err != nil {
		return err
	}
	if err := sqlitex.ExecScript(conn, script); err != nil {
		return fmt.Errorf("db: create derived views: %w", err)
	}
	return nil
}
