package db

import (
	"slices"
	"strings"

	"zombiezen.com/go/sqlite"
)

// FrontierReasonType enumerates the FrontierReason.Type values. This chunk
// populates the blocked cases only; done_eligible/addressed carry no reasons
// yet (richer vocab lands with Chunk 2).
type FrontierReasonType string

const (
	// FrontierReasonOpenBlocker names a `blocks` predecessor that is not terminal.
	FrontierReasonOpenBlocker FrontierReasonType = "open_blocker"
	// FrontierReasonOpenChild names a `child_of` child that is not terminal —
	// decomposition unfinished.
	FrontierReasonOpenChild FrontierReasonType = "open_child"
	// FrontierReasonOpenAddresser names an `addresses` addresser that is not
	// terminal — the thing is already being worked.
	FrontierReasonOpenAddresser FrontierReasonType = "open_addresser"
)

// FrontierReason explains one contributor to a derived Frontier value by
// naming the edge source responsible. ThingID is the id of that source thing
// (the open blocker, child, or addresser), never the target the reason is
// attached to.
type FrontierReason struct {
	Type    FrontierReasonType `json:"type"`
	ThingID string             `json:"thing_id"`
}

// Frontier is the derived runtime status exposed on Thing. It mirrors
// Status when no derivation applies, so callers can rely on a single typed
// field.
type Frontier string

// Frontier enum. Mirrors Status when no derivation applies, so
// callers can rely on a single typed field.
const (
	FrontierReady        Frontier = "ready"
	FrontierActive       Frontier = "active"
	FrontierBlocked      Frontier = "blocked"
	FrontierAddressed    Frontier = "addressed"
	FrontierDoneEligible Frontier = "done_eligible"
)

// actionableStatuses is the single source of truth for "pickable" statuses: a
// thing in one of these, with no unfinished blocker, derives to `ready`. The
// ready CTE in ready.go builds its SQL `IN (...)` clauses from this same slice
// (see sqlStatusList) so the Go derivation and the query can't drift.
//
// active is excluded on purpose: an active thing is in-flight, not pickable, so
// it mirrors to frontier `active` and stays out of `things ready` (find
// a paused active thing via `list --filter '{"status":["active"]}'`). The
// blocked/done_eligible branches gate on isActionable, so an active thing with
// an open blocker or open child mirrors to `active` too — it is already being
// worked, so its frontier shape doesn't matter.
var actionableStatuses = []Status{StatusPlanned}

func isActionable(status Status) bool { return slices.Contains(actionableStatuses, status) }

// derivation carries the edge-topology signals deriveFrontier needs
// beyond the thing's own columns. Each field is computed either from
// already-loaded edges (single-thing paths) or a bulk SQL pass (list paths).
type derivation struct {
	openBlockers   []string // thing_ids of `blocks` predecessors that are not terminal
	openChildren   []string // thing_ids of `child_of` children that are not terminal — decomposition unfinished
	openAddressers []string // thing_ids of `addresses` addressers that are not terminal — already being worked
	containerDone  bool     // ≥1 `contributes_to` contributor, all terminal
	evidenceClosed bool     // evidence (no outcome) with ≥1 non-canceled addresser, all done
}

// Keep ready_things in internal/db/ready.go in sync with the rules below;
// the CTE encodes the same predicate in SQL.
//
// deriveFrontier applies the derivation rules under the one-primitive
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
//
// The second return value is the reasons list explaining a blocked
// frontier — one entry per offending edge source, empty for every other
// value (done_eligible/addressed carry no reasons yet; see FrontierReasonType).
func deriveFrontier(t Thing, d derivation) (Frontier, []FrontierReason) {
	if isActionable(t.Status) {
		if len(d.openBlockers) > 0 || len(d.openChildren) > 0 || len(d.openAddressers) > 0 {
			return FrontierBlocked, blockedReasons(d)
		}
		if d.containerDone {
			return FrontierDoneEligible, nil
		}
		return FrontierReady, nil
	}
	if d.evidenceClosed {
		return FrontierAddressed, nil
	}
	return Frontier(t.Status), nil
}

// blockedReasons builds the FrontierReason list for a blocked derivation, one
// entry per offending edge source. Ordered by type (blockers, then children,
// then addressers) and, within a type, by thing_id — the SQL bulk path has no
// natural row order, so this makes the result deterministic regardless of
// derivation path.
func blockedReasons(d derivation) []FrontierReason {
	reasons := make([]FrontierReason, 0, len(d.openBlockers)+len(d.openChildren)+len(d.openAddressers))
	reasons = appendReasons(reasons, FrontierReasonOpenBlocker, d.openBlockers)
	reasons = appendReasons(reasons, FrontierReasonOpenChild, d.openChildren)
	reasons = appendReasons(reasons, FrontierReasonOpenAddresser, d.openAddressers)
	return reasons
}

// appendReasons sorts thingIDs and appends one FrontierReason of typ per id,
// the shared sort-then-append step blockedReasons runs once per reason type.
func appendReasons(reasons []FrontierReason, typ FrontierReasonType, thingIDs []string) []FrontierReason {
	sorted := slices.Sorted(slices.Values(thingIDs))
	for _, id := range sorted {
		reasons = append(reasons, FrontierReason{Type: typ, ThingID: id})
	}
	return reasons
}

// DeriveFrontierFromEdges derives a thing's frontier (and its reasons, for a
// blocked result) from its already-loaded incoming edges, with no SQL
// round-trip. The thing must arrive hydrated (edges attached), as the
// list/children/by-prefix paths return it. Forest/tree assembly uses this to
// make each node self-describing.
func DeriveFrontierFromEdges(t Thing) (Frontier, []FrontierReason) {
	return deriveFrontier(t, derivationFromEdges(t))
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
			d.openBlockers = append(d.openBlockers, ref.ID)
		}
	}
	for _, ref := range in[string(EdgeTypeChildOf)] {
		if !isTerminalStatus(ref.Status) {
			d.openChildren = append(d.openChildren, ref.ID)
		}
	}
	// addresses surfaces on the target under the inverse name `addressed_by`. An
	// open (non-terminal) addresser means other work is already tackling this
	// thing; canceled addressers are terminal, so they don't suppress readiness.
	for _, ref := range in[incomingName(EdgeTypeAddresses)] {
		if !isTerminalStatus(ref.Status) {
			d.openAddressers = append(d.openAddressers, ref.ID)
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

// attachFrontierBulk populates Frontier on each thing using a
// handful of bulk SQL passes over the edge table — one per derivation signal
// (open blocker, open child, open addresser, container rollup, evidence
// closure). Use this when
// callers haven't already loaded incoming edges (e.g. ListThings); single-thing
// paths use derivationFromEdges instead. The SQL mirrors derivationFromEdges
// rule-for-rule.
func attachFrontierBulk(conn *sqlite.Conn, things []Thing) error {
	if len(things) == 0 {
		return nil
	}

	_, placeholders, args := bulkKeys(things, 1)
	in := strings.Join(placeholders, ", ")

	// Open `blocks` predecessors, keyed by target with the offending source ids
	// (the reasons a blocked target derives that way).
	openBlockers := make(map[string][]string, len(things))
	blockedQ := `SELECT e.target_id, e.source_id FROM edges_live e
	      JOIN things_live src ON src.id = e.source_id
	      WHERE e.type = ` + sqlEnum(EdgeTypeBlocks) + `
	        AND src.status NOT IN (` + terminalStatusSQL + `)
	        AND e.target_id IN (` + in + `)`
	if err := Query(conn, blockedQ, func(stmt *sqlite.Stmt) error {
		tid := stmt.ColumnText(0)
		openBlockers[tid] = append(openBlockers[tid], stmt.ColumnText(1))
		return nil
	}, args...); err != nil {
		return err
	}

	// Open `child_of` children — decomposition unfinished.
	openChildren := make(map[string][]string, len(things))
	childQ := `SELECT e.target_id, e.source_id FROM edges_live e
	      JOIN things_live c ON c.id = e.source_id
	      WHERE e.type = ` + sqlEnum(EdgeTypeChildOf) + `
	        AND c.status NOT IN (` + terminalStatusSQL + `)
	        AND e.target_id IN (` + in + `)`
	if err := Query(conn, childQ, func(stmt *sqlite.Stmt) error {
		tid := stmt.ColumnText(0)
		openChildren[tid] = append(openChildren[tid], stmt.ColumnText(1))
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

	// Open `addresses` addressers — already being worked by other work.
	openAddressers := make(map[string][]string, len(things))
	addresserQ := `SELECT e.target_id, e.source_id FROM edges_live e
	      JOIN things_live a ON a.id = e.source_id
	      WHERE e.type = ` + sqlEnum(EdgeTypeAddresses) + `
	        AND a.status NOT IN (` + terminalStatusSQL + `)
	        AND e.target_id IN (` + in + `)`
	if err := Query(conn, addresserQ, func(stmt *sqlite.Stmt) error {
		tid := stmt.ColumnText(0)
		openAddressers[tid] = append(openAddressers[tid], stmt.ColumnText(1))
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
			openBlockers:   openBlockers[id],
			openChildren:   openChildren[id],
			openAddressers: openAddressers[id],
			containerDone:  containerDone[id],
			// evidenceClosed is gated on no outcome — only evidence reads as addressed.
			evidenceClosed: things[i].Outcome == "" && evidenceClosed[id],
		}
		things[i].Frontier, things[i].FrontierReasons = deriveFrontier(things[i], d)
	}
	return nil
}
