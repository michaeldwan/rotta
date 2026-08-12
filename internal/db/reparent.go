package db

import (
	"fmt"

	"zombiezen.com/go/sqlite"
)

// reparentNotesField is the payload field name the sweep's refusals report, so
// a caller's error names the field it supplied rather than an internal one.
const reparentNotesField = "reparent_notes_to"

// ReparentedNote is one note a reparent_notes_to sweep moved: the note itself,
// the live child_of parents the sweep removed from it, and the destination it
// was linked to. Operation metadata surfaced in the command's output, never
// stored thing state — it exists so the caller reports what moved from the
// result instead of re-querying the graph.
type ReparentedNote struct {
	ClosureDescendant
	// RemovedParents are the note's live child_of parents the sweep unlinked,
	// ordered by id (liveChildOfParents) so the report reads the same on every
	// run. Always non-empty: a note whose parents were all left in place was not
	// moved and is not reported.
	RemovedParents []string `json:"removed_parents"`
	// LinkedTo is the destination the note was linked to, empty when the sweep
	// left a parent in place — one already under the destination, or another
	// note moving there in this same sweep. Either way the note reaches the
	// destination through that parent, so a second edge would only duplicate
	// the path.
	LinkedTo string `json:"linked_to,omitempty"`
}

// reparentNotes sweeps rootID's open note descendants onto destID — the whole
// behavior behind the `reparent_notes_to` payload field. It runs inside the
// caller's transaction, before the terminal gate that decides the close, so a
// refused close rolls every move back with it.
//
// The destination must be a live plan and a child_of ancestor of the closing
// row; each of those is its own refusal. Notes stay where they were captured
// until a close forces the question, so this never runs on its own initiative.
//
// Each note's parents are classified by REACHABILITY, not identity, against
// the pre-sweep graph:
//
//   - a parent that is itself being swept is left alone — the note rides along
//     under it and reaches the destination the same way its parent does, so a
//     nested note needs no rule of its own;
//   - a parent the closing row reaches is unlinked. That is the whole reason
//     the sweep exists: the done gate counts every open descendant reachable
//     from the closing row across live child_of edges, with no test on the rows
//     in between, so an edge on such a path is what refuses the close. The
//     parent itself may well survive the close (one held out of the eligible
//     closing subtree by a live parent elsewhere does), and the edge still has
//     to go — leaving it would leave the close refused by the very note the
//     caller asked to relocate;
//   - a parent under the destination is left alone, because the destination's
//     review can already see the note through it — this is what lets a note
//     shared with a sibling member move instead of halting the run;
//   - any other parent refuses the whole sweep (ForeignNoteParentError): that
//     parent owns the note somewhere the destination's review would never look,
//     and picking for it is a human's call.
//
// Everything the closing row reaches is also under the destination (the
// destination is an ancestor of it), so those two clauses overlap and the order
// above is the tiebreak, not an accident.
//
// The destination edge is added only for a note left with no parent at all
// after the unlinks. Every parent the sweep keeps is by construction under the
// destination, so "no parent left" and the plan's "no remaining parent inside
// the destination" are the same condition.
//
// The sweep only ever edits a note's own child_of edges. No other row's
// parentage moves, so it cannot strand a task (invariant 2). It can still move
// where a note's own descendants SIT, though, since they ride along under it —
// which is why a note carrying open non-note work refuses rather than moves
// (see openNonNoteUnder).
func reparentNotes(conn *sqlite.Conn, rootID, destID string) ([]ReparentedNote, error) {
	dest, err := resolveNoteDestination(conn, rootID, destID)
	if err != nil {
		return nil, err
	}

	descendants, err := childOfDescendants(conn, rootID)
	if err != nil {
		return nil, err
	}
	// Everything the closing row reaches downward, itself included. Broader than
	// ChildClosure's "closing subtree", which admits only the descendants a
	// cascade may close: this is the set the done gate walks, so it is the set
	// that decides which edges hold the note against the close.
	underClosing := map[string]bool{rootID: true}
	var sweep []ClosureDescendant
	for _, d := range descendants {
		underClosing[d.ID] = true
		if d.Type == TypeNote && !isTerminalStatus(d.Status) {
			sweep = append(sweep, d)
		}
	}
	if len(sweep) == 0 {
		return nil, nil
	}
	sweeping := make(map[string]bool, len(sweep))
	noteIDs := make([]string, len(sweep))
	for i, n := range sweep {
		sweeping[n.ID] = true
		noteIDs[i] = n.ID
	}

	destDescendants, err := childOfDescendants(conn, dest.ID)
	if err != nil {
		return nil, err
	}
	inDest := make(map[string]bool, len(destDescendants)+1)
	inDest[dest.ID] = true
	for _, d := range destDescendants {
		inDest[d.ID] = true
	}

	parents, err := liveChildOfParents(conn, noteIDs)
	if err != nil {
		return nil, err
	}

	// Classify every note before writing anything, so a foreign parent refuses
	// the whole sweep instead of leaving half of it applied for the caller's
	// transaction to unwind.
	var moves []ReparentedNote
	for _, n := range sweep {
		var removed []string
		// held records a parent left in place. By construction the destination
		// can reach the note through it once the sweep lands — it is either
		// already under the destination, or a note this sweep is moving there.
		held := false
		for _, p := range parents[n.ID] {
			switch {
			case sweeping[p]:
				held = true
			case underClosing[p]:
				removed = append(removed, p)
			case inDest[p]:
				held = true
			default:
				return nil, &ForeignNoteParentError{NoteID: n.ID, ParentID: p, DestinationID: dest.ID}
			}
		}
		if len(removed) == 0 {
			continue
		}
		// A note carries its subtree wherever it goes, so moving one that has
		// open non-note work under it would take that work out of the closing
		// row's reach — and the done gate reads that reach. The close would then
		// land over open decomposition it had just been refused for, and the
		// cancel cascade would leave alive what it was told to close. Neither is
		// what "sweep the notes" asked for, so refuse and let a human close or
		// relocate the work first.
		blocker, err := openNonNoteUnder(conn, n.ID)
		if err != nil {
			return nil, err
		}
		if blocker != nil {
			return nil, &ValidationError{
				Field: reparentNotesField,
				Message: fmt.Sprintf("%s has open work under it (%s, a %s) — moving the note would carry that work out of this close instead of closing it; close or relocate it first",
					n.ID, blocker.ID, blocker.Type),
			}
		}
		move := ReparentedNote{ClosureDescendant: n, RemovedParents: removed}
		if !held {
			move.LinkedTo = dest.ID
		}
		moves = append(moves, move)
	}

	for _, m := range moves {
		for _, p := range m.RemovedParents {
			if _, err := DeleteEdge(conn, m.ID, p, DeleteEdgeParams{Type: EdgeTypeChildOf}); err != nil {
				return nil, err
			}
		}
		if m.LinkedTo != "" {
			if _, err := CreateEdge(conn, m.ID, m.LinkedTo, CreateEdgeParams{Type: EdgeTypeChildOf}); err != nil {
				return nil, err
			}
		}
	}
	return moves, nil
}

// openNonNoteUnder returns the first open non-note descendant of noteID, or nil
// when the note carries none. Nested notes don't count: those ride along by
// design and are captured observations, not decomposition the close has to
// account for.
func openNonNoteUnder(conn *sqlite.Conn, noteID string) (*ClosureDescendant, error) {
	under, err := childOfDescendants(conn, noteID)
	if err != nil {
		return nil, err
	}
	for _, d := range under {
		if d.Type != TypeNote && !isTerminalStatus(d.Status) {
			return &d, nil
		}
	}
	return nil, nil
}

// reparentTo replaces thingID's own live child_of parents with destID, or
// with none when destID is nil or points at the empty-string sentinel
// NormalizeUpdateNulls writes for an explicit top-level null — the whole
// behavior behind the `reparent_to` payload field. Unlike reparentNotes, it
// moves only thingID's own upward edges, never a descendant's, so it carries
// none of that sweep's reachability classification or subtree refusals.
//
// destID, when naming a parent, is resolved by prefix (GetThingByPrefix) the
// same way every other id position is — a not-found or ambiguous prefix
// surfaces that error directly, and self-loop/cycle protection comes free
// from CreateEdge, the same as any other child_of link. Unlike
// resolveNoteDestination, there's no status/type/ancestor check on destID: a
// terminal-status or non-plan destination is accepted (a live TASK parented
// there still trips invariant 2 on its own, via the normal task-parent check
// CreateEdge/DeleteEdge already register).
//
// A parent destID already names is left untouched rather than unlinked and
// relinked, so its own created_at/provenance survives a reparent_to that
// changes nothing about it. Returns the parents actually removed, so a
// caller that overreached can see it and re-link — the same report a
// destructive move owes in reparentNotes.
func reparentTo(conn *sqlite.Conn, thingID string, destID *string) ([]ClosureDescendant, error) {
	parents, err := liveChildOfParents(conn, []string{thingID})
	if err != nil {
		return nil, err
	}
	parentIDs := parents[thingID]

	var newParentID string
	if destID != nil && *destID != "" {
		dest, err := GetThingByPrefix(conn, *destID)
		if err != nil {
			return nil, err
		}
		newParentID = dest.ID
	}

	var toRemove []string
	alreadyParented := false
	for _, p := range parentIDs {
		if newParentID != "" && p == newParentID {
			alreadyParented = true
			continue
		}
		toRemove = append(toRemove, p)
	}
	if len(toRemove) == 0 && (newParentID == "" || alreadyParented) {
		return nil, nil
	}

	removed, err := closureDescendantsByIDs(conn, toRemove)
	if err != nil {
		return nil, err
	}

	for _, p := range toRemove {
		if _, err := DeleteEdge(conn, thingID, p, DeleteEdgeParams{Type: EdgeTypeChildOf}); err != nil {
			return nil, err
		}
	}
	if newParentID != "" && !alreadyParented {
		if _, err := CreateEdge(conn, thingID, newParentID, CreateEdgeParams{Type: EdgeTypeChildOf}); err != nil {
			return nil, err
		}
	}
	return removed, nil
}

// resolveNoteDestination resolves the sweep's destination and holds it to the
// three things a note's new home has to be. A run with no destination that
// clears all three has to reach a human, so every failure here is a refusal,
// never a fallback.
func resolveNoteDestination(conn *sqlite.Conn, rootID, destID string) (Thing, error) {
	// A missing or ambiguous destination keeps GetThingByPrefix's own error
	// rather than being restated as a field validation: not_found and
	// ambiguous_prefix carry the id that failed and are more actionable than
	// the field name would be.
	dest, err := GetThingByPrefix(conn, destID)
	if err != nil {
		return Thing{}, err
	}
	// Live: a note swept under a closed plan is waiting for a review that has
	// already happened.
	if isTerminalStatus(dest.Status) {
		return Thing{}, &ValidationError{
			Field:   reparentNotesField,
			Message: fmt.Sprintf("%s is %s — a note has to land somewhere still open", dest.ID, dest.Status),
		}
	}
	// A plan: notes wait out of `ready` for a plan's delivery review, so only a
	// plan can dispose of one.
	if dest.Type != TypePlan {
		return Thing{}, &ValidationError{
			Field:   reparentNotesField,
			Message: fmt.Sprintf("%s is a %s — only a plan reaches the delivery review that disposes of a note", dest.ID, dest.Type),
		}
	}
	// An ancestor: the note is already under the destination, so this relocates
	// it within the run's own tree rather than moving it somewhere unrelated.
	ancestor, err := hasChildOfAncestor(conn, rootID, dest.ID)
	if err != nil {
		return Thing{}, err
	}
	if !ancestor {
		return Thing{}, &ValidationError{
			Field:   reparentNotesField,
			Message: fmt.Sprintf("%s is not a child_of ancestor of %s — a note can only move up its own tree", dest.ID, rootID),
		}
	}
	return dest, nil
}

// hasChildOfAncestor reports whether ancestorID is a strict child_of ancestor
// of thingID.
func hasChildOfAncestor(conn *sqlite.Conn, thingID, ancestorID string) (bool, error) {
	found := false
	err := QueryRow(conn, ancestorsCTE+`
		SELECT 1 FROM ancestors WHERE id = ? LIMIT 1`,
		func(stmt *sqlite.Stmt) error {
			found = true
			return nil
		},
		thingID, ancestorID,
	)
	if err != nil {
		return false, fmt.Errorf("check child_of ancestor: %w", err)
	}
	return found, nil
}
