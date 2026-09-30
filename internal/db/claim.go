package db

import (
	"crypto/rand"
	"encoding/base32"
	"fmt"
	"strings"
	"time"

	"zombiezen.com/go/sqlite"
)

// Claim is a runtime fact: someone is working thing_id right now. It lives in
// its own local table (claims), keyed by thing_id. A live claim drives
// Thing.Claimed (a signal alongside the derived frontier, not inside it — see
// migration 032's things_frontier view) and excludes the thing from `things
// ready` by default (ready.go).
//
// A claim is held by an opaque holder string, which admission compares and
// nothing displays. The CLI's holder is its session (SetClaim); the MCP server,
// which has no session, holds a claim by a token it mints (SetClaimByToken).
// Session and ClaimedBy record who claimed, for display. Token is set only on
// the result of SetClaimByToken — reads (GetClaim, show, the web API) never
// return it.
type Claim struct {
	ThingID   string `json:"thing_id"`
	ClaimedBy string `json:"claimed_by,omitempty"`
	Session   string `json:"session,omitempty"`
	ClaimedAt string `json:"claimed_at"`
	Token     string `json:"token,omitempty"`
}

// claimColumns deliberately omits holder: no read returns it.
const claimColumns = "thing_id, claimed_by, session, claimed_at"

func scanClaim(stmt *sqlite.Stmt) Claim {
	return Claim{
		ThingID:   stmt.ColumnText(0),
		ClaimedBy: stmt.ColumnText(1),
		Session:   stmt.ColumnText(2),
		ClaimedAt: FormatMS(stmt.ColumnInt64(3)),
	}
}

// claimant is who a claim is being written for: holder is compared for
// admission, and claimedBy and session are recorded for display.
type claimant struct {
	holder    string
	claimedBy string
	session   string
}

// claimTokenPrefix marks a minted claim token, so a token can't be mistaken for
// a thing id or a session.
const claimTokenPrefix = "claim_"

// claimTokenEncoding is lowercase Crockford base32 (the id package's alphabet),
// unpadded: 16 random bytes encode to 26 characters.
var claimTokenEncoding = base32.NewEncoding("0123456789abcdefghjkmnpqrstvwxyz").WithPadding(base32.NoPadding)

// claimTokenLen is the length of a minted token: the prefix plus 16 random
// bytes in claimTokenEncoding.
var claimTokenLen = len(claimTokenPrefix) + claimTokenEncoding.EncodedLen(16)

// NewClaimToken mints a claim token: "claim_" followed by 128 bits from
// crypto/rand. SetClaimByToken calls it when the caller presents no token.
func NewClaimToken() string {
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return claimTokenPrefix + claimTokenEncoding.EncodeToString(b)
}

// validateClaimToken rejects a presented token that NewClaimToken could not have
// minted, so a placeholder a model invents ("none", a thing id) is refused
// rather than silently becoming a holder another caller could also invent.
func validateClaimToken(token string) error {
	rest, ok := strings.CutPrefix(token, claimTokenPrefix)
	if ok && len(token) == claimTokenLen {
		if _, err := claimTokenEncoding.DecodeString(rest); err == nil {
			return nil
		}
	}
	return &ValidationError{
		Field:   "token",
		Message: fmt.Sprintf("%q is not a claim token: pass the token a claim returned, or none to mint one", token),
	}
}

// SetClaim upserts and returns the claim on thingID, held by the caller's
// session (the process's, unless WithIdentity attached another) and stamped now. This is the
// CLI's claim. A claim is a coordination lease, not a lifecycle gate: admission
// rejects only when a live claim has a different holder (ClaimHeldError). It
// never checks the thing's blocked/ready state — claiming a blocked plan to
// drive its closure is legitimate. It does reject a terminal (done/canceled)
// thing: there is nothing left to work. Re-claiming a thing the session already
// holds is idempotent and succeeds — the upsert re-stamps claimed_at, so the
// only claim a write ever overwrites is the same holder's own.
// Unlike UpdateThing, this writes only the claims table — it does not touch the
// thing's own updated_at/updated_by, so claiming never looks like an edit.
func SetClaim(conn *sqlite.Conn, thingID string) (Claim, error) {
	return setClaimAs(conn, thingID, sessionFor(conn))
}

// setClaimAs is SetClaim with the session supplied rather than read from the
// process environment. The seam exists because the process's session is
// process-global env, which a test racing two callers that carry distinct
// sessions cannot express.
func setClaimAs(conn *sqlite.Conn, thingID, session string) (Claim, error) {
	return setClaim(conn, thingID, claimant{
		holder:    session,
		claimedBy: actorFor(conn),
		session:   session,
	})
}

// SetClaimByToken claims thingID for a caller with no session — the MCP server.
// The claim is held by a token instead: with token empty it mints one
// (NewClaimToken); otherwise token must be one a previous claim returned.
// claimedBy names the claiming agent for display. The returned Claim carries
// the token, which the caller hands back to re-claim (idempotent, as a session
// re-claiming is) or to release (ClearClaimByToken). Anyone claiming with a
// different token, or with none, gets ClaimHeldError. Admission is otherwise
// SetClaim's.
//
// A token is a holder the way a session is: it isn't bound to one thing, so a
// caller may present the same token to claim several things.
func SetClaimByToken(conn *sqlite.Conn, thingID, token, claimedBy string) (Claim, error) {
	if token == "" {
		token = NewClaimToken()
	} else if err := validateClaimToken(token); err != nil {
		return Claim{}, fmt.Errorf("set claim %q: %w", thingID, err)
	}
	claim, err := setClaim(conn, thingID, claimant{holder: token, claimedBy: claimedBy})
	if err != nil {
		return Claim{}, err
	}
	claim.Token = token
	return claim, nil
}

func setClaim(conn *sqlite.Conn, thingID string, c claimant) (Claim, error) {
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
		// Known gap: the process's session reads "" when no session env is
		// set (see internal/provenance). Two different CLI callers that both carry
		// no session signal compare equal here and pass as a same-holder re-claim,
		// silently overwriting each other's lease instead of colliding as
		// held-by-another. The invariant only holds between callers that carry a
		// real session id or a token. Filed as things id 6ycsq5ax's lease/mutex
		// follow-up.
		if err := checkHolder(conn, thingID, c.holder); err != nil {
			return err
		}
		return QueryRow(conn,
			`INSERT INTO claims (thing_id, holder, claimed_by, session, claimed_at) VALUES (?, ?, ?, ?, ?)
			 ON CONFLICT (thing_id) DO UPDATE SET
			   holder     = excluded.holder,
			   claimed_by = excluded.claimed_by,
			   session    = excluded.session,
			   claimed_at = excluded.claimed_at
			 RETURNING `+claimColumns,
			func(stmt *sqlite.Stmt) error {
				claim = scanClaim(stmt)
				return nil
			},
			thingID, c.holder, c.claimedBy, c.session, nowMs,
		)
	})
	if err != nil {
		return Claim{}, fmt.Errorf("set claim %q: %w", thingID, err)
	}
	return claim, nil
}

// checkHolder returns ClaimHeldError when thingID has a live claim whose holder
// is not holder. An unclaimed thing passes. Callers run it inside WithTx, whose
// IMMEDIATE transaction keeps the check and the write that follows from
// interleaving with another caller's.
func checkHolder(conn *sqlite.Conn, thingID, holder string) error {
	var existingHolder, claimedBy, session string
	found := false
	err := QueryRow(conn,
		"SELECT holder, claimed_by, session FROM claims_live WHERE thing_id = ?",
		func(stmt *sqlite.Stmt) error {
			existingHolder = stmt.ColumnText(0)
			claimedBy = stmt.ColumnText(1)
			session = stmt.ColumnText(2)
			found = true
			return nil
		},
		thingID,
	)
	if err != nil {
		return fmt.Errorf("claim holder %q: %w", thingID, err)
	}
	if found && existingHolder != holder {
		return &ClaimHeldError{ThingID: thingID, ClaimedBy: claimedBy, Session: session}
	}
	return nil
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
// from a holder that is long gone.
func ClearClaim(conn *sqlite.Conn, thingID string) error {
	if err := Exec(conn, "DELETE FROM claims WHERE thing_id = ?", thingID); err != nil {
		return fmt.Errorf("clear claim %q: %w", thingID, err)
	}
	return nil
}

// ClearClaimByToken releases thingID's claim for the caller holding it by
// token. It removes the claim only when token is its holder: a claim held by
// anyone else is left in place and reported as ClaimHeldError, so a stale token
// can't drop a claim someone else has since taken. An unclaimed thing is a no-op,
// as with ClearClaim. ClearClaim, by id alone, still drops any holder's claim —
// that is how a lost token is recovered.
func ClearClaimByToken(conn *sqlite.Conn, thingID, token string) error {
	if err := validateClaimToken(token); err != nil {
		return fmt.Errorf("clear claim %q: %w", thingID, err)
	}
	err := WithTx(conn, func() error {
		if err := checkHolder(conn, thingID, token); err != nil {
			return err
		}
		return Exec(conn, "DELETE FROM claims WHERE thing_id = ?", thingID)
	})
	if err != nil {
		return fmt.Errorf("clear claim %q: %w", thingID, err)
	}
	return nil
}

// GetClaim returns the claim on thingID. ok=false means thingID is not
// currently claimed — a normal result, not a NotFoundError.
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
