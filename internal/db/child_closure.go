package db

import (
	"fmt"

	"zombiezen.com/go/sqlite"
)

// ClosureDescendant is one live child_of descendant of a closure root, carrying
// just the id/title/status/type a caller needs to build an error message or
// output without re-querying the row.
type ClosureDescendant struct {
	ID     string `json:"id"`
	Title  string `json:"title"`
	Status Status `json:"status"`
	Type   Type   `json:"type"`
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
	// AllOpenDescendants are every non-terminal descendant reachable from the
	// root by child_of, full stop — eligible or not, boundary or past one. A
	// shared-parent descendant (attached to the closing subtree and to a live
	// parent outside it) is open work either way, so a gate that means "nothing
	// left open under here" reads this, not OpenDescendants, which drops
	// anything the closure holds out at a boundary.
	AllOpenDescendants []ClosureDescendant
}

// ClosureOutcome is the operation metadata an update's closure work produces:
// the notes a reparent_notes_to sweep moved, the child_of cancel cascade's
// canceled descendants, and its preserved boundary descendants. Each is empty
// for an update that triggers no such work. It is operation metadata surfaced
// in the command's output, never stored thing state.
type ClosureOutcome struct {
	// ReparentedNotes are the notes a reparent_notes_to sweep moved, in the
	// order it moved them. The sweep runs before the terminal gate, so a
	// refused close rolls these back with the rest of the transaction.
	ReparentedNotes []ReparentedNote
	// RemovedParents are this row's own live child_of parents a reparent_to
	// call replaced, named by the `removed_parent` relation in effects. Empty
	// for an update that carries no reparent_to, or one that named a parent
	// already the row's only one (nothing to remove).
	RemovedParents               []ClosureDescendant
	CascadedDescendants          []ClosureDescendant
	PreservedBoundaryDescendants []ClosureDescendant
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

// excludeNotes drops type-note descendants from a list, leaving order and
// everything else untouched. A note is a captured observation, not decomposed
// work, so a closing task's done gate does not count one against it and the
// cancel cascade never closes one with its parent — the caller wires both.
//
// The exclusion is shallow: it filters the list it's given, not the closure's
// own subtree membership. A note dropped here still sat inside the eligible
// closing subtree (AnalyzeChildClosure computed that before type ever
// entered), so anything reachable ONLY through that note — a non-note
// descendant whose sole live parent is the excluded note — is still eligible
// and still cascades, even though the note itself is left open. That is
// current, intentional scope, not a bug: this unit's job is keeping a note
// itself from being disposed of, not turning it into a cascade boundary the
// way a live parent outside the closing subtree already is.
func excludeNotes(ds []ClosureDescendant) []ClosureDescendant {
	var out []ClosureDescendant
	for _, d := range ds {
		if d.Type != TypeNote {
			out = append(out, d)
		}
	}
	return out
}

// childOfDescendants returns every live child_of descendant of rootID —
// the full downward closure, terminal rows included — deterministically
// ordered by created_at, then id. The walk descends through everything under
// the root, including past a descendant that a closure would hold at a
// boundary; callers that care about that distinction (AnalyzeChildClosure)
// classify the rows afterwards.
//
// It ignores tombstones on both sides: things_live and edges_live exclude
// deleted things and deleted child_of edges, so a tombstoned descendant or a
// severed parent link never appears.
func childOfDescendants(conn *sqlite.Conn, rootID string) ([]ClosureDescendant, error) {
	var out []ClosureDescendant
	err := Query(conn, `
		WITH RECURSIVE descendants(id) AS (
		  SELECT source_id FROM edges_live WHERE target_id = ? AND type = `+sqlEnum(EdgeTypeChildOf)+`
		  UNION
		  SELECT e.source_id FROM edges_live e
		    JOIN descendants d ON e.target_id = d.id
		    WHERE e.type = `+sqlEnum(EdgeTypeChildOf)+`
		)
		SELECT t.id, t.title, t.status, t.type
		FROM descendants d
		JOIN things_live t ON t.id = d.id
		ORDER BY t.created_at, t.id`,
		func(stmt *sqlite.Stmt) error {
			out = append(out, ClosureDescendant{
				ID:     stmt.ColumnText(0),
				Title:  stmt.ColumnText(1),
				Status: Status(stmt.ColumnText(2)),
				Type:   Type(stmt.ColumnText(3)),
			})
			return nil
		},
		rootID,
	)
	if err != nil {
		return nil, fmt.Errorf("child_of descendants: %w", err)
	}
	return out, nil
}

// liveChildOfParents returns each id's live child_of parents, keyed by the
// child. target_id is the parent, so a row with two parents contributes two
// entries. Parents outside ids appear too — an external root, or the closure
// root itself — which is exactly what a boundary or reachability check needs.
//
// Each list is ordered by parent id. AnalyzeChildClosure only tests membership,
// but reparentNotes reports the parents it removed in this order, and a
// destructive operation's report has to read the same on every run.
//
// An empty ids returns an empty map rather than building `IN ()`, which is not
// valid SQL. Both callers happen to check for an empty set before calling, so
// nothing reaches that path today — it is here to keep the helper total, not to
// guard a state a caller can produce.
func liveChildOfParents(conn *sqlite.Conn, ids []string) (map[string][]string, error) {
	parents := make(map[string][]string, len(ids))
	clause, args := inClause("source_id", ids)
	if clause == "" {
		return parents, nil
	}
	err := Query(conn,
		`SELECT source_id, target_id FROM edges_live WHERE type = `+sqlEnum(EdgeTypeChildOf)+` AND `+clause+
			` ORDER BY source_id, target_id`,
		func(stmt *sqlite.Stmt) error {
			child := stmt.ColumnText(0)
			parents[child] = append(parents[child], stmt.ColumnText(1))
			return nil
		},
		args...,
	)
	if err != nil {
		return nil, fmt.Errorf("live child_of parents: %w", err)
	}
	return parents, nil
}

// closureDescendantsByIDs loads the id/title/status/type record for each id
// in ids, ordered by id. Unlike childOfDescendants, it takes an explicit id
// set rather than walking a closure — a caller that already knows exactly
// which rows a write touched (e.g. reparentTo's removed parents) uses this to
// report them without re-deriving anything. A tombstoned or nonexistent id is
// silently omitted, the same posture childOfDescendants takes.
//
// An empty ids returns an empty slice rather than building `IN ()`, which is
// not valid SQL — mirrors liveChildOfParents.
func closureDescendantsByIDs(conn *sqlite.Conn, ids []string) ([]ClosureDescendant, error) {
	var out []ClosureDescendant
	clause, args := inClause("id", ids)
	if clause == "" {
		return out, nil
	}
	err := Query(conn,
		"SELECT id, title, status, type FROM things_live WHERE "+clause+" ORDER BY id",
		func(stmt *sqlite.Stmt) error {
			out = append(out, ClosureDescendant{
				ID:     stmt.ColumnText(0),
				Title:  stmt.ColumnText(1),
				Status: Status(stmt.ColumnText(2)),
				Type:   Type(stmt.ColumnText(3)),
			})
			return nil
		},
		args...,
	)
	if err != nil {
		return nil, fmt.Errorf("closure descendants by id: %w", err)
	}
	return out, nil
}

// AnalyzeChildClosure walks the live child_of descendants of rootID and
// classifies them into the closing subtree (eligible descendants, and the
// non-terminal subset that is open) versus preserved boundary descendants. It
// also reports AllOpenDescendants, the full reachable set open or not,
// unfiltered by subtree membership. It is the single db-layer analysis the
// parent-closure operations (update/delete/apply) share to decide whether a
// closure would strand live descendants, or, for AllOpenDescendants, whether
// any open descendant survives it at all. It reads only; it mutates nothing.
//
// The walk ignores tombstones on both sides: things_live and edges_live exclude
// deleted things and deleted child_of edges, so a tombstoned descendant or a
// severed parent link never enters the analysis.
//
// The result is deterministic: descendants are ordered by created_at, then id,
// and the eligibility classification is a fixpoint that does not depend on
// traversal order — so errors and tests built on it do not flap.
func AnalyzeChildClosure(conn *sqlite.Conn, rootID string) (ChildClosure, error) {
	descendants, err := childOfDescendants(conn, rootID)
	if err != nil {
		return ChildClosure{}, err
	}
	if len(descendants) == 0 {
		return ChildClosure{Root: rootID}, nil
	}
	order := make([]string, len(descendants))
	rows := make(map[string]ClosureDescendant, len(descendants))
	for i, d := range descendants {
		order[i] = d.ID
		rows[d.ID] = d
	}

	parents, err := liveChildOfParents(conn, order)
	if err != nil {
		return ChildClosure{}, err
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
		if !isTerminalStatus(cd.Status) {
			out.AllOpenDescendants = append(out.AllOpenDescendants, cd)
		}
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
