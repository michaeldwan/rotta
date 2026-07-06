package db

import (
	"fmt"

	"zombiezen.com/go/sqlite"
)

// ClosureDescendant is one live child_of descendant of a closure root, carrying
// just the id/title/status a caller needs to build an error message or output
// without re-querying the row.
type ClosureDescendant struct {
	ID     string `json:"id"`
	Title  string `json:"title"`
	Status Status `json:"status"`
}

// ChildClosure classifies a root's live child_of descendants before any
// parent-closure operation (a terminal update, a cancel cascade, a delete) so
// the caller can decide whether closing the root would strand live work.
//
// The closing subtree is the root plus its eligible descendants. A descendant
// is eligible when every one of its live child_of parents is already inside the
// closing subtree, so a cascade may close it. A descendant is a preserved
// boundary descendant when it has at least one live child_of parent outside the
// closing subtree: it survives under that outside parent, and the cascade stops
// there rather than walking into its own descendants.
type ChildClosure struct {
	// Root is the id the closure was analyzed for.
	Root string
	// OpenDescendants are the non-terminal members of EligibleDescendants,
	// materialized so a terminal-transition or delete guard can read "would this
	// strand live work?" without re-filtering. Terminal descendants are excluded:
	// they are already closed, not open decomposition.
	OpenDescendants []ClosureDescendant
	// EligibleDescendants are the descendants inside the closing subtree,
	// terminal ones included. A cancel/delete cascade acts on these.
	EligibleDescendants []ClosureDescendant
	// PreservedBoundaryDescendants are the boundary descendants: attached
	// directly to the closing subtree but held out of it by a parent outside.
	PreservedBoundaryDescendants []ClosureDescendant
}

// ClosureOutcome is the operation metadata an update's cascades produce: the
// child_of cancel cascade's canceled descendants and preserved boundary
// descendants, plus the addressed-evidence auto-close's resolved evidence. All
// are empty for an update that triggers no cascade. It is operation metadata
// surfaced in the command's output, never stored thing state.
type ClosureOutcome struct {
	CascadedDescendants          []ClosureDescendant
	PreservedBoundaryDescendants []ClosureDescendant
	// Cascaded is the evidence auto-closed because this update landed an addresser
	// done, completing the evidence's closure. Set only by UpdateThing (and by
	// CreateEdge, which returns the same slice directly); DeleteThing shares this
	// struct but never populates it. See resolveAddressedEvidence.
	Cascaded []CascadedResolution
}

// openDescendantRefs converts open descendants into the slim refs an
// OpenDescendantsError carries in its detail.
func openDescendantRefs(ds []ClosureDescendant) []ClosureRef {
	refs := make([]ClosureRef, len(ds))
	for i, d := range ds {
		refs[i] = ClosureRef{ID: d.ID, Title: d.Title, Status: string(d.Status)}
	}
	return refs
}

// AnalyzeChildClosure walks the live child_of descendants of rootID and
// classifies them into the closing subtree (eligible descendants, and the
// non-terminal subset that is open) versus preserved boundary descendants. It
// is the single db-layer analysis the parent-closure operations
// (update/delete/apply) share to decide whether a closure would strand live
// descendants. It reads only; it mutates nothing.
//
// The walk ignores tombstones on both sides: things_live and edges_live exclude
// deleted things and deleted child_of edges, so a tombstoned descendant or a
// severed parent link never enters the analysis.
//
// The result is deterministic: descendants are ordered by priority (descending),
// then created_at, then id, and the eligibility classification is a fixpoint
// that does not depend on traversal order — so errors and tests built on it do
// not flap.
func AnalyzeChildClosure(conn *sqlite.Conn, rootID string) (ChildClosure, error) {
	// Full downward closure of live child_of descendants, deterministically
	// ordered. The walk descends through everything under the root (including
	// past a boundary into an external subtree); nodes reachable only under a
	// boundary are dropped from the output below, so the extra rows are harmless.
	var order []string
	rows := make(map[string]ClosureDescendant)
	err := Query(conn, `
		WITH RECURSIVE descendants(id) AS (
		  SELECT source_id FROM edges_live WHERE target_id = ? AND type = `+sqlEnum(EdgeTypeChildOf)+`
		  UNION
		  SELECT e.source_id FROM edges_live e
		    JOIN descendants d ON e.target_id = d.id
		    WHERE e.type = `+sqlEnum(EdgeTypeChildOf)+`
		)
		SELECT t.id, t.title, t.status
		FROM descendants d
		JOIN things_live t ON t.id = d.id
		ORDER BY t.priority DESC, t.created_at, t.id`,
		func(stmt *sqlite.Stmt) error {
			cd := ClosureDescendant{
				ID:     stmt.ColumnText(0),
				Title:  stmt.ColumnText(1),
				Status: Status(stmt.ColumnText(2)),
			}
			order = append(order, cd.ID)
			rows[cd.ID] = cd
			return nil
		},
		rootID,
	)
	if err != nil {
		return ChildClosure{}, fmt.Errorf("analyze child closure: %w", err)
	}
	if len(order) == 0 {
		return ChildClosure{Root: rootID}, nil
	}

	// Every live child_of parent of each descendant. target_id is the parent; a
	// descendant with two parents contributes two rows. Parents outside the
	// descendant set (an external root, or the root itself) appear here too, which
	// is exactly what the boundary check needs.
	parents := make(map[string][]string, len(order))
	clause, args := inClause("source_id", order)
	err = Query(conn,
		`SELECT source_id, target_id FROM edges_live WHERE type = `+sqlEnum(EdgeTypeChildOf)+` AND `+clause,
		func(stmt *sqlite.Stmt) error {
			child := stmt.ColumnText(0)
			parents[child] = append(parents[child], stmt.ColumnText(1))
			return nil
		},
		args...,
	)
	if err != nil {
		return ChildClosure{}, fmt.Errorf("analyze child closure parents: %w", err)
	}

	// Grow the closing subtree to a fixpoint: a descendant joins once every one
	// of its live parents is inside. Seeded with the root, this admits a diamond
	// (a child of two eligible parents) regardless of which parent is seen first,
	// and never admits a node with a parent outside the subtree. child_of is
	// acyclic, so the fixpoint terminates.
	inSubtree := make(map[string]bool, len(order)+1)
	inSubtree[rootID] = true
	for {
		changed := false
		for _, id := range order {
			if inSubtree[id] {
				continue
			}
			allInside := true
			for _, p := range parents[id] {
				if !inSubtree[p] {
					allInside = false
					break
				}
			}
			if allInside {
				inSubtree[id] = true
				changed = true
			}
		}
		if !changed {
			break
		}
	}

	out := ChildClosure{Root: rootID}
	for _, id := range order {
		cd := rows[id]
		if inSubtree[id] {
			out.EligibleDescendants = append(out.EligibleDescendants, cd)
			if !isTerminalStatus(cd.Status) {
				out.OpenDescendants = append(out.OpenDescendants, cd)
			}
			continue
		}
		// Held out of the subtree. Report it as a preserved boundary descendant
		// only when it attaches directly to the subtree (a parent is inside);
		// nodes reachable only underneath a boundary are implicitly preserved and
		// left unenumerated, since the cascade never reaches through the boundary.
		for _, p := range parents[id] {
			if inSubtree[p] {
				out.PreservedBoundaryDescendants = append(out.PreservedBoundaryDescendants, cd)
				break
			}
		}
	}
	return out, nil
}
