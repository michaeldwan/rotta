package db

import (
	"cmp"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/invopop/jsonschema"
	"zombiezen.com/go/sqlite"

	"github.com/michaeldwan/things/internal/id"
	"github.com/michaeldwan/things/internal/provenance"
)

// MigratedGoalNote prefixes every goal minted by migration 018. It flags a
// goal whose text is legacy prose carried verbatim, so a reviewer re-frames it
// into a value-framed goal before approving. The migration SQL embeds this
// same literal; the migration test cross-checks the two so they can't drift.
const MigratedGoalNote = "[MIGRATED — replace with value-framed goals before approving]"

// Goal is one row fusing an outcome (a value-bearing fact) to its verification
// (how you confirm it), homed on exactly one thing. A thing has one or more
// goals, each addressable on its own.
//
// The fields from Verdict down are derived, not stored on the goal row: GetGoals
// reads them from the goals_current view, which joins each live goal to its
// latest live stamp. State is the gate the goal sits at right now
// (declared/approved/achieved) — the latest verdict with staleness folded in,
// so it can be read on its own: an edited goal reads declared (the approval is
// void), and an achievement whose committed subtree has moved reads approved
// (the achievement lapsed, the approval stands). HumanCheckable is a separate
// axis and does not appear here: it says who may stamp the goal, not how far
// along it is.
//
// IsStale says why a stamped goal fell back: the goal text differs from the
// digest that stamp bound, or an achieved stamp predates a change to the plan's
// committed subtree. IsContentStale is true only in the first case. A goal with
// no stamp reads State "declared", both stale flags false, and empty stamp
// provenance.
type Goal struct {
	ID           string `json:"id"`
	ThingID      string `json:"thing_id"`
	Outcome      string `json:"outcome"`
	Verification string `json:"verification"`
	// Position is the stored order. Local writes keep every thing's live goals
	// contiguous from 1 through N; reads sort by this column and id.
	Position int `json:"position"`
	// HumanCheckable marks a goal only a human can accept (visual, taste, a
	// user-facing call). It is authored, not derived. Its one derived effect is
	// in things_frontier: such a goal does not hold its plan out of reviewable,
	// because an agent can do nothing more about it and reviewable is how the
	// human finds it. The plan still cannot close until the goal is achieved, so
	// where a human_checkable goal is authored is where a run halts. Nothing
	// enforces who stamps it — the rule that the human's verdict comes first is
	// cooperative guidance in prime, not a gate.
	HumanCheckable bool   `json:"human_checkable"`
	CreatedAt      string `json:"created_at"`
	CreatedBy      string `json:"created_by,omitempty"`
	CreatedSession string `json:"created_session,omitempty"`
	UpdatedAt      string `json:"updated_at,omitempty"`
	UpdatedBy      string `json:"updated_by,omitempty"`

	// Derived from the latest live stamp via goals_current.
	Verdict        string `json:"verdict,omitempty"`
	State          string `json:"state"`
	IsStale        bool   `json:"is_stale"`
	IsContentStale bool   `json:"is_content_stale"`
	Note           string `json:"note,omitempty"`
	StampedAt      string `json:"stamped_at,omitempty"`
	StampActor     string `json:"stamp_actor,omitempty"`
	StampSession   string `json:"stamp_session,omitempty"`
}

// goalColumns is the base goal projection, positions 0..10, used by scanGoal
// for reads straight off the goals table (raw stored position, no ROW_NUMBER
// renumbering — the goals_current reads below inline their own column list so
// they can renumber position). content_digest is not read into Go — it is an
// internal staleness key the goals_current view compares, never surfaced.
// created_at/updated_at are INTEGER epoch-ms (like every other table), read with
// ColumnInt64 + FormatMS.
const goalColumns = "id, thing_id, outcome, verification, position, created_at, created_by, created_session, updated_at, updated_by, human_checkable"

// goalsCurrentColumns is the read projection over the goals_current view for
// the bulk (multi-thing) path: the stored base goal columns plus the derived
// review state, with position renumbered contiguous 1..N per thing. The view
// joins a materialized committed-subtree version, so this path doesn't walk each
// plan's descendants per goal read. Position plus id gives existing duplicate or
// gapped positions a stable order, and ROW_NUMBER PARTITION BY thing_id keeps
// each thing's sequence separate. Keep in lockstep with scanGoalCurrent and the
// goals_current view (views/goals_current.sql).
const goalsCurrentColumns = "id, thing_id, outcome, verification, " +
	"ROW_NUMBER() OVER (PARTITION BY thing_id ORDER BY position, id) AS position, " +
	"created_at, created_by, created_session, updated_at, updated_by, human_checkable, " +
	"verdict, state, is_stale, is_content_stale, note, stamped_at, stamp_actor, stamp_session"

// goalsCurrentReadColumns is the same projection for the single-thing path,
// where every row already shares one thing_id, so no PARTITION BY is needed:
// ROW_NUMBER() OVER (ORDER BY position, id) alone renumbers that thing's goals
// contiguous 1..N.
const goalsCurrentReadColumns = "id, thing_id, outcome, verification, " +
	"ROW_NUMBER() OVER (ORDER BY position, id) AS position, " +
	"created_at, created_by, created_session, updated_at, updated_by, human_checkable, " +
	"verdict, state, is_stale, is_content_stale, note, stamped_at, stamp_actor, stamp_session"

func scanGoal(stmt *sqlite.Stmt) Goal {
	return Goal{
		ID:             stmt.ColumnText(0),
		ThingID:        stmt.ColumnText(1),
		Outcome:        stmt.ColumnText(2),
		Verification:   stmt.ColumnText(3),
		Position:       int(stmt.ColumnInt64(4)),
		CreatedAt:      FormatMS(stmt.ColumnInt64(5)),
		CreatedBy:      stmt.ColumnText(6),
		CreatedSession: stmt.ColumnText(7),
		UpdatedAt:      FormatMS(stmt.ColumnInt64(8)),
		UpdatedBy:      stmt.ColumnText(9),
		HumanCheckable: stmt.ColumnInt64(10) != 0,
	}
}

// scanGoalCurrent scans a goals_current row: the base goal columns (positions
// 0..10, shared with scanGoal) plus the derived stamp state. stamped_at is NULL
// for a goal with no stamp, and FormatMS(0) renders that as an empty string.
func scanGoalCurrent(stmt *sqlite.Stmt) Goal {
	g := scanGoal(stmt)
	g.Verdict = stmt.ColumnText(11)
	g.State = stmt.ColumnText(12)
	g.IsStale = stmt.ColumnInt64(13) != 0
	g.IsContentStale = stmt.ColumnInt64(14) != 0
	g.Note = stmt.ColumnText(15)
	g.StampedAt = FormatMS(stmt.ColumnInt64(16))
	g.StampActor = stmt.ColumnText(17)
	g.StampSession = stmt.ColumnText(18)
	return g
}

// CreateGoalParams holds the content of a new goal. Provenance (created_by,
// session) is read directly from the process, not passed in — the same source
// the things identity columns and comments use.
type CreateGoalParams struct {
	Outcome        string `json:"outcome"`
	Verification   string `json:"verification"`
	HumanCheckable bool   `json:"human_checkable"`
}

// CreateGoal appends a goal to a thing. Position is assigned max+1 over the
// thing's live goals, so a new goal lands at the end of the ordered list; the
// first goal on a thing gets position 1.
// It owns its transaction so that a caller reaching this door directly still
// gets invariant 1 — AuthorGoals and ReconcileGoals register at their own
// entries, but this one is exported and reachable on its own. Called inside an
// existing transaction it nests as a savepoint, so the registration lands in
// that transaction's set and is checked once, at its commit.
func CreateGoal(conn *sqlite.Conn, thingID string, p CreateGoalParams) (Goal, error) {
	var g Goal
	err := WithTx(conn, func() error {
		if err := registerGoalTypeCheck(conn, thingID); err != nil {
			return err
		}
		position, err := nextGoalPosition(conn, thingID)
		if err != nil {
			return err
		}
		g, err = createGoalAtPosition(conn, thingID, p, position)
		return err
	})
	return g, err
}

func createGoalAtPosition(conn *sqlite.Conn, thingID string, p CreateGoalParams, position int) (Goal, error) {
	nowMs := time.Now().UnixMilli()
	actor := provenance.CurrentActor()
	g := Goal{
		ID:             id.New(),
		ThingID:        thingID,
		Outcome:        p.Outcome,
		Verification:   p.Verification,
		Position:       position,
		HumanCheckable: p.HumanCheckable,
		CreatedAt:      FormatMS(nowMs),
		CreatedBy:      actor,
		CreatedSession: provenance.CurrentSession(),
		UpdatedAt:      FormatMS(nowMs),
		UpdatedBy:      actor,
	}

	// content_digest is authored here, the one path that writes a goal's text, so
	// no trigger recomputes it. A stamp binds this same value; a mismatch is the
	// text-staleness half of goals_current's derived is_stale value.
	// human_checkable is deliberately outside the digest: it names who judges the
	// goal, not what the goal demands, so toggling it leaves a standing stamp fresh.
	if err := Exec(conn,
		"INSERT INTO goals (id, thing_id, outcome, verification, position, human_checkable, content_digest, created_at, created_by, created_session, updated_at, updated_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
		g.ID, g.ThingID, g.Outcome, g.Verification, g.Position, g.HumanCheckable, ContentDigest(g.Outcome, g.Verification), nowMs, g.CreatedBy, g.CreatedSession, nowMs, g.UpdatedBy,
	); err != nil {
		return Goal{}, fmt.Errorf("create goal: %w", err)
	}
	return g, nil
}

// nextGoalPosition returns the append position for a new goal on thingID: one
// past the highest live position, or 1 when the thing has no live goals.
// COALESCE(MAX(position), 0) + 1 keeps the first goal at position 1.
func nextGoalPosition(conn *sqlite.Conn, thingID string) (int, error) {
	var pos int
	err := Query(conn,
		"SELECT COALESCE(MAX(position), 0) + 1 FROM goals WHERE thing_id = ? AND deleted_at IS NULL",
		func(stmt *sqlite.Stmt) error {
			pos = int(stmt.ColumnInt64(0))
			return nil
		},
		thingID,
	)
	if err != nil {
		return 0, fmt.Errorf("next goal position: %w", err)
	}
	return pos, nil
}

// GoalDeclaration is one goal entry inside a new/update/apply payload. On create
// (new / apply's new op) it is a fresh authoring: outcome + verification, plus an
// optional explicit position. On update/apply it is a merge entry matched to a
// live goal by the optional ID:
//   - ID set + edit fields → edit that goal in place (see ReconcileGoals).
//   - ID unset → append a new declared goal (outcome + verification required).
//   - ID set + Remove → tombstone that goal only.
//   - ID set + Stamp → record a verdict on that goal (append-only history).
//
// It is the input shape (what a caller writes), distinct from Goal (what a read
// returns, with derived state). Outcome and verification are literal strings —
// goal prose has no {"@file":...} sentinel support yet, unlike a thing's
// body. Position is optional: omit it and goals take payload order; supply it
// to choose an insertion position.
type GoalDeclaration struct {
	// ID names a live goal on the thing to edit/remove/stamp. Absent → append.
	// A pointer so absent (append) stays distinct from any value. Merge-only:
	// the create paths reject it (see AuthorGoals).
	ID           *string `json:"id,omitempty"`
	Outcome      string  `json:"outcome"`
	Verification string  `json:"verification"`
	Position     *int    `json:"position,omitempty"`
	// HumanCheckable marks the goal as one only a human can accept. A pointer so
	// omission leaves the stored flag alone on a merge; setting it is a legal
	// edit on its own. It is outside content_digest, so toggling it never stales
	// a standing stamp.
	HumanCheckable *bool `json:"human_checkable,omitempty"`
	// Stamp, when set, records a verdict on the matched goal, inserted after any
	// field edit so it binds the post-edit content_digest. Merge-only.
	Stamp *StampInput `json:"stamp,omitempty"`
	// Remove tombstones the matched goal (ID required). Omission never deletes;
	// removal is always explicit. Merge-only.
	Remove bool `json:"remove,omitempty"`
}

// StampInput is a per-goal stamp nested in a GoalDeclaration merge entry: the
// same verdict + optional note the standalone stamp verb takes, folded into the
// goals payload. Provenance and both staleness bindings are filled by
// CreateStamp, never by the caller.
type StampInput struct {
	Verdict string `json:"verdict"`
	Note    string `json:"note,omitempty"`
}

// JSONSchemaExtend bounds a stamp entry: verdict is the closed enum, note is
// free text, both carry a description, and no other keys are accepted.
func (StampInput) JSONSchemaExtend(s *jsonschema.Schema) {
	s.AdditionalProperties = jsonschema.FalseSchema
	if p, ok := s.Properties.Get("verdict"); ok {
		p.Enum = stringsToEnum(ValidVerdicts())
		p.Description = "The reviewer's call on the matched goal. Always inserted, never updated — an append-only history row, distinct from a field edit's last-write-wins."
	}
	if p, ok := s.Properties.Get("note"); ok {
		p.Description = "Free text explaining the verdict — what was checked, what's missing on a rejected/unmet."
	}
	s.Required = []string{"verdict"}
}

// JSONSchemaExtend bounds a goal entry's reflected shape: outcome/verification
// are non-blank when present, position is a positive integer, and no other keys
// are accepted. outcome + verification are required only for an APPEND (no id):
// an edit targets a live goal by id and may carry either field alone (or none,
// when it only removes/stamps/repositions). The bare-id and unknown-id checks
// need live-goal state a static schema can't see, so they live in
// ReconcileGoals, not here.
func (GoalDeclaration) JSONSchemaExtend(s *jsonschema.Schema) {
	s.AdditionalProperties = jsonschema.FalseSchema
	for _, name := range []string{"outcome", "verification"} {
		if p, ok := s.Properties.Get(name); ok {
			p.Pattern = NonBlankPattern
		}
	}
	if p, ok := s.Properties.Get("position"); ok {
		p.Minimum = "1"
	}
	if p, ok := s.Properties.Get("human_checkable"); ok {
		p.Description = "Marks a goal only a human can accept — visual, taste, approval, a user-facing call. Such a goal never holds its plan out of reviewable (an agent can do nothing more about it), but the plan cannot be marked done until a human stamps it achieved. So where you put one is where the run halts for review. Never use it to defer work an agent could verify."
	}
	// id/stamp/remove are the merge fields: they only mean something against a
	// live goal on update/apply. `new` (and apply's `new` op) author fresh goals
	// and reject all three at runtime, so document that in-schema — the reflected
	// shape is shared across create and update, and without this a caller reading
	// the create schema has no signal these are merge-only.
	if p, ok := s.Properties.Get("id"); ok {
		p.Description = "Merge-only (update/apply): names a live goal to edit, remove, or stamp. Rejected on create — new authors fresh goals."
	}
	if p, ok := s.Properties.Get("stamp"); ok {
		p.Description = "Merge-only (update/apply): record a verdict on the matched goal, inserted after any field edit. Rejected on create."
	}
	if p, ok := s.Properties.Get("remove"); ok {
		p.Description = "Merge-only (update/apply): tombstone the matched goal (id required). Rejected on create."
	}
	// Reflection marks outcome/verification required (no omitempty, so an edit's
	// blank value still trips the non-blank pattern rather than vanishing). Drop
	// the unconditional requirement and re-impose it only when id is absent.
	s.Required = nil
	s.If = &jsonschema.Schema{Required: []string{"id"}}
	s.Then = &jsonschema.Schema{}
	s.Else = &jsonschema.Schema{Required: []string{"outcome", "verification"}}
}

// AuthorGoals writes decls as fresh goals on thingID, in the resolved
// declaration order (see orderGoalDeclarations), at contiguous positions
// 1..len(decls). It is the create authoring path (new / apply's new op): a fresh
// thing has no prior goals to match, so the merge-only fields (id, stamp, remove)
// are meaningless here and rejected — reconciliation lives on update/apply
// (ReconcileGoals). Runs in the caller's transaction.
func AuthorGoals(conn *sqlite.Conn, thingID string, decls []GoalDeclaration) error {
	// Invariant 1 registers here rather than in the callers, for the same reason
	// the non-blank guard below lives here: AuthorGoals is a db-layer entry any
	// caller reaches, and a caller that authored goals without registering the
	// check would skip the invariant in silence.
	if err := registerGoalTypeCheck(conn, thingID); err != nil {
		return err
	}
	for i, d := range decls {
		if d.ID != nil {
			return &ValidationError{Field: "goals.id", Message: "not accepted on create; goal ids are matched only on update/apply"}
		}
		if d.Stamp != nil {
			return &ValidationError{Field: "goals.stamp", Message: "not accepted on create; stamp a goal on update/apply once it exists"}
		}
		if d.Remove {
			return &ValidationError{Field: "goals.remove", Message: "not accepted on create; there is no goal to remove"}
		}
		// Mirrors reconcileAppend's non-blank guard: the CLI schema already
		// requires outcome/verification on create, but AuthorGoals is a db-layer
		// entry any caller reaches, so enforce it here too rather than trusting
		// the schema to have run first.
		if strings.TrimSpace(d.Outcome) == "" || strings.TrimSpace(d.Verification) == "" {
			return &ValidationError{Field: goalField(i, "outcome") + "," + goalField(i, "verification"), Message: "a goal needs a non-blank outcome and verification"}
		}
	}
	for _, d := range orderGoalDeclarations(decls) {
		if _, err := CreateGoal(conn, thingID, CreateGoalParams{
			Outcome:        d.Outcome,
			Verification:   d.Verification,
			HumanCheckable: d.HumanCheckable != nil && *d.HumanCheckable,
		}); err != nil {
			return err
		}
	}
	return nil
}

// ReconcileGoals merges decls into thingID's live goals — the update/apply
// authoring path that replaced the tombstone-all + re-author branch. Each entry:
//   - id set, no other field → error (a bare id is a no-op typo, not a mutation).
//   - id set + Remove → tombstone that goal only; omission never deletes.
//   - id set + outcome/verification → in-place UPDATE of the named prose columns
//     and content_digest, so the goal re-opens as stale; a position-only or
//     human_checkable-only edit leaves outcome/verification untouched, so it
//     leaves the digest (and any standing approval) intact.
//   - id unset → append a fresh declared goal (outcome + verification required).
//   - Stamp (with or without an edit) → insert the verdict AFTER the field edit,
//     so it binds the post-edit content_digest ("revise and approve the
//     revision" atomically).
//
// An id that names no live goal on this thing errors ("unknown goal id"). Runs
// in the caller's transaction.
func ReconcileGoals(conn *sqlite.Conn, thingID string, decls []GoalDeclaration, nowMs int64, actor string) error {
	// An empty payload is a documented no-op — omission never deletes — so it
	// puts nothing in play. Returning before registration keeps it in the same
	// class as a title edit: a write that touches nothing invariant 1 cares
	// about must not revalidate a row that already violates it.
	if len(decls) == 0 {
		return nil
	}
	// Invariant 1 registers here, not in the caller — see AuthorGoals.
	if err := registerGoalTypeCheck(conn, thingID); err != nil {
		return err
	}
	live, err := liveGoalIDs(conn, thingID)
	if err != nil {
		return err
	}
	// A payload that names the same goal twice is contradictory (edit-then-remove,
	// remove-then-edit, edit-then-edit) — the entries would apply in array order
	// with no defined meaning, and a remove ahead of an edit would leave the edit
	// silently writing a tombstoned row. Reject the whole payload up front rather
	// than guard each entry against the others' side effects.
	seen := map[string]bool{}
	for i, d := range decls {
		if d.ID == nil {
			if err := reconcileAppend(conn, thingID, d, i, nowMs, actor); err != nil {
				return err
			}
			continue
		}
		goalID := *d.ID
		if seen[goalID] {
			return &ValidationError{Field: goalField(i, "id"), Message: fmt.Sprintf("goal id %q named more than once in one payload", goalID)}
		}
		seen[goalID] = true
		if !live[goalID] {
			return &ValidationError{Field: goalField(i, "id"), Message: fmt.Sprintf("unknown goal id %q on this thing", goalID)}
		}
		if err := reconcileMatched(conn, thingID, goalID, d, i, nowMs, actor); err != nil {
			return err
		}
	}
	return nil
}

// goalField renders a goals[i].<name> field path for a per-entry validation
// error, so a caller can point at the offending entry.
func goalField(i int, name string) string {
	return fmt.Sprintf("goals.%d.%s", i, name)
}

// reconcileAppend authors a no-id entry as a fresh declared goal. Remove/Stamp
// are meaningless without a goal to target, so they are rejected; outcome and
// verification must be non-blank (the schema enforces this on the CLI path, but
// ReconcileGoals is a db-layer entry any caller reaches).
func reconcileAppend(conn *sqlite.Conn, thingID string, d GoalDeclaration, i int, nowMs int64, actor string) error {
	if d.Remove {
		return &ValidationError{Field: goalField(i, "remove"), Message: "requires an id (there is no goal to remove without one)"}
	}
	if d.Stamp != nil {
		return &ValidationError{Field: goalField(i, "stamp"), Message: "requires an id (stamp an existing goal, not a fresh append)"}
	}
	if strings.TrimSpace(d.Outcome) == "" || strings.TrimSpace(d.Verification) == "" {
		return &ValidationError{Field: goalField(i, "outcome") + "," + goalField(i, "verification"), Message: "an appended goal needs a non-blank outcome and verification"}
	}

	position, err := nextGoalPosition(conn, thingID)
	if err != nil {
		return err
	}
	if d.Position != nil {
		if err := validateGoalPosition(*d.Position, position, goalField(i, "position")); err != nil {
			return err
		}
		if err := shiftGoalPositions(conn, thingID, *d.Position, "", nowMs, actor); err != nil {
			return err
		}
		position = *d.Position
	}
	_, err = createGoalAtPosition(conn, thingID, CreateGoalParams{
		Outcome:        d.Outcome,
		Verification:   d.Verification,
		HumanCheckable: d.HumanCheckable != nil && *d.HumanCheckable,
	}, position)
	return err
}

// reconcileMatched applies an id-matched entry to goalID: remove, or an in-place
// edit (prose, human_checkable, and/or position) followed by an optional stamp.
// A bare id (no edit field, no stamp, no remove) is an error.
func reconcileMatched(conn *sqlite.Conn, thingID, goalID string, d GoalDeclaration, i int, nowMs int64, actor string) error {
	hasEdit := d.Outcome != "" || d.Verification != "" || d.HumanCheckable != nil
	hasPos := d.Position != nil
	if d.Remove {
		if hasEdit || hasPos || d.Stamp != nil {
			return &ValidationError{Field: goalField(i, "remove"), Message: "remove is exclusive; drop the other fields on this entry"}
		}
		return removeGoal(conn, thingID, goalID, nowMs, actor)
	}
	if !hasEdit && !hasPos && d.Stamp == nil {
		return &ValidationError{Field: goalField(i, "id"), Message: "an id-only entry mutates nothing; add outcome/verification, human_checkable, position, stamp, or remove"}
	}
	if hasEdit || hasPos {
		if err := editGoalFields(conn, thingID, goalID, d, i, nowMs, actor); err != nil {
			return err
		}
	}
	if d.Stamp != nil {
		if _, err := CreateStamp(conn, goalID, CreateStampParams{Verdict: Verdict(d.Stamp.Verdict), Note: d.Stamp.Note}); err != nil {
			return err
		}
	}
	return nil
}

// editGoalFields applies a reorder first, then human_checkable, then any prose
// fields. A position-only or human_checkable-only edit touches neither
// outcome/verification nor content_digest, so a standing approval survives it; a
// prose edit recomputes content_digest from the post-edit text, which re-opens
// the goal (is_stale flips against the latest stamp's bound_digest).
func editGoalFields(conn *sqlite.Conn, thingID, goalID string, d GoalDeclaration, i int, nowMs int64, actor string) error {
	// Mirrors reconcileAppend's and AuthorGoals' non-blank guard: a field that is
	// present but whitespace-only is a real (blank) value and must be rejected. A
	// field left empty means "leave unchanged" (see the omit check below) and
	// must stay legal, so this only rejects whitespace, not omission.
	if d.Outcome != "" && strings.TrimSpace(d.Outcome) == "" {
		return &ValidationError{Field: goalField(i, "outcome"), Message: "outcome must not be blank"}
	}
	if d.Verification != "" && strings.TrimSpace(d.Verification) == "" {
		return &ValidationError{Field: goalField(i, "verification"), Message: "verification must not be blank"}
	}
	if d.Position != nil {
		if err := reorderGoal(conn, thingID, goalID, *d.Position, goalField(i, "position"), nowMs, actor); err != nil {
			return err
		}
	}
	// Its own statement because the prose update below runs only when outcome or
	// verification is present — a flag-only edit returns before it. The flag is
	// also outside ContentDigest by design (see CreateGoal), so nothing here
	// touches the digest a standing stamp bound.
	if d.HumanCheckable != nil {
		if err := Exec(conn,
			"UPDATE goals SET human_checkable = ?, updated_at = ?, updated_by = ? WHERE id = ?",
			*d.HumanCheckable, nowMs, actor, goalID); err != nil {
			return err
		}
	}
	if d.Outcome == "" && d.Verification == "" {
		return nil
	}

	// The digest is over both fields, but an edit may set only one. Read the
	// current row and overlay the provided fields so content_digest reflects the
	// text as it will stand after the write.
	outcome, verification, err := goalText(conn, goalID)
	if err != nil {
		return err
	}
	var sets []string
	var args []any
	if d.Outcome != "" {
		sets = append(sets, "outcome = ?")
		args = append(args, d.Outcome)
		outcome = d.Outcome
	}
	if d.Verification != "" {
		sets = append(sets, "verification = ?")
		args = append(args, d.Verification)
		verification = d.Verification
	}
	sets = append(sets, "content_digest = ?", "updated_at = ?", "updated_by = ?")
	args = append(args, ContentDigest(outcome, verification), nowMs, actor, goalID)
	return Exec(conn, "UPDATE goals SET "+strings.Join(sets, ", ")+" WHERE id = ?", args...)
}

// goalText reads a live goal's current outcome and verification, the inputs the
// content digest is computed over.
func goalText(conn *sqlite.Conn, goalID string) (outcome, verification string, err error) {
	err = QueryRow(conn, "SELECT outcome, verification FROM goals WHERE id = ? AND deleted_at IS NULL",
		func(stmt *sqlite.Stmt) error {
			outcome = stmt.ColumnText(0)
			verification = stmt.ColumnText(1)
			return nil
		}, goalID)
	if err != nil {
		return "", "", fmt.Errorf("goal text: %w", err)
	}
	return outcome, verification, nil
}

// removeGoal tombstones goalID and closes the gap it leaves in the stored order.
func removeGoal(conn *sqlite.Conn, thingID, goalID string, nowMs int64, actor string) error {
	position, err := goalPosition(conn, goalID)
	if err != nil {
		return err
	}
	if err := Exec(conn,
		"UPDATE goals SET deleted_at = ?, updated_at = ?, updated_by = ? WHERE id = ? AND deleted_at IS NULL",
		nowMs, nowMs, actor, goalID); err != nil {
		return err
	}
	return closeGoalGap(conn, thingID, position, nowMs, actor)
}

// reorderGoal moves goalID to the caller's requested display position, then
// renumbers every live goal on thingID to a contiguous 1..N in that new order.
//
// The caller's `position` is a display position -- the 1..N rank a reader sees,
// which the read views derive with ROW_NUMBER() OVER (ORDER BY position, id).
// Working in that ranked space keeps reordering correct for existing rows with
// duplicate or gapped stored positions. The final renumber repairs those stored
// positions as it goes.
func reorderGoal(conn *sqlite.Conn, thingID, goalID string, position int, field string, nowMs int64, actor string) error {
	ranked, err := liveGoalsRanked(conn, thingID)
	if err != nil {
		return err
	}
	if err := validateGoalPosition(position, len(ranked), field); err != nil {
		return err
	}
	cur := -1
	for i, g := range ranked {
		if g.ID == goalID {
			cur = i
			break
		}
	}
	if cur < 0 {
		return fmt.Errorf("reorder goal %s: not live on thing %s", goalID, thingID)
	}
	// position is 1-based; cur is a 0-based rank. Already in the requested slot.
	if position == cur+1 {
		return nil
	}
	// Lift goalID out of the ranked order and reinsert it at the requested slot.
	stored := make(map[string]int, len(ranked))
	rest := make([]string, 0, len(ranked)-1)
	for _, g := range ranked {
		stored[g.ID] = g.Position
		if g.ID != goalID {
			rest = append(rest, g.ID)
		}
	}
	dst := position - 1
	newOrder := make([]string, 0, len(ranked))
	newOrder = append(newOrder, rest[:dst]...)
	newOrder = append(newOrder, goalID)
	newOrder = append(newOrder, rest[dst:]...)
	for i, id := range newOrder {
		// Write only goals whose stored position differs from their contiguous
		// rank, while still repairing duplicate or gapped stored positions.
		if stored[id] == i+1 {
			continue
		}
		if err := Exec(conn,
			"UPDATE goals SET position = ?, updated_at = ?, updated_by = ? WHERE id = ?",
			i+1, nowMs, actor, id); err != nil {
			return err
		}
	}
	return nil
}

// goalRank is a live goal's id and its stored position, in display order.
type goalRank struct {
	ID       string
	Position int
}

// liveGoalsRanked returns the live goals on thingID in display order — ORDER BY
// position, id — the same order the read views rank with ROW_NUMBER(), each with
// its raw stored position so reorderGoal can skip rows already at their rank.
func liveGoalsRanked(conn *sqlite.Conn, thingID string) ([]goalRank, error) {
	var ranked []goalRank
	err := Query(conn,
		"SELECT id, position FROM goals WHERE thing_id = ? AND deleted_at IS NULL ORDER BY position, id",
		func(stmt *sqlite.Stmt) error {
			ranked = append(ranked, goalRank{ID: stmt.ColumnText(0), Position: int(stmt.ColumnInt64(1))})
			return nil
		},
		thingID,
	)
	if err != nil {
		return nil, fmt.Errorf("live goals ranked: %w", err)
	}
	return ranked, nil
}

func goalPosition(conn *sqlite.Conn, goalID string) (int, error) {
	var position int
	err := Query(conn, "SELECT position FROM goals WHERE id = ? AND deleted_at IS NULL", func(stmt *sqlite.Stmt) error {
		position = int(stmt.ColumnInt64(0))
		return nil
	}, goalID)
	if err != nil {
		return 0, fmt.Errorf("goal position: %w", err)
	}
	return position, nil
}

func validateGoalPosition(position, max int, field string) error {
	if position >= 1 && position <= max {
		return nil
	}
	return &ValidationError{Field: field, Message: fmt.Sprintf("must be between 1 and %d", max)}
}

func closeGoalGap(conn *sqlite.Conn, thingID string, position int, nowMs int64, actor string) error {
	return Exec(conn,
		"UPDATE goals SET position = position - 1, updated_at = ?, updated_by = ? WHERE thing_id = ? AND deleted_at IS NULL AND position > ?",
		nowMs, actor, thingID, position)
}

func shiftGoalPositions(conn *sqlite.Conn, thingID string, position int, exceptID string, nowMs int64, actor string) error {
	return Exec(conn,
		"UPDATE goals SET position = position + 1, updated_at = ?, updated_by = ? WHERE thing_id = ? AND deleted_at IS NULL AND position >= ? AND id != ?",
		nowMs, actor, thingID, position, exceptID)
}

// liveGoalIDs returns the set of live goal ids homed on thingID, for
// ReconcileGoals' id-match check.
func liveGoalIDs(conn *sqlite.Conn, thingID string) (map[string]bool, error) {
	ids := map[string]bool{}
	err := Query(conn,
		"SELECT id FROM goals WHERE thing_id = ? AND deleted_at IS NULL",
		func(stmt *sqlite.Stmt) error {
			ids[stmt.ColumnText(0)] = true
			return nil
		},
		thingID,
	)
	if err != nil {
		return nil, fmt.Errorf("live goal ids: %w", err)
	}
	return ids, nil
}

// orderGoalDeclarations returns decls in the order they should be authored: by
// explicit position where given, otherwise payload order. Each declaration's
// sort key is its position when set, else its 1-based payload index; a stable
// sort on that key keeps payload order for ties and for the all-unpositioned
// case (whose keys are already 1,2,3,…). Authoring in this order and letting
// CreateGoal append (max+1) yields contiguous positions 1..N — so supplying
// positions renumbers the set rather than preserving sparse or duplicate values.
func orderGoalDeclarations(decls []GoalDeclaration) []GoalDeclaration {
	type keyed struct {
		decl GoalDeclaration
		key  int
	}
	ks := make([]keyed, len(decls))
	for i, d := range decls {
		key := i + 1
		if d.Position != nil {
			key = *d.Position
		}
		ks[i] = keyed{decl: d, key: key}
	}
	slices.SortStableFunc(ks, func(a, b keyed) int { return cmp.Compare(a.key, b.key) })
	out := make([]GoalDeclaration, len(ks))
	for i, k := range ks {
		out[i] = k.decl
	}
	return out
}

// GetGoals returns the live goals homed on thingID with their derived review
// state, ordered by position. It reads goals_current (the goal joined to its
// latest live stamp), the shared read path for CLI/TUI/web — so every reader
// sees the same derived State/staleness fields, not a bare goal row.
func GetGoals(conn *sqlite.Conn, thingID string) ([]Goal, error) {
	var goals []Goal
	err := Query(conn,
		"SELECT "+goalsCurrentReadColumns+" FROM goals_current WHERE thing_id = ? ORDER BY position, id",
		func(stmt *sqlite.Stmt) error {
			goals = append(goals, scanGoalCurrent(stmt))
			return nil
		},
		thingID,
	)
	if err != nil {
		return nil, fmt.Errorf("get goals: %w", err)
	}
	return goals, nil
}
