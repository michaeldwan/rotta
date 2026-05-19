package db

import (
	"strings"

	"zombiezen.com/go/sqlite"
)

// Effective-status enum. Mirrors Status when no derivation applies, so
// callers can rely on a single string field.
const (
	EffectiveStatusReady    = "ready"
	EffectiveStatusBlocked  = "blocked"
	EffectiveStatusUnscoped = "unscoped"
)

// Keep ready_things in internal/db/ready.go in sync with the rules below;
// the CTE encodes the same predicate in SQL.
//
// deriveEffectiveStatus applies the v1 derivation rules.
//
// First match wins:
//  1. blocked  — actionable status AND a direct `blocks` predecessor is not done/canceled.
//  2. unscoped — status=open AND body is whitespace-only.
//  3. ready    — actionable status (open or active) with neither of the above.
//  4. otherwise mirror status (verified, done, canceled).
//
// Only direct `blocks` edges contribute. addresses/relates_to/child_of do not.
func deriveEffectiveStatus(t Thing, hasOpenBlocker bool) string {
	actionable := t.Status == "open" || t.Status == "active"
	if actionable && hasOpenBlocker {
		return EffectiveStatusBlocked
	}
	if t.Status == "open" && strings.TrimSpace(t.Body) == "" {
		return EffectiveStatusUnscoped
	}
	if actionable {
		return EffectiveStatusReady
	}
	return t.Status
}

// hasOpenBlockerFromEdges scans already-loaded incoming `blocks` edges for a
// predecessor not in {done, canceled}. Used by single-thing code paths that
// have called loadEdges, avoiding a second SQL round-trip.
func hasOpenBlockerFromEdges(t Thing) bool {
	if t.Edges == nil {
		return false
	}
	for _, ref := range t.Edges.Incoming["blocks"] {
		if ref.Status != "done" && ref.Status != "canceled" {
			return true
		}
	}
	return false
}

// attachEffectiveStatusBulk populates EffectiveStatus on each thing using a
// single SQL query to identify ids with an open `blocks` predecessor.
// Use this when callers haven't already loaded incoming edges (e.g. ListThings).
func attachEffectiveStatusBulk(conn *sqlite.Conn, things []Thing) error {
	if len(things) == 0 {
		return nil
	}

	placeholders := make([]string, len(things))
	args := make([]any, len(things))
	for i := range things {
		placeholders[i] = "?"
		args[i] = things[i].ID
	}

	blocked := make(map[string]bool, len(things))
	q := `SELECT DISTINCT e.target_id FROM edges e
	      JOIN things src ON src.id = e.source_id
	      WHERE e.type = 'blocks' AND e.deleted_at IS NULL
	        AND src.status NOT IN ('done', 'canceled')
	        AND e.target_id IN (` + strings.Join(placeholders, ", ") + `)`
	if err := Query(conn, q, func(stmt *sqlite.Stmt) error {
		blocked[stmt.ColumnText(0)] = true
		return nil
	}, args...); err != nil {
		return err
	}

	for i := range things {
		things[i].EffectiveStatus = deriveEffectiveStatus(things[i], blocked[things[i].ID])
	}
	return nil
}
