package db

import (
	"fmt"
	"slices"
	"time"

	"zombiezen.com/go/sqlite"

	"github.com/michaeldwan/things/internal/id"
	"github.com/michaeldwan/things/internal/provenance"
)

// Verdict is the vocabulary a reviewer stamps onto a goal. approved and
// achieved bless a goal forward a gate; rejected and unmet drop it back one
// (see goals_current, migration 019). "declared" is not a stamp verdict — it
// is the derived state of a goal that has never been stamped — so these four
// are the complete accepted set.
type Verdict string

const (
	VerdictApproved Verdict = "approved"
	VerdictRejected Verdict = "rejected"
	VerdictAchieved Verdict = "achieved"
	VerdictUnmet    Verdict = "unmet"
)

var validVerdicts = []Verdict{VerdictApproved, VerdictRejected, VerdictAchieved, VerdictUnmet}

// ValidVerdicts returns the canonical stamp-verdict enum.
func ValidVerdicts() []string { return enumStrings(validVerdicts) }

func isValidVerdict(v Verdict) bool { return slices.Contains(validVerdicts, v) }

// Stamp is one append-only verdict on a goal — the review-trail row
// goals_current derives a goal's state and staleness from. actor/session/host
// are stamped from the process, the same provenance source things and
// comments use, never passed in by the caller. bound_digest is the goal's
// content_digest at stamp time, set by CreateStamp (never caller-supplied); a
// later edit changes the goal's digest but not this bound copy, so is_stale =
// content_digest != bound_digest. WriteOrder is a synced local sequence that
// makes the latest-stamp projection follow write order when timestamps tie.
type Stamp struct {
	ID         string `json:"id"`
	GoalID     string `json:"goal_id"`
	Verdict    string `json:"verdict"`
	Note       string `json:"note,omitempty"`
	Actor      string `json:"actor,omitempty"`
	Session    string `json:"session,omitempty"`
	Host       string `json:"host,omitempty"`
	WriteOrder int64  `json:"write_order"`
	CreatedAt  string `json:"created_at"`
}

// CreateStampParams holds the content of a new stamp: the reviewer's verdict
// and an optional free-text note (the reject/unmet rationale). Provenance
// (actor, session, host) and bound_digest are never params — see Stamp.
type CreateStampParams struct {
	Verdict Verdict `json:"verdict"`
	Note    string  `json:"note,omitempty"`
}

// CreateStamp lands a stamp on goalID: one verdict, carrying actor/session/host
// provenance read directly from the process. goalID must name a live goal —
// resolving a prefix to that id (GetGoalByPrefix) is the CLI's job; CreateStamp
// re-checks liveness itself so any caller (a $ref, a direct db consumer) gets
// the same nonexistent-or-tombstoned guard. bound_digest is not caller-supplied
// either: CreateStamp binds it to the goal's current content_digest — the copy
// the stamp blessed — so a later edit that changes the goal's digest reads stale
// against this frozen value.
func CreateStamp(conn *sqlite.Conn, goalID string, p CreateStampParams) (Stamp, error) {
	if !isValidVerdict(p.Verdict) {
		return Stamp{}, &ValidationError{
			Field:   "verdict",
			Message: fmt.Sprintf("must be one of %v (got %q)", ValidVerdicts(), p.Verdict),
		}
	}

	var boundDigest []byte
	found := false
	if err := QueryRow(conn,
		"SELECT content_digest FROM goals WHERE id = ? AND deleted_at IS NULL",
		func(stmt *sqlite.Stmt) error {
			found = true
			boundDigest = make([]byte, stmt.ColumnLen(0))
			stmt.ColumnBytes(0, boundDigest)
			return nil
		},
		goalID,
	); err != nil {
		return Stamp{}, fmt.Errorf("check goal: %w", err)
	}
	if !found {
		return Stamp{}, &NotFoundError{Kind: KindGoal, ID: goalID}
	}

	nowMs := time.Now().UnixMilli()
	writeOrder, err := nextStampWriteOrder(conn)
	if err != nil {
		return Stamp{}, err
	}
	stampID := id.New()
	actor := provenance.CurrentActor()
	session := provenance.CurrentSession()
	host := provenance.CurrentHost()

	if err := Exec(conn,
		"INSERT INTO stamps (id, goal_id, verdict, note, actor, session, host, bound_digest, write_order, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
		stampID, goalID, string(p.Verdict), p.Note, actor, session, host, boundDigest, writeOrder, nowMs,
	); err != nil {
		return Stamp{}, fmt.Errorf("create stamp: %w", err)
	}

	return Stamp{
		ID:         stampID,
		GoalID:     goalID,
		Verdict:    string(p.Verdict),
		Note:       p.Note,
		Actor:      actor,
		Session:    session,
		Host:       host,
		WriteOrder: writeOrder,
		CreatedAt:  FormatMS(nowMs),
	}, nil
}

// nextStampWriteOrder returns the next synced stamp sequence. It is global to
// the local store rather than per goal, so a write after syncing remote history
// is ordered after every stamp the writer has seen. Concurrent offline writes
// have no shared insertion order; created_at and then id only break that tie.
func nextStampWriteOrder(conn *sqlite.Conn) (int64, error) {
	var writeOrder int64
	err := QueryRow(conn,
		"SELECT COALESCE(MAX(write_order), 0) + 1 FROM stamps",
		func(stmt *sqlite.Stmt) error {
			writeOrder = stmt.ColumnInt64(0)
			return nil
		},
	)
	if err != nil {
		return 0, fmt.Errorf("next stamp write order: %w", err)
	}
	return writeOrder, nil
}
