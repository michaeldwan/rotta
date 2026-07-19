package db

import (
	"fmt"
	"time"

	"github.com/michaeldwan/things/internal/provenance"
	"zombiezen.com/go/sqlite"
)

// Claim is a runtime fact: someone is working thing_id right now. It lives in
// its own local table (claims), keyed by thing_id — session and time are
// meaningful only on the machine that made the claim. A live claim drives
// Thing.Claimed (a signal alongside the derived frontier, not inside it — see
// migration 032's things_frontier view) and excludes the thing from `things
// ready` (ready.go).
type Claim struct {
	ThingID   string `json:"thing_id"`
	Session   string `json:"session,omitempty"`
	ClaimedAt string `json:"claimed_at"`
}

const claimColumns = "thing_id, session, claimed_at"

func scanClaim(stmt *sqlite.Stmt) Claim {
	return Claim{
		ThingID:   stmt.ColumnText(0),
		Session:   stmt.ColumnText(1),
		ClaimedAt: FormatMS(stmt.ColumnInt64(2)),
	}
}

// SetClaim upserts and returns the claim on thingID — session from the current
// process (provenance.CurrentSession), stamped now. A claim is a coordination
// lease, not a lifecycle gate: admission rejects only when a live claim is
// held by a different session (ClaimHeldError). It never checks the thing's
// blocked/ready state — claiming a blocked plan to drive its closure is
// legitimate. It does reject a terminal (done/canceled) thing: there is
// nothing left to work. Re-claiming a thing the session already holds is
// idempotent and succeeds — the upsert re-stamps claimed_at, so the only
// claim a write ever overwrites is that same session's own.
// Unlike UpdateThing, this writes only the claims table — it does not touch the
// thing's own updated_at/updated_by, so claiming never looks like an edit.
func SetClaim(conn *sqlite.Conn, thingID string) (Claim, error) {
	return setClaimAs(conn, thingID, provenance.CurrentSession())
}

// setClaimAs is SetClaim with the session supplied rather than read from the
// process environment. SetClaim is the only production caller; the seam exists
// because provenance.CurrentSession() reads process-global env, which a test
// racing two callers that carry distinct sessions cannot express.
func setClaimAs(conn *sqlite.Conn, thingID, session string) (Claim, error) {
	nowMs := time.Now().UnixMilli()
	var claim Claim
	err := WithTx(conn, func() error {
		status, found, err := thingStatus(conn, thingID)
		if err != nil {
			return err
		}
		if !found {
			return &NotFoundError{Kind: KindThing, ID: thingID}
		}
		if isTerminalStatus(status) {
			return &ValidationError{
				Field:   "id",
				Message: fmt.Sprintf("%s is %s: a terminal thing cannot be claimed", thingID, status),
			}
		}
		existing, ok, err := GetClaim(conn, thingID)
		if err != nil {
			return err
		}
		// Known gap: provenance.CurrentSession() reads "" when no session env is
		// set (see internal/provenance). Two different callers that both carry no
		// session signal compare equal here and pass as a same-session re-claim,
		// silently overwriting each other's lease instead of colliding as
		// held-by-another. The invariant only holds between callers that carry a
		// real session id. Filed as things id 6ycsq5ax's lease/mutex follow-up.
		if ok && existing.Session != session {
			return &ClaimHeldError{ThingID: thingID, Holder: existing.Session}
		}
		return QueryRow(conn,
			`INSERT INTO claims (thing_id, session, claimed_at) VALUES (?, ?, ?)
			 ON CONFLICT (thing_id) DO UPDATE SET
			   session    = excluded.session,
			   claimed_at = excluded.claimed_at
			 RETURNING `+claimColumns,
			func(stmt *sqlite.Stmt) error {
				claim = scanClaim(stmt)
				return nil
			},
			thingID, session, nowMs,
		)
	})
	if err != nil {
		return Claim{}, fmt.Errorf("set claim %q: %w", thingID, err)
	}
	return claim, nil
}

// thingStatus reads thingID's raw status without the frontier hydration
// GetThing performs — SetClaim only needs to know whether the thing is
// terminal, not its full derived view.
func thingStatus(conn *sqlite.Conn, thingID string) (Status, bool, error) {
	var status Status
	found := false
	err := QueryRow(conn,
		"SELECT status FROM things_live WHERE id = ?",
		func(stmt *sqlite.Stmt) error {
			status = Status(stmt.ColumnText(0))
			found = true
			return nil
		},
		thingID,
	)
	if err != nil {
		return "", false, fmt.Errorf("thing status %q: %w", thingID, err)
	}
	return status, found, nil
}

// ClearClaim removes the claim on thingID, if any. No-op (not an error) when
// thingID has no live claim. A hard delete: claims carry no soft-delete columns.
//
// Besides `things release`, every path that closes or deletes a thing calls this
// in the same transaction — a claim never outlives the work. Otherwise a closed
// thing would keep reporting a holder, and reopening it would resurrect a lease
// from a session that is long gone.
func ClearClaim(conn *sqlite.Conn, thingID string) error {
	if err := Exec(conn, "DELETE FROM claims WHERE thing_id = ?", thingID); err != nil {
		return fmt.Errorf("clear claim %q: %w", thingID, err)
	}
	return nil
}

// GetClaim returns the claim on thingID. ok=false means thingID is not
// currently claimed — a normal result, not a NotFoundError, mirroring
// GetFacet's shape for "declared or not."
func GetClaim(conn *sqlite.Conn, thingID string) (Claim, bool, error) {
	var c Claim
	found := false
	err := QueryRow(conn,
		"SELECT "+claimColumns+" FROM claims_live WHERE thing_id = ?",
		func(stmt *sqlite.Stmt) error {
			c = scanClaim(stmt)
			found = true
			return nil
		},
		thingID,
	)
	if err != nil {
		return Claim{}, false, fmt.Errorf("get claim %q: %w", thingID, err)
	}
	return c, found, nil
}
