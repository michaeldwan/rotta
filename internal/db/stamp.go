package db

import (
	"fmt"
	"slices"
	"strings"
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

// blankHalfGatedVerdicts are the verdicts CreateStamp requires a non-blank
// outcome+verification for. approved/achieved bless a goal forward a gate
// (see the Verdict doc comment) and so are gated on their face. unmet's
// meaning is backward — it drops an achieved goal back to approved — but
// goals_current reads a fresh unmet stamp at state approved (migration 019),
// and CreateStamp binds the goal's current text, so stamping unmet on a goal
// that was never achieved has the same effect as
// approving it: it would leak a one-sided goal into the approved state the
// guard exists to refuse. rejected is exempt: it drops a goal to declared,
// the state a one-sided goal is already allowed to sit in, so it must still
// succeed on a one-sided goal — that is how it gets sent back for repair.
var blankHalfGatedVerdicts = []Verdict{VerdictApproved, VerdictAchieved, VerdictUnmet}

// ValidVerdicts returns the canonical stamp-verdict enum.
func ValidVerdicts() []string { return enumStrings(validVerdicts) }

func isValidVerdict(v Verdict) bool { return slices.Contains(validVerdicts, v) }

func isBlankHalfGated(v Verdict) bool { return slices.Contains(blankHalfGatedVerdicts, v) }

// Stamp is one append-only verdict on a goal — the review-trail row
// goals_current derives a goal's state from. Actor and session are stamped from
// the process, the same provenance source things and comments use, never passed
// in by the caller. CreateStamp binds the goal's current content digest, so a
// later edit to the goal's text voids the verdict and the goal reads declared
// again. WriteOrder is a local sequence that makes the latest-stamp projection
// follow write order when timestamps tie.
type Stamp struct {
	ID          string `json:"id"`
	GoalID      string `json:"goal_id"`
	Verdict     string `json:"verdict"`
	Description string `json:"description,omitempty"`
	Actor       string `json:"actor,omitempty"`
	Session     string `json:"session,omitempty"`
	WriteOrder  int64  `json:"write_order"`
	CreatedAt   string `json:"created_at"`
}

// CreateStampParams holds the content of a new stamp: the reviewer's verdict
// and an optional free-text description (the reject/unmet rationale).
// Provenance and the content-digest binding are never params — see Stamp.
type CreateStampParams struct {
	Verdict     Verdict `json:"verdict"`
	Description string  `json:"description,omitempty"`
}

// CreateStamp lands a stamp on goalID: one verdict, carrying actor/session
// provenance read directly from the process. goalID must name a live goal —
// resolving a prefix to that id (GetGoalByPrefix) is the CLI's job; CreateStamp
// re-checks liveness itself so any caller (a $ref, a direct db consumer) gets
// the same nonexistent-or-tombstoned guard. The digest binding is not
// caller-supplied either: CreateStamp captures the goal's current content
// digest, and goals_current compares that frozen value to the current one on
// every read.
func CreateStamp(conn *sqlite.Conn, goalID string, p CreateStampParams) (Stamp, error) {
	if !isValidVerdict(p.Verdict) {
		return Stamp{}, &ValidationError{
			Field:   "verdict",
			Message: fmt.Sprintf("must be one of %v (got %q)", ValidVerdicts(), p.Verdict),
		}
	}

	var boundDigest []byte
	var outcome, verification string
	found := false
	if err := QueryRow(conn,
		`SELECT g.content_digest, g.outcome, g.verification
		 FROM goals g
		 WHERE g.id = ? AND g.deleted_at IS NULL`,
		func(stmt *sqlite.Stmt) error {
			found = true
			boundDigest = make([]byte, stmt.ColumnLen(0))
			stmt.ColumnBytes(0, boundDigest)
			outcome = stmt.ColumnText(1)
			verification = stmt.ColumnText(2)
			return nil
		},
		goalID,
	); err != nil {
		return Stamp{}, fmt.Errorf("check goal: %w", err)
	}
	if !found {
		return Stamp{}, &NotFoundError{Kind: KindGoal, ID: goalID}
	}

	// approved/achieved bless the goal as finishable, so both halves must
	// actually say something — a goal that says only half of it (or nothing)
	// can't be approved. unmet is gated too: the stamp written here binds the
	// goal's current text, so goals_current reads it at state approved — a
	// blank-half unmet would land the state the guard refuses for approved
	// itself. rejected
	// stays exempt: it drops the goal to declared, so sending a one-sided
	// goal back for repair must still work.
	if isBlankHalfGated(p.Verdict) {
		blankOutcome := strings.TrimSpace(outcome) == ""
		blankVerification := strings.TrimSpace(verification) == ""
		switch {
		case blankOutcome && blankVerification:
			return Stamp{}, &ValidationError{
				Field:   "verdict",
				Message: fmt.Sprintf("cannot stamp %q: goal has a blank outcome and a blank verification", p.Verdict),
			}
		case blankOutcome:
			return Stamp{}, &ValidationError{
				Field:   "verdict",
				Message: fmt.Sprintf("cannot stamp %q: goal has a blank outcome", p.Verdict),
			}
		case blankVerification:
			return Stamp{}, &ValidationError{
				Field:   "verdict",
				Message: fmt.Sprintf("cannot stamp %q: goal has a blank verification", p.Verdict),
			}
		}
	}

	nowMs := time.Now().UnixMilli()
	writeOrder, err := nextStampWriteOrder(conn)
	if err != nil {
		return Stamp{}, err
	}
	stampID := id.New()
	actor := provenance.CurrentActor()
	session := provenance.CurrentSession()

	if err := Exec(conn,
		`INSERT INTO stamps
		 (id, goal_id, verdict, description, actor, session, bound_digest, write_order, created_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		stampID,
		goalID,
		string(p.Verdict),
		p.Description,
		actor,
		session,
		boundDigest,
		writeOrder,
		nowMs,
	); err != nil {
		return Stamp{}, fmt.Errorf("create stamp: %w", err)
	}

	return Stamp{
		ID:          stampID,
		GoalID:      goalID,
		Verdict:     string(p.Verdict),
		Description: p.Description,
		Actor:       actor,
		Session:     session,
		WriteOrder:  writeOrder,
		CreatedAt:   FormatMS(nowMs),
	}, nil
}

// nextStampWriteOrder returns the next stamp sequence. It is global to the local
// store rather than per goal, so every later local write sorts after earlier
// history when timestamps tie.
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
