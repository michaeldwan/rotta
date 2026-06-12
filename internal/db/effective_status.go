package db

import (
	"slices"
	"strings"

	"zombiezen.com/go/sqlite"
)

// Effective-status enum. Mirrors Status when no derivation applies, so
// callers can rely on a single string field.
const (
	EffectiveStatusReady   = "ready"
	EffectiveStatusBlocked = "blocked"
)

// actionableStatuses is the single source of truth for "pickable" statuses: a
// thing in one of these, with no unfinished blocker, derives to `ready`. The
// ready CTE in ready.go builds its SQL `IN (...)` clauses from this same slice
// (see sqlStatusList) so the Go derivation and the query can't drift.
var actionableStatuses = []string{"planned", "active"}

func isActionable(status string) bool { return slices.Contains(actionableStatuses, status) }

// Keep ready_things in internal/db/ready.go in sync with the rules below;
// the CTE encodes the same predicate in SQL.
//
// deriveEffectiveStatus applies the derivation rules under the one-primitive
// status model.
//
// First match wins:
//  1. blocked — actionable status AND a direct `blocks` predecessor is not done/canceled.
//  2. ready   — actionable status (planned or active) with no open blocker.
//  3. otherwise mirror status (observed, submitted, done, canceled).
//
// The old `unscoped` derived state is retired: it described an open thing with
// an empty body, which under the new model is just status=observed — stored, not
// derived. observed (and submitted) mirror through; neither is actionable, so
// outcome-less evidence never reads as ready.
//
// Only direct `blocks` edges contribute. addresses/relates_to/child_of do not.
func deriveEffectiveStatus(t Thing, hasOpenBlocker bool) string {
	actionable := isActionable(t.Status)
	if actionable && hasOpenBlocker {
		return EffectiveStatusBlocked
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
