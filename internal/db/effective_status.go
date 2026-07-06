package db

import (
	"slices"
	"strings"

	"zombiezen.com/go/sqlite"
)

// EffectiveStatus is the derived runtime status exposed on Thing. It mirrors
// Status when no derivation applies, so callers can rely on a single typed
// field.
type EffectiveStatus string

// Effective-status enum. Mirrors Status when no derivation applies, so
// callers can rely on a single typed field.
const (
	EffectiveStatusReady        EffectiveStatus = "ready"
	EffectiveStatusActive       EffectiveStatus = "active"
	EffectiveStatusBlocked      EffectiveStatus = "blocked"
	EffectiveStatusAddressed    EffectiveStatus = "addressed"
	EffectiveStatusDoneEligible EffectiveStatus = "done_eligible"
)

// actionableStatuses is the single source of truth for "pickable" statuses: a
// thing in one of these, with no unfinished blocker, derives to `ready`. The
// ready CTE in ready.go builds its SQL `IN (...)` clauses from this same slice
// (see sqlStatusList) so the Go derivation and the query can't drift.
//
// active is excluded on purpose: an active thing is in-flight, not pickable, so
// it mirrors to effective_status `active` and stays out of `things ready` (find
// a paused active thing via `list --filter '{"status":["active"]}'`). The
// blocked/done_eligible branches gate on isActionable, so an active thing with
// an open blocker or open child mirrors to `active` too — it is already being
// worked, so its frontier shape doesn't matter.
var actionableStatuses = []Status{StatusPlanned}

func isActionable(status Status) bool { return slices.Contains(actionableStatuses, status) }

// derivation carries the edge-topology signals deriveEffectiveStatus needs
// beyond the thing's own columns. Each field is computed either from
// already-loaded edges (single-thing paths) or a bulk SQL pass (list paths).
type derivation struct {
	hasOpenBlocker   bool // a `blocks` predecessor is not terminal
	hasOpenChild     bool // a `child_of` child is not terminal — decomposition unfinished
	hasOpenAddresser bool // an `addresses` addresser is not terminal — already being worked
	containerDone    bool // ≥1 `contributes_to` contributor, all terminal
	evidenceClosed   bool // evidence (no outcome) with ≥1 non-canceled addresser, all done
}

// Keep ready_things in internal/db/ready.go in sync with the rules below;
// the CTE encodes the same predicate in SQL.
//
// deriveEffectiveStatus applies the derivation rules under the one-primitive
// status model. Shape-state is derived from edge topology, never hand-driven.
//
// First match wins:
//  1. blocked       — actionable AND (a `blocks` predecessor is open OR a
//     `child_of` child is open OR an `addresses` addresser is open). Unfinished
//     decomposition is not pickable; open questions are the motivating case, not
//     a special case. An open addresser means the thing is already being worked
//     by other work, so picking it up invites duplication.
//  2. done_eligible — actionable container: ≥1 `contributes_to` contributor,
//     all terminal. The human lands it; closing it never closes contributors.
//  3. ready         — actionable (planned) with none of the above.
//  4. addressed     — non-actionable evidence (no outcome) whose addressing
//     work has all landed done (canceled addressers don't count toward closure).
//  5. otherwise mirror status (observed, submitted, done, canceled).
//
// observed/submitted are not actionable, so outcome-less evidence never reads
// as ready; it sits at observed until its addressing work lands, then flips to
// addressed.
//
// Only direct edges contribute, never transitively: `blocks` for blocked,
// `child_of` for open-child, `contributes_to` for done_eligible. `addresses`
// contributes twice depending on the target: an open addresser blocks an
// actionable target, and an all-landed addresser set marks evidence addressed.
// relates_to never contributes.
func deriveEffectiveStatus(t Thing, d derivation) EffectiveStatus {
	if isActionable(t.Status) {
		if d.hasOpenBlocker || d.hasOpenChild || d.hasOpenAddresser {
			return EffectiveStatusBlocked
		}
		if d.containerDone {
			return EffectiveStatusDoneEligible
		}
		return EffectiveStatusReady
	}
	if d.evidenceClosed {
		return EffectiveStatusAddressed
	}
	return EffectiveStatus(t.Status)
}

// DeriveEffectiveStatusFromEdges derives a thing's effective status from its
// already-loaded incoming edges, with no SQL round-trip. The thing must arrive
// hydrated (edges attached), as the list/children/by-prefix paths return it.
// Forest/tree assembly uses this to make each node self-describing.
func DeriveEffectiveStatusFromEdges(t Thing) EffectiveStatus {
	return deriveEffectiveStatus(t, derivationFromEdges(t))
}

// derivationFromEdges computes the derivation signals from a thing's
// already-loaded incoming edges, avoiding a second SQL round-trip. Used by the
// single-thing paths (GetThing / GetThingByPrefix) after loadEdges.
func derivationFromEdges(t Thing) derivation {
	var d derivation
	if t.Edges == nil {
		return d
	}
	in := t.Edges.Incoming

	for _, ref := range in[string(EdgeTypeBlocks)] {
		if !isTerminalStatus(ref.Status) {
			d.hasOpenBlocker = true
			break
		}
	}
	for _, ref := range in[string(EdgeTypeChildOf)] {
		if !isTerminalStatus(ref.Status) {
			d.hasOpenChild = true
			break
		}
	}
	// addresses surfaces on the target under the inverse name `addressed_by`. An
	// open (non-terminal) addresser means other work is already tackling this
	// thing; canceled addressers are terminal, so they don't suppress readiness.
	for _, ref := range in[incomingName(EdgeTypeAddresses)] {
		if !isTerminalStatus(ref.Status) {
			d.hasOpenAddresser = true
			break
		}
	}
	// contributes_to surfaces on the target under the inverse name `contributors`.
	if contributors := in[incomingName(EdgeTypeContributesTo)]; len(contributors) > 0 {
		d.containerDone = true
		for _, ref := range contributors {
			if !isTerminalStatus(ref.Status) {
				d.containerDone = false
				break
			}
		}
	}
	// addresses surfaces on the target under the inverse name `addressed_by`.
	// Closure ignores canceled addressers; it needs ≥1 non-canceled addresser,
	// all done. Only evidence (no outcome) can read as addressed.
	if t.Outcome == "" {
		var nonCanceled, openNonCanceled int
		for _, ref := range in[incomingName(EdgeTypeAddresses)] {
			if ref.Status == StatusCanceled {
				continue
			}
			nonCanceled++
			if ref.Status != StatusDone {
				openNonCanceled++
			}
		}
		d.evidenceClosed = nonCanceled > 0 && openNonCanceled == 0
	}
	return d
}

// attachEffectiveStatusBulk populates EffectiveStatus on each thing using a
// handful of bulk SQL passes over the edge table — one per derivation signal
// (open blocker, open child, open addresser, container rollup, evidence
// closure). Use this when
// callers haven't already loaded incoming edges (e.g. ListThings); single-thing
// paths use derivationFromEdges instead. The SQL mirrors derivationFromEdges
// rule-for-rule.
func attachEffectiveStatusBulk(conn *sqlite.Conn, things []Thing) error {
	if len(things) == 0 {
		return nil
	}

	_, placeholders, args := bulkKeys(things, 1)
	in := strings.Join(placeholders, ", ")

	// Open `blocks` predecessor.
	blocked := make(map[string]bool, len(things))
	blockedQ := `SELECT DISTINCT e.target_id FROM edges_live e
	      JOIN things_live src ON src.id = e.source_id
	      WHERE e.type = ` + sqlEnum(EdgeTypeBlocks) + `
	        AND src.status NOT IN (` + terminalStatusSQL + `)
	        AND e.target_id IN (` + in + `)`
	if err := Query(conn, blockedQ, func(stmt *sqlite.Stmt) error {
		blocked[stmt.ColumnText(0)] = true
		return nil
	}, args...); err != nil {
		return err
	}

	// Open `child_of` child — decomposition unfinished.
	openChild := make(map[string]bool, len(things))
	childQ := `SELECT DISTINCT e.target_id FROM edges_live e
	      JOIN things_live c ON c.id = e.source_id
	      WHERE e.type = ` + sqlEnum(EdgeTypeChildOf) + `
	        AND c.status NOT IN (` + terminalStatusSQL + `)
	        AND e.target_id IN (` + in + `)`
	if err := Query(conn, childQ, func(stmt *sqlite.Stmt) error {
		openChild[stmt.ColumnText(0)] = true
		return nil
	}, args...); err != nil {
		return err
	}

	// Container rollup: ≥1 `contributes_to` contributor, all terminal.
	containerDone := make(map[string]bool, len(things))
	contribQ := `SELECT e.target_id,
	             SUM(CASE WHEN c.status NOT IN (` + terminalStatusSQL + `) THEN 1 ELSE 0 END) AS open_n
	      FROM edges_live e JOIN things_live c ON c.id = e.source_id
	      WHERE e.type = ` + sqlEnum(EdgeTypeContributesTo) + `
	        AND e.target_id IN (` + in + `)
	      GROUP BY e.target_id`
	if err := Query(conn, contribQ, func(stmt *sqlite.Stmt) error {
		containerDone[stmt.ColumnText(0)] = stmt.ColumnInt64(1) == 0
		return nil
	}, args...); err != nil {
		return err
	}

	// Open `addresses` addresser — already being worked by other work.
	openAddresser := make(map[string]bool, len(things))
	addresserQ := `SELECT DISTINCT e.target_id FROM edges_live e
	      JOIN things_live a ON a.id = e.source_id
	      WHERE e.type = ` + sqlEnum(EdgeTypeAddresses) + `
	        AND a.status NOT IN (` + terminalStatusSQL + `)
	        AND e.target_id IN (` + in + `)`
	if err := Query(conn, addresserQ, func(stmt *sqlite.Stmt) error {
		openAddresser[stmt.ColumnText(0)] = true
		return nil
	}, args...); err != nil {
		return err
	}

	// Evidence closure: ≥1 non-canceled `addresses` addresser, all done.
	evidenceClosed := make(map[string]bool, len(things))
	addrQ := `SELECT e.target_id,
	             SUM(CASE WHEN a.status != ` + sqlEnum(StatusCanceled) + ` THEN 1 ELSE 0 END) AS noncanceled,
	             SUM(CASE WHEN a.status NOT IN (` + terminalStatusSQL + `) THEN 1 ELSE 0 END) AS open_noncanceled
	      FROM edges_live e JOIN things_live a ON a.id = e.source_id
	      WHERE e.type = ` + sqlEnum(EdgeTypeAddresses) + `
	        AND e.target_id IN (` + in + `)
	      GROUP BY e.target_id`
	if err := Query(conn, addrQ, func(stmt *sqlite.Stmt) error {
		evidenceClosed[stmt.ColumnText(0)] = stmt.ColumnInt64(1) > 0 && stmt.ColumnInt64(2) == 0
		return nil
	}, args...); err != nil {
		return err
	}

	for i := range things {
		id := things[i].ID
		d := derivation{
			hasOpenBlocker:   blocked[id],
			hasOpenChild:     openChild[id],
			hasOpenAddresser: openAddresser[id],
			containerDone:    containerDone[id],
			// evidenceClosed is gated on no outcome — only evidence reads as addressed.
			evidenceClosed: things[i].Outcome == "" && evidenceClosed[id],
		}
		things[i].EffectiveStatus = deriveEffectiveStatus(things[i], d)
	}
	return nil
}
