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
// persistent schema, and since migration 048 nothing forces that. The pin was
// the committed_subtree_* triggers, which named things_live and edges_live: a
// main-schema trigger can't name a connection-local temp view. 048 dropped all
// five, so all three views are now persistent by inertia. Whether they can move
// is open, and has its own row.
//
// Two rationales that keep resurfacing are both wrong. Migrations do not read
// these views: across migrations/, every statement naming one is a CREATE VIEW,
// a CREATE TRIGGER, or a DROP VIEW — not one bare SELECT or DML statement. Nor
// is 039's bare DROP VIEW things_live a pin:
// migrations are append-only, 004 and 017 both create a persistent copy, so 039
// always finds one whatever internal/db/views/ holds. Moving a view means ADDING
// a migration that drops the persistent copy — the shape 045 used — not editing
// 004, 017, or 039.
//
// Moving them would buy what 045 bought — no drop-and-recreate step around a
// table rebuild — and cost the ability for a future persistent trigger or view
// to name them, plus visibility from a raw sqlite3 session.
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
// names every goal column directly, so the write path breaks on a schema below
// target exactly as a goals_current read does.
//
// The definitions started as verbatim ports from migrations 039
// (ancestor_blockers) and 041 (the rest); migration 045 drops the persistent
// copies, and they have been edited in place since.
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
