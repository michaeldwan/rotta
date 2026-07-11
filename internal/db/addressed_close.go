package db

import (
	"fmt"

	"zombiezen.com/go/sqlite"

	"github.com/michaeldwan/things/internal/provenance"
)

// CascadedResolution reports one evidence thing auto-closed by the
// addressed-evidence cascade: the id set done, its new status, and a
// human-readable reason naming the addresser that completed its closure. It is
// operation metadata surfaced in a mutation's output (update's ClosureOutcome,
// link's return), never stored thing state.
//
// Note the wording split, by design: the reason surfaced here is "addressed by
// <id>", while the status-change comment homed on the evidence reads "resolved by
// <id>". The output narrates cause (what addressed it); the stored comment
// narrates effect (the transition it triggered).
type CascadedResolution struct {
	ID     string `json:"id"`
	Status Status `json:"status"`
	Reason string `json:"reason"`
}

// resolveAddressedEvidence auto-materializes an addressed piece of evidence to
// done in the current transaction. It reuses frontier's evidence-closure
// rule via the things_frontier view's evidence_closed signal — evidence (no
// goals), ≥1 non-canceled addresser, all done — so the stored auto-close can
// never diverge from the derived `addressed` backstop. When the target qualifies it writes status=done,
// keeps the addresses edge for provenance, and homes a synthesized "resolved by
// <addresser>" status-change comment. Targets with goals carry their own
// acceptance bar and never qualify (evidenceClosed only fires for goalless
// things), so they are never auto-closed.
//
// addresserID is the addresser whose landing done triggered the recompute; it
// names both the stored comment and the reported reason. Returns a non-nil
// resolution when it closed the target, nil when the target is not closable
// evidence. Callers invoke it inside their own WithTx so the close commits or
// rolls back atomically with the triggering write.
func resolveAddressedEvidence(conn *sqlite.Conn, targetID, addresserID string, nowMs int64) (*CascadedResolution, error) {
	target, err := GetThing(conn, targetID)
	if err != nil {
		return nil, err
	}
	// evidence_closed only fires for goalless, fully-addressed evidence. The
	// explicit terminal check keeps an already-closed target from re-closing (and
	// re-narrating), which evidence_closed alone wouldn't prevent.
	closed, err := evidenceClosedForThing(conn, targetID)
	if err != nil {
		return nil, err
	}
	if isTerminalStatus(target.Status) || !closed {
		return nil, nil
	}

	// Respect the completion gate UpdateThing enforces on a manual done transition:
	// a thing may not be stored done with open child_of descendants. Evidence is
	// normally a childless leaf, but if it carries open decomposition, skip the
	// auto-close and leave it to the derived `addressed` backstop rather than write
	// a done row the manual path would reject.
	closure, err := AnalyzeChildClosure(conn, targetID)
	if err != nil {
		return nil, err
	}
	if len(closure.OpenDescendants) > 0 {
		return nil, nil
	}

	// The cascade closes this one evidence only; it does not recurse into evidence
	// this target might itself address (evidence addressing evidence is degenerate).
	// The derived `addressed` backstop covers any deeper chain uniformly.
	actor := provenance.CurrentActor()
	host := provenance.CurrentHost()
	session := provenance.CurrentSession()
	if err := Exec(conn,
		"UPDATE things SET status = ?, updated_at = ?, updated_by = ?, updated_host = ?, updated_session = ? WHERE id = ?",
		StatusDone, nowMs, actor, host, session, targetID,
	); err != nil {
		return nil, err
	}
	if _, err := CreateComment(conn, CreateCommentParams{
		Body:       fmt.Sprintf("resolved by %s", addresserID),
		FromStatus: target.Status,
		ToStatus:   StatusDone,
	}, []string{targetID}); err != nil {
		return nil, err
	}
	return &CascadedResolution{
		ID:     targetID,
		Status: StatusDone,
		Reason: fmt.Sprintf("addressed by %s", addresserID),
	}, nil
}

// addressedTargets returns the ids an addresser points at via live `addresses`
// edges, deterministically ordered. Used by UpdateThing's transition-to-done
// path to recompute each addressed target's evidence closure.
func addressedTargets(conn *sqlite.Conn, addresserID string) ([]string, error) {
	var ids []string
	err := Query(conn,
		`SELECT target_id FROM edges_live WHERE source_id = ? AND type = `+sqlEnum(EdgeTypeAddresses)+` ORDER BY target_id`,
		func(stmt *sqlite.Stmt) error {
			ids = append(ids, stmt.ColumnText(0))
			return nil
		},
		addresserID,
	)
	if err != nil {
		return nil, fmt.Errorf("addressed targets: %w", err)
	}
	return ids, nil
}
